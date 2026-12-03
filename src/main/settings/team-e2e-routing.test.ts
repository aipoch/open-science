import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./crypto', () => ({
  encryptKey: (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
  tryDecryptKey: (ref?: string) =>
    ref?.startsWith('enc:') ? Buffer.from(ref.slice(4), 'base64').toString('utf8') : undefined,
  hardenKeyMask: (value?: string) => value,
  maskKey: (value: string) => value
}))

import { buildConfiguredModelCatalog } from '../../shared/configured-model-catalog'
import { TEAM_PROVIDER_ID } from '../../shared/team'
import { getAgentFramework } from '../agent-framework'
import { BackendRoutePlanner } from './backend-route-planner'
import { TeamAccountOwner } from './team-account-owner'
import type { TeamApi } from './team-api'
import { TeamCredentialStore } from './team-credential-store'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import { ProviderTransportOwner } from './provider-transport-owner'
import { ProtocolForwardingBridge } from './protocol-forwarding-bridge'
import { SettingsRepository } from './repository'

let root: string | undefined
const servers: Server[] = []

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
    root = undefined
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        })
    )
  )
})

describe('Team end-to-end model routing', () => {
  it('goes from bootstrap catalog to the gateway with the public model id and live credential', async () => {
    let received: {
      path?: string
      authorization?: string
      anthropicVersion?: string
      model?: string
    } = {}
    const gateway = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += String(chunk)))
      request.on('end', () => {
        received = {
          path: request.url,
          authorization: request.headers.authorization,
          anthropicVersion: request.headers['anthropic-version'] as string | undefined,
          model: (JSON.parse(body) as { model?: string }).model
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ choices: [] }))
      })
    })
    servers.push(gateway)
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', () => resolve()))
    const address = gateway.address()
    if (!address || typeof address === 'string') throw new Error('no gateway address')
    const teamServerUrl = `http://127.0.0.1:${address.port}`

    root = await mkdtemp(join(tmpdir(), 'open-science-lab-e2e-'))
    await writeFile(
      join(root, 'settings.json'),
      JSON.stringify({
        version: 2,
        providers: [
          {
            id: 'p1',
            type: 'custom',
            name: 'Gateway',
            baseUrl: 'https://api.example.com',
            model: 'personal-model',
            keyRef: 'enc:key'
          }
        ],
        activeProviderId: 'p1',
        activeModel: 'personal-model'
      })
    )
    const repository = new SettingsRepository(root)
    const credentials = new TeamCredentialStore(root)
    await credentials.ensureInstallationId()
    await credentials.saveServerUrl(teamServerUrl)
    await credentials.saveSession({
      accessToken: 'at_bootstrap',
      refreshToken: 'rt_1',
      tokenExpiresAt: Date.now() + 3_600_000
    })
    const api = {
      bootstrap: vi.fn<TeamApi['bootstrap']>(async () => ({
        user: { id: 'usr_1', display_name: 'Researcher', org_id: 'org_1' },
        device: { id: 'dev_1', name: 'Workstation' },
        models: [
          {
            id: 'research-default',
            name: 'Research Assistant',
            protocols: ['chat-completions'],
            streaming: true,
            enabled: true,
            available: true
          },
          {
            id: 'team:research-default',
            name: 'Prefixed Research',
            protocols: ['chat-completions']
          },
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', protocols: ['messages'] },
          { id: 'gemini', name: 'Gemini', protocols: ['gemini'] }
        ],
        default_model_id: 'team:research-default',
        model_base_url: '/v1'
      })),
      refreshToken: vi.fn(),
      logout: vi.fn(),
      clientBootstrap: vi.fn(),
      exchangeCode: vi.fn(),
      registerLoginAttempt: vi.fn()
    }
    const owner = new TeamAccountOwner({
      configRoot: root,
      repository,
      credentials,
      api: api as unknown as TeamApi
    })
    expect((await owner.check()).state).toBe('authenticated')

    const projection = new ProviderRuntimeProjectionOwner()
    const settings = await repository.getSettings()
    const teamRecord = settings.providers.find((provider) => provider.id === TEAM_PROVIDER_ID)!
    const catalog = buildConfiguredModelCatalog({
      providers: [projection.toProviderView(teamRecord)],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['responses', 'messages', 'chat-completions']
    })
    expect(catalog).toEqual([
      expect.objectContaining({
        model: 'team:research-default',
        label: 'research-default',
        selectable: true
      }),
      expect.objectContaining({
        model: 'team:team:research-default',
        label: 'team:research-default',
        selectable: true
      }),
      expect.objectContaining({ model: 'team:claude-haiku-5-5', selectable: true }),
      expect.objectContaining({ model: 'team:gemini', selectable: false })
    ])

    const framework = {
      id: 'open-science-agent',
      supportedApiTypes: ['responses', 'messages', 'chat-completions']
    } as const
    const defaultTarget = projection.resolveRuntimeTarget(
      teamRecord,
      { kind: 'configured' },
      framework
    )
    expect(defaultTarget.effectiveModel).toBe('team:team:research-default')
    const explicitTarget = projection.resolveRuntimeTarget(
      teamRecord,
      { kind: 'required', model: 'team:research-default' },
      framework
    )
    const transports = new ProviderTransportOwner({
      getTeamAccessToken: async () => 'at_live',
      createProtocolForwardingBridge: (targets, targetId, options) =>
        new ProtocolForwardingBridge(targets, targetId, fetch, options)
    })
    const haikuModel = 'team:claude-haiku-5-5'
    const haikuTarget = projection.resolveRuntimeTarget(
      teamRecord,
      { kind: 'required', model: haikuModel },
      framework
    )
    const send = (baseUrl: string, token: string, path: string, model: string): Promise<Response> =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [{ role: 'user', content: 'hello' }]
        })
      })

    for (const [target, expectedId] of [
      [defaultTarget, 'team:research-default'],
      [explicitTarget, 'research-default'],
      [{ ...defaultTarget, effectiveModel: undefined }, 'team:research-default'],
      [haikuTarget, 'claude-haiku-5-5']
    ] as const) {
      const lease = await transports.acquireHarness(target, new AbortController().signal)
      try {
        const path = lease.route.protocol === 'messages' ? '/v1/messages' : '/v1/chat/completions'
        const response = await send(
          lease.connection.baseUrl,
          lease.connection.token,
          path,
          target.effectiveModel ?? target.provider.model!
        )
        expect(received.path).toBe(path)
        expect(received.anthropicVersion).toBe(path === '/v1/messages' ? '2023-06-01' : undefined)
        expect(response.status).toBe(200)
        expect(received.authorization).toBe('Bearer at_live')
        expect(received.model).toBe(expectedId)
      } finally {
        await lease.release()
      }
    }

    const planner = new BackendRoutePlanner({ providers: projection })
    for (const id of ['opencode', 'claude-code', 'pi'] as const) {
      const agent = getAgentFramework(id)
      const target = projection.resolveRuntimeTarget(
        teamRecord,
        { kind: 'required', model: haikuModel },
        agent
      )
      expect(target.frameworkCompatible).toBe(true)
      const plan = planner.planBackend({
        settings,
        frameworkId: id,
        target,
        effortIntent: 'default',
        conversationSkillImportEnabled: false
      })
      const transport = await transports.acquire({ activeTarget: target, plan })
      try {
        const baseUrl = transport.provider?.baseUrl ?? transport.providerConfiguration?.baseUrl
        const token =
          transport.provider?.key ?? transport.providerConfiguration?.headers?.['x-api-key']
        expect(baseUrl, id).toBeDefined()
        expect(token, id).toBeDefined()
        const response = await send(baseUrl!, token!, '/v1/messages', haikuModel)
        expect(response.status, id).toBe(200)
        expect(received).toEqual({
          path: '/v1/messages',
          authorization: 'Bearer at_live',
          anthropicVersion: '2023-06-01',
          model: 'claude-haiku-5-5'
        })
      } finally {
        await transport.release()
      }
    }
  })
})
