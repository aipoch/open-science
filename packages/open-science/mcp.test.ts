import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  agentErrorDetails,
  agentInputSchema,
  listMcpCapabilities,
  saveProviderInTerminal
} from './agent-adapter.mjs'
import { existingMcpCapabilities } from './agent-capabilities.mjs'
import { openBrowser } from './agent-setup-action.mjs'
import { registerMcpGroup } from './agent-mcp-readiness.mjs'
import { createResearchMcpServer } from './mcp.mjs'
import { OpenScienceApiError, OpenScienceClient } from './index.mjs'
import type { BootstrapProviderOptions } from './index'

vi.mock('./agent-setup-action.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  openBrowser: vi.fn(async () => true)
}))

const cleanup: Array<() => Promise<void>> = []

it.each(['list_artifacts', 'download_artifact'])(
  '%s rejects timeout values beyond the Node timer limit',
  async (name) => {
    const connect = vi.fn()
    const { client } = await harness(connect)
    const { tools } = await client.listTools()
    const timeoutSchema = tools.find((tool) => tool.name === name)?.inputSchema.properties
      ?.timeoutMs as { maximum?: number }
    expect(timeoutSchema.maximum).toBe(2_147_483_647)
    const input =
      name === 'list_artifacts'
        ? { sessionId: 'session-1' }
        : { sessionId: 'session-1', downloadId: 'artifact-1' }
    const result = await client.callTool({
      name,
      arguments: { ...input, timeoutMs: 2_147_483_648 }
    })
    expect(result.isError).toBe(true)
    expect(connect).not.toHaveBeenCalled()
  }
)

it('uses the five-minute Artifact listing deadline for MCP callers by default', async () => {
  const sdk = { listArtifacts: vi.fn().mockResolvedValue([]) }
  const { client } = await harness(vi.fn().mockResolvedValue(sdk))
  const result = await client.callTool({
    name: 'list_artifacts',
    arguments: { sessionId: 'session-1' }
  })
  expect(result.isError).not.toBe(true)
  expect(sdk.listArtifacts).toHaveBeenCalledWith(
    'session-1',
    expect.objectContaining({ timeoutMs: 300_000 })
  )
})

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
})

it('keeps file identity and recovery guidance aligned across research capabilities', () => {
  const description = (name: string): string =>
    existingMcpCapabilities.find((capability) => capability.name === name)?.description ?? ''

  expect(description('upload_project_file')).toContain('sourceVersionId')
  expect(description('get_project_file_upload')).toContain('original requestId')
  expect(description('read_project_file')).toContain('exact Project file Version')
  expect(description('start_run')).toContain('does not accept a local path here')
  expect(description('execute_notebook')).toContain('workingFiles.relativePath')
  expect(description('get_notebook_run')).toContain('producerRunId')
})

async function harness(
  connect: ReturnType<typeof vi.fn>,
  configRoot = '/test-profile'
): Promise<{
  server: ReturnType<typeof createResearchMcpServer>
  client: Client
}> {
  const server = createResearchMcpServer({ configRoot, version: '1.0.3', connect })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })
  return { server, client }
}

async function groupedHarness(
  connect: ReturnType<typeof vi.fn>,
  group: 'core' | 'research' | 'literature',
  options: { configRoot?: string; version?: string } = {}
): Promise<{ server: ReturnType<typeof createResearchMcpServer>; client: Client }> {
  const server = createResearchMcpServer({
    configRoot: options.configRoot ?? '/test-profile',
    version: options.version ?? '1.0.3',
    connect,
    group
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })
  return { server, client }
}

it('validates the built-in browser target before connecting to the service', async () => {
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core')
  for (const args of [
    { projectId: 'p-1' },
    { projectId: 'p-1', sessionId: 's-1', section: 'model' },
    { handoffId: 'a-provider-handoff' }
  ]) {
    const reply = await client.callTool({ name: 'open_in_builtin_browser', arguments: args })
    expect(reply).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'invalid_request' } }
    })
  }
  expect(connect).not.toHaveBeenCalled()
})

it('returns only the validated local browser handoff to the host', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-builtin-handoff-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const ticket = 'a'.repeat(43)
  const url = `http://127.0.0.1:44100/browser-login?ticket=${ticket}`
  const expiresAt = new Date().toISOString()
  const request = vi
    .fn()
    .mockResolvedValueOnce({ url, expiresAt, extra: 'omitted' })
    .mockResolvedValueOnce({ url: `${url}&token=extra`, expiresAt })
  const { client } = await groupedHarness(
    vi.fn(async () => ({
      configRoot: profile,
      baseUrl: 'http://127.0.0.1:44100',
      health: async () => ({ configRoot: profile }),
      request
    })),
    'core'
  )
  const call = (): ReturnType<Client['callTool']> =>
    client.callTool({ name: 'open_in_builtin_browser', arguments: { section: 'model' } })
  expect((await call()).structuredContent).toEqual({
    result: { status: 'host_open_required', url, expiresAt }
  })
  expect(request).toHaveBeenCalledWith(
    '/api/v1/builtin-browser',
    expect.objectContaining({ method: 'POST', body: { section: 'model' } })
  )
  expect(await call()).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'browser_unavailable' } }
  })
})

it('exposes service lifecycle tools only through Core', async () => {
  const { client: core } = await groupedHarness(vi.fn(), 'core')
  const { client: research } = await groupedHarness(vi.fn(), 'research')
  const { client: literature } = await groupedHarness(vi.fn(), 'literature')
  expect((await core.listTools()).tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['get_service_status', 'start_service', 'import_agent_subscription'])
  )
  expect((await research.listTools()).tools.map((tool) => tool.name)).not.toContain(
    'import_agent_subscription'
  )
  expect((await literature.listTools()).tools.map((tool) => tool.name)).not.toContain(
    'import_agent_subscription'
  )
  expect((await research.listTools()).tools.map((tool) => tool.name)).not.toEqual(
    expect.arrayContaining(['get_service_status', 'start_service'])
  )
  expect((await literature.listTools()).tools.map((tool) => tool.name)).not.toEqual(
    expect.arrayContaining(['get_service_status', 'start_service'])
  )
})

it('opens a validated Session with a local browser token without returning it', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-browser-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const getSessionUrl = vi.fn(async () => ({
    projectId: 'project-1',
    sessionId: 'session-1',
    url: 'http://127.0.0.1:44100/?project=project-1&session=session-1',
    access: 'local',
    requiresLogin: true
  }))
  const { client } = await harness(
    vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:44100',
      configRoot: profile,
      health: async () => ({ configRoot: profile }),
      token: 'local-secret',
      getSessionUrl
    }))
  )

  const result = await client.callTool({
    name: 'open_session',
    arguments: { projectId: 'project-1', sessionId: 'session-1' }
  })

  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toEqual({
    result: {
      status: 'launch_requested',
      access: 'local',
      projectId: 'project-1',
      sessionId: 'session-1'
    }
  })
  expect(JSON.stringify(result)).not.toContain('local-secret')
  expect(getSessionUrl).toHaveBeenCalledWith(
    { projectId: 'project-1', sessionId: 'session-1' },
    expect.any(Object)
  )
  expect(openBrowser).toHaveBeenCalledWith(
    'http://127.0.0.1:44100/?token=local-secret&project=project-1&session=session-1'
  )
})

it.each(['core', 'research', 'literature'] as const)(
  'exposes Session browser opening only through Core (%s)',
  async (group) => {
    const { client } = await groupedHarness(vi.fn(), group)
    expect((await client.listTools()).tools.some(({ name }) => name === 'open_session')).toBe(
      group === 'core'
    )
  }
)

it.each(['remote', 'wrong-session', 'missing-session', 'browser-failed', 'copied-profile'])(
  'does not report a successful Session launch for %s',
  async (failure) => {
    vi.mocked(openBrowser).mockClear()
    vi.mocked(openBrowser).mockResolvedValue(failure !== 'browser-failed')
    const profile = await mkdtemp(join(tmpdir(), 'osci-browser-failure-'))
    cleanup.push(() => rm(profile, { recursive: true, force: true }))
    const sdk = {
      configRoot: profile,
      health: async () => ({ configRoot: failure === 'copied-profile' ? tmpdir() : profile }),
      baseUrl: failure === 'remote' ? 'https://example.com' : 'http://127.0.0.1:44100',
      token: 'local-secret',
      getSessionUrl: vi.fn(async () => {
        if (failure === 'missing-session')
          throw new OpenScienceApiError('Session not found.', { code: 'not_found', status: 404 })
        return {
          projectId: 'project-1',
          sessionId: failure === 'wrong-session' ? 'different' : 'session-1'
        }
      })
    }
    const { client } = await harness(vi.fn(async () => sdk))
    const result = await client.callTool({
      name: 'open_session',
      arguments: { projectId: 'project-1', sessionId: 'session-1' }
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('local-secret')
    if (failure !== 'browser-failed') expect(openBrowser).not.toHaveBeenCalled()
    vi.mocked(openBrowser).mockResolvedValue(true)
  }
)

it('uploads a local input through Research and returns the exact version', async () => {
  const uploadProjectFile = vi.fn(async () => ({
    status: 'completed',
    source: 'upload',
    sourceFileId: 'file-1',
    sourceVersionId: 'version-1'
  }))
  const { client } = await harness(vi.fn(async () => ({ uploadProjectFile })))
  const result = await client.callTool({
    name: 'upload_project_file',
    arguments: {
      projectId: 'project-1',
      sessionId: 'session-1',
      sourcePath: '/selected/input.csv',
      requestId: 'upload-1'
    }
  })
  expect(result.structuredContent).toMatchObject({
    result: { status: 'completed', sourceFileId: 'file-1', sourceVersionId: 'version-1' }
  })
  expect(uploadProjectFile).toHaveBeenCalledWith(
    'project-1',
    { sessionId: 'session-1', sourcePath: '/selected/input.csv', requestId: 'upload-1' },
    expect.any(Object)
  )
  const rejected = await client.callTool({
    name: 'upload_project_file',
    arguments: { projectId: 'project-1', sourcePath: '/selected/input.csv', requestId: 'upload-1' }
  })
  expect(rejected.isError).toBe(true)
  expect(uploadProjectFile).toHaveBeenCalledTimes(1)
})

it('recovers an uncertain upload through its upload receipt rather than a research submission', async () => {
  const { client } = await harness(
    vi.fn(async () => ({
      uploadProjectFile: async () => {
        throw new OpenScienceApiError('Timeout', { code: 'timeout' })
      }
    }))
  )
  const result = await client.callTool({
    name: 'upload_project_file',
    arguments: {
      projectId: 'project-1',
      sessionId: 'session-1',
      sourcePath: '/selected/input.csv',
      requestId: 'original-upload'
    }
  })
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error: {
      requestId: 'original-upload',
      retryable: false,
      next: [{ action: 'get_project_file_upload', arguments: { requestId: 'original-upload' } }]
    }
  })
})

it('preserves a service-provided uncertain-write recovery envelope', () => {
  const error = Object.assign(new OpenScienceApiError('Upload admission lost.', { code: 'timeout' }), {
    completionStatus: 'unconfirmed',
    retryable: false,
    next: [{ action: 'get_project_file_upload', arguments: { requestId: 'upload-2' } }]
  })

  expect(
    agentErrorDetails(error, {
      capability: 'upload_project_file',
      connected: true,
      args: { requestId: 'upload-2' }
    })
  ).toMatchObject({
    code: 'timeout',
    completionStatus: 'unconfirmed',
    retryable: false,
    requestId: 'upload-2',
    next: [{ action: 'get_project_file_upload', arguments: { requestId: 'upload-2' } }]
  })
})

it('allows a first Codex subscription handoff before a Provider exists', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-first-subscription-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const sdk = {
    configRoot: profile,
    health: vi.fn(async () => ({ taskCapabilities: ['provider-setup'] })),
    bootstrap: vi.fn(async () => ({
      ok: true,
      providerOptions: { active: { providerId: null, model: null }, providers: [] }
    }))
  }
  const { client } = await harness(
    vi.fn(async () => sdk),
    profile
  )
  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: { framework: 'codex', method: 'reuse_agent_subscription', model: 'gpt-6.1-terra' }
  })
  expect(started.isError).not.toBe(true)
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  expect(started.structuredContent).toMatchObject({
    result: {
      providerId: 'builtin-codex-subscription',
      model: 'gpt-6.1-terra',
      status: 'requested',
      next: [{ action: 'import_agent_subscription', arguments: { handoffId } }]
    }
  })
  const pending = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(pending.structuredContent).toMatchObject({ result: { status: 'user_action_required' } })
})

it.each([
  {
    framework: 'codex',
    providerId: 'builtin-codex-subscription',
    type: 'codex-shared',
    model: 'gpt-6.1-terra'
  },
  {
    framework: 'claude-code',
    providerId: 'builtin-claude-shared',
    type: 'claude-shared',
    model: 'claude-sonnet-4-6'
  },
  {
    framework: 'codebuddy',
    providerId: 'builtin-codebuddy-china',
    type: 'codebuddy-subscription',
    model: 'hy4std',
    site: 'internal'
  },
  {
    framework: 'codebuddy',
    providerId: 'builtin-codebuddy-international',
    type: 'codebuddy-subscription',
    model: 'default-model',
    site: 'external'
  }
] as const)('imports $providerId without activating or accepting secrets', async (target) => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-import-subscription-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const providerOptions: BootstrapProviderOptions = {
    framework: target.framework,
    selectedFramework: null,
    active: { providerId: null, model: null },
    providers: [],
    official: [],
    customProtocols: [],
    credentialRefs: []
  }
  const bootstrap = vi.fn(async (request: { action: string; model?: string }) => {
    if (request.action === 'provider-import-subscription') {
      expect(request).toEqual({
        action: 'provider-import-subscription',
        framework: target.framework,
        model: target.model,
        ...('site' in target ? { site: target.site } : {})
      })
      providerOptions.providers = [
        {
          id: target.providerId,
          name: 'Codex subscription',
          type: target.type,
          authentication: 'user-sign-in',
          models: [
            {
              id: target.model,
              compatible: true,
              apiEndpoints: ['responses'],
              credentialRequired: false
            }
          ],
          lastValidated: { model: target.model, protocol: 'responses' }
        }
      ]
      return {
        ok: true,
        providerSetup: {
          providerId: target.providerId,
          framework: target.framework,
          model: request.model,
          saved: true,
          validation: 'passed',
          active: false
        }
      }
    }
    return { ok: true, providerOptions }
  })
  const { client } = await harness(
    vi.fn(async () => ({
      configRoot: profile,
      health: async () => ({ taskCapabilities: ['provider-setup'] }),
      bootstrap
    })),
    profile
  )
  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: target.framework,
      method: 'reuse_agent_subscription',
      providerId: target.providerId,
      model: target.model
    }
  })
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  const secret = await client.callTool({
    name: 'import_agent_subscription',
    arguments: {
      handoffId,
      token: 'must-not-be-accepted'
    }
  })
  expect(secret.isError).toBe(true)
  expect(
    bootstrap.mock.calls.some(([request]) => request.action === 'provider-import-subscription')
  ).toBe(false)
  const imported = await client.callTool({
    name: 'import_agent_subscription',
    arguments: { handoffId }
  })
  expect(imported.isError).not.toBe(true)
  expect(imported.structuredContent).toMatchObject({
    result: {
      handoffId,
      status: 'user_action_required',
      next: [{ action: 'activate_provider' }],
      observed: { validated: true, active: false, next: [{ action: 'activate_provider' }] }
    }
  })
  expect(providerOptions.active).toEqual({ providerId: null, model: null })
  providerOptions.active = { providerId: target.providerId, model: target.model }
  const completed = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(completed.structuredContent).toMatchObject({ result: { status: 'completed', handoffId } })

  const pending = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: target.framework,
      method: 'reuse_agent_subscription',
      providerId: target.providerId,
      model: target.model
    }
  })
  const cancelledId = (pending.structuredContent?.result as { handoffId: string }).handoffId
  const beforeImport = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId: cancelledId }
  })
  expect(beforeImport.structuredContent).toMatchObject({
    result: { status: 'user_action_required', next: [{ action: 'import_agent_subscription' }] }
  })
  await client.callTool({
    name: 'cancel_model_connection_handoff',
    arguments: { handoffId: cancelledId }
  })
  const count = bootstrap.mock.calls.length
  const cancelled = await client.callTool({
    name: 'import_agent_subscription',
    arguments: { handoffId: cancelledId }
  })
  expect(cancelled.structuredContent).toMatchObject({ result: { status: 'cancelled' } })
  expect(bootstrap.mock.calls.length).toBe(count)
})

it('sanitizes a failed first subscription import and preserves the requested scope', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-import-subscription-failure-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const { client } = await harness(
    vi.fn(async () => ({
      configRoot: profile,
      health: async () => ({ taskCapabilities: ['provider-setup'] }),
      bootstrap: async (request: { action: string }) =>
        request.action === 'provider-options'
          ? {
              ok: true,
              providerOptions: { active: { providerId: null, model: null }, providers: [] }
            }
          : { ok: false, code: 'credential_invalid', message: 'private-token-must-not-escape' }
    })),
    profile
  )
  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'codex',
      method: 'reuse_agent_subscription',
      model: 'gpt-6.1-terra'
    }
  })
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  const result = await client.callTool({
    name: 'import_agent_subscription',
    arguments: { handoffId }
  })
  expect(result.structuredContent).toMatchObject({ error: { code: 'credential_invalid' } })
  expect(JSON.stringify(result)).not.toContain('private-token-must-not-escape')
  const status = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(status.structuredContent).toMatchObject({
    result: {
      status: 'user_action_required',
      model: 'gpt-6.1-terra',
      providerId: 'builtin-codex-subscription'
    }
  })
})

it('requires an explicit CodeBuddy site target and rejects unrelated subscription IDs', async () => {
  const { client } = await harness(
    vi.fn(async () => ({
      health: async () => ({ taskCapabilities: ['provider-setup'] }),
      bootstrap: async () => ({
        ok: true,
        providerOptions: { active: { providerId: null, model: null }, providers: [] }
      })
    }))
  )
  const options = await client.callTool({
    name: 'list_model_connection_options',
    arguments: { framework: 'codebuddy' }
  })
  expect(options.structuredContent).toMatchObject({
    result: {
      methods: expect.arrayContaining([
        expect.objectContaining({
          method: 'reuse_agent_subscription',
          candidates: [],
          targets: [
            { providerId: 'builtin-codebuddy-china', site: 'internal' },
            { providerId: 'builtin-codebuddy-international', site: 'external' }
          ]
        })
      ])
    }
  })
  for (const args of [
    { framework: 'codebuddy', model: 'hy4std' },
    { framework: 'codex', providerId: 'openai', model: 'gpt-6.1-terra' },
    {
      framework: 'claude-code',
      providerId: 'builtin-codex-subscription',
      model: 'claude-sonnet-4-6'
    },
    { framework: 'codex' }
  ]) {
    const result = await client.callTool({
      name: 'begin_model_connection_handoff',
      arguments: { ...args, method: 'reuse_agent_subscription' }
    })
    expect(result.structuredContent).toMatchObject({ error: { code: 'invalid_request' } })
  }
})

it.each(['opencode', 'pi'])(
  'does not invent native subscription import for %s',
  async (framework) => {
    const { client } = await harness(
      vi.fn(async () => ({
        health: async () => ({ taskCapabilities: ['provider-setup'] }),
        bootstrap: async () => ({
          ok: true,
          providerOptions: { active: { providerId: null, model: null }, providers: [] }
        })
      }))
    )
    const options = await client.callTool({
      name: 'list_model_connection_options',
      arguments: { framework }
    })
    expect(options.structuredContent).toMatchObject({
      result: {
        methods: expect.arrayContaining([
          expect.objectContaining({
            method: 'reuse_agent_subscription',
            status: 'unavailable',
            reason: 'subscription_reuse_not_supported_by_framework'
          }),
          expect.objectContaining({ method: 'new_api_key', status: 'available' })
        ])
      }
    })
    const result = await client.callTool({
      name: 'begin_model_connection_handoff',
      arguments: { framework, method: 'reuse_agent_subscription', model: 'model-1' }
    })
    expect(result.structuredContent).toMatchObject({
      error: {
        code: 'invalid_request',
        next: [{ action: 'list_model_connection_options', arguments: { framework } }]
      }
    })
  }
)

it('checks the chosen model on an independent subscription handoff without a provider ID', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-'))
  const providerId = 'builtin-codex-subscription'
  let activeModel = 'other-model'
  const { client } = await harness(
    vi.fn(async () => ({
      configRoot: profile,
      health: async () => ({ taskCapabilities: ['provider-setup'] }),
      bootstrap: async () => ({
        ok: true,
        providerOptions: {
          framework: 'codex',
          active: { providerId, model: activeModel },
          providers: [
            {
              id: providerId,
              authentication: 'user-sign-in',
              models: ['chosen-model', 'other-model'].map((id) => ({ id, compatible: true })),
              lastValidated: { model: activeModel, protocol: 'responses' }
            }
          ]
        }
      })
    })),
    profile
  )
  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: { framework: 'codex', method: 'open_science_subscription', model: 'chosen-model' }
  })
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  const statusRequest = { name: 'get_model_connection_handoff', arguments: { handoffId } }

  expect((await client.callTool(statusRequest)).structuredContent).toMatchObject({
    result: { handoffId, status: 'user_action_required', model: 'chosen-model' }
  })
  activeModel = 'chosen-model'
  expect((await client.callTool(statusRequest)).structuredContent).toMatchObject({
    result: { handoffId, status: 'completed', providerId, model: 'chosen-model' }
  })
})

it('lists five non-secret model connection methods and tracks handoff status', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const providerOptions = {
    framework: 'open-science-agent',
    selectedFramework: 'open-science-agent',
    active: { providerId: 'provider-1', model: 'model-1' },
    providers: [
      {
        id: 'provider-1',
        name: 'Fixture provider',
        type: 'official',
        authentication: 'api',
        models: [
          {
            id: 'model-1',
            compatible: true,
            apiEndpoints: ['responses'],
            credentialRequired: true
          }
        ],
        lastValidated: { model: 'model-1', protocol: 'responses' }
      }
    ],
    official: [],
    customProtocols: ['responses'],
    credentialRefs: [{ id: 'named-credential', displayName: 'Named credential' }]
  }
  const sdk = {
    configRoot: profile,
    health: vi.fn(async () => ({ taskCapabilities: ['provider-setup'] })),
    bootstrap: vi.fn(async () => ({ ok: true, providerOptions }))
  }
  const { client } = await harness(
    vi.fn(async () => sdk),
    profile
  )

  const options = await client.callTool({
    name: 'list_model_connection_options',
    arguments: { framework: 'open-science-agent' }
  })
  expect(options.isError).not.toBe(true)
  expect(options.structuredContent?.result).toMatchObject({
    profile,
    framework: 'open-science-agent',
    methods: expect.arrayContaining([
      expect.objectContaining({ method: 'reuse_agent_subscription' }),
      expect.objectContaining({
        method: 'reuse_agent_api_configuration',
        status: 'user_action_required',
        reason: 'credential_reference_required'
      }),
      expect.objectContaining({ method: 'new_api_key' }),
      expect.objectContaining({ method: 'open_science_subscription' }),
      expect.objectContaining({ method: 'existing_or_manual_configuration' })
    ])
  })
  expect(JSON.stringify(options)).not.toContain('synthetic-secret')

  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      providerId: 'provider-1',
      model: 'model-1'
    }
  })
  expect(started.isError).not.toBe(true)
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  expect(started.structuredContent).toMatchObject({
    result: { handoffId, status: 'requested', framework: 'open-science-agent' }
  })

  const completed = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(completed.structuredContent).toMatchObject({
    result: { handoffId, status: 'completed', providerId: 'provider-1', model: 'model-1' }
  })

  const pending = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: { framework: 'open-science-agent', method: 'new_api_key' }
  })
  const pendingId = (pending.structuredContent?.result as { handoffId: string }).handoffId
  const pendingStatus = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId: pendingId }
  })
  expect(pendingStatus.structuredContent).toMatchObject({
    result: { handoffId: pendingId, status: 'user_action_required' }
  })
  const cancelled = await client.callTool({
    name: 'cancel_model_connection_handoff',
    arguments: { handoffId: pendingId }
  })
  expect(cancelled.structuredContent).toMatchObject({
    result: { handoffId: pendingId, status: 'cancelled' }
  })
  expect(JSON.stringify(cancelled)).not.toContain('token')

  const missingReference = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'reuse_agent_api_configuration',
      providerId: 'provider-1',
      model: 'model-1'
    }
  })
  expect(missingReference.structuredContent).toMatchObject({
    result: { status: 'requested', next: [{ action: 'save_api_provider' }] }
  })

  const subscriptionMismatch = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'reuse_agent_subscription',
      providerId: 'provider-1',
      model: 'model-1'
    }
  })
  expect(subscriptionMismatch.structuredContent).toMatchObject({
    error: { code: 'invalid_request' }
  })

  const apiHandoff = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'reuse_agent_api_configuration',
      providerId: 'provider-1',
      model: 'model-1',
      credentialRef: 'named-credential'
    }
  })
  const apiHandoffId = (apiHandoff.structuredContent?.result as { handoffId: string }).handoffId
  const priorValidation = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId: apiHandoffId }
  })
  expect(priorValidation.structuredContent).toMatchObject({
    result: {
      handoffId: apiHandoffId,
      status: 'user_action_required',
      next: [{ action: 'save_api_provider' }]
    }
  })

  const newApiKey = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: { framework: 'open-science-agent', method: 'new_api_key' }
  })
  const newApiKeyHandoffId = (newApiKey.structuredContent?.result as { handoffId: string })
    .handoffId
  const credentialBypass = await client.callTool({
    name: 'save_api_provider',
    arguments: {
      providerType: 'official',
      framework: 'open-science-agent',
      model: 'model-1',
      vendorId: 'openai',
      credentialRef: 'named-credential',
      handoffId: newApiKeyHandoffId
    }
  })
  expect(credentialBypass.structuredContent).toMatchObject({
    error: { code: 'invalid_request' }
  })
})

it('keeps model handoffs pending until validation and records target failures', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-model-handoff-state-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const providerOptions = {
    framework: 'open-science-agent',
    selectedFramework: 'open-science-agent',
    active: { providerId: 'provider-1', model: 'other-model' },
    providers: [
      {
        id: 'provider-1',
        name: 'Fixture provider',
        type: 'official',
        authentication: 'api',
        models: [
          { id: 'model-1', compatible: true, apiEndpoints: ['responses'], credentialRequired: true }
        ],
        lastValidated: { model: 'other-model', protocol: 'responses' }
      }
    ],
    official: [],
    customProtocols: ['responses'],
    credentialRefs: []
  }
  const sdk = {
    configRoot: profile,
    health: vi.fn(async () => ({ taskCapabilities: ['provider-setup'] })),
    bootstrap: vi.fn(async () => ({ ok: true, providerOptions }))
  }
  const { client } = await harness(
    vi.fn(async () => sdk),
    profile
  )
  const started = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      providerId: 'provider-1',
      model: 'model-1'
    }
  })
  const handoffId = (started.structuredContent?.result as { handoffId: string }).handoffId
  const pending = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(pending.structuredContent).toMatchObject({
    result: {
      handoffId,
      status: 'user_action_required',
      observed: { active: false, validated: false }
    }
  })

  providerOptions.active = { providerId: 'provider-1', model: 'model-1' }
  providerOptions.providers[0].lastValidated = { model: 'model-1', protocol: 'responses' }
  const completed = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId }
  })
  expect(completed.structuredContent).toMatchObject({
    result: { handoffId, status: 'completed', providerId: 'provider-1', model: 'model-1' }
  })

  const failedStart = await client.callTool({
    name: 'begin_model_connection_handoff',
    arguments: {
      framework: 'open-science-agent',
      method: 'existing_or_manual_configuration',
      providerId: 'provider-1',
      model: 'model-1'
    }
  })
  const failedId = (failedStart.structuredContent?.result as { handoffId: string }).handoffId
  providerOptions.providers = []
  const failed = await client.callTool({
    name: 'get_model_connection_handoff',
    arguments: { handoffId: failedId }
  })
  expect(failed.structuredContent).toMatchObject({
    result: { handoffId: failedId, status: 'failed', failureCode: 'target_provider_missing' }
  })
})

it('reports a pending API key handoff and retains the terminal authentication failure', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-model-key-handoff-'))
  cleanup.push(() => rm(profile, { recursive: true, force: true }))
  const framework = 'open-science-agent'
  const protocol = 'chat-completions'
  const baseUrl = 'https://gateway.example/v1'
  const endpoint = `${baseUrl}/chat/completions`
  const model = 'fixture-model'
  const syntheticKey = 'synthetic-rejected-key'
  const bootstrap = vi.fn(async (input) => {
    if (input.action === 'provider-options')
      return {
        ok: true,
        providerOptions: { framework, active: { providerId: null, model: null }, providers: [] }
      }
    if (input.action === 'provider-credential-target')
      return { ok: true, providerCredentialTarget: { protocol, endpoint } }
    return input.key === syntheticKey
      ? { ok: false, code: 'provider_validation_failed', category: 'auth' }
      : { ok: false, code: 'provider_credential_missing' }
  })
  const sdk = {
    configRoot: profile,
    health: vi.fn(async () => ({
      taskCapabilities: ['provider-setup', 'provider-terminal-setup']
    })),
    bootstrap
  }
  const { client } = await harness(
    vi.fn(async () => sdk),
    profile
  )
  const draft = { providerType: 'custom', framework, baseUrl, protocol, model }
  const tool = (name: string, args: object): ReturnType<Client['callTool']> =>
    client.callTool({ name, arguments: args })
  const prepare = async (): Promise<{
    handoffId: string
    terminal: { providerId: string; protocol: string; encodedDraft: string }
  }> => {
    const response = await tool('save_api_provider', draft)
    const { next, handoffId } = response.structuredContent?.error as {
      next: Array<{ argv: string[]; target: { providerId: string } }>
      handoffId: string
    }
    return {
      handoffId,
      terminal: {
        providerId: next[0].target.providerId,
        protocol,
        encodedDraft: next[0].argv[next[0].argv.indexOf('--draft') + 1]
      }
    }
  }
  const { handoffId, terminal } = await prepare()
  const inspect = (): ReturnType<Client['callTool']> =>
    tool('get_model_connection_handoff', { handoffId })
  expect((await inspect()).structuredContent).toMatchObject({
    result: { handoffId, status: 'user_action_required' }
  })
  const context = { configRoot: profile, getClient: async () => sdk }
  await expect(
    saveProviderInTerminal(terminal, context, async () => syntheticKey)
  ).rejects.toMatchObject({
    details: { code: 'provider_validation_failed', category: 'auth' }
  })
  const failed = await inspect()
  expect(failed.structuredContent).toMatchObject({
    result: { handoffId, status: 'failed', failureCode: 'credential_invalid' }
  })
  expect(JSON.stringify(failed)).not.toContain(syntheticKey)
  const cancelled = await prepare()
  await tool('cancel_model_connection_handoff', { handoffId: cancelled.handoffId })
  const readKey = vi.fn(async () => syntheticKey)
  await expect(saveProviderInTerminal(cancelled.terminal, context, readKey)).rejects.toMatchObject({
    details: { code: 'invalid_request' }
  })
  expect(readKey).not.toHaveBeenCalled()
})

it('exposes Compute Host management only through Core setup', async () => {
  const { client: core } = await groupedHarness(vi.fn(), 'core')
  const { client: research } = await groupedHarness(vi.fn(), 'research')
  const { client: literature } = await groupedHarness(vi.fn(), 'literature')
  const computeTools = [
    'list_compute_hosts',
    'save_compute_host',
    'set_compute_host_password',
    'get_compute_host_password_handoff',
    'test_compute_host',
    'remove_compute_host'
  ]
  expect((await core.listTools()).tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(computeTools)
  )
  for (const client of [research, literature]) {
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining(computeTools)
    )
  }
  const save = listMcpCapabilities('core').find(({ name }) => name === 'save_compute_host')
  expect(save?.serviceCapability).toBe('compute-hosts')
  const schema = agentInputSchema(save!)
  expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
  expect(schema.anyOf).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ required: ['sshAlias'], additionalProperties: false }),
      expect.objectContaining({ required: ['providerId'], additionalProperties: false })
    ])
  )
  expect(JSON.stringify(schema)).not.toMatch(/password|privateKey|credential|secret/i)
  const handoff = listMcpCapabilities('core').find(
    ({ name }) => name === 'set_compute_host_password'
  )
  expect(handoff?.serviceCapability).toBe('compute-hosts')
  const handoffSchema = agentInputSchema(handoff!) as { properties?: Record<string, unknown> }
  expect(Object.keys(handoffSchema.properties ?? {})).not.toEqual(
    expect.arrayContaining(['password', 'privateKey', 'credentialRef', 'secret'])
  )
})

it('explains a create handoff with authenticationMode without connecting', async () => {
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core')
  const result = await client.callTool({
    name: 'set_compute_host_password',
    arguments: {
      action: 'create',
      address: 'compute.example.org',
      username: 'ubuntu',
      port: 22,
      authenticationMode: 'password',
      handoffId: '2b0a9d61-67e1-4bfd-b5e1-5111d01f7115',
      operationId: 'test-create'
    }
  })
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error: { code: 'invalid_request', message: expect.stringContaining('omit authenticationMode') }
  })
  expect(connect).not.toHaveBeenCalled()
})

it('checks a stopped Profile without connecting to the service', async () => {
  const { client } = await groupedHarness(vi.fn(), 'core', { configRoot: '/stopped-profile' })
  const result = await client.callTool({ name: 'get_service_status', arguments: {} })
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toMatchObject({
    result: { status: 'stopped', profile: '/stopped-profile', instance: null }
  })
})

it.each([
  ['core', 'doctor', 'get_setup_status', 'list_projects'],
  ['research', 'list_projects', 'get_run', 'search_literature'],
  ['literature', 'search_literature', 'get_literature_item', 'list_projects']
] as const)(
  'exposes only the %s MCP group tools',
  async (group, expected, alsoExpected, excluded) => {
    const { client } = await groupedHarness(vi.fn(), group)
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name)
    expect(names).toContain(expected)
    expect(names).toContain(alsoExpected)
    expect(names).not.toContain(excluded)
  }
)

it('exposes bounded Notebook history only through Research', async () => {
  const connect = vi.fn()
  const { client: research } = await groupedHarness(connect, 'research')
  const { client: core } = await groupedHarness(connect, 'core')
  const { client: literature } = await groupedHarness(connect, 'literature')
  expect((await research.listTools()).tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['list_notebook_runs', 'get_notebook_run'])
  )
  expect((await core.listTools()).tools.map((tool) => tool.name)).not.toContain('get_notebook_run')
  expect((await literature.listTools()).tools.map((tool) => tool.name)).not.toContain(
    'list_notebook_runs'
  )
})

it('registers one strict dual-form Notebook Run lookup capability', () => {
  const entries = listMcpCapabilities('research').filter(({ name }) => name === 'get_notebook_run')
  expect(entries).toHaveLength(1)

  const schema = agentInputSchema(entries[0])
  expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
  expect(schema.anyOf).toHaveLength(2)
  expect(schema.anyOf).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        required: expect.arrayContaining(['projectId', 'sessionId', 'branchId', 'requestId']),
        additionalProperties: false
      }),
      expect.objectContaining({
        required: expect.arrayContaining(['projectId', 'sessionId', 'branchId', 'runId']),
        additionalProperties: false
      })
    ])
  )
})

it('routes the two Notebook Run lookup forms to their existing client methods', async () => {
  const getNotebookRun = vi.fn(async (requestId, scope) => ({ requestId, scope }))
  const getNotebookRunDetail = vi.fn(async (request) => ({ runId: request.runId, request }))
  const { client } = await harness(vi.fn(async () => ({ getNotebookRun, getNotebookRunDetail })))
  const scope = { projectId: 'p1', sessionId: 's1', branchId: 'b1' }

  const durable = await client.callTool({
    name: 'get_notebook_run',
    arguments: { ...scope, requestId: 'request-1' }
  })
  expect(durable.isError).not.toBe(true)
  expect(durable.structuredContent).toEqual({
    result: { requestId: 'request-1', scope }
  })
  expect(getNotebookRun).toHaveBeenCalledWith('request-1', scope, expect.any(Object))

  const historical = await client.callTool({
    name: 'get_notebook_run',
    arguments: { ...scope, runId: 'run-1' }
  })
  expect(historical.isError).not.toBe(true)
  expect(historical.structuredContent).toEqual({
    result: { runId: 'run-1', request: { ...scope, runId: 'run-1' } }
  })
  expect(getNotebookRunDetail).toHaveBeenCalledWith(
    { ...scope, runId: 'run-1' },
    expect.any(Object)
  )

  for (const arguments_ of [scope, { ...scope, requestId: 'request-1', runId: 'run-1' }]) {
    const invalid = await client.callTool({ name: 'get_notebook_run', arguments: arguments_ })
    expect(invalid.isError).toBe(true)
    expect(invalid.structuredContent).toMatchObject({ error: { code: 'invalid_request' } })
  }
})

it('exposes Notebook resource release only through Research', async () => {
  const { client: research } = await groupedHarness(vi.fn(), 'research')
  const { client: core } = await groupedHarness(vi.fn(), 'core')
  const { client: literature } = await groupedHarness(vi.fn(), 'literature')
  expect((await research.listTools()).tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['get_notebook_resources', 'release_notebook_resources'])
  )
  for (const client of [core, literature]) {
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining(['get_notebook_resources', 'release_notebook_resources'])
    )
  }
})

it('exposes exact Project file discovery and reads only through Research', async () => {
  const { client: core } = await groupedHarness(vi.fn(), 'core')
  const { client: research } = await groupedHarness(vi.fn(), 'research')
  const { client: literature } = await groupedHarness(vi.fn(), 'literature')
  expect((await core.listTools()).tools.map((tool) => tool.name)).not.toEqual(
    expect.arrayContaining(['list_project_files', 'read_project_file'])
  )
  expect((await research.listTools()).tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['list_project_files', 'read_project_file'])
  )
  expect((await literature.listTools()).tools.map((tool) => tool.name)).not.toEqual(
    expect.arrayContaining(['list_project_files', 'read_project_file'])
  )
})

it('reports automatic import readiness with an unknown MCP version when support is verified', async () => {
  const configRoot = await mkdtemp(join(tmpdir(), 'osci-import-readiness-'))
  cleanup.push(() => rm(configRoot, { recursive: true, force: true }))
  const sourcePath = join(configRoot, 'research.science')
  await writeFile(sourcePath, 'The readiness probe checks access to this file.')
  const sdk = {
    configRoot,
    health: vi.fn().mockResolvedValue({ configRoot, taskCapabilities: ['agent-package-import'] }),
    checkAgentPackageSource: vi
      .fn()
      .mockResolvedValue({ profile: configRoot, sourceReadable: true })
  }
  const { client } = await groupedHarness(vi.fn().mockResolvedValue(sdk), 'core', {
    configRoot,
    version: 'unknown'
  })
  const result = await client.callTool({
    name: 'check_session_import',
    arguments: { sourcePath, expectedProfile: configRoot }
  })
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toEqual({
    result: { automaticImportReady: true, profile: configRoot }
  })
  expect(sdk.checkAgentPackageSource).toHaveBeenCalledWith(sourcePath, expect.any(Object))
})

it('explains the public sourcePath when import_session receives packagePath', async () => {
  const { client } = await groupedHarness(vi.fn(), 'core')
  const result = await client.callTool({
    name: 'import_session',
    arguments: { packagePath: 'C:\\packages\\research.science' }
  })

  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'invalid_request',
      message: expect.stringContaining('Unknown field "packagePath"')
    }
  })
  expect(JSON.stringify(result.structuredContent)).toContain('sourcePath')
  expect(JSON.stringify(result.structuredContent)).toContain('research.science')
})

it.each([true, false])(
  'checks package import support in doctor (supported: %s)',
  async (supported) => {
    const profile = await mkdtemp(join(tmpdir(), 'osci-doctor-import-'))
    cleanup.push(() => rm(profile, { recursive: true, force: true }))
    const sourcePath = join(profile, 'research.science')
    await writeFile(sourcePath, 'source package')
    const sdk = {
      configRoot: profile,
      health: vi.fn().mockResolvedValue({
        configRoot: profile,
        taskCapabilities: supported ? ['agent-package-import'] : ['agent-package-import-readiness']
      }),
      doctor: vi.fn().mockResolvedValue({
        ready: true,
        checks: {
          runtime: { status: 'ready' },
          provider: { status: 'ready' },
          notebook: { status: 'ready' }
        },
        next: []
      }),
      checkAgentPackageSource: vi.fn().mockResolvedValue({
        profile,
        sourceReadable: true
      })
    }
    const { client } = await groupedHarness(vi.fn().mockResolvedValue(sdk), 'core', {
      configRoot: profile
    })

    const result = await client.callTool({
      name: 'doctor',
      arguments: { sourcePath, expectedProfile: profile }
    })

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      result: {
        readiness: { import: supported ? 'ready' : 'blocked' },
        checks: {
          import: supported
            ? { automaticImportReady: true, profile }
            : { automaticImportReady: false, reason: 'backend_unsupported' }
        }
      }
    })
    if (supported)
      expect(sdk.checkAgentPackageSource).toHaveBeenCalledWith(sourcePath, expect.any(Object))
    else expect(sdk.checkAgentPackageSource).not.toHaveBeenCalled()
  }
)

it('keeps the package import check in Core and rejects caller-supplied version overrides', async () => {
  const { client: core } = await groupedHarness(vi.fn(), 'core', { version: '1.3.5' })
  const { client: research } = await groupedHarness(vi.fn(), 'research')
  const { client: literature } = await groupedHarness(vi.fn(), 'literature')
  for (const client of [research, literature]) {
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      'check_session_import'
    )
  }
  const result = await core.callTool({
    name: 'check_session_import',
    arguments: { sourcePath: join(process.cwd(), 'research.science'), version: '1.3.6' }
  })
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({ error: { code: 'invalid_request' } })
})

it('blocks Research calls before service work when Core is not registered', async () => {
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'research')
  const result = await client.callTool({ name: 'list_projects' })
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'mcp_dependency_unavailable',
      group: 'research',
      dependency: 'core',
      status: 'missing'
    }
  })
  expect(connect).not.toHaveBeenCalled()
})

it('keeps grouped capability discovery available while a dependency is missing', async () => {
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core')
  const result = await client.callTool({ name: 'list_capabilities' })
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toMatchObject({
    result: {
      groups: {
        discovery: expect.arrayContaining([expect.objectContaining({ name: 'list_capabilities' })])
      },
      mcp: { groups: { core: { status: 'missing' } } }
    }
  })
  expect(connect).not.toHaveBeenCalled()
})

it('reports the exact tools/list names to the host observation seam', async () => {
  const onToolsListed = vi.fn()
  const server = createResearchMcpServer({
    configRoot: '/test-profile',
    version: '1.0.3',
    connect: vi.fn(),
    group: 'core',
    onToolsListed
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })

  const listed = await client.listTools()

  expect(onToolsListed).toHaveBeenCalledWith({ names: listed.tools.map(({ name }) => name) })
})

it('does not require a service observation for local capability discovery', async () => {
  const onReadOnlyCallSucceeded = vi.fn()
  const observeService = vi.fn()
  const server = createResearchMcpServer({
    configRoot: '/test-profile',
    version: '1.0.3',
    connect: vi.fn(),
    group: 'core',
    onReadOnlyCallSucceeded,
    observeService
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })

  const result = await client.callTool({ name: 'list_capabilities' })

  expect(result.isError).not.toBe(true)
  expect(observeService).not.toHaveBeenCalled()
})

it('does not record evidence when the backend changes during a read-only call', async () => {
  const onReadOnlyCallSucceeded = vi.fn()
  const first = {
    profile: '/test-profile',
    verifiedInstance: { pid: 4410, port: 44100, generation: 'backend-a' }
  }
  const second = {
    profile: '/test-profile',
    verifiedInstance: { pid: 4411, port: 44101, generation: 'backend-b' }
  }
  const observeService = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const server = createResearchMcpServer({
    configRoot: '/test-profile',
    version: '1.0.3',
    connect: vi.fn(async () => ({
      configRoot: '/test-profile',
      serviceInstance: first.verifiedInstance,
      serviceStatus: vi.fn()
    })),
    group: 'core',
    onReadOnlyCallSucceeded,
    observeService
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })

  const result = await client.callTool({ name: 'get_service_status' })

  expect(result.isError).not.toBe(true)
  expect(onReadOnlyCallSucceeded).not.toHaveBeenCalled()
})

it('returns a successful read-only result even when the service cannot be observed', async () => {
  const onReadOnlyCallSucceeded = vi.fn()
  const observeService = vi.fn().mockRejectedValue(new Error('Service observation unavailable'))
  const listProjects = vi.fn().mockResolvedValue([{ id: 'project-1' }])
  const server = createResearchMcpServer({
    configRoot: '/test-profile',
    version: '1.0.3',
    connect: vi.fn(async () => ({ configRoot: '/test-profile', listProjects })),
    onReadOnlyCallSucceeded,
    observeService
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })

  const result = await client.callTool({ name: 'list_projects' })

  expect(listProjects).toHaveBeenCalledOnce()
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toEqual({ result: [{ id: 'project-1' }] })
  expect(onReadOnlyCallSucceeded).not.toHaveBeenCalled()
})

it('does not record an unavailable service probe even when the instance is observed', async () => {
  const onReadOnlyCallSucceeded = vi.fn()
  const observeService = vi.fn(async () => ({
    verifiedInstance: { pid: 4410, port: 44100, generation: 'backend-a' }
  }))
  const server = createResearchMcpServer({
    configRoot: '/test-profile',
    version: '1.0.3',
    connect: vi.fn(),
    group: 'core',
    onReadOnlyCallSucceeded,
    observeService
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })

  const result = await client.callTool({
    name: 'list_capabilities',
    arguments: { checkService: true }
  })

  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toMatchObject({
    result: { service: { status: 'unavailable' } }
  })
  expect(onReadOnlyCallSucceeded).not.toHaveBeenCalled()
})

it('keeps grouped capability details available when the group needs reconnecting', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-mcp-discovery-reconnect-'))
  const entry = await registerMcpGroup({
    configRoot: profile,
    group: 'core',
    version: 'old-version',
    capabilityNames: ['core'],
    processId: 'stale-core',
    now: () => new Date().toISOString()
  })
  await entry?.setState('connected')
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core', { configRoot: profile })
  const result = await client.callTool({
    name: 'describe_capability',
    arguments: { name: 'doctor' }
  })
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toMatchObject({
    result: { name: 'doctor', mcpGroup: 'core', inputSchema: expect.any(Object) }
  })
  expect(connect).not.toHaveBeenCalled()
  await entry?.close()
  await rm(profile, { recursive: true, force: true })
})

it.each([
  ['version drift', 'old-version', ['list_capabilities'], 'version_mismatch'],
  ['capability drift', '1.0.3', ['old-capability'], 'unconfirmed']
] as const)('reports %s in grouped discovery', async (_label, version, capabilityNames, status) => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-mcp-discovery-drift-'))
  const entry = await registerMcpGroup({
    configRoot: profile,
    group: 'core',
    version,
    capabilityNames,
    processId: `stale-${status}`,
    now: () => new Date().toISOString()
  })
  await entry?.setState('connected')
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core', { configRoot: profile })
  const result = await client.callTool({ name: 'list_capabilities' })
  expect(result.isError).not.toBe(true)
  expect(result.structuredContent).toMatchObject({
    result: { mcp: { groups: { core: { status } } } }
  })
  await entry?.close()
  await rm(profile, { recursive: true, force: true })
})

it.each([
  ['profile mismatch', 'profile_mismatch'],
  ['version mismatch', 'version_mismatch'],
  ['expired heartbeat', 'unconfirmed']
] as const)('blocks Core calls for %s before service work', async (_label, status) => {
  const profile = await mkdtemp(join(tmpdir(), 'osci-mcp-boundary-'))
  const entry = await registerMcpGroup({
    configRoot: profile,
    group: 'core',
    version: status === 'version_mismatch' ? 'old-version' : '1.0.3',
    capabilityNames: ['core'],
    processId: `stale-${status}`,
    now:
      status === 'unconfirmed' ? () => '2026-11-23T00:00:00.000Z' : () => new Date().toISOString()
  })
  await entry?.setState('connected')
  if (status === 'profile_mismatch') {
    const [name] = await readdir(join(profile, 'runtime', 'mcp-groups'))
    const path = join(profile, 'runtime', 'mcp-groups', name)
    const value = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...value, profile: '/stale/profile' }))
  }
  const connect = vi.fn()
  const { client } = await groupedHarness(connect, 'core', { configRoot: profile })
  const result = await client.callTool({ name: 'doctor' })
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'mcp_dependency_unavailable',
      group: 'core',
      status,
      owner: 'deployment',
      next: [
        {
          action: 'connect_mcp_group',
          group: 'core',
          args: ['mcp', '--group', 'core', '--profile', profile]
        }
      ]
    }
  })
  expect(connect).not.toHaveBeenCalled()
  await entry?.close()
  await rm(profile, { recursive: true, force: true })
})

const cases = [
  ['list_runtimes', {}, '/api/v1/runtimes', 'GET', undefined],
  ['list_projects', {}, '/api/v1/projects', 'GET', undefined],
  [
    'create_project',
    { name: 'Research', agentContext: 'Use controls' },
    '/api/v1/projects',
    'POST',
    { name: 'Research', agentContext: 'Use controls' }
  ],
  [
    'update_project',
    { projectId: 'p/1', expectedUpdatedAt: 4, agentContext: null },
    '/api/v1/projects/p%2F1',
    'PATCH',
    { expectedUpdatedAt: 4, agentContext: '' }
  ],
  ['list_sessions', { projectId: 'p/1' }, '/api/v1/sessions?project=p%2F1', 'GET', undefined],
  ['get_session', { sessionId: 's/1' }, '/api/v1/sessions/s%2F1', 'GET', undefined],
  [
    'get_session_configuration',
    { sessionId: 's/1' },
    '/api/v1/sessions/s%2F1/config',
    'GET',
    undefined
  ],
  [
    'update_session_configuration',
    { sessionId: 's/1', expectedRevision: 4, memoryEnabled: false },
    '/api/v1/sessions/s%2F1/config',
    'PATCH',
    { expectedRevision: 4, memoryEnabled: false }
  ],
  [
    'switch_session_branch',
    {
      projectId: 'p/1',
      sessionId: 's/1',
      frameId: 'root-frame',
      branchId: 'branch-b',
      previousBranchId: 'branch-a',
      expectedRevision: 4
    },
    '/api/v1/sessions/s%2F1/branch',
    'PATCH',
    {
      projectId: 'p/1',
      frameId: 'root-frame',
      branchId: 'branch-b',
      previousBranchId: 'branch-a',
      expectedRevision: 4
    }
  ],
  ['get_run', { runId: 'r/1' }, '/api/v1/runs/r%2F1', 'GET', undefined],
  ['cancel_run', { runId: 'r/1' }, '/api/v1/runs/r%2F1/cancel', 'POST', undefined],
  ['get_plan', { sessionId: 's/1' }, '/api/v1/sessions/s%2F1/plan', 'GET', undefined],
  [
    'respond_plan',
    {
      sessionId: 's/1',
      decision: 'approved',
      artifactVersionId: 'v1',
      expectedRevision: 3,
      expectedBranchId: 'b1',
      source: 'user_relay'
    },
    '/api/v1/sessions/s%2F1/plan/respond',
    'POST',
    {
      decision: 'approved',
      artifactVersionId: 'v1',
      expectedRevision: 3,
      expectedBranchId: 'b1',
      source: 'user_relay'
    }
  ],
  [
    'respond_plan',
    {
      sessionId: 's/1',
      feedback: 'Add controls',
      artifactVersionId: 'v1',
      expectedRevision: 3,
      expectedBranchId: 'b1',
      source: 'user_relay'
    },
    '/api/v1/sessions/s%2F1/plan/respond',
    'POST',
    {
      feedback: 'Add controls',
      artifactVersionId: 'v1',
      expectedRevision: 3,
      expectedBranchId: 'b1',
      source: 'user_relay'
    }
  ],
  ['list_artifacts', { sessionId: 's/1' }, '/api/v1/sessions/s%2F1/artifacts', 'GET', undefined]
] as const

const rpcCases = [
  [
    'search_literature',
    { query: 'atlas', projectId: 'p1' },
    'literature:search',
    [{ scope: 'library', query: 'atlas', projectId: 'p1', limit: 20 }]
  ],
  ['get_literature_item', { itemId: 'i1' }, 'literature:get', ['i1']],
  ['list_citation_styles', {}, 'literature:citation-styles', [{ kind: 'list' }]],
  [
    'format_references',
    { itemIds: ['i1'], styleId: 'apa' },
    'literature:format-references',
    [{ itemIds: ['i1'], styleId: 'apa', locale: 'en-US' }]
  ],
  [
    'preview_literature_import',
    { content: '@article{a}' },
    'literature:import-records',
    [{ mode: 'preview', content: '@article{a}' }]
  ],
  [
    'search_literature_source',
    { source: 'pubmed', query: 'sleep AND running', offset: 9998, limit: 1 },
    'literature:search-source',
    [{ source: 'pubmed', query: 'sleep AND running', offset: 9998, limit: 1 }]
  ],
  ['get_reference_metadata', { identifier: 'pmid:123' }, 'literature:lookup-metadata', ['pmid:123']]
] as const

const writeRpcCases = [
  [
    'import_literature',
    { mode: 'commit', content: '@article{a}', onTrashedMatch: 'reject' },
    'literature:import-records',
    [{ mode: 'commit', content: '@article{a}', duplicatePolicy: 'reuse', onTrashedMatch: 'reject' }]
  ],
  [
    'import_literature',
    { mode: 'preview', content: '@article{a}' },
    'literature:import-records',
    [{ mode: 'preview', content: '@article{a}' }]
  ],
  [
    'update_project_literature',
    { projectId: 'p1', itemIds: ['i1', 'i1'], included: false },
    'literature:transact',
    [
      {
        kind: 'set-project-items',
        projectId: 'p1',
        itemIds: ['i1'],
        included: false,
        source: 'library'
      }
    ]
  ],
  [
    'create_literature_collection',
    { name: 'Methods' },
    'literature:transact',
    [{ kind: 'create-collection', name: 'Methods' }]
  ],
  [
    'update_collection_items',
    { collectionId: 'c1', itemIds: ['i1'], included: true },
    'literature:transact',
    [{ kind: 'set-collection-item', collectionId: 'c1', itemId: 'i1', included: true }]
  ],
  [
    'set_reading_status',
    { itemIds: ['i1'], readingStatus: 'read' },
    'literature:transact',
    [{ kind: 'set-reading-status', itemIds: ['i1'], readingStatus: 'read' }]
  ],
  [
    'set_literature_lifecycle',
    { itemIds: ['i1'], state: 'deleted' },
    'literature:transact',
    [{ kind: 'set-item-lifecycle', itemIds: ['i1'], state: 'deleted' }]
  ]
] as const

const rpcFetch = (
  respond: (channel: string, args: unknown[]) => unknown = () => ({})
): ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>> =>
  vi.fn(async (url: string, init: RequestInit) => {
    const channel = decodeURIComponent(url.split('/rpc/')[1])
    const result = respond(channel, JSON.parse(init.body as string).args)
    return result instanceof Response ? result : Response.json({ ok: true, result })
  })

describe('research MCP tools', () => {
  it('discovers descriptive snake_case tools without contacting the service', async () => {
    const connect = vi.fn()
    const { client } = await harness(connect)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        ...[...cases, ...rpcCases, ...writeRpcCases].map(([name]) => name),
        'create_literature_item',
        'doctor',
        'list_capabilities',
        'describe_capability',
        'get_agent_guide'
      ])
    )
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z]+(?:_[a-z]+)*$/)
      expect(tool.description!.length).toBeGreaterThan(30)
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.outputSchema).toMatchObject({ type: 'object' })
      expect(tool.outputSchema).not.toHaveProperty('$schema')
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean')
    }
    expect(tools.find((tool) => tool.name === 'retry_package_cleanup')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true
    })
    expect(connect).not.toHaveBeenCalled()
  })

  it.each(cases)('%s preserves the SDK HTTP contract', async (name, args, path, method, body) => {
    const artifactList = name === 'list_artifacts'
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) =>
      url.endsWith('/api/bootstrap')
        ? Response.json({ taskCapabilities: ['task-interactions'] })
        : Response.json({ data: artifactList ? [{ id: 'version-1' }] : { example: 'result' } })
    )
    const sdk = new OpenScienceClient({
      baseUrl: 'http://127.0.0.1:44100',
      token: 'private-token',
      fetch
    })
    const connect = vi.fn(async () => sdk)
    const { client } = await harness(connect)
    const response = await client.callTool({ name, arguments: args })
    expect(response.isError).not.toBe(true)
    expect(response.structuredContent).toEqual({
      result: artifactList ? [{ downloadId: 'version-1' }] : { example: 'result' }
    })
    expect(response.content).toEqual([
      { type: 'text', text: JSON.stringify(response.structuredContent) }
    ])
    const sentBody = fetch.mock.calls.find(([url]) => url.endsWith(path))?.[1]?.body
    expect(sentBody === undefined ? undefined : JSON.parse(sentBody as string)).toEqual(body)
    expect(connect).toHaveBeenCalledWith({
      configRoot: '/test-profile',
      signal: expect.any(AbortSignal)
    })
    expect(fetch).toHaveBeenCalledWith(
      `http://127.0.0.1:44100${path}`,
      expect.objectContaining({
        method,
        body: body === undefined ? undefined : expect.any(String),
        headers: expect.objectContaining({ authorization: 'Bearer private-token' }),
        signal: expect.any(AbortSignal)
      })
    )
  })

  it.each(rpcCases)('%s is a read-only Web RPC call', async (name, args, channel, rpcArgs) => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      Response.json({ ok: true, result: { styles: [], id: 'i1' } })
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const { tools } = await client.listTools()
    expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true)
    const response = await client.callTool({ name, arguments: args })
    expect(response.isError).not.toBe(true)
    expect(fetch.mock.calls[0][0]).toBe(`http://127.0.0.1:44100/rpc/${encodeURIComponent(channel)}`)
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
      protocolVersion: 1,
      args: rpcArgs
    })
  })

  it.each(writeRpcCases)('%s writes through Web RPC', async (name, args, channel, rpcArgs) => {
    const fetch = rpcFetch()
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const { tools } = await client.listTools()
    const annotations = tools.find((tool) => tool.name === name)?.annotations
    expect(annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false })
    const response = await client.callTool({ name, arguments: args })
    expect(response.isError).not.toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toBe(`http://127.0.0.1:44100/rpc/${encodeURIComponent(channel)}`)
    expect(JSON.parse(fetch.mock.calls[0][1].body as string).args).toEqual(rpcArgs)
  })

  it('creates an item from resolved metadata', async () => {
    const item = { itemType: 'article-journal', title: 'Atlas' }
    const fetch = rpcFetch((channel) =>
      channel === 'literature:lookup-metadata' ? item : { kind: 'item', id: 'i1' }
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({
      name: 'create_literature_item',
      arguments: { identifier: '10.1000/atlas' }
    })
    expect(response.structuredContent).toEqual({ result: { kind: 'item', id: 'i1' } })
    expect(JSON.parse(fetch.mock.calls[1][1].body as string).args).toEqual([
      { kind: 'create-item', item }
    ])
  })

  it('reports a rejected Trash import without linking the Project', async () => {
    const fetch = rpcFetch(() =>
      Response.json(
        {
          ok: false,
          error: { code: 'command-failed', message: '[literature-import:trashed-match]' }
        },
        { status: 500 }
      )
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({
      name: 'import_literature',
      arguments: {
        mode: 'commit',
        content: '@article{a}',
        projectId: 'p1',
        onTrashedMatch: 'reject'
      }
    })
    expect(response.isError).toBe(true)
    expect(response.structuredContent).toMatchObject({
      error: {
        code: 'literature_import_trashed_match',
        next: [{ action: 'preview_literature_import' }]
      }
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('links committed imports to a project and reports committed IDs when linking fails', async () => {
    const fetch = rpcFetch((channel) =>
      channel === 'literature:import-records'
        ? { entries: [], imported: { itemIds: ['i1', 'i2'], createdCount: 2, reusedCount: 0 } }
        : Response.json(
            { ok: false, error: { code: 'command-failed', message: 'x' } },
            { status: 500 }
          )
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({
      name: 'import_literature',
      arguments: { mode: 'commit', content: '@article{a}', projectId: 'p1' }
    })
    expect(response.isError).toBe(true)
    expect(JSON.parse((response.content as Array<{ text: string }>)[0].text).error).toMatchObject({
      code: 'literature_project_link_failed',
      itemIds: ['i1', 'i2']
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('identifies a missing item after a redacted formatter failure', async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(async (url) =>
      url.endsWith(encodeURIComponent('literature:format-references'))
        ? Response.json(
            { ok: false, error: { code: 'command-failed', message: 'Internal' } },
            { status: 500 }
          )
        : Response.json({ ok: true })
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 't', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({
      name: 'format_references',
      arguments: { itemIds: ['gone', 'gone'], styleId: 'apa' }
    })
    expect(response.isError).toBe(true)
    expect(JSON.stringify(response)).toContain('literature_item_not_found')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reports older services without Literature commands as unsupported', async () => {
    const sdk = new OpenScienceClient({
      baseUrl: 'http://127.0.0.1:44100',
      token: 't',
      fetch: async () =>
        Response.json(
          { ok: false, error: { code: 'method_not_found', message: 'SECRET' } },
          { status: 404 }
        )
    })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({ name: 'list_citation_styles', arguments: {} })
    expect(response.isError).toBe(true)
    expect(JSON.stringify(response)).toContain('unsupported_capability')
    expect(JSON.stringify(response)).not.toContain('SECRET')
  })

  it.each([
    ['get_session', {}],
    ['get_session', { sessionId: 's1', arbitrary: true }],
    ['update_session_configuration', { sessionId: 's1', expectedRevision: -1 }],
    ['respond_plan', { sessionId: 's1', decision: 'approved' }],
    [
      'respond_plan',
      {
        sessionId: 's1',
        decision: 'rejected',
        artifactVersionId: 'v1',
        expectedRevision: 2,
        expectedBranchId: 'b1',
        source: 'user_relay',
        feedback: 'ambiguous'
      }
    ],
    ['start_run', { projectId: 'p1', prompt: ' ' }],
    ['start_run', { projectId: 'p1', prompt: 'Go', permissionProfile: 'unknown' }],
    ['search_literature', { limit: 101 }],
    ['format_references', { itemIds: [], styleId: 'apa' }],
    ['preview_literature_import', { content: 'x', projectId: 'p1' }],
    ['preview_literature_import', {}],
    ['import_literature', { mode: 'commit' }],
    ['import_literature', { mode: 'preview', content: 'x', onTrashedMatch: 'reject' }],
    ['import_literature', { mode: 'commit', content: 'x', onTrashedMatch: 'restore' }],
    ['import_literature', { mode: 'preview', content: 'x', projectId: 'p1' }],
    ['set_literature_lifecycle', { itemIds: ['i1'], state: 'purged' }],
    ['execute', { command: 'stop' }]
  ])('rejects invalid %s requests before connecting', async (name, args) => {
    const connect = vi.fn()
    const { client } = await harness(connect)
    const response = await client.callTool({
      name: name as string,
      arguments: args as Record<string, unknown>
    })
    expect(response.isError).toBe(true)
    expect(connect).not.toHaveBeenCalled()
  })

  it('rediscovers after an unavailable service, without retrying a write', async () => {
    const createProject = vi
      .fn()
      .mockRejectedValueOnce(new Error('token=SECRET'))
      .mockResolvedValueOnce({ id: 'p1' })
    const connect = vi
      .fn()
      .mockRejectedValueOnce(
        new OpenScienceApiError('private details', { code: 'daemon_unavailable' })
      )
      .mockResolvedValue({ createProject })
    const { client } = await harness(connect)
    const call = (): ReturnType<Client['callTool']> =>
      client.callTool({ name: 'create_project', arguments: { name: 'Research' } })
    expect((await call()).structuredContent).toMatchObject({
      error: {
        code: 'daemon_unavailable',
        next: [
          {
            executable: process.execPath,
            argv: expect.arrayContaining(['start', '--no-open', '--profile', '/test-profile'])
          }
        ]
      }
    })
    const failedWrite = await call()
    expect(failedWrite.isError).toBe(true)
    expect(failedWrite.structuredContent).toMatchObject({
      error: { completionStatus: 'unconfirmed', retryable: false }
    })
    expect(JSON.stringify(failedWrite)).not.toContain('SECRET')
    expect(createProject).toHaveBeenCalledTimes(1)
    expect((await call()).structuredContent).toEqual({ result: { id: 'p1' } })
  })

  it.each([401, 403, 409])(
    'reports HTTP %s without exposing service error bodies',
    async (status) => {
      const sdk = new OpenScienceClient({
        baseUrl: 'http://127.0.0.1:44100',
        token: 'private-token',
        fetch: async () =>
          Response.json({ error: { message: 'SECRET', code: 'SECRET' } }, { status })
      })
      const { client } = await harness(vi.fn(async () => sdk))
      const response = await client.callTool({ name: 'list_projects', arguments: {} })
      expect(response.isError).toBe(true)
      expect(JSON.stringify(response)).not.toContain('SECRET')
      expect(JSON.stringify(response)).toContain(status === 409 ? 'revision' : 'Access denied')
    }
  )

  it('requires durable submission support before submitting any Run', async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(async () =>
      Response.json({ taskCapabilities: [] })
    )
    const sdk = new OpenScienceClient({ baseUrl: 'http://127.0.0.1:44100', token: 'token', fetch })
    const { client } = await harness(vi.fn(async () => sdk))
    const response = await client.callTool({
      name: 'start_run',
      arguments: { requestId: 'original-study', projectId: 'p1', prompt: 'Go' }
    })
    expect(response.isError).toBe(true)
    expect(response.structuredContent).toMatchObject({
      error: {
        code: 'unsupported_capability',
        retryable: false,
        next: [{ action: 'update_service' }]
      }
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toContain('/api/bootstrap')
  })

  it('forwards per-Run tracing through the shared durable submission adapter', async () => {
    const submitRun = vi.fn(async (requestId: string, request: Record<string, unknown>) => ({
      requestId,
      status: 'accepted',
      runId: 'run-traced',
      createdAt: 1,
      request
    }))
    const { client } = await harness(vi.fn(async () => ({ submitRun })))
    const response = await client.callTool({
      name: 'start_run',
      arguments: {
        requestId: 'traced-study',
        projectId: 'p1',
        prompt: 'Trace this run.',
        otelTraces: true
      }
    })
    expect(response.isError).not.toBe(true)
    expect(submitRun).toHaveBeenCalledWith(
      'traced-study',
      { project: 'p1', prompt: 'Trace this run.', otelTraces: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(response.structuredContent).toMatchObject({
      result: { requestId: 'traced-study', status: 'accepted', runId: 'run-traced' }
    })
  })

  it('aborts pending calls on disconnect without cancelling persisted runs', async () => {
    let signal: AbortSignal | undefined
    const getRun = vi.fn(async (_id, options) => {
      signal = options.signal
      await new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      )
    })
    const cancelRun = vi.fn()
    const { client, server } = await harness(vi.fn(async () => ({ getRun, cancelRun })))
    const pending = client
      .callTool({ name: 'get_run', arguments: { runId: 'r1' } })
      .catch(() => undefined)
    await vi.waitFor(() => expect(getRun).toHaveBeenCalledOnce())
    await server.close()
    await pending
    expect(signal?.aborted).toBe(true)
    expect(cancelRun).not.toHaveBeenCalled()
  })
})
