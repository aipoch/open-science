import { configureTestElectronHost } from '../../../test/runtime-host'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexAuthStatus } from './codex-auth'

// Unit service tests do not start installed coding agents; the native probe has its own coverage.
vi.mock('../acp/agent-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../acp/agent-process')>()),
  isClaudeAgentAcpAvailable: () => true,
  resolveClaudeAgentAcpEntry: () => '/fixture/claude-acp'
}))

const subscriptionProbe = vi.hoisted(() => vi.fn())
const codeBuddyAuthProbe = vi.hoisted(() => vi.fn())
vi.mock('./codebuddy-auth', () => ({ runCodeBuddyAuth: codeBuddyAuthProbe }))

vi.mock('./provider-acp-validation', () => ({
  ProviderAcpValidator: class {
    validate = subscriptionProbe
    dispose = vi.fn(async () => undefined)
  }
}))

vi.mock('electron', () => ({
  net: { fetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`cipher:${plaintext}`, 'utf8'),
    decryptString: (buffer: Buffer) => buffer.toString('utf8').slice('cipher:'.length)
  },
  app: { getPath: () => '/home', getAppPath: () => '/home/no-such-app-root', isPackaged: false }
}))

import { configureCredentialStore } from './credential-store-mode'
const { SettingsService } = await import('./service')
const { SettingsRepository } = await import('./repository')
const { AgentRuntimeManager } = await import('./agent-runtime-manager')

describe('SettingsService provider facade', () => {
  it('keeps API provider discovery read-only and separates a verified save from activation', async () => {
    const key = 'synthetic-task-provider-key'
    const framework = 'opencode'
    const model = 'test-model'
    const setup = (request: unknown): ReturnType<typeof service.bootstrap> =>
      service.bootstrap(request, () => undefined)
    const options = { action: 'provider-options', framework }
    const draft = {
      action: 'provider-save',
      providerType: 'custom',
      framework,
      model,
      baseUrl: 'https://gateway.example/v1',
      protocol: 'chat-completions'
    }
    const response = (body: unknown, status = 200): Response => Response.json(body, { status })
    const probe = vi.fn(async (url: string, init?: RequestInit) => {
      const configuredKey = new Headers(init?.headers).get('authorization')
      return url === 'https://gateway.example/v1/chat/completions' &&
        configuredKey === `Bearer ${key}`
        ? response({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        : response({ error: { message: `Rejected ${configuredKey}` } }, 401)
    })
    vi.stubGlobal('fetch', probe)
    try {
      expect(await setup(options)).toMatchObject({
        ok: true,
        providerOptions: {
          framework,
          selectedFramework: null,
          active: { providerId: null, model: null },
          providers: [],
          official: expect.arrayContaining([
            expect.objectContaining({
              vendorId: 'openai',
              models: expect.arrayContaining([
                expect.objectContaining({
                  id: 'gpt-5.4',
                  compatible: false,
                  credentialRequired: true
                })
              ])
            }),
            expect.objectContaining({
              vendorId: 'anthropic',
              models: expect.arrayContaining([
                expect.objectContaining({
                  id: 'claude-haiku-4-5-20251001',
                  compatible: true,
                  credentialRequired: true
                })
              ])
            })
          ])
        }
      })
      expect(probe).not.toHaveBeenCalled()
      expect(await setup({ ...draft, key })).toEqual({ ok: false, code: 'configuration_conflict' })
      await repository.setAgentFramework(framework)
      expect(await setup(draft)).toEqual({ ok: false, code: 'provider_credential_missing' })
      expect(await setup({ ...draft, credentialRef: 'missing-ref' })).toEqual({
        ok: false,
        code: 'credential_invalid'
      })
      const failed = await setup({ ...draft, key: 'rejected-key' })
      expect(failed).toEqual({ ok: false, code: 'provider_validation_failed', category: 'auth' })
      expect(JSON.stringify(failed)).not.toContain('rejected-key')
      expect(await setup(options)).toMatchObject({ ok: true, providerOptions: { providers: [] } })

      const { createdCredential } = await service.createDeviceCredential({
        displayName: 'Synthetic gateway key',
        kind: 'api_key',
        secret: key
      })
      const saved = await setup({ ...draft, credentialRef: createdCredential.id })
      expect(saved).toMatchObject({
        ok: true,
        providerSetup: { model, framework, saved: true, active: false, validation: 'passed' }
      })
      if (!saved.ok || !saved.providerSetup) throw new Error('Missing saved provider identity')
      const { providerId } = saved.providerSetup
      const selection = {
        action: 'provider-activate',
        framework,
        providerId,
        model,
        expectedActiveProviderId: null,
        expectedActiveModel: null
      }
      const before = await setup(options)
      expect(before).toMatchObject({
        ok: true,
        providerOptions: {
          active: { providerId: null, model: null },
          providers: [
            { id: providerId, models: [expect.objectContaining({ id: model, compatible: true })] }
          ]
        }
      })
      expect(JSON.stringify(before)).not.toContain(key)
      expect(await setup({ ...selection, model: 'other-model' })).toEqual({
        ok: false,
        code: 'provider_validation_failed',
        category: 'model-not-found'
      })
      expect(await setup(selection)).toMatchObject({
        ok: true,
        providerSetup: {
          providerId,
          model,
          framework,
          saved: true,
          active: true,
          validation: 'passed'
        }
      })
      expect(await setup(selection)).toEqual({ ok: false, code: 'configuration_conflict' })
      expect(await setup(options)).toMatchObject({
        ok: true,
        providerOptions: { active: { providerId, model } }
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resolves official wire protocols and saves only to the original terminal target', async () => {
    const key = 'synthetic-terminal-key'
    const framework = 'open-science-agent'
    const providerId = '53a8ae2b-957e-452d-b127-2e0b867e5314'
    const setup = (request: unknown): ReturnType<typeof service.bootstrap> =>
      service.bootstrap(request, () => undefined)
    const terminal = { action: 'provider-credential-target', framework, providerId }
    await repository.setAgentFramework(framework)
    for (const { vendorId, model, protocol } of [
      { vendorId: 'anthropic', model: 'claude-haiku-4-5-20251001', protocol: 'messages' },
      { vendorId: 'openai', model: 'gpt-5.4', protocol: 'responses' }
    ]) {
      expect(await setup({ ...terminal, providerType: 'official', vendorId, model })).toMatchObject(
        {
          ok: true,
          providerCredentialTarget: {
            protocol,
            endpoint: expect.stringMatching(new RegExp(`/${protocol}$`))
          }
        }
      )
    }

    const draft = {
      ...terminal,
      providerType: 'custom',
      model: 'local-test-model',
      baseUrl: 'http://127.0.0.1:43210',
      protocol: 'chat-completions'
    }
    const probe = vi.fn(async (_url: string, init?: RequestInit) =>
      new Headers(init?.headers).get('authorization') === `Bearer ${key}`
        ? Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        : Response.json({ error: { message: 'Rejected key' } }, { status: 401 })
    )
    vi.stubGlobal('fetch', probe)
    try {
      expect(await setup(draft)).toEqual({
        ok: true,
        providerCredentialTarget: {
          protocol: 'chat-completions',
          endpoint: 'http://127.0.0.1:43210/v1/chat/completions'
        }
      })
      const save = {
        ...draft,
        action: 'provider-save',
        key,
        expectedProtocol: 'chat-completions',
        expectedEndpoint: 'http://127.0.0.1:43210/v1/chat/completions'
      }
      expect(await setup({ ...save, expectedProtocol: 'responses' })).toEqual({
        ok: false,
        code: 'configuration_conflict'
      })
      expect(
        await setup({ ...save, expectedEndpoint: 'http://127.0.0.1:9999/v1/chat/completions' })
      ).toEqual({
        ok: false,
        code: 'configuration_conflict'
      })
      expect(probe).not.toHaveBeenCalled()
      expect(await setup({ ...save, key: 'wrong-key' })).toMatchObject({
        ok: false,
        category: 'auth'
      })
      expect(await setup({ action: 'provider-options' })).toMatchObject({
        providerOptions: { providers: [] }
      })
      expect(await setup(save)).toMatchObject({
        ok: true,
        providerSetup: {
          providerId,
          model: draft.model,
          saved: true,
          validation: 'passed',
          active: false
        }
      })
      expect(await setup(draft)).toEqual({ ok: false, code: 'configuration_conflict' })
      expect(await setup({ ...save, key: 'another-key' })).toEqual({
        ok: false,
        code: 'configuration_conflict'
      })
      const options = await setup({ action: 'provider-options' })
      expect(options).toMatchObject({
        providerOptions: {
          active: { providerId: null, model: null },
          providers: [
            { id: providerId, lastValidated: { model: draft.model, protocol: draft.protocol } }
          ]
        }
      })
      expect(JSON.stringify(options)).not.toContain(key)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps the newer active provider when an activation probe overlaps another selection', async () => {
    const framework = 'opencode'
    const model = 'gateway-model'
    await repository.setAgentFramework(framework)
    for (const id of ['requested', 'selected-later']) {
      await service.upsertProvider({
        id,
        type: 'custom',
        model,
        baseUrl: 'http://127.0.0.1:43110/v1',
        apiEndpoints: ['chat-completions']
      })
    }
    const waiting = Promise.withResolvers<Response>()
    const probe = vi.fn(() => waiting.promise)
    vi.stubGlobal('fetch', probe)
    try {
      const activation = service.bootstrap(
        {
          action: 'provider-activate',
          framework,
          model,
          providerId: 'requested',
          expectedActiveProviderId: null,
          expectedActiveModel: null
        },
        () => undefined
      )
      await expect.poll(() => probe.mock.calls.length).toBe(1)
      await service.setActiveProvider('selected-later', model)
      waiting.resolve(
        Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
      )
      expect(await activation).toEqual({ ok: false, code: 'configuration_conflict' })
      expect((await service.getSettingsView()).activeProviderId).toBe('selected-later')
    } finally {
      waiting.resolve(new Response(null, { status: 502 }))
      vi.unstubAllGlobals()
    }
  })

  it('returns updated health without claiming a configuration commit when unchanged saved credentials fail', async () => {
    await repository.setAgentFramework('opencode')
    await service.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    const before = (await service.getSettingsView()).providers[0]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Forbidden', { status: 403 }))
    )
    try {
      const result = await service.saveValidatedProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Unsaved rename',
        requireExisting: true
      })
      expect(result.providerId).toBeUndefined()
      expect(result.validation).toMatchObject({
        ok: false,
        category: 'auth',
        status: 403,
        applied: true
      })
      expect(result.snapshot?.providers[0]).toMatchObject({
        id: before.id,
        name: before.name,
        configRevision: before.configRevision,
        lastValidationFailure: { category: 'auth', status: 403 }
      })
      expect(JSON.stringify(result)).not.toContain('existing-secret')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retains a working default after a rejected onboarding key and completing setup', async () => {
    await repository.setAgentFramework('opencode')
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        )
    )
    vi.stubGlobal('fetch', fetch)
    try {
      const { initDataRoot } = await import('../storage-root')
      initDataRoot(join(dir, 'Open-Science'))
      const original = await service.saveValidatedProvider({
        type: 'custom',
        name: 'Working',
        baseUrl: 'https://working.example/v1',
        model: 'working-model',
        key: 'test-working',
        apiEndpoints: ['chat-completions']
      })
      expect(original.validation.ok).toBe(true)
      await repository.setActiveProvider(original.providerId!, 'working-model')
      const before = await repository.getSettings()
      fetch.mockImplementation(async () => new Response('Unauthorized', { status: 401 }))
      const rejected = await service.saveValidatedProvider({
        type: 'official',
        vendorId: 'deepseek',
        model: 'deepseek-chat',
        key: 'test-rejected'
      })
      expect(rejected.validation).toMatchObject({ ok: false })
      expect(rejected.providerId).toBeUndefined()
      await service.markOnboardingComplete()
      const after = await repository.getSettings()
      expect(after.providers).toEqual(before.providers)
      expect(after.activeProviderId).toBe(original.providerId)
      expect(await service.resolveActiveModelChangeTarget()).toMatchObject({
        providerId: original.providerId,
        model: 'working-model'
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns the committed provider identity when snapshot refresh fails', async () => {
    await repository.setAgentFramework('opencode')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
          )
      )
    )
    vi.spyOn(service, 'getSettingsView').mockRejectedValueOnce(new Error('Snapshot unavailable'))
    try {
      const result = await service.saveValidatedProvider({
        type: 'custom',
        name: 'Gateway',
        baseUrl: 'https://gateway.example/v1',
        model: 'test-model',
        key: 'synthetic-key',
        apiEndpoints: ['chat-completions']
      })
      expect(result).toMatchObject({ validation: { ok: true }, providerId: expect.any(String) })
      expect(result.snapshot).toBeUndefined()
      const restored = new SettingsService({
        repository: new SettingsRepository(dir),
        configRoot: dir
      })
      expect((await restored.getSettingsView()).providers).toEqual([
        expect.objectContaining({ id: result.providerId, name: 'Gateway' })
      ])
      expect(JSON.stringify(result)).not.toContain('synthetic-key')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { framework: 'claude-code', endpoint: 'messages', route: 'claude-anthropic' },
    { framework: 'opencode', endpoint: 'chat-completions', route: 'opencode-openai' },
    { framework: 'codex', endpoint: 'responses', route: 'codex-responses-compatibility' },
    { framework: 'codex', endpoint: 'chat-completions', route: 'codex-bridge' },
    { framework: 'codebuddy', endpoint: 'chat-completions', route: 'codebuddy-openai' }
  ] as const)(
    'resolves the saved custom model through $route after an edit',
    async ({ framework, endpoint, route }) => {
      await repository.setAgentFramework(framework)
      const draft = {
        id: 'custom-edit',
        type: 'custom' as const,
        name: 'Custom',
        baseUrl: 'https://gateway.example/v1',
        model: 'old-model',
        apiEndpoints: [endpoint],
        key: 'synthetic-key'
      }
      await service.upsertProvider(draft)
      await repository.setActiveProvider(draft.id, draft.model)
      const snapshot = await service.upsertProvider({
        ...draft,
        model: 'new-model',
        key: undefined,
        requireExisting: true,
        expectedConfigRevision: 1
      })
      expect(snapshot.activeModel).toBe('new-model')
      const restored = new SettingsService({
        repository: new SettingsRepository(dir),
        configRoot: dir
      })
      expect(await restored.resolveActiveModelChangeTarget()).toMatchObject({
        frameworkId: framework,
        providerId: draft.id,
        route,
        model: 'new-model'
      })
    }
  )

  let dir: string
  let repository: InstanceType<typeof SettingsRepository>
  let service: InstanceType<typeof SettingsService>

  beforeEach(async () => {
    subscriptionProbe
      .mockReset()
      .mockResolvedValue({ ok: false, category: 'unknown', message: 'test runtime unavailable' })
    dir = await mkdtemp(join(tmpdir(), 'osci-service-providers-facade-'))
    repository = new SettingsRepository(dir)
    service = new SettingsService({ repository, configRoot: dir })
    return async () => {
      await service.dispose()
      vi.restoreAllMocks()
      await rm(dir, { recursive: true, force: true })
    }
  })

  const prepareCodexSubscription = async (): Promise<{ userCodexDir: string; auth: string }> => {
    const userCodexDir = join(dir, 'external-codex')
    await mkdir(userCodexDir)
    const auth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: 'e30.eyJzdWIiOiJmaXh0dXJlIn0.signature',
        access_token: 'synthetic-access',
        refresh_token: 'synthetic-refresh'
      },
      last_refresh: '2026-11-29T00:00:00Z'
    })
    await writeFile(join(userCodexDir, 'auth.json'), auth)
    await repository.setAgentFramework('codex')
    await repository.setCodexInfo({
      resolvedPath: '/fixture/codex-acp',
      nativePath: '/fixture/codex'
    })
    const ready = async (): Promise<CodexAuthStatus> => ({
      mode: 'isolated' as const,
      supported: true,
      authenticated: true
    })
    service = new SettingsService({
      repository,
      configRoot: dir,
      userCodexDir,
      codexAuth: {
        getStatus: ready,
        loginIsolated: ready,
        logoutIsolated: ready,
        cancelLogin: async () => {}
      }
    })
    subscriptionProbe.mockResolvedValue({
      ok: true,
      category: 'ok',
      testedTarget: { model: 'gpt-5.4', frameworkId: 'codex', route: 'codex-responses' }
    })
    return { userCodexDir, auth }
  }

  it('imports and verifies a first Codex subscription without activating it', async () => {
    const { userCodexDir, auth } = await prepareCodexSubscription()
    const result = await service.bootstrap(
      { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' },
      () => {}
    )
    expect(result).toEqual({
      ok: true,
      providerSetup: {
        providerId: 'builtin-codex-subscription',
        framework: 'codex',
        model: 'gpt-5.4',
        saved: true,
        validation: 'passed',
        active: false
      }
    })
    expect(subscriptionProbe).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-5.4', type: 'codex-isolated' }),
      expect.objectContaining({ agentFrameworkId: 'codex' }),
      expect.any(String)
    )
    expect(await repository.getSettings()).toMatchObject({
      providers: [
        expect.objectContaining({
          id: 'builtin-codex-subscription',
          codexAuthMode: 'imported',
          lastValidatedTarget: expect.objectContaining({ model: 'gpt-5.4', endpoint: 'responses' })
        })
      ]
    })
    expect((await repository.getSettings()).activeProviderId).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('synthetic-')
    expect(await readFile(join(userCodexDir, 'auth.json'), 'utf8')).toBe(auth)
    await service.dispose()
  })

  it.each(['missing', 'api', 'gateway'] as const)(
    'rejects %s Codex authentication without publishing a subscription',
    async (kind) => {
      const { userCodexDir } = await prepareCodexSubscription()
      if (kind === 'missing') await rm(join(userCodexDir, 'auth.json'))
      if (kind === 'api')
        await writeFile(
          join(userCodexDir, 'auth.json'),
          JSON.stringify({ OPENAI_API_KEY: 'synthetic-api-secret' })
        )
      if (kind === 'gateway')
        await writeFile(
          join(userCodexDir, 'config.toml'),
          'model_provider = "gateway"\n[model_providers.gateway]\nname = "Gateway"\nbase_url = "https://gateway.example/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n'
        )
      const result = await service.bootstrap(
        { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' },
        () => {}
      )
      expect(result).toEqual({ ok: false, code: 'credential_invalid' })
      expect(subscriptionProbe).not.toHaveBeenCalled()
      expect((await repository.getSettings()).providers).toEqual([])
      await expect(readFile(join(dir, 'codex-subscription/auth.json'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      expect(JSON.stringify(result)).not.toContain('synthetic')
    }
  )

  it('keeps subscription validation and activation separate and rejects stale selection', async () => {
    await prepareCodexSubscription()
    const request = { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' }
    await repository.upsertProvider({
      id: 'existing',
      name: 'Existing',
      type: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      model: 'old-model',
      apiEndpoints: ['responses']
    })
    await repository.setActiveProvider('existing', 'old-model')
    expect(await service.bootstrap(request, () => {})).toMatchObject({
      ok: true,
      providerSetup: { active: false }
    })
    expect(await repository.getSettings()).toMatchObject({
      activeProviderId: 'existing',
      activeModel: 'old-model'
    })
    const activate = {
      action: 'provider-activate',
      framework: 'codex',
      providerId: 'builtin-codex-subscription',
      model: 'gpt-5.4',
      expectedActiveProviderId: 'existing',
      expectedActiveModel: 'old-model'
    }
    expect(await service.bootstrap({ ...activate, expectedActiveModel: null }, () => {})).toEqual({
      ok: false,
      code: 'configuration_conflict'
    })
    expect(await service.bootstrap(activate, () => {})).toMatchObject({
      ok: true,
      providerSetup: { active: true }
    })
    expect(await repository.getSettings()).toMatchObject({
      activeProviderId: 'builtin-codex-subscription',
      activeModel: 'gpt-5.4'
    })
    expect((await repository.getSettings()).providers).toHaveLength(2)
  })

  it('preserves an existing isolated Codex account and rejects unavailable runtime before import', async () => {
    await prepareCodexSubscription()
    await repository.setCodexInfo({})
    const request = { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' }
    expect(await service.bootstrap(request, () => {})).toEqual({
      ok: false,
      code: 'runtime_unavailable'
    })
    await repository.setCodexInfo({ resolvedPath: '/fixture/adapter' })
    await repository.upsertProvider({
      id: 'builtin-codex-subscription',
      name: 'Codex subscription',
      type: 'codex-isolated',
      codexAuthMode: 'isolated'
    })
    const before = await repository.getSettings()
    expect(await service.bootstrap(request, () => {})).toEqual({
      ok: false,
      code: 'configuration_conflict'
    })
    expect(await repository.getSettings()).toEqual(before)
    expect(subscriptionProbe).not.toHaveBeenCalled()
  })

  it('activates the exact model with the independently signed-in Codex account', async () => {
    const { userCodexDir, auth } = await prepareCodexSubscription()
    const storage = join(dir, 'codex-subscription')
    await mkdir(storage, { recursive: true })
    await writeFile(join(storage, 'auth.json'), auth)
    await writeFile(join(userCodexDir, 'auth.json'), '{"OPENAI_API_KEY":"synthetic-other"}')
    const providerId = 'builtin-codex-subscription'
    await repository.upsertProvider({
      id: providerId,
      name: 'Codex subscription',
      type: 'codex-isolated',
      codexAuthMode: 'isolated'
    })
    await repository.setActiveProvider(providerId)

    expect(
      await service.bootstrap(
        {
          action: 'provider-activate',
          framework: 'codex',
          providerId,
          model: 'gpt-5.4',
          expectedActiveProviderId: providerId,
          expectedActiveModel: null
        },
        () => {}
      )
    ).toMatchObject({
      ok: true,
      providerSetup: { providerId, model: 'gpt-5.4', active: true }
    })
    expect(await repository.getSettings()).toMatchObject({
      activeProviderId: providerId,
      activeModel: 'gpt-5.4',
      providers: [expect.objectContaining({ id: providerId, codexAuthMode: 'isolated' })]
    })
    expect(await readFile(join(storage, 'auth.json'), 'utf8')).toBe(auth)
  })

  it('does not publish after a failed model probe and redacts native errors', async () => {
    await prepareCodexSubscription()
    subscriptionProbe.mockResolvedValue({
      ok: false,
      category: 'model-not-found',
      message: 'synthetic-access was rejected'
    })
    const result = await service.bootstrap(
      { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' },
      () => {}
    )
    expect(result).toEqual({
      ok: false,
      code: 'provider_validation_failed',
      category: 'model-not-found'
    })
    expect((await repository.getSettings()).providers).toEqual([])
    expect(JSON.stringify(result)).not.toContain('synthetic-access')
    const stagedHome = subscriptionProbe.mock.calls.at(-1)?.[2]
    expect(stagedHome).toEqual(expect.any(String))
    await expect(readFile(join(stagedHome, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(dir, 'codex-subscription', 'auth.json'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })

  it('does not switch the active selection if it changes while subscription verification is running', async () => {
    await prepareCodexSubscription()
    const request = { action: 'provider-import-subscription', framework: 'codex', model: 'gpt-5.4' }
    await service.bootstrap(request, () => {})
    await repository.upsertProvider({
      id: 'other',
      name: 'Other',
      type: 'custom',
      model: 'other-model',
      baseUrl: 'http://localhost:9999/v1'
    })
    subscriptionProbe.mockImplementationOnce(async () => {
      await repository.setActiveProvider('other', 'other-model')
      return { ok: true, category: 'ok' }
    })
    const result = await service.bootstrap(
      {
        action: 'provider-activate',
        framework: 'codex',
        providerId: 'builtin-codex-subscription',
        model: 'gpt-5.4',
        expectedActiveProviderId: null,
        expectedActiveModel: null
      },
      () => {}
    )
    expect(result).toEqual({ ok: false, code: 'configuration_conflict' })
    expect(await repository.getSettings()).toMatchObject({
      activeProviderId: 'other',
      activeModel: 'other-model'
    })
  })

  it.each(['internal', 'external'] as const)(
    'imports CodeBuddy %s only after same-site login and exact-model inference',
    async (site) => {
      await repository.setAgentFramework('codebuddy')
      await repository.setCodeBuddyInfo('/fixture/codebuddy')
      const runtime = vi
        .spyOn(AgentRuntimeManager.prototype, 'resolveCodeBuddyExecutable')
        .mockResolvedValue('/fixture/codebuddy')
      codeBuddyAuthProbe.mockResolvedValue({
        authenticated: true,
        model: 'deepseek-v4.1-flash',
        models: ['deepseek-v4.1-flash']
      })
      subscriptionProbe.mockResolvedValue({ ok: true, category: 'ok' })
      const request = {
        action: 'provider-import-subscription',
        framework: 'codebuddy',
        model: 'deepseek-v4.1-flash',
        site
      }
      expect(await service.bootstrap({ ...request, site: undefined }, () => {})).toEqual({
        ok: false,
        code: 'invalid_request'
      })
      const result = await service.bootstrap(request, () => {})
      const providerId =
        site === 'internal' ? 'builtin-codebuddy-china' : 'builtin-codebuddy-international'
      expect(result).toMatchObject({
        ok: true,
        providerSetup: { providerId, model: request.model, active: false }
      })
      expect(runtime).toHaveBeenCalledWith('/fixture/codebuddy', site, expect.any(AbortSignal))
      expect(codeBuddyAuthProbe).toHaveBeenCalledWith(
        '/fixture/codebuddy',
        dir,
        site,
        'login',
        expect.any(AbortSignal),
        'shared'
      )
      expect(subscriptionProbe).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'codebuddy-subscription',
          model: request.model,
          codeBuddySite: site
        }),
        expect.anything()
      )
      expect((await repository.getSettings()).activeProviderId).toBeUndefined()
      codeBuddyAuthProbe.mockResolvedValue({ authenticated: false })
      const before = await repository.getSettings()
      expect(await service.bootstrap(request, () => {})).toEqual({
        ok: false,
        code: 'credential_invalid'
      })
      expect(await repository.getSettings()).toEqual(before)
      runtime.mockRestore()
    }
  )

  it('imports only a verified Claude subscription and preserves API/unknown sign-in failures', async () => {
    await repository.setAgentFramework('claude-code')
    await repository.setClaudeInfo({ resolvedPath: '/fixture/claude' })
    const getStatus = vi
      .fn()
      .mockResolvedValue({ supported: true, authenticated: true, subscription: false })
    const probe = vi
      .spyOn(AgentRuntimeManager.prototype, 'runClaudeSubscriptionProbe')
      .mockResolvedValue({ ok: true, category: 'ok' })
    service = new SettingsService({
      repository,
      configRoot: dir,
      claudeSharedAuth: { getStatus, loginShared: getStatus, cancelLogin: () => {} }
    })
    const request = {
      action: 'provider-import-subscription',
      framework: 'claude-code',
      model: 'claude-sonnet-4-6'
    }
    expect(await service.bootstrap(request, () => {})).toEqual({
      ok: false,
      code: 'credential_invalid',
      category: 'auth'
    })
    expect(probe).not.toHaveBeenCalled()
    getStatus.mockResolvedValue({ supported: true, authenticated: true, subscription: true })
    expect(await service.bootstrap(request, () => {})).toMatchObject({
      ok: true,
      providerSetup: { providerId: 'builtin-claude-shared', active: false, validation: 'passed' }
    })
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'claude-shared', model: request.model }),
      expect.anything()
    )
    expect((await repository.getSettings()).activeProviderId).toBeUndefined()
  })

  it('does not suggest installing Codex in a fresh built-in profile', async () => {
    const before = await repository.getSettings()
    expect(await service.bootstrap({ action: 'status' }, () => {})).toEqual({
      ok: true,
      selectedFramework: null,
      keylessKiloAvailable: true,
      next: {}
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it('builds read-only bootstrap recovery for the selected active model', async () => {
    await repository.setAgentFramework('codex')
    await repository.upsertProvider({
      id: 'cli-openai',
      name: 'OpenAI',
      type: 'official',
      vendorId: 'openai',
      model: 'gpt-5.4'
    })
    await repository.setActiveProvider('cli-openai', 'gpt-5.4-mini')
    const before = await repository.getSettings()
    expect(await service.bootstrap({ action: 'status' }, () => {})).toMatchObject({
      ok: true,
      next: {
        provider: [
          'provider',
          'add',
          '--type',
          'official',
          '--vendor',
          'openai',
          '--model',
          'gpt-5.4-mini',
          '--api-key-env',
          'OPENAI_API_KEY',
          '--json'
        ]
      }
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it('projects file storage capability and leaves legacy refs unchanged', async () => {
    configureCredentialStore(['--credential-store=file'], 'linux', true)
    try {
      const legacyRef = `plain:${Buffer.from('legacy-key').toString('base64')}`
      await repository.upsertProvider({
        id: 'legacy',
        type: 'custom',
        name: 'Legacy',
        keyRef: legacyRef
      })
      const snapshot = await service.getSettingsView()
      expect(snapshot.credentialStore).toBe('file')
      expect(service.isEncryptionAvailable()).toBe(true)
      expect((await repository.getSettings()).providers[0].keyRef).toBe(legacyRef)
    } finally {
      configureCredentialStore([], 'linux', true)
    }
  })

  it('keeps provider key migration on the existing whole-settings read path', async () => {
    const legacyRef = `plain:${Buffer.from('legacy-key', 'utf8').toString('base64')}`
    await repository.upsertProvider({
      id: 'legacy-provider',
      type: 'custom',
      name: 'Legacy',
      baseUrl: 'https://legacy.example/v1',
      model: 'legacy-model',
      apiEndpoints: ['chat-completions'],
      keyRef: legacyRef,
      keyMask: 'le•••••ey'
    })

    await service.getConnectors()
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toContain(legacyRef)

    const snapshot = await service.getSettingsView()
    const stored = await readFile(join(dir, 'settings.json'), 'utf8')
    expect(stored).not.toContain(legacyRef)
    expect(stored).toContain('enc:')
    expect(snapshot.providers[0]).toMatchObject({
      id: 'legacy-provider',
      maskedKey: '••••••••',
      hasKey: true,
      needsKey: false
    })
    expect(JSON.stringify(snapshot)).not.toContain('legacy-key')
  })

  it('preserves the shared id suffix sequence across providers and runtime installs', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(123)
    const facade = new SettingsService({
      repository,
      configRoot: dir,
      installManagedClaudeImpl: async ({ installId }) => ({
        result: { installId, ok: false, error: 'expected test failure' }
      }),
      probeRegistry: async () => 10
    })

    try {
      const first = await facade.upsertProvider({
        type: 'custom',
        name: 'First',
        baseUrl: 'https://first.example/v1',
        model: 'first-model',
        key: 'first-key',
        apiEndpoints: ['chat-completions']
      })
      expect(first.providers[0]?.id).toBe('p_123_1')

      const install = await facade.installClaude({ source: 'managed' }, () => undefined)
      expect(install.installId).toBe('install-123-2')

      const second = await facade.upsertProvider({
        type: 'custom',
        name: 'Second',
        baseUrl: 'https://second.example/v1',
        model: 'second-model',
        key: 'second-key',
        apiEndpoints: ['chat-completions']
      })
      expect(second.providers.find((provider) => provider.name === 'Second')?.id).toBe('p_123_3')
    } finally {
      now.mockRestore()
    }
  })
})

await configureTestElectronHost(await import('electron'))
