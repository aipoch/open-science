import type { CatalogSnapshot } from '@aipoch/providers'
import * as codeBuddyAuth from './codebuddy-auth'
import { codeBuddyAccounts } from '../../shared/codebuddy-subscription'
import { listAgentFrameworks } from '../agent-framework/registry'
import {
  TEAM_PROVIDER_ID,
  providerValidationRoute,
  providerValidationSucceeded
} from '../../shared/settings-runtime'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CodexAuthControllerPort, CodexAuthStatus } from './codex-auth'
import type { ClaudeIsolatedAuthControllerPort } from './claude-isolated-auth'
import type { ClaudeSharedAuthControllerPort, ClaudeSharedAuthStatus } from './claude-shared-auth'
import type { XaiOAuthControllerPort } from './xai-oauth'
import type { ValidateProviderResult } from '../../shared/settings'
import type { ResolvedProvider } from './provider-env'
import type { StoredProvider, StoredSettings } from './types'
import { getAgentFramework } from '../agent-framework'
import { codexSubscriptionStorageDir } from '../agent-framework/codex'
import { buildConfiguredModelCatalog } from '../../shared/configured-model-catalog'
import { buildTeamProviderRecord } from './team-provider'
import { DeviceCredentialStore } from './device-credentials'

vi.mock('electron', () => ({
  net: {
    fetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init)
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`cipher:${plaintext}`, 'utf8'),
    decryptString: (buffer: Buffer) => buffer.toString('utf8').slice('cipher:'.length)
  },
  app: { getPath: () => '/home', getAppPath: () => '/home/no-such-app-root', isPackaged: false }
}))

const { ProviderAccountsModule } = await import('./provider-accounts')
const { SettingsRepository } = await import('./repository')

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('ProviderAccountsModule', () => {
  it('tests and saves the same Foundry model when the selected deployment was removed', async () => {
    await repository.setAgentFramework('open-science-agent')
    const draft = {
      type: 'official',
      vendorId: 'microsoft-foundry',
      manualConnection: { location: 'research', protocol: 'chat-completions' },
      model: 'removed-deployment',
      manualModels: [{ id: 'new-deployment' }],
      key: 'fixture'
    } as const
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    )
    vi.stubGlobal('fetch', fetchMock)

    expect(await module.validateProvider({ draft })).toMatchObject({ ok: true })
    expect(await module.validateProvider({ edit: draft })).toMatchObject({ ok: true })
    expect(await module.saveValidatedProvider(draft)).toMatchObject({ validation: { ok: true } })
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual([
      'new-deployment',
      'new-deployment',
      'new-deployment'
    ])
    expect((await repository.getSettings()).providers[0].model).toBe('new-deployment')
  })

  it('updates the active model when a validated edit changes the configured model', async () => {
    const framework = getAgentFramework('open-science-agent')
    await repository.setAgentFramework(framework.id)
    const original = {
      id: 'vectrust',
      type: 'official',
      vendorId: 'vectrust',
      manualConnection: { location: 'api.openai-next.com', protocol: 'chat-completions' },
      model: 'gpt-6.2-sol',
      key: 'fixture'
    } as const
    await module.upsertProvider(original)
    await module.setActiveProvider(original.id, original.model)
    vi.stubGlobal('fetch', async () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    )

    const next = 'gpt-6.2-astra'
    expect(
      await module.saveValidatedProvider({
        ...original,
        model: next,
        key: undefined,
        requireExisting: true
      })
    ).toMatchObject({ validation: { ok: true }, providerId: original.id })
    const {
      providers: [stored],
      activeModel
    } = await repository.getSettings()
    expect(activeModel).toBe(next)
    expect(
      module.resolveRuntimeTarget(
        stored,
        { kind: 'configured', requestedModel: activeModel },
        framework
      ).effectiveModel
    ).toBe(next)
  })

  it('recovers the current Cloudflare model on load and still rejects a pinned model from the old mode', async () => {
    const old = '@cf/openai/gpt-oss-20b'
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 2,
        activeProviderId: 'gateway',
        activeModel: old,
        providers: [
          {
            id: 'gateway',
            type: 'official',
            vendorId: 'cloudflare-ai-gateway',
            name: 'Gateway',
            cloudflare: { accountId: 'a'.repeat(32), gatewayId: 'research', mode: 'anthropic' },
            model: old,
            manualModels: [{ id: old }]
          }
        ]
      })
    )

    const {
      providers: [stored],
      activeModel
    } = await repository.getSettings()
    const framework = getAgentFramework('claude-code')
    expect(activeModel).toBe('claude-sonnet-5-5')
    expect(
      module.resolveRuntimeTarget(
        stored,
        { kind: 'configured', requestedModel: activeModel },
        framework
      ).effectiveModel
    ).toBe(activeModel)
    expect(() =>
      module.resolveRuntimeTarget(stored, { kind: 'required', model: old }, framework)
    ).toThrow(/not available/)
  })

  it('reopens cloud model rows and uses the selected model’s own limits and reasoning', async () => {
    const request = {
      id: 'foundry',
      type: 'official',
      vendorId: 'microsoft-foundry',
      manualConnection: { location: 'research', protocol: 'chat-completions' },
      key: 'fixture',
      manualModels: [
        { id: 'research-fast', displayName: 'Fast', contextWindow: 96_000 },
        {
          id: 'research-deep',
          displayName: 'Deep',
          contextWindow: 128_000,
          reasoningEffortPreset: 'low-high'
        }
      ]
    } as const
    await module.upsertProvider(request)
    const reopened = (await new SettingsRepository(dir).getSettings()).providers[0]
    expect(reopened.model).toBe('research-fast')
    expect(module.toProviderView(reopened).manualModels).toEqual(request.manualModels)
    expect(module.toProviderView(reopened).models).toEqual(['research-fast', 'research-deep'])
    expect(
      module.resolveRuntimeModelCatalog(reopened, {
        id: 'open-science-agent',
        supportedApiTypes: ['chat-completions']
      })
    ).toEqual([
      expect.objectContaining({
        effectiveModel: 'research-fast',
        provider: expect.objectContaining({ contextWindow: 96_000 }),
        reasoningEffortProfile: { supported: false }
      }),
      expect.objectContaining({
        effectiveModel: 'research-deep',
        provider: expect.objectContaining({ contextWindow: 128_000 }),
        reasoningEffortProfile: { supported: true, slots: ['low', 'high', 'high', 'high', 'high'] }
      })
    ])
  })

  it('uses published and deployment context windows after reopening saved providers', async () => {
    const cloudflare = {
      id: 'workers-ai',
      type: 'official',
      vendorId: 'cloudflare-ai-gateway',
      cloudflare: { accountId: 'a'.repeat(32), gatewayId: 'research', mode: 'rest' },
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      key: 'test-cloudflare-key'
    } as const
    const foundry = {
      id: 'foundry',
      type: 'official',
      vendorId: 'microsoft-foundry',
      manualConnection: { location: 'research', protocol: 'chat-completions' },
      model: 'deployment-opaque-id',
      contextWindow: 96_000,
      key: 'test-foundry-key'
    } as const

    await module.upsertProvider(cloudflare)
    await module.upsertProvider(foundry)
    const stored = async (id: string): Promise<StoredProvider> =>
      (await new SettingsRepository(dir).getSettings()).providers.find((p) => p.id === id)!
    expect(module.resolveProvider(await stored(cloudflare.id)).contextWindow).toBe(24_000)
    const workers = await stored(cloudflare.id)
    expect(module.resolveActiveModel(workers, '@cf/openai/gpt-oss-20b')).toBe(
      '@cf/openai/gpt-oss-20b'
    )
    expect(module.resolveProvider(workers, '@cf/openai/gpt-oss-20b')).toMatchObject({
      apiEndpoints: ['chat-completions'],
      contextWindow: 128_000
    })
    expect(module.resolveProvider(await stored(foundry.id)).contextWindow).toBe(96_000)

    await module.upsertProvider({
      ...cloudflare,
      key: undefined,
      model: '@cf/openai/gpt-oss-120b'
    })
    expect(module.resolveProvider(await stored(cloudflare.id)).contextWindow).toBe(128_000)

    const invalidSwitch = {
      ...cloudflare,
      cloudflare: { ...cloudflare.cloudflare, mode: 'anthropic' },
      key: 'test-anthropic-key',
      model: 'claude-sonnet-5-5',
      manualModels: [{ id: 'claude-sonnet-5-5' }, { id: cloudflare.model }]
    } as const
    await expect(module.upsertProvider(invalidSwitch)).rejects.toThrow('incompatible')
    expect((await stored(cloudflare.id)).cloudflare?.mode).toBe('rest')

    await module.upsertProvider({
      ...foundry,
      contextWindow: undefined,
      key: undefined,
      name: 'Renamed'
    })
    expect(module.resolveProvider(await stored(foundry.id)).contextWindow).toBe(96_000)
    await module.upsertProvider({
      ...foundry,
      contextWindow: undefined,
      key: undefined,
      model: 'another-deployment'
    })
    expect(module.resolveProvider(await stored(foundry.id)).contextWindow).toBeUndefined()
  })

  it('resolves Vectrust context defaults for the selected protocol and retains a saved override', async () => {
    const provider = {
      id: 'vectrust',
      type: 'official',
      vendorId: 'vectrust',
      model: 'gpt-6.2-sol',
      key: 'test-vectrust-key'
    } as const
    const location = 'api.openai-next.com'
    const read = async (): Promise<ResolvedProvider> => {
      const { providers } = await new SettingsRepository(dir).getSettings()
      return module.resolveProvider(providers.find(({ id }) => id === provider.id)!)
    }

    await module.upsertProvider({
      ...provider,
      manualConnection: { location, protocol: 'chat-completions' }
    })
    expect(await read()).toMatchObject({
      contextWindow: 1_050_000,
      apiEndpoints: ['chat-completions']
    })
    await module.upsertProvider({
      ...provider,
      manualConnection: { location, protocol: 'responses' }
    })
    expect(await read()).toMatchObject({ contextWindow: 1_050_000, apiEndpoints: ['responses'] })
    const messages = {
      ...provider,
      model: 'claude-sonnet-5-5',
      manualConnection: { location, protocol: 'messages' }
    } as const
    await module.upsertProvider(messages)
    expect(await read()).toMatchObject({ contextWindow: 1_000_000, apiEndpoints: ['messages'] })
    await module.upsertProvider({ ...messages, contextWindow: 200_000 })
    expect((await read()).contextWindow).toBe(200_000)
    await module.upsertProvider({ ...messages, model: 'constructor' })
    expect((await read()).contextWindow).toBe(32_768)
    expect(await module.refreshProviderModels({ providerId: provider.id })).toMatchObject({
      ok: false,
      code: 'unsupported'
    })
  })

  it.each([undefined, '', '   ', 'not-a-url'])(
    'rejects local invalid base URL %s without either probe',
    async (baseUrl) => {
      runAcpValidation = vi.fn()
      const http = vi.fn()
      vi.stubGlobal('fetch', http)
      await expect(
        module.validateProvider({ draft: { type: 'custom', baseUrl, model: 'model', key: 'key' } })
      ).rejects.toThrow('Base URL')
      expect(http).not.toHaveBeenCalled()
      expect(runAcpValidation).not.toHaveBeenCalled()
    }
  )

  it.each([undefined, 'retired-model'])(
    'does not probe an empty local catalog for model %s',
    async (model) => {
      await repository.setAgentFramework('open-science-agent')
      const providerId = 'empty-magpie'
      await repository.upsertProvider({
        id: providerId,
        type: 'custom',
        name: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiEndpoints: ['chat-completions'],
        localPresetId: 'magpie',
        localModels: [],
        modelCatalog: { fetchedAt: 1, models: [] }
      })
      const http = vi.fn(async () => new Response(null, { status: 404 }))
      vi.stubGlobal('fetch', http)
      runAcpValidation = vi.fn(async () => ({ ok: false, category: 'network' as const }))
      const before = await repository.getSettings()

      await expect(module.validateProvider({ providerId, model })).resolves.toMatchObject({
        ok: false,
        category: 'model-not-found'
      })
      expect(http).not.toHaveBeenCalled()
      expect(runAcpValidation).not.toHaveBeenCalled()
      expect(await repository.getSettings()).toEqual(before)
    }
  )

  it('clears a saved model-less failure on a successful local catalog model probe', async () => {
    await repository.setAgentFramework('open-science-agent')
    const providerId = 'recovered-magpie'
    await repository.upsertProvider({
      id: providerId,
      type: 'custom',
      name: 'Magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiEndpoints: ['chat-completions'],
      localPresetId: 'magpie',
      model: 'available',
      localModels: [{ id: 'available' }],
      modelCatalog: { fetchedAt: 2, models: [{ id: 'available' }] },
      lastValidationFailure: {
        at: 1,
        category: 'model-not-found',
        target: { endpoint: 'chat-completions' }
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          id: 'probe',
          object: 'chat.completion',
          model: 'available',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }
          ]
        })
      )
    )

    await expect(module.validateProvider({ providerId })).resolves.toMatchObject({
      ok: true,
      applied: true
    })
    const [saved] = (await new SettingsRepository(dir).getSettings()).providers
    expect(saved.lastValidatedTarget).toMatchObject({ model: 'available' })
    expect(saved.lastValidationFailure).toBeUndefined()
  })

  it.each(listAgentFrameworks())(
    'falls back once after arbitrary HTTP failure for $id',
    async (framework) => {
      await repository.setAgentFramework(framework.id)
      const endpoint = framework.id === 'codex' ? 'responses' : 'messages'
      const draft = {
        id: 'fallback',
        type: 'custom' as const,
        name: 'Gateway',
        baseUrl: 'https://api.openai.com',
        model: 'gpt-5.4',
        key: 'candidate-secret',
        apiEndpoints: [endpoint] as ('responses' | 'messages')[]
      }
      const statuses = [400, 401, 403, 429, 500, 502]
      const status = statuses[listAgentFrameworks().findIndex(({ id }) => id === framework.id)]
      const http = vi.fn(async () => new Response('arbitrary unrecognized content', { status }))
      vi.stubGlobal('fetch', http)
      const scope = providerValidationRoute(draft, framework.id)
      runAcpValidation = vi.fn(
        async (
          provider: ResolvedProvider,
          snapshot: StoredSettings
        ): Promise<ValidateProviderResult> => {
          expect(provider.key).toBe('candidate-secret')
          expect(snapshot.agentFrameworkId).toBe(framework.id)
          expect((await repository.getSettings()).providers).toEqual([])
          return { ok: true, category: 'ok', testedTarget: { ...scope, model: draft.model } }
        }
      )
      const result = await module.saveValidatedProvider(draft)
      expect(result.providerId).toBe('fallback')
      expect(runAcpValidation).toHaveBeenCalledTimes(1)
      expect(http).toHaveBeenCalledTimes(1)
      const stored = (await new SettingsRepository(dir).getSettings()).providers[0]
      expect(stored.lastValidatedTarget).toEqual({ ...scope, model: draft.model, endpoint })
      expect(providerValidationSucceeded(stored, stored.lastValidatedTarget!)).toBe(true)
      expect(providerValidationSucceeded(stored, { model: draft.model, endpoint })).toBe(false)
    }
  )

  it('does not fall back after HTTP success and preserves both failures after a network error', async () => {
    await repository.setAgentFramework('claude-code')
    const draft = {
      type: 'custom' as const,
      baseUrl: 'https://gateway.example',
      model: 'model',
      key: 'key'
    }
    runAcpValidation = vi.fn(async (): Promise<ValidateProviderResult> => ({
      ok: false,
      category: 'unknown',
      message: 'runtime unavailable'
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'OK' }],
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      )
    )
    expect((await module.validateProvider({ draft })).ok).toBe(true)
    expect(runAcpValidation).not.toHaveBeenCalled()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('socket unavailable')
      })
    )
    const failed = await module.validateProvider({ draft })
    expect(failed.ok).toBe(false)
    expect(failed.message).toContain('HTTP:')
    expect(failed.message).toContain('ACP: runtime unavailable')
    expect(runAcpValidation).toHaveBeenCalledTimes(1)
  })

  it('rejects a fallback result if the framework changed during an unsaved draft test', async () => {
    await repository.setAgentFramework('claude-code')
    runAcpValidation = vi.fn(async (): Promise<ValidateProviderResult> => {
      await repository.setAgentFramework('opencode')
      return { ok: true, category: 'ok' }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 403 }))
    )
    await expect(
      module.saveValidatedProvider({
        type: 'custom',
        name: 'Draft',
        baseUrl: 'https://gateway.example',
        model: 'model',
        key: 'key'
      })
    ).rejects.toThrow('status changed')
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it.each(['opencode', 'codebuddy'] as const)(
    'saves and revalidates Requesty GPT models with the minimum Chat probe budget for %s',
    async (frameworkId) => {
      await repository.setAgentFramework(frameworkId)
      const model = 'openai/gpt-5.4-mini'
      const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string; max_tokens: number }
        return body.model.startsWith('openai/') && body.max_tokens < 16
          ? Response.json({ error: { message: 'max_tokens must be at least 16' } }, { status: 400 })
          : Response.json({ choices: [{ message: { role: 'assistant', content: 'pong' } }] })
      })
      vi.stubGlobal('fetch', fetchMock)
      try {
        const result = await module.saveValidatedProvider({
          id: 'requesty',
          type: 'official',
          vendorId: 'requesty',
          name: 'Requesty',
          model,
          key: 'synthetic-key'
        })
        expect(result).toMatchObject({
          providerId: 'requesty',
          validation: { ok: true, category: 'ok', status: 200 }
        })
        await module.setActiveProvider('requesty', model)
        expect(await module.validateProvider({ providerId: 'requesty' })).toMatchObject({
          ok: true,
          category: 'ok',
          status: 200
        })
        expect(fetchMock).toHaveBeenCalledTimes(2)
        for (const [url, init] of fetchMock.mock.calls) {
          expect(url).toBe('https://router.requesty.ai/v1/chat/completions')
          expect(JSON.parse(String(init?.body))).toMatchObject({
            max_tokens: 16,
            stream: false
          })
        }
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).model).toBe(model)
        const stored = (await new SettingsRepository(dir).getSettings()).providers[0]
        expect(stored.lastValidatedTarget).toEqual({ model, endpoint: 'chat-completions' })
        expect(stored.lastValidationFailure).toBeUndefined()
        const framework = getAgentFramework(frameworkId)
        const catalog = buildConfiguredModelCatalog({
          providers: [module.toProviderView(stored)],
          frameworkId,
          frameworkEndpoints: framework.supportedApiTypes
        })
        expect(catalog.find((entry) => entry.model === model)).toMatchObject({ selectable: true })
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it.each(['test', 'save'] as const)(
    'marks an unchanged saved provider unavailable after %s receives 403 without changing its configuration',
    async (operation) => {
      await repository.setAgentFramework('opencode')
      await module.upsertProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Original',
        baseUrl: 'https://gateway.example/v1',
        model: 'model-a',
        key: 'existing-secret',
        apiEndpoints: ['chat-completions']
      })
      await module.setActiveProvider('gateway', 'model-a')
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
            )
        )
      )
      expect((await module.validateProvider({ providerId: 'gateway' })).ok).toBe(true)
      const before = await repository.getSettings()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('Forbidden', { status: 403 }))
      )
      const edit = {
        id: 'gateway',
        type: 'custom' as const,
        name: 'Unsaved rename',
        key: '',
        requireExisting: true,
        expectedConfigRevision: before.providers[0].configRevision
      }
      const result =
        operation === 'test'
          ? await module.validateProvider({ edit })
          : (await module.saveValidatedProvider(edit)).validation
      expect(result).toMatchObject({ ok: false, category: 'auth', status: 403, applied: true })
      const after = await new SettingsRepository(dir).getSettings()
      expect(after.providers[0].lastValidationFailure).toMatchObject({
        category: 'auth',
        status: 403
      })
      expect(after.providers[0].lastValidationFailure?.target).toBeUndefined()
      expect(after.providers[0].lastValidatedAt).toBeUndefined()
      expect(after).toEqual({
        ...before,
        providers: [
          {
            ...before.providers[0],
            lastValidatedAt: undefined,
            lastValidatedTarget: undefined,
            lastValidationFailure: after.providers[0].lastValidationFailure
          }
        ]
      })
    }
  )

  it.each([
    { key: 'different-secret' },
    { baseUrl: 'https://different.example/v1' },
    { model: 'different-model' },
    { apiEndpoints: ['responses' as const] }
  ])('does not poison the saved provider when a changed candidate fails: %j', async (change) => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    const before = await repository.getSettings()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Forbidden', { status: 403 }))
    )
    const edit = { id: 'gateway', type: 'custom' as const, requireExisting: true, ...change }
    expect((await module.validateProvider({ edit })).ok).toBe(false)
    expect((await module.saveValidatedProvider(edit)).providerId).toBeUndefined()
    expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
  })

  it.each([429, 500])(
    'does not invalidate a saved connection after a transient edit test HTTP %s',
    async (status) => {
      await repository.setAgentFramework('opencode')
      await module.upsertProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Original',
        baseUrl: 'https://gateway.example/v1',
        model: 'model-a',
        key: 'existing-secret',
        apiEndpoints: ['chat-completions']
      })
      await repository.updateProviderValidationIfTargetMatches(
        'gateway',
        () => true,
        { ok: true, category: 'ok' },
        { model: 'model-a', endpoint: 'chat-completions' }
      )
      const before = await repository.getSettings()
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('Try later', { status }))
      )
      const edit = { id: 'gateway', type: 'custom' as const, requireExisting: true }
      expect((await module.validateProvider({ edit })).ok).toBe(false)
      expect((await module.saveValidatedProvider(edit)).providerId).toBeUndefined()
      expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
    }
  )

  it.each(['config', 'validation', 'delete'] as const)(
    'discards a same-target edit failure after a concurrent %s change',
    async (change) => {
      await repository.setAgentFramework('opencode')
      await module.upsertProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Original',
        baseUrl: 'https://gateway.example/v1',
        model: 'model-a',
        key: 'existing-secret',
        apiEndpoints: ['chat-completions']
      })
      const response = deferred<Response>()
      const started = deferred<void>()
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          started.resolve()
          return response.promise
        })
      )
      const pending = module.saveValidatedProvider({
        id: 'gateway',
        type: 'custom',
        requireExisting: true
      })
      await started.promise
      if (change === 'config')
        await module.upsertProvider({
          id: 'gateway',
          type: 'custom',
          model: 'new-model',
          requireExisting: true
        })
      else if (change === 'delete') await module.deleteProvider('gateway')
      else
        await repository.updateProviderValidationIfTargetMatches(
          'gateway',
          () => true,
          { ok: true, category: 'ok' },
          { model: 'model-a', endpoint: 'chat-completions' }
        )
      const before = await repository.getSettings()
      response.resolve(new Response('Forbidden', { status: 403 }))
      expect((await pending).validation).toMatchObject({ ok: false, applied: false })
      expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
    }
  )

  it('limits unchanged edit missing-model failures to the tested model and route', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'Model model-a not found' } }), {
            status: 404
          })
      )
    )
    const result = await module.validateProvider({
      edit: { id: 'gateway', type: 'custom', requireExisting: true }
    })
    expect(result).toMatchObject({ ok: false, category: 'model-not-found', applied: true })
    expect((await repository.getSettings()).providers[0].lastValidationFailure?.target).toEqual({
      model: 'model-a',
      endpoint: 'chat-completions'
    })
  })

  it.each(['failure', 'success'] as const)(
    'does not commit an older successful save over a newer same-connection %s',
    async (newer) => {
      await repository.setAgentFramework('opencode')
      await module.upsertProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Original',
        baseUrl: 'https://gateway.example/v1',
        model: 'model-a',
        key: 'existing-secret',
        apiEndpoints: ['chat-completions']
      })
      const olderResponse = deferred<Response>()
      const started = deferred<void>()
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementationOnce(() => {
            started.resolve()
            return olderResponse.promise
          })
          .mockImplementation(async () =>
            newer === 'failure'
              ? new Response('Forbidden', { status: 403 })
              : new Response(
                  JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
                )
          )
      )
      const pending = module.saveValidatedProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Older rename',
        requireExisting: true
      })
      await started.promise
      expect(
        await module.validateProvider(
          newer === 'failure'
            ? { edit: { id: 'gateway', type: 'custom', requireExisting: true } }
            : { providerId: 'gateway' }
        )
      ).toMatchObject({ ok: newer === 'success', applied: true })
      const before = await repository.getSettings()
      olderResponse.resolve(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        )
      )
      await expect(pending).rejects.toThrow('Provider connection status changed')
      expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
    }
  )

  it('checks same-connection validation evidence inside the atomic configuration commit', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
          )
      )
    )
    const queued = deferred<void>()
    const release = deferred<void>()
    const commit = repository.upsertProvider.bind(repository)
    vi.spyOn(repository, 'upsertProvider').mockImplementationOnce(async (...args) => {
      queued.resolve()
      await release.promise
      return commit(...args)
    })
    const pending = module.saveValidatedProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Older rename',
      requireExisting: true
    })
    await queued.promise
    await repository.updateProviderValidationIfTargetMatches(
      'gateway',
      () => true,
      { ok: false, category: 'auth', status: 403 },
      undefined
    )
    const before = await repository.getSettings()
    release.resolve()
    await expect(pending).rejects.toThrow('Provider connection status changed')
    expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
  })

  it('preserves an unrelated failed model when saving the same explicitly entered key', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Gateway',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    await repository.updateProviderValidationIfTargetMatches(
      'gateway',
      () => true,
      { ok: false, category: 'model-not-found', status: 404 },
      { model: 'model-b', endpoint: 'chat-completions' }
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
          )
      )
    )
    const result = await module.saveValidatedProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Renamed gateway',
      key: 'existing-secret',
      requireExisting: true
    })
    expect(result.providerId).toBe('gateway')
    const saved = (await new SettingsRepository(dir).getSettings()).providers[0]
    expect(saved.name).toBe('Renamed gateway')
    expect(saved.lastValidatedTarget).toEqual({ model: 'model-a', endpoint: 'chat-completions' })
    expect(saved.lastValidationFailure).toMatchObject({
      category: 'model-not-found',
      target: { model: 'model-b', endpoint: 'chat-completions' }
    })
  })

  it('rejects saved-provider success that predates runtime failure but permits a later recovery', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Gateway',
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'existing-secret',
      apiEndpoints: ['chat-completions']
    })
    const started = deferred<void>()
    const response = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        started.resolve()
        return response.promise
      })
    )
    const pending = module.validateProvider({ providerId: 'gateway' })
    await started.promise
    await repository.updateProviderValidationIfTargetMatches(
      'gateway',
      () => true,
      { ok: false, category: 'auth', status: 403 },
      undefined
    )
    response.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }]
        })
      )
    )
    expect(await pending).toMatchObject({ ok: true, applied: false })
    expect((await repository.getSettings()).providers[0].lastValidationFailure).toMatchObject({
      category: 'auth',
      status: 403
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: 'OK' } }]
            })
          )
      )
    )
    expect(await module.validateProvider({ providerId: 'gateway' })).toMatchObject({
      ok: true,
      applied: true
    })
    expect(
      (await new SettingsRepository(dir).getSettings()).providers[0].lastValidationFailure
    ).toBeUndefined()
  })

  it('rejects an invalid new provider without persisting it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"message":"Invalid API key"}}', { status: 401 }))
    )
    const result = await module.saveValidatedProvider({
      type: 'custom',
      name: 'Invalid',
      baseUrl: 'https://gateway.example/v1',
      model: 'test-model',
      key: 'secret',
      apiEndpoints: ['chat-completions']
    })
    expect(result.validation.ok).toBe(false)
    expect(result.providerId).toBeUndefined()
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it('can switch to anonymous Kilo without forwarding the previous vendor key', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'official',
      vendorId: 'deepseek',
      key: 'previous-vendor-key'
    })
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
    )
    vi.stubGlobal('fetch', fetchMock)
    const saved = await module.saveValidatedProvider({
      id: 'gateway',
      type: 'official',
      vendorId: 'kilo',
      requireExisting: true
    })
    expect(saved.validation.ok).toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://ai-gateway.kilo.ai/api/v1/chat/completions')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(String(init?.body)).model).toBe('kilo-auto/free')
    const [provider] = (await repository.getSettings()).providers
    expect(provider.keyRef).toBeUndefined()
    expect(await module.isProviderKeyUsable(provider)).toBe(true)
  })

  it('tests form values with the stored key without changing the active custom provider', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://old.example/v1',
      model: 'old-model',
      key: 'stored-secret',
      apiEndpoints: ['chat-completions']
    })
    await module.setActiveProvider('gateway', 'old-model')
    const before = await repository.getSettings()
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        )
    )
    vi.stubGlobal('fetch', fetchMock)
    const result = await module.validateProvider({
      edit: {
        id: 'gateway',
        type: 'custom',
        name: 'Edited',
        model: 'new-model',
        baseUrl: 'https://new.example/v1',
        key: '',
        requireExisting: true,
        expectedConfigRevision: before.providers[0].configRevision
      }
    })
    expect(result.testedTarget).toEqual({ model: 'new-model', endpoint: 'chat-completions' })
    expect(result.ok).toBe(true)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://new.example/v1/chat/completions')
    expect(JSON.parse(String(init.body)).model).toBe('new-model')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer stored-secret')
    expect(await repository.getSettings()).toEqual(before)
  })

  it('atomically saves tested credentials and the active custom model with the actual tested route', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://old.example/v1',
      model: 'old-model',
      key: 'old-secret',
      apiEndpoints: ['chat-completions']
    })
    await module.setActiveProvider('gateway', 'old-model')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
          )
      )
    )
    const result = await module.saveValidatedProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Edited',
      model: 'new-model',
      baseUrl: 'https://new.example/v1',
      key: 'new-secret',
      apiEndpoints: ['messages', 'chat-completions'],
      requireExisting: true
    })
    expect(result.validation.ok).toBe(true)
    expect(result.providerId).toBe('gateway')
    const saved = await new SettingsRepository(dir).getSettings()
    expect(saved.activeModel).toBe('new-model')
    expect(saved.providers[0]).toMatchObject({
      model: 'new-model',
      baseUrl: 'https://new.example/v1',
      lastValidatedTarget: { model: 'new-model', endpoint: 'chat-completions' }
    })
    expect(module.resolveProvider(saved.providers[0]).key).toBe('new-secret')
  })

  it('records the route actually probed for the current framework', async () => {
    await repository.setAgentFramework('claude-code')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'OK' }],
              usage: { input_tokens: 1, output_tokens: 1 }
            })
          )
      )
    )
    const result = await module.saveValidatedProvider({
      type: 'custom',
      name: 'Mixed gateway',
      baseUrl: 'https://gateway.example/v1',
      model: 'test-model',
      key: 'secret',
      apiEndpoints: ['messages', 'responses']
    })
    expect(result.validation.ok).toBe(true)
    expect((await repository.getSettings()).providers[0].lastValidatedTarget).toEqual({
      model: 'test-model',
      endpoint: 'messages'
    })
  })

  it('returns bounded diagnostics with echoed credentials redacted before truncation', async () => {
    const key = 'synthetic-private-provider-credential-123456789'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: { message: 'x'.repeat(280) + key + 'y'.repeat(1000) } }),
            { status: 500 }
          )
      )
    )
    const result = await module.validateProvider({
      edit: {
        type: 'custom',
        name: 'Gateway',
        baseUrl: 'https://gateway.example/v1',
        model: 'model',
        key,
        apiEndpoints: ['chat-completions']
      }
    })
    expect(result.message).not.toContain('synthetic-private')
    expect(result.message).toContain('[redacted]')
    expect(result.message!.length).toBeLessThanOrEqual(301)
  })

  it('requires a new key when an edit targets another official vendor', async () => {
    await module.upsertProvider({
      id: 'account',
      type: 'official',
      vendorId: 'sensenova',
      region: 'global',
      key: 'stored-secret'
    })
    const before = await repository.getSettings()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      module.validateProvider({ edit: { id: 'account', type: 'official', vendorId: 'deepseek' } })
    ).rejects.toThrow('API key is required')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await repository.getSettings()).toEqual(before)
  })

  it('preserves the active official model selection and saved key during a validated edit', async () => {
    await repository.setAgentFramework('claude-code')
    await module.upsertProvider({
      id: 'official',
      type: 'official',
      vendorId: 'anthropic',
      name: 'Anthropic',
      key: 'official-secret'
    })
    await module.setActiveProvider('official', 'claude-sonnet-5')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'OK' }],
              usage: { input_tokens: 1, output_tokens: 1 }
            })
          )
      )
    )
    const result = await module.saveValidatedProvider({
      id: 'official',
      type: 'official',
      name: 'Renamed',
      key: '',
      requireExisting: true
    })
    expect(result.validation.ok).toBe(true)
    const saved = await repository.getSettings()
    expect(saved.activeModel).toBe('claude-sonnet-5')
    expect(module.resolveProvider(saved.providers[0]).key).toBe('official-secret')
  })

  it('does not let an older saved-provider test undo a successful validated rename', async () => {
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'model',
      key: 'secret',
      apiEndpoints: ['chat-completions']
    })
    const response = deferred<Response>()
    const started = deferred<void>()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(() => {
          started.resolve()
          return response.promise
        })
        .mockImplementation(
          async () =>
            new Response(
              JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
            )
        )
    )
    const older = module.validateProvider({ providerId: 'gateway' })
    await started.promise
    expect(
      (
        await module.saveValidatedProvider({
          id: 'gateway',
          type: 'custom',
          name: 'Renamed',
          requireExisting: true
        })
      ).validation.ok
    ).toBe(true)
    response.resolve(new Response('Invalid credentials', { status: 401 }))
    expect(await older).toMatchObject({ ok: false, applied: false })
    const saved = (await repository.getSettings()).providers[0]
    expect(saved.lastValidationFailure).toBeUndefined()
    expect(saved.lastValidatedAt).toEqual(expect.any(Number))
  })

  it.each(['delete', 'edit'] as const)(
    'never commits a stale successful save after a concurrent %s',
    async (action) => {
      await repository.setAgentFramework('opencode')
      await module.upsertProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Original',
        baseUrl: 'https://gateway.example/v1',
        model: 'old-model',
        key: 'secret',
        apiEndpoints: ['chat-completions']
      })
      const response = deferred<Response>()
      const started = deferred<void>()
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          started.resolve()
          return response.promise
        })
      )
      const pending = module.saveValidatedProvider({
        id: 'gateway',
        type: 'custom',
        name: 'Stale edit',
        model: 'stale-model',
        requireExisting: true
      })
      await started.promise
      if (action === 'delete') await repository.deleteProvider('gateway')
      else
        await module.upsertProvider({
          id: 'gateway',
          type: 'custom',
          name: 'Newer edit',
          model: 'new-model'
        })
      response.resolve(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
        )
      )
      await expect(pending).rejects.toThrow(
        action === 'delete' ? 'no longer exists' : 'configuration changed'
      )
      const saved = (await repository.getSettings()).providers
      if (action === 'delete') expect(saved).toEqual([])
      else expect(saved[0]).toMatchObject({ name: 'Newer edit', model: 'new-model' })
    }
  )

  it('preserves an invalid saved configuration when both testing and saving a different invalid edit', async () => {
    await module.upsertProvider({
      id: 'gateway',
      type: 'custom',
      name: 'Original',
      baseUrl: 'https://gateway.example/v1',
      model: 'old-model',
      key: 'secret',
      apiEndpoints: ['chat-completions']
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Invalid key', { status: 401 }))
    )
    await module.validateProvider({ providerId: 'gateway' })
    const before = await repository.getSettings()
    const edit = {
      id: 'gateway',
      type: 'custom' as const,
      name: 'Rename',
      key: 'different-secret',
      requireExisting: true
    }
    expect((await module.validateProvider({ edit })).ok).toBe(false)
    expect((await module.saveValidatedProvider(edit)).providerId).toBeUndefined()
    expect(await repository.getSettings()).toEqual(before)
  })

  it('rejects ambiguous validation targets before making a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      module.validateProvider({ providerId: 'existing', edit: { type: 'custom' } })
    ).rejects.toThrow('one provider validation target')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    { active: false, model: 'old-model' },
    { active: true, model: 'old-model' },
    { active: false, model: 'new-model' },
    { active: true, model: 'new-model' }
  ])(
    'uses edited custom credentials and model after persistence ($active, $model)',
    async ({ active, model }) => {
      await repository.setAgentFramework('opencode')
      const original = {
        id: 'edited-custom',
        type: 'custom' as const,
        name: 'Gateway',
        baseUrl: 'https://old.example/v1',
        model: 'old-model',
        key: 'old-key',
        apiEndpoints: ['chat-completions' as const]
      }
      await module.upsertProvider(original)
      if (active) await module.setActiveProvider(original.id, original.model)
      const before = (await repository.getSettings()).providers[0]
      const draft = { ...original, baseUrl: 'https://new.example/v1', model, key: 'new-key' }
      await module.upsertProvider({
        ...draft,
        requireExisting: true,
        expectedConfigRevision: before.configRevision
      })
      const restored = (await new SettingsRepository(dir).getSettings()).providers[0]
      expect(restored).toMatchObject({ baseUrl: draft.baseUrl, model: draft.model })
      expect(module.resolveProvider(restored).key).toBe(draft.key)
      const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const body = JSON.parse(String(init?.body))
        const accepted = headers.get('authorization') === 'Bearer new-key' && body.model === model
        return new Response(
          JSON.stringify(
            accepted
              ? { choices: [{ message: { role: 'assistant', content: 'OK' } }] }
              : { error: { message: 'invalid credentials for model' } }
          ),
          { status: accepted ? 200 : 401 }
        )
      })
      vi.stubGlobal('fetch', fetchMock)
      try {
        const result = await module.validateProvider({ providerId: original.id })
        expect(fetchMock).toHaveBeenCalledWith(
          'https://new.example/v1/chat/completions',
          expect.anything()
        )
        const sent = fetchMock.mock.calls[0][1]!
        expect(new Headers(sent.headers).get('authorization')).toBe('Bearer new-key')
        // An explicit model and an identical newly created provider both work; only the saved
        // active selection can override the edited record in the ID-only Settings probe.
        expect(await module.validateProvider({ providerId: original.id, model })).toMatchObject({
          ok: true
        })
        await module.upsertProvider({ ...draft, id: 'new-custom' })
        expect(await module.validateProvider({ providerId: 'new-custom' })).toMatchObject({
          ok: true
        })
        expect(JSON.parse(String(sent.body)).model).toBe(model)
        expect(result).toMatchObject({ ok: true })
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it.each([undefined, 'codex'] as const)(
    'publishes validated API credentials without changing the configured framework (%s)',
    async (framework) => {
      if (framework) await repository.setAgentFramework(framework)
      const validate = vi
        .spyOn(module, 'validateProvider')
        .mockResolvedValue({ ok: true, category: 'ok' })
      await module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')
      const first = await repository.getSettings()
      await module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')
      const restored = await new SettingsRepository(dir).getSettings()
      expect(restored.providers).toHaveLength(1)
      expect(restored.providers[0].keyRef).toBe(first.providers[0].keyRef)
      expect(restored.providers[0].lastValidatedTarget).toEqual({
        model: 'gpt-5.4',
        endpoint: 'responses'
      })
      expect(restored.agentFrameworkId).toBe(framework)
      expect(restored.activeProviderId).toBe('cli-openai')
      await expect(module.bootstrapOpenAi('different-key', 'gpt-5.4')).rejects.toMatchObject({
        code: 'configuration_conflict'
      })
      expect(await repository.getSettings()).toEqual(restored)
      expect(validate).toHaveBeenCalledTimes(2)
    }
  )

  it('revalidates the selected model without replacing the provider default or key', async () => {
    await repository.setAgentFramework('codex')
    const validate = vi
      .spyOn(module, 'validateProvider')
      .mockResolvedValue({ ok: true, category: 'ok' })
    await module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')
    const existing = (await repository.getSettings()).providers[0]
    const keyRef = existing.keyRef
    await repository.upsertProvider({ ...existing, name: 'My research account' })
    await repository.setActiveProvider('cli-openai', 'gpt-5.4-mini')
    await expect(module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    await module.bootstrapOpenAi('synthetic-key', 'gpt-5.4-mini')
    expect(validate).toHaveBeenLastCalledWith({
      draft: { type: 'official', vendorId: 'openai', model: 'gpt-5.4-mini', key: 'synthetic-key' }
    })
    const saved = await new SettingsRepository(dir).getSettings()
    expect(saved.activeModel).toBe('gpt-5.4-mini')
    expect(saved.providers[0]).toMatchObject({
      model: 'gpt-5.4',
      name: 'My research account',
      keyRef,
      lastValidatedTarget: { model: 'gpt-5.4-mini', endpoint: 'responses' }
    })
    validate.mockImplementation(async () => {
      await repository.setActiveProvider('cli-openai', 'gpt-5.4')
      return { ok: true, category: 'ok' }
    })
    await expect(module.bootstrapOpenAi('synthetic-key', 'gpt-5.4-mini')).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    expect((await repository.getSettings()).activeModel).toBe('gpt-5.4')
  })

  it.each([undefined, 'cli-openai'])(
    'rejects bootstrap with coexisting providers when active provider is %s',
    async (activeProviderId) => {
      await repository.setAgentFramework('codex')
      const validate = vi
        .spyOn(module, 'validateProvider')
        .mockResolvedValue({ ok: true, category: 'ok' })
      await module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')
      await repository.upsertProvider({
        id: 'other-openai',
        name: 'Existing account',
        type: 'official',
        vendorId: 'openai',
        model: 'gpt-5.4'
      })
      await repository.setActiveProvider(activeProviderId)
      const before = await repository.getSettings()
      validate.mockClear()
      await expect(module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')).rejects.toMatchObject({
        code: 'configuration_conflict'
      })
      expect(validate).not.toHaveBeenCalled()
      expect(await new SettingsRepository(dir).getSettings()).toEqual(before)
    }
  )

  it('does not publish API credentials if Settings changes during the probe', async () => {
    await repository.setAgentFramework('codex')
    vi.spyOn(module, 'validateProvider').mockImplementation(async () => {
      await repository.setAgentFramework('opencode')
      return { ok: true, category: 'ok' }
    })
    await expect(module.bootstrapOpenAi('synthetic-key', 'gpt-5.4')).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    expect((await repository.getSettings()).providers).toEqual([])
  })
  it('bootstraps an app-owned CLI login without deleting authentication and restores it after restart', async () => {
    await repository.setAgentFramework('codex')
    const home = codexSubscriptionStorageDir(dir)
    await mkdir(home, { recursive: true })
    const auth = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic-cli-token' })
    await writeFile(join(home, 'auth.json'), auth)
    await module.prepareBootstrapCodex()
    expect((await repository.getSettings()).activeProviderId).toBeUndefined()
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(auth)
    await module.completeBootstrapCodex()
    await module.prepareBootstrapCodex()
    await module.completeBootstrapCodex()
    const restored = await new SettingsRepository(dir).getSettings()
    expect(restored.providers).toHaveLength(1)
    expect(restored.activeProviderId).toBe('builtin-codex-subscription')
    expect(restored.providers[0].lastValidatedAt).toEqual(expect.any(Number))
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toBe(auth)
  })

  it('rejects CLI login completion after switching to the built-in Agent without queuing validation', async () => {
    await repository.setAgentFramework('codex')
    await module.prepareBootstrapCodex()
    await repository.setAgentFramework('open-science-agent')
    const before = await repository.getSettings()
    await expect(module.completeBootstrapCodex()).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    expect(codexAuth.getStatus).not.toHaveBeenCalled()
    expect(await repository.getSettings()).toEqual(before)
  })

  it('leaves account health unchanged when authentication is held during built-in validation', async () => {
    await repository.setAgentFramework('codex')
    await module.prepareBootstrapCodex()
    await writeFile(
      join(codexSubscriptionStorageDir(dir), 'auth.json'),
      JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic' })
    )
    await module.completeBootstrapCodex()
    await repository.setAgentFramework('open-science-agent')
    const before = await repository.getSettings()
    const hold = module.quiesceAuthentication()
    await hold.settled
    try {
      await expect(
        module.validateProvider({ providerId: 'builtin-codex-subscription' })
      ).resolves.toMatchObject({ ok: false, applied: false })
      expect(await repository.getSettings()).toEqual(before)
    } finally {
      hold.release()
    }
  })

  it('does not activate rejected subscription credentials', async () => {
    await repository.setAgentFramework('codex')
    await module.prepareBootstrapCodex()
    vi.mocked(codexAuth.getStatus).mockResolvedValue({
      mode: 'isolated',
      supported: true,
      authenticated: false
    })
    await expect(module.completeBootstrapCodex()).rejects.toMatchObject({
      code: 'credential_invalid'
    })
    expect((await repository.getSettings()).activeProviderId).toBeUndefined()
  })

  it('does not activate a login if Settings changed during validation', async () => {
    await repository.setAgentFramework('codex')
    await module.prepareBootstrapCodex()
    await writeFile(
      join(codexSubscriptionStorageDir(dir), 'auth.json'),
      JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic' })
    )
    vi.mocked(codexAuth.getStatus).mockImplementation(async () => {
      await repository.setAgentFramework('opencode')
      return { mode: 'isolated', supported: true, authenticated: true }
    })
    await expect(module.completeBootstrapCodex()).rejects.toMatchObject({
      code: 'configuration_conflict'
    })
    expect((await repository.getSettings()).activeProviderId).toBeUndefined()
  })

  it('validates an API key before any provider or credential publication', async () => {
    await repository.setAgentFramework('codex')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('invalid key', { status: 401 })))
    await expect(module.bootstrapOpenAi('synthetic-invalid-key', 'gpt-5.4')).rejects.toMatchObject({
      code: 'credential_invalid'
    })
    const restored = await new SettingsRepository(dir).getSettings()
    expect(restored.providers).toEqual([])
    expect(restored.activeProviderId).toBeUndefined()
    vi.unstubAllGlobals()
  })
  let dir: string
  let repository: InstanceType<typeof SettingsRepository>
  let codexAuth: CodexAuthControllerPort
  let claudeIsolatedAuth: ClaudeIsolatedAuthControllerPort
  let claudeSharedAuth: ClaudeSharedAuthControllerPort
  let xaiOAuth: XaiOAuthControllerPort
  let module: InstanceType<typeof ProviderAccountsModule>
  let runAcpValidation: import('./provider-accounts').ProviderAccountsModuleOptions['runAcpValidation']
  let runClaudeSubscriptionProbe: (
    provider: ResolvedProvider,
    settings: StoredSettings
  ) => Promise<ValidateProviderResult>

  beforeEach(async () => {
    runAcpValidation = undefined
    dir = await mkdtemp(join(tmpdir(), 'osci-provider-accounts-'))
    repository = new SettingsRepository(dir)
    let settingsIdSequence = 0
    codexAuth = {
      getStatus: vi.fn(async (mode: CodexAuthStatus['mode'] = 'isolated') => ({
        mode,
        supported: true,
        authenticated: true
      })),
      loginIsolated: vi.fn(async (): Promise<CodexAuthStatus> => ({
        mode: 'isolated',
        supported: true,
        authenticated: true
      })),
      cancelLogin: vi.fn(async () => undefined),
      logoutIsolated: vi.fn(async (): Promise<CodexAuthStatus> => ({
        mode: 'isolated',
        supported: true,
        authenticated: false
      }))
    }
    claudeIsolatedAuth = {
      getStatus: vi.fn(async () => ({ supported: true, authenticated: false })),
      loginIsolatedBrowser: vi.fn(async () => ({ supported: true, authenticated: false })),
      loginIsolated: vi.fn(async () => ({ supported: true, authenticated: false })),
      cancelLogin: vi.fn(),
      logoutIsolated: vi.fn(async () => ({ supported: true, authenticated: false }))
    }
    claudeSharedAuth = {
      getStatus: vi.fn(async () => ({ supported: true, authenticated: true })),
      loginShared: vi.fn(async () => ({ supported: true, authenticated: true })),
      cancelLogin: vi.fn()
    }
    xaiOAuth = {
      quiesce: vi.fn(() => ({ settled: Promise.resolve(), release: vi.fn() })),
      beginLogin: vi.fn(async () => ({
        userCode: 'GROK-1234',
        verificationUri: 'https://auth.x.ai/activate',
        expiresAt: Date.now() + 300_000,
        intervalSeconds: 5
      })),
      waitForLogin: vi.fn(async () => ({ accountEmail: 'researcher@example.com' })),
      cancelLogin: vi.fn(),
      getAccessToken: vi.fn(async () => 'access-token'),
      getAccessCredential: vi.fn(async () => ({ token: 'access-token' })),
      logout: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined)
    }
    runClaudeSubscriptionProbe = vi.fn(async (): Promise<ValidateProviderResult> => ({
      ok: true,
      category: 'ok'
    }))
    module = new ProviderAccountsModule({
      repository,
      storageRoot: dir,
      userClaudeDir: join(dir, 'user-claude'),
      userCodexDir: join(dir, 'user-codex'),
      allocateSettingsIdSequence: () => {
        settingsIdSequence += 1
        return settingsIdSequence
      },
      resolveCodeBuddyExecutable: async () => 'test-codebuddy',
      resolveCodexExecutable: vi.fn(async () => '/codex-acp'),
      resolveCodexProxyEnvironment: vi.fn(async () => undefined),
      runClaudeSubscriptionProbe,
      get runAcpValidation() {
        return runAcpValidation
      },
      codexAuth,
      claudeIsolatedAuth,
      claudeSharedAuth,
      xaiOAuth
    })

    return async () => {
      vi.unstubAllGlobals()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('atomically saves a remote HTTP provider and its shared network rule', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      )
    )
    const result = await module.saveValidatedProvider({
      type: 'custom',
      name: 'HTTP gateway',
      baseUrl: 'http://Gateway.Example:8080/v1',
      model: 'model',
      key: 'key',
      allowInsecureHttp: true
    })
    expect(result.providerId).toBeDefined()
    const settings = await repository.getSettings()
    expect(settings.notebookNetwork?.trustedPrivateDestinations).toEqual([
      {
        sharedWithAgent: true,
        hostname: 'gateway.example',
        port: 8080,
        protocol: 'http',
        approvedAddresses: []
      }
    ])

    await module.deleteProvider(result.providerId!)
    expect((await repository.getSettings()).notebookNetwork?.trustedPrivateDestinations).toEqual([
      {
        sharedWithAgent: true,
        hostname: 'gateway.example',
        port: 8080,
        protocol: 'http',
        approvedAddresses: []
      }
    ])
  })

  it('protects the managed Team record from generic saves and draft validation', async () => {
    const team = buildTeamProviderRecord('https://lab.example.com', {
      user: { id: 'user' },
      device: { id: 'device' },
      models: [{ id: 'research', protocols: ['chat-completions'] }]
    })
    await repository.upsertProvider(team)
    await expect(
      module.bootstrapApiProvider({ action: 'provider-options' }, new DeviceCredentialStore(dir))
    ).resolves.toMatchObject({
      ok: true,
      providerOptions: {
        providers: [
          {
            id: TEAM_PROVIDER_ID,
            name: 'team',
            type: 'lab',
            models: [{ id: 'team:research' }],
            authentication: 'app-managed'
          }
        ]
      }
    })
    const before = await repository.getSettings()
    const fetchProvider = vi.fn()
    vi.stubGlobal('fetch', fetchProvider)

    const custom = {
      id: TEAM_PROVIDER_ID,
      type: 'custom' as const,
      baseUrl: 'https://api.example.com/v1',
      model: 'replacement'
    }
    const managed = 'Manage the team provider in Settings → team.'
    await expect(module.upsertProvider({ type: 'lab' })).rejects.toThrow(managed)
    await expect(module.upsertProvider(custom)).rejects.toThrow(managed)
    await expect(module.saveValidatedProvider(custom)).rejects.toThrow(managed)
    await expect(module.validateProvider({ edit: custom })).rejects.toThrow(managed)
    await expect(module.validateProvider({ draft: { type: 'lab' } })).rejects.toThrow(managed)
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(await repository.getSettings()).toEqual(before)
  })

  it('redirects generic validation of saved or signed-out Team to the Team settings', async () => {
    const fetchProvider = vi.fn()
    vi.stubGlobal('fetch', fetchProvider)
    const managed = {
      ok: false,
      category: 'unknown',
      message: 'Manage the team provider in Settings → team.',
      applied: false
    }
    await expect(module.validateProvider({ providerId: TEAM_PROVIDER_ID })).resolves.toEqual(
      managed
    )

    const team = buildTeamProviderRecord('https://lab.example.com', {
      user: { id: 'user' },
      device: { id: 'device' },
      models: [{ id: 'lab:research', protocols: ['chat-completions'] }],
      default_model_id: 'lab:research'
    })
    await repository.upsertProvider(team)
    await repository.upsertProvider({ ...team, id: 'legacy-lab' })
    const before = await repository.getSettings()
    await expect(module.validateProvider({ providerId: TEAM_PROVIDER_ID })).resolves.toEqual(
      managed
    )
    await expect(
      module.validateProvider({ providerId: TEAM_PROVIDER_ID, model: 'team:lab:research' })
    ).resolves.toEqual(managed)
    await expect(module.validateProvider({ providerId: 'legacy-lab' })).resolves.toEqual(managed)
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(await repository.getSettings()).toEqual(before)
  })

  it('activates a verified CodeBuddy subscription and its framework together', async () => {
    const auth = vi.spyOn(codeBuddyAuth, 'runCodeBuddyAuth').mockResolvedValue({
      authenticated: true,
      model: 'account-model',
      models: ['account-model']
    })
    try {
      await repository.setAgentFramework('claude-code')
      await repository.setCodeBuddyInfo('/runtime/codebuddy', '2.185.0')
      const before = await repository.getSettings()
      const activate = { action: 'activate', site: 'external' } as const
      await expect(module.codeBuddyAccount(activate)).rejects.toThrow('no longer ready')
      expect(await repository.getSettings()).toEqual(before)

      await module.codeBuddyAccount({ action: 'login', site: 'external' })
      expect((await repository.getSettings()).agentFrameworkId).toBe('claude-code')
      expect(await module.codeBuddyAccount(activate)).toMatchObject({ ok: true })
      expect(await repository.getSettings()).toMatchObject({
        agentFrameworkId: 'codebuddy',
        activeProviderId: 'builtin-codebuddy-international',
        activeModel: 'account-model'
      })
      await module.deleteProvider('builtin-codebuddy-international')
      await repository.setAgentFramework('claude-code')
      const afterDeletion = await repository.getSettings()
      await expect(module.codeBuddyAccount(activate)).rejects.toThrow('no longer ready')
      expect(await repository.getSettings()).toEqual(afterDeletion)
    } finally {
      auth.mockRestore()
    }
  })

  it('disconnects and deletes shared CodeBuddy locally and requires an explicit reconnect', async () => {
    const auth = vi.spyOn(codeBuddyAuth, 'runCodeBuddyAuth').mockResolvedValue({
      authenticated: true,
      model: 'model',
      models: ['model'],
      modelReasoningEfforts: { model: ['high'] }
    })
    const login = { site: 'internal', action: 'login', mode: 'shared' } as const
    const id = codeBuddyAccounts.internal.id
    const stored = async (): Promise<StoredSettings['providers'][number] | undefined> =>
      (await repository.getSettings()).providers.find((p) => p.id === id)
    try {
      expect(await module.codeBuddyAccount(login)).toMatchObject({ ok: true })
      expect(auth).toHaveBeenLastCalledWith(
        'test-codebuddy',
        expect.any(String),
        'internal',
        'login',
        expect.any(AbortSignal),
        'shared'
      )
      expect(await stored()).toMatchObject({
        codeBuddyAuthMode: 'shared',
        fetchedModels: ['model'],
        modelReasoningEfforts: { model: ['high'] }
      })
      auth.mockClear()
      await module.codeBuddyAccount({ site: 'internal', action: 'logout' })
      expect((await stored())?.disconnectedAt).toEqual(expect.any(Number))
      expect((await stored())?.fetchedModels).toBeUndefined()
      expect((await stored())?.modelReasoningEfforts).toBeUndefined()
      expect(await module.codeBuddyAccount({ site: 'internal', action: 'status' })).toMatchObject({
        ok: false
      })
      expect(auth).not.toHaveBeenCalled()
      expect(await module.codeBuddyAccount(login)).toMatchObject({ ok: true })
      expect((await stored())?.disconnectedAt).toBeUndefined()
      auth.mockClear()
      await module.deleteProvider(id)
      expect(await stored()).toBeUndefined()
      expect(auth).not.toHaveBeenCalled()
    } finally {
      auth.mockRestore()
    }
  })

  it.each([
    ['internal', 'hy4-preview', 'hy4std'],
    ['external', 'stale-model', 'default-model']
  ] as const)(
    'refreshes %s CodeBuddy models and efforts without changing the selected model',
    async (site, stale, current) => {
      const auth = vi.spyOn(codeBuddyAuth, 'runCodeBuddyAuth')
      const id = codeBuddyAccounts[site].id
      try {
        auth.mockResolvedValue({
          authenticated: true,
          model: stale,
          models: [stale, 'other'],
          modelReasoningEfforts: { [stale]: ['high'] }
        })
        await module.codeBuddyAccount({ site, action: 'login' })
        await repository.setCodeBuddyInfo('/runtime/codebuddy', '2.185.0')
        await module.codeBuddyAccount({ site, action: 'activate' })
        await module.setActiveProvider(id, 'other')
        auth.mockResolvedValue({ authenticated: true, model: current, models: [current, 'other'] })
        expect(await module.codeBuddyAccount({ site, action: 'refresh' })).toMatchObject({
          ok: true
        })
        expect(auth).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.any(String),
          site,
          'refresh',
          expect.any(AbortSignal),
          'isolated'
        )
        const settings = await repository.getSettings()
        const provider = settings.providers.find((p) => p.id === id)
        expect(provider?.fetchedModels).toEqual([current, 'other'])
        expect(provider?.modelReasoningEfforts).toBeUndefined()
        expect(settings.activeModel).toBe('other')
        auth.mockResolvedValue({ authenticated: true })
        expect(await module.codeBuddyAccount({ site, action: 'refresh' })).toMatchObject({
          ok: false
        })
        expect(await repository.getSettings()).toEqual(settings)
      } finally {
        auth.mockRestore()
      }
    }
  )

  it.each(['internal', 'external'] as const)(
    'isolates the %s CodeBuddy catalog on refresh, failure and logout',
    async (site) => {
      const otherSite = site === 'internal' ? 'external' : 'internal'
      const auth = vi.spyOn(codeBuddyAuth, 'runCodeBuddyAuth')
      try {
        auth.mockResolvedValue({
          authenticated: true,
          model: 'old',
          models: ['old'],
          modelReasoningEfforts: { old: ['low', 'high'] }
        })
        await module.codeBuddyAccount({ site: 'internal', action: 'login' })
        await module.codeBuddyAccount({ site: 'external', action: 'login' })
        auth.mockResolvedValue({
          authenticated: true,
          model: 'new',
          models: ['new'],
          modelReasoningEfforts: { new: ['high'] }
        })
        await module.codeBuddyAccount({ site, action: 'refresh' })
        auth.mockResolvedValue({ authenticated: true })
        expect(await module.codeBuddyAccount({ site, action: 'refresh' })).toMatchObject({
          ok: false
        })
        const otherCatalog = {
          model: 'old',
          fetchedModels: ['old'],
          modelReasoningEfforts: { old: ['low', 'high'] }
        }
        const refreshed = (await repository.getSettings()).providers
        expect(refreshed.find((p) => p.id === codeBuddyAccounts[site].id)).toMatchObject({
          fetchedModels: ['new'],
          modelReasoningEfforts: { new: ['high'] }
        })
        expect(refreshed.find((p) => p.id === codeBuddyAccounts[otherSite].id)).toMatchObject(
          otherCatalog
        )
        auth.mockResolvedValue({ authenticated: false })
        await module.codeBuddyAccount({ site, action: 'logout' })
        const providers = (await repository.getSettings()).providers
        const loggedOut = providers.find((p) => p.id === codeBuddyAccounts[site].id)
        expect(loggedOut).toBeDefined()
        expect(loggedOut?.model).toBeUndefined()
        expect(loggedOut?.fetchedModels).toBeUndefined()
        expect(loggedOut?.modelReasoningEfforts).toBeUndefined()
        expect(providers.find((p) => p.id === codeBuddyAccounts[otherSite].id)).toMatchObject(
          otherCatalog
        )
      } finally {
        auth.mockRestore()
      }
    }
  )

  it('rejects stale human edits while preserving credentials and allowing background catalog changes', async () => {
    const draft = {
      id: 'cas-provider',
      type: 'custom' as const,
      name: 'Original',
      baseUrl: 'https://old.example',
      model: 'test',
      key: 'secret'
    }
    await module.upsertProvider(draft)
    const original = (await repository.getSettings()).providers[0]
    await module.upsertProvider({
      ...draft,
      key: undefined,
      baseUrl: 'https://new.example',
      requireExisting: true,
      expectedConfigRevision: original.configRevision
    })
    await expect(
      module.upsertProvider({
        ...draft,
        key: undefined,
        name: 'Stale edit',
        requireExisting: true,
        expectedConfigRevision: original.configRevision
      })
    ).rejects.toThrow('Provider configuration changed')
    const latest = (await repository.getSettings()).providers[0]
    expect(latest).toMatchObject({
      baseUrl: 'https://new.example',
      keyRef: original.keyRef,
      configRevision: 2
    })
    await repository.updateProviderModelCatalogIfTargetMatches(latest, ['fresh-model'])
    await module.upsertProvider({
      ...draft,
      key: undefined,
      baseUrl: latest.baseUrl,
      name: 'Reapplied',
      requireExisting: true,
      expectedConfigRevision: latest.configRevision
    })
    expect((await repository.getSettings()).providers[0]).toMatchObject({
      name: 'Reapplied',
      fetchedModels: ['fresh-model'],
      configRevision: 3,
      keyRef: original.keyRef
    })
    await repository.deleteProvider(draft.id)
    await expect(module.upsertProvider({ ...draft, expectedConfigRevision: 3 })).rejects.toThrow(
      'Provider configuration changed'
    )
  })

  it('accepts the zero revision of a legacy provider and rejects a second old form', async () => {
    await repository.upsertProvider({
      id: 'legacy',
      type: 'custom',
      name: 'Legacy',
      baseUrl: 'https://example.com',
      model: 'test',
      keyRef: 'plain:secret'
    })
    await module.upsertProvider({
      id: 'legacy',
      type: 'custom',
      name: 'First',
      expectedConfigRevision: 0
    })
    await expect(
      module.upsertProvider({
        id: 'legacy',
        type: 'custom',
        name: 'Second',
        expectedConfigRevision: 0
      })
    ).rejects.toThrow('Provider configuration changed')
  })

  it('owns custom provider persistence, projection, selection, and deletion', async () => {
    await module.upsertProvider({
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions']
    })

    let settings = await repository.getSettings()
    const stored = settings.providers[0]
    expect(stored.id).toMatch(/^p_/)
    expect(stored.keyRef).toMatch(/^enc:/)
    expect(module.toProviderView(stored)).toMatchObject({
      id: stored.id,
      name: 'Lab gateway',
      models: ['lab-model'],
      maskedKey: '••••-key',
      hasKey: true,
      needsKey: false
    })

    await module.setActiveProvider(stored.id, 'unknown-model')
    settings = await repository.getSettings()
    expect(settings.activeProviderId).toBe(stored.id)
    expect(settings.activeModel).toBe('lab-model')

    await module.deleteProvider(stored.id)
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it.each([
    ['id', 'p'.repeat(129), 'Provider ID must not exceed 128 characters.'],
    ['name', 'n'.repeat(129), 'Provider name must not exceed 128 characters.'],
    [
      'baseUrl',
      `https://gateway.example/${'x'.repeat(2_049)}`,
      'Base URL must not exceed 2048 characters.'
    ],
    ['model', 'm'.repeat(513), 'Model ID must not exceed 512 characters.'],
    ['key', 'k'.repeat(16 * 1024 + 1), 'API key must not exceed 16384 bytes.']
  ] as const)(
    'rejects an oversized provider %s before persistence',
    async (field, value, message) => {
      await expect(
        module.upsertProvider({
          type: 'custom',
          name: 'Lab gateway',
          baseUrl: 'https://lab.example/v1',
          model: 'lab-model',
          key: 'secret-key',
          apiEndpoints: ['chat-completions'],
          [field]: value
        })
      ).rejects.toThrow(message)

      expect((await repository.getSettings()).providers).toEqual([])
    }
  )

  it.each([
    ['gateway.example/v1', 'Base URL must be a valid HTTP or HTTPS URL.'],
    ['ftp://gateway.example/v1', 'Base URL must be a valid HTTP or HTTPS URL.'],
    [
      'https://user:password@gateway.example/v1',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?api_key=secret-key',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?tenant=lab',
      'Base URL must not include query parameters or fragments.'
    ],
    [
      'https://gateway.example/v1#fragment',
      'Base URL must not include query parameters or fragments.'
    ]
  ])(
    'rejects an unsafe custom provider Base URL before persistence: %s',
    async (baseUrl, error) => {
      await expect(
        module.upsertProvider({
          type: 'custom',
          name: 'Lab gateway',
          baseUrl,
          model: 'lab-model',
          key: 'secret-key',
          apiEndpoints: ['chat-completions']
        })
      ).rejects.toThrow(error)

      expect((await repository.getSettings()).providers).toEqual([])
    }
  )

  it('rejects an oversized unsaved validation draft before provider probing', async () => {
    await expect(
      module.validateProvider({
        draft: {
          type: 'custom',
          name: 'n'.repeat(129),
          baseUrl: 'https://lab.example/v1',
          model: 'lab-model',
          key: 'secret-key',
          apiEndpoints: ['responses']
        }
      })
    ).rejects.toThrow('Provider name must not exceed 128 characters.')
  })

  it('rejects creating a provider after the durable provider limit is reached', async () => {
    for (let index = 0; index < 64; index += 1) {
      await module.upsertProvider({
        type: 'custom',
        name: `Provider ${index}`,
        baseUrl: `https://provider-${index}.example/v1`,
        model: `model-${index}`,
        key: `key-${index}`,
        apiEndpoints: ['chat-completions']
      })
    }

    await expect(
      module.upsertProvider({
        type: 'custom',
        name: 'Provider 65',
        baseUrl: 'https://provider-65.example/v1',
        model: 'model-65',
        key: 'key-65',
        apiEndpoints: ['chat-completions']
      })
    ).rejects.toThrow('Provider limit of 64 reached.')

    expect((await repository.getSettings()).providers).toHaveLength(64)
  })

  it('rejects a stale update without recreating the deleted provider', async () => {
    const draft = {
      type: 'custom' as const,
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions' as const]
    }
    await module.upsertProvider(draft)
    const providerId = (await repository.getSettings()).providers[0].id
    await module.deleteProvider(providerId)

    await expect(
      module.upsertProvider({ ...draft, id: providerId, requireExisting: true })
    ).rejects.toThrow('Provider no longer exists.')
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it('serializes Codex edits with deletion so authentication is not restored after removal', async () => {
    const userCodexDir = join(dir, 'user-codex')
    await mkdir(userCodexDir, { recursive: true })
    await writeFile(join(userCodexDir, 'auth.json'), JSON.stringify({ tokens: { access: 'user' } }))
    await module.upsertProvider({ type: 'codex-isolated' })

    const editCancellation = deferred<void>()
    const deleteCancellation = deferred<void>()
    vi.mocked(codexAuth.cancelLogin)
      .mockImplementationOnce(() => editCancellation.promise)
      .mockImplementationOnce(() => deleteCancellation.promise)
    const edit = module
      .upsertProvider({
        id: 'builtin-codex-subscription',
        type: 'codex-shared',
        requireExisting: true
      })
      .then(
        () => 'saved' as const,
        () => 'rejected' as const
      )
    await vi.waitFor(() => expect(codexAuth.cancelLogin).toHaveBeenCalledOnce())

    const deletion = module.deleteProvider('builtin-codex-subscription')
    const deletionEnteredDuringEdit = vi.mocked(codexAuth.cancelLogin).mock.calls.length === 2
    if (deletionEnteredDuringEdit) {
      deleteCancellation.resolve()
      await deletion
      editCancellation.resolve()
    } else {
      editCancellation.resolve()
      await expect(edit).resolves.toBe('saved')
      await vi.waitFor(() => expect(codexAuth.cancelLogin).toHaveBeenCalledTimes(2))
      deleteCancellation.resolve()
    }
    await Promise.allSettled([edit, deletion])

    await expect(
      readFile(join(codexSubscriptionStorageDir(dir), 'auth.json'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(deletionEnteredDuringEdit).toBe(false)
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it('serializes isolated Codex logout with a concurrent authentication-mode edit', async () => {
    const userCodexDir = join(dir, 'user-codex')
    await mkdir(userCodexDir, { recursive: true })
    await writeFile(join(userCodexDir, 'auth.json'), JSON.stringify({ tokens: { access: 'user' } }))
    await module.upsertProvider({ type: 'codex-isolated' })

    const logoutCancellation = deferred<void>()
    const editCancellation = deferred<void>()
    const editEntered = deferred<void>()
    vi.mocked(codexAuth.cancelLogin)
      .mockImplementationOnce(() => logoutCancellation.promise)
      .mockImplementationOnce(() => {
        editEntered.resolve()
        return editCancellation.promise
      })

    const logout = module.logoutIsolatedCodex()
    await vi.waitFor(() => expect(codexAuth.cancelLogin).toHaveBeenCalledOnce())
    const originalGetSettings = repository.getSettings.bind(repository)
    const editRead = deferred<StoredSettings>()
    const getSettings = vi.spyOn(repository, 'getSettings').mockImplementation(async () => {
      const settings = await originalGetSettings()
      editRead.resolve(settings)
      return settings
    })
    const edit = module.upsertProvider({
      id: 'builtin-codex-subscription',
      type: 'codex-shared',
      requireExisting: true,
      reimportCodexAuthentication: true
    })

    const editEnteredDuringLogout = await Promise.race([
      editRead.promise.then(() => true),
      new Promise<false>((resolve) => setImmediate(() => resolve(false)))
    ])
    if (editEnteredDuringLogout) {
      editCancellation.resolve()
      await edit
      logoutCancellation.resolve()
    } else {
      logoutCancellation.resolve()
      await editEntered.promise
      editCancellation.resolve()
    }
    await Promise.all([logout, edit])
    getSettings.mockRestore()

    expect(editEnteredDuringLogout).toBe(false)
    expect((await repository.getSettings()).providers[0]).toMatchObject({
      id: 'builtin-codex-subscription',
      codexAuthMode: 'imported'
    })
    await expect(
      readFile(join(codexSubscriptionStorageDir(dir), 'auth.json'), 'utf8')
    ).resolves.toContain('user')
  })

  it('does not restore isolated Codex validation after a concurrent logout', async () => {
    await module.upsertProvider({ type: 'codex-isolated' })
    const staleSettings = await repository.getSettings()
    const staleRead = deferred<StoredSettings>()
    vi.spyOn(repository, 'getSettings').mockImplementationOnce(() => staleRead.promise)

    const login = module.loginIsolatedCodex()
    await vi.waitFor(() => expect(codexAuth.loginIsolated).toHaveBeenCalledOnce())
    await module.logoutIsolatedCodex()
    staleRead.resolve(staleSettings)

    await expect(login).resolves.toMatchObject({ ok: true, applied: false })
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.codexAuthMode).toBe('isolated')
    expect(stored.lastValidatedAt).toBeUndefined()
    expect(stored.lastValidationFailure).toBeUndefined()
  })

  it('does not restore isolated Codex mode after a concurrent shared-mode edit', async () => {
    const userCodexDir = join(dir, 'user-codex')
    await mkdir(userCodexDir, { recursive: true })
    await writeFile(join(userCodexDir, 'auth.json'), JSON.stringify({ tokens: { access: 'user' } }))
    await module.upsertProvider({ type: 'codex-isolated' })
    const staleSettings = await repository.getSettings()
    const staleRead = deferred<StoredSettings>()
    vi.spyOn(repository, 'getSettings').mockImplementationOnce(() => staleRead.promise)

    const login = module.loginIsolatedCodex()
    await vi.waitFor(() => expect(codexAuth.loginIsolated).toHaveBeenCalledOnce())
    await module.upsertProvider({
      id: 'builtin-codex-subscription',
      type: 'codex-shared',
      requireExisting: true,
      reimportCodexAuthentication: true
    })
    staleRead.resolve(staleSettings)

    await expect(login).resolves.toMatchObject({ ok: true, applied: false })
    expect((await repository.getSettings()).providers[0]).toMatchObject({
      id: 'builtin-codex-subscription',
      codexAuthMode: 'imported'
    })
  })

  it('persists and projects the Codex subscription transport preference', async () => {
    await module.upsertProvider({ type: 'codex-isolated', codexTransport: 'https' })

    let stored = (await repository.getSettings()).providers[0]
    expect(stored.codexTransport).toBe('https')
    expect(module.toProviderView(stored).codexTransport).toBe('https')

    await module.upsertProvider({
      id: stored.id,
      type: 'codex-isolated',
      codexTransport: 'websocket',
      requireExisting: true
    })
    stored = (await repository.getSettings()).providers[0]
    expect(stored.codexTransport).toBe('websocket')
  })

  it.each([
    ['auto', 'https'],
    ['auto', 'websocket'],
    ['https', 'auto'],
    ['websocket', 'auto']
  ] as const)(
    'clears learned transport state when the preference changes from %s to %s',
    async (initialTransport, nextTransport) => {
      await module.upsertProvider({
        type: 'codex-isolated',
        codexTransport: initialTransport
      })
      const initial = (await repository.getSettings()).providers[0]
      await repository.upsertProvider({
        ...initial,
        codexAutoUseHttps: true
      })

      await module.upsertProvider({
        id: 'builtin-codex-subscription',
        type: 'codex-isolated',
        codexTransport: nextTransport,
        requireExisting: true
      })

      expect((await repository.getSettings()).providers[0].codexAutoUseHttps).toBeUndefined()
    }
  )

  it('does not retain learned transport state while a manual preference is resaved', async () => {
    await module.upsertProvider({ type: 'codex-isolated', codexTransport: 'https' })
    const manual = (await repository.getSettings()).providers[0]
    await repository.upsertProvider({
      ...manual,
      codexAutoUseHttps: true
    })

    await module.upsertProvider({
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      codexTransport: 'https',
      requireExisting: true
    })

    expect((await repository.getSettings()).providers[0].codexAutoUseHttps).toBeUndefined()
  })

  it('clears the legacy HTTPS fallback when Auto is explicitly resaved', async () => {
    await module.upsertProvider({ type: 'codex-isolated', codexTransport: 'auto' })
    const stored = (await repository.getSettings()).providers[0]
    await repository.upsertProvider({
      ...stored,
      codexAutoUseHttps: true
    })

    await module.upsertProvider({
      id: stored.id,
      type: 'codex-isolated',
      codexTransport: 'auto',
      requireExisting: true
    })

    const updated = (await repository.getSettings()).providers[0]
    expect(updated.codexTransport).toBe('auto')
    expect(updated).not.toHaveProperty('codexAutoUseHttps')
  })

  it.each([
    {
      sourceType: 'claude-isolated',
      sourceId: 'builtin-claude-isolated',
      destinationType: 'claude-shared',
      destinationId: 'builtin-claude-shared'
    },
    {
      sourceType: 'claude-shared',
      sourceId: 'builtin-claude-shared',
      destinationType: 'claude-isolated',
      destinationId: 'builtin-claude-isolated'
    }
  ] as const)(
    'allows a require-existing edit from $sourceType to $destinationType',
    async ({ sourceType, sourceId, destinationType, destinationId }) => {
      await module.upsertProvider({ type: sourceType })

      await expect(
        module.upsertProvider({ id: sourceId, type: destinationType, requireExisting: true })
      ).resolves.toBeUndefined()

      expect((await repository.getSettings()).providers.map((provider) => provider.id)).toEqual(
        expect.arrayContaining([sourceId, destinationId])
      )
    }
  )

  it('projects an ephemeral runtime target without changing the stored provider selection', async () => {
    await module.upsertProvider({
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions']
    })
    const before = await repository.getSettings()
    const stored = before.providers[0]

    const target = module.resolveRuntimeTarget(
      stored,
      { kind: 'configured', requestedModel: 'lab-model' },
      getAgentFramework('codex')
    )

    expect(target).toMatchObject({
      providerId: stored.id,
      effectiveModel: 'lab-model',
      provider: { model: 'lab-model', key: 'secret-key' },
      needsChatResponsesToChatCompletionsBridge: true
    })
    expect(module.resolveProviderApiEndpoints(stored)).toEqual(['chat-completions'])
    expect(module.resolveProvider(stored)).toMatchObject({
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key'
    })
    expect(module.resolveRuntimeModelCatalog(stored, getAgentFramework('codex'))).toEqual([
      expect.objectContaining({ providerId: stored.id, effectiveModel: 'lab-model' })
    ])
    expect(module.resolveRuntimeReasoningEffortProfile(stored, 'lab-model')).toMatchObject({
      supported: true
    })
    expect(await repository.getSettings()).toEqual(before)
    expect(JSON.stringify(before)).not.toContain('secret-key')
  })

  it('rejects an unavailable required model instead of applying the configured fallback', async () => {
    await module.upsertProvider({
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions']
    })
    const before = await repository.getSettings()
    const stored = before.providers[0]

    expect(() =>
      module.resolveRuntimeTarget(
        stored,
        { kind: 'required', model: 'unavailable-model' },
        getAgentFramework('codex')
      )
    ).toThrow(
      `The requested model "unavailable-model" is not available for provider "Lab gateway".`
    )
    expect(await repository.getSettings()).toEqual(before)
  })

  it('keeps an exact required model when a subscription catalog is unknown', async () => {
    await module.upsertProvider({ type: 'claude-shared' })
    const before = await repository.getSettings()
    const stored = before.providers[0]

    const target = module.resolveRuntimeTarget(
      stored,
      { kind: 'required', model: 'account-model' },
      getAgentFramework('claude-code')
    )

    expect(target).toMatchObject({
      effectiveModel: 'account-model',
      provider: { model: 'account-model' }
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it('keeps only the newest validation result for one provider id', async () => {
    runAcpValidation = vi.fn()
    await module.upsertProvider({ type: 'codex-isolated' })
    const firstStatus = deferred<CodexAuthStatus>()
    vi.mocked(codexAuth.getStatus)
      .mockImplementationOnce(() => firstStatus.promise)
      .mockResolvedValueOnce({
        mode: 'isolated',
        supported: true,
        authenticated: true
      })

    const first = module.validateProvider({ providerId: 'builtin-codex-subscription' })
    await vi.waitFor(() => expect(codexAuth.getStatus).toHaveBeenCalledOnce())
    const second = await module.validateProvider({ providerId: 'builtin-codex-subscription' })
    firstStatus.resolve({
      mode: 'isolated',
      supported: true,
      authenticated: false,
      message: 'old failure'
    })

    expect(second).toMatchObject({ ok: true, applied: true })
    await expect(first).resolves.toMatchObject({ ok: false, applied: false })
    expect(runAcpValidation).not.toHaveBeenCalled()
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidatedAt).toBeTypeOf('number')
    expect(stored.lastValidationFailure).toBeUndefined()
  })

  it('keeps another model selectable after a model-specific validation failure', async () => {
    await module.upsertProvider({
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'model-a',
      key: 'secret-key',
      apiEndpoints: ['messages']
    })
    const providerId = (await repository.getSettings()).providers[0].id
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'pong' }],
              usage: { input_tokens: 1, output_tokens: 1 }
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(new Response('', { status: 404 }))
    )

    await expect(module.validateProvider({ providerId, model: 'model-a' })).resolves.toMatchObject({
      ok: true,
      category: 'ok'
    })

    await expect(module.validateProvider({ providerId, model: 'model-b' })).resolves.toMatchObject({
      ok: false,
      category: 'model-not-found'
    })

    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidatedAt).toBeTypeOf('number')
    expect(stored.lastValidatedTarget).toEqual({ model: 'model-a', endpoint: 'messages' })
    expect(stored.lastValidationFailure?.target).toEqual({
      model: 'model-b',
      endpoint: 'messages'
    })
    const catalog = buildConfiguredModelCatalog({
      providers: [module.toProviderView(stored)],
      frameworkId: 'claude-code',
      frameworkEndpoints: ['messages']
    })
    expect(catalog.map((entry) => entry.model)).toEqual(['model-a'])
  })

  it('coalesces shared Claude status reads and invalidates them across logout and login', async () => {
    await module.upsertProvider({ type: 'claude-shared' })
    const stored = (await repository.getSettings()).providers[0]
    const firstStatus = deferred<ClaudeSharedAuthStatus>()
    vi.mocked(claudeSharedAuth.getStatus).mockImplementationOnce(() => firstStatus.promise)

    const first = module.isProviderKeyUsable(stored)
    const second = module.isProviderKeyUsable(stored)
    expect(claudeSharedAuth.getStatus).toHaveBeenCalledOnce()
    firstStatus.resolve({ supported: true, authenticated: true })
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])

    await module.logoutClaudeShared()
    const disconnected = (await repository.getSettings()).providers[0]
    await expect(module.isProviderKeyUsable(disconnected)).resolves.toBe(false)
    expect(claudeSharedAuth.getStatus).toHaveBeenCalledOnce()

    await module.loginClaudeShared()
    const reconnected = (await repository.getSettings()).providers[0]
    await expect(module.isProviderKeyUsable(reconnected)).resolves.toBe(true)
    expect(claudeSharedAuth.getStatus).toHaveBeenCalledTimes(2)
  })

  it('cancels the correct authentication owners before deleting subscription records', async () => {
    await module.upsertProvider({ type: 'codex-isolated' })
    await module.deleteProvider('builtin-codex-subscription')
    expect(codexAuth.cancelLogin).toHaveBeenCalledOnce()

    await module.upsertProvider({ type: 'claude-isolated' })
    await module.upsertProvider({ type: 'claude-shared' })
    await module.deleteProvider('builtin-claude-shared')
    expect(claudeIsolatedAuth.cancelLogin).toHaveBeenCalledOnce()
    expect(claudeSharedAuth.cancelLogin).toHaveBeenCalledOnce()
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it('owns the single xAI OAuth provider lifecycle without persisting an access token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}))
    )
    await module.upsertProvider({ type: 'xai-subscription' })
    const stored = (await repository.getSettings()).providers[0]

    expect(stored).toMatchObject({
      id: 'builtin-xai-subscription',
      type: 'xai-subscription',
      name: 'xAI (Grok) OAuth',
      model: 'grok-4.7',
      apiEndpoints: ['messages', 'chat-completions', 'responses']
    })
    expect(stored.keyRef).toBeUndefined()
    await expect(module.beginXaiOAuthLogin()).resolves.toMatchObject({ userCode: 'GROK-1234' })
    await expect(module.waitXaiOAuthLogin()).resolves.toMatchObject({
      validation: { ok: true },
      accountEmail: 'researcher@example.com'
    })
    await expect(module.getXaiOAuthAccessToken()).resolves.toBe('access-token')

    await module.deleteProvider(stored.id)
    expect(xaiOAuth.logout).toHaveBeenCalledOnce()
    expect((await repository.getSettings()).providers).toEqual([])
  })

  it('does not apply an in-flight xAI validation after logout', async () => {
    await module.upsertProvider({ type: 'xai-subscription' })
    const pendingToken = deferred<{ token: string; keyRef?: string }>()
    vi.mocked(xaiOAuth.getAccessCredential).mockImplementationOnce(() => pendingToken.promise)

    const pending = module.validateProvider({ providerId: 'builtin-xai-subscription' })
    await vi.waitFor(() => expect(xaiOAuth.getAccessCredential).toHaveBeenCalledOnce())
    await module.logoutXaiOAuth()
    pendingToken.reject(new Error('Sign in to xAI (Grok) OAuth to continue.'))

    await expect(pending).resolves.toMatchObject({ ok: false, applied: false })
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidatedAt).toBeUndefined()
    expect(stored.lastValidationFailure).toBeUndefined()
  })

  it('exposes authentication lifecycle operations through the Module Interface', async () => {
    await module.upsertProvider({ type: 'codex-isolated' })

    module.cancelCodexLogin()
    expect(codexAuth.cancelLogin).toHaveBeenCalledOnce()
    await expect(module.loginIsolatedCodex()).resolves.toMatchObject({
      ok: true,
      category: 'ok',
      applied: true
    })

    await module.upsertProvider({ type: 'claude-isolated' })
    vi.mocked(claudeIsolatedAuth.loginIsolated).mockResolvedValueOnce({
      supported: true,
      authenticated: true
    })
    vi.mocked(claudeIsolatedAuth.loginIsolatedBrowser).mockResolvedValueOnce({
      supported: true,
      authenticated: false,
      cancelled: true,
      message: 'Sign-in cancelled.'
    })

    await expect(module.loginIsolatedClaude('setup-token')).resolves.toMatchObject({
      ok: true,
      category: 'ok',
      applied: true
    })
    await expect(module.loginIsolatedClaudeBrowser()).resolves.toMatchObject({
      ok: false,
      applied: false,
      cancelled: true
    })
    await module.cancelClaudeIsolatedLogin()
    expect(claudeIsolatedAuth.cancelLogin).toHaveBeenCalledOnce()

    module.cancelClaudeLogin()
    expect(claudeSharedAuth.cancelLogin).toHaveBeenCalledOnce()
  })

  it('cancels every provider login when its application owner is disposed', async () => {
    await module.dispose()

    expect(codexAuth.cancelLogin).toHaveBeenCalledOnce()
    expect(claudeIsolatedAuth.cancelLogin).toHaveBeenCalledOnce()
    expect(claudeSharedAuth.cancelLogin).toHaveBeenCalledOnce()
    expect(xaiOAuth.dispose).toHaveBeenCalledOnce()
  })

  it('waits for the xAI credential owner before completing disposal', async () => {
    let finish!: () => void
    vi.mocked(xaiOAuth.dispose).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const done = vi.fn()
    const closing = module.dispose().then(done)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    finish()
    await closing
    expect(done).toHaveBeenCalledOnce()
  })

  it('drains credential writes and releases both authentication owners after a cancelled quit', async () => {
    const lease = { settled: Promise.resolve(), release: vi.fn() }
    vi.mocked(xaiOAuth.quiesce).mockReturnValue(lease)
    const combined = module.quiesceAuthentication()
    await combined.settled
    combined.release()
    expect(lease.release).toHaveBeenCalledOnce()
    expect(xaiOAuth.quiesce).toHaveBeenCalledOnce()
  })

  it.each([
    { key: 'é'.repeat(8193) },
    { name: 'n'.repeat(129) },
    { catalogDraftToken: 't'.repeat(37) },
    { region: 'r'.repeat(129) }
  ])('rejects oversized refresh inputs before discovery', async (input) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      expect(
        await module.refreshProviderModels({
          draft: { type: 'official', vendorId: 'opencode', ...input }
        })
      ).toEqual({ ok: false, category: 'unknown', code: 'resource-limit' })
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns bounded failures for missing model catalogs', async () => {
    await expect(module.refreshProviderModels({ providerId: 'missing-provider' })).resolves.toEqual(
      {
        ok: false,
        category: 'unknown',
        code: 'stale',
        message: 'Provider not found.'
      }
    )

    await module.upsertProvider({
      type: 'custom',
      name: 'No catalog',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions']
    })
    const providerId = (await repository.getSettings()).providers[0].id
    await expect(module.refreshProviderModels({ providerId })).resolves.toEqual({
      ok: false,
      category: 'unknown',
      code: 'unsupported'
    })
  })

  it('probes a custom gateway over its own route under a foreign framework and persists health only', async () => {
    await repository.setAgentFramework('claude-code')
    // An incompatible pairing no longer short-circuits the probe. The endpoint is still tested over
    // its own declared route (framework-agnostic), the framework mismatch rides along as a flag,
    // and the outcome persists as endpoint health — never as an 'incompatible' failure that would
    // go stale the moment the framework changes.
    const probedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        probedUrls.push(String(input))
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      })
    )
    await module.upsertProvider({
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      key: 'secret-key',
      apiEndpoints: ['chat-completions']
    })
    const storedProvider = (await repository.getSettings()).providers[0]
    const result = await module.validateProvider({ providerId: storedProvider.id })
    expect(result).toMatchObject({
      ok: true,
      category: 'ok',
      applied: true,
      frameworkIncompatible: true
    })
    // The selected framework (Claude Code) speaks /v1/messages only; the probe must exercise the
    // provider's own /v1/chat/completions route, not the framework's. A verified endpoint pairs
    // its success with the specific route mismatch.
    expect(probedUrls).toEqual(['https://lab.example/v1/chat/completions'])
    expect(result.message).toContain('/v1/chat/completions')

    const saved = (await repository.getSettings()).providers[0]
    expect(saved.lastValidatedAt).toBeGreaterThan(0)
    expect(saved.lastValidatedTarget).toEqual({ model: 'lab-model', endpoint: 'chat-completions' })
    expect(saved.lastValidationFailure).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('probes an official vendor over its own route under a foreign framework and persists health only', async () => {
    await repository.setAgentFramework('claude-code')
    // Probe the Zen default's Chat Completions route even though Claude Code uses Messages.
    const probedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        probedUrls.push(String(input))
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      })
    )
    await module.upsertProvider({
      type: 'official',
      vendorId: 'opencode',
      name: 'Zen',
      key: 'synthetic-key'
    })
    const providerId = (await repository.getSettings()).providers[0].id

    const result = await module.validateProvider({ providerId })

    expect(result).toMatchObject({ ok: true, category: 'ok', frameworkIncompatible: true })
    expect(probedUrls).toEqual(['https://opencode.ai/zen/v1/chat/completions'])
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidatedAt).toBeGreaterThan(0)
    expect(stored.lastValidatedTarget).toEqual({
      model: module.toProviderView(stored).models[0],
      endpoint: 'chat-completions'
    })
    expect(stored.lastValidationFailure).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('keeps the actionable probe failure when an incompatible pairing also fails its probe', async () => {
    await repository.setAgentFramework('claude-code')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 })
      )
    )
    await module.upsertProvider({
      type: 'custom',
      name: 'Local',
      baseUrl: 'http://localhost:11434',
      model: 'qwen3:14b',
      apiEndpoints: ['chat-completions']
    })
    const providerId = (await repository.getSettings()).providers[0].id

    const result = await module.validateProvider({ providerId })

    expect(result).toMatchObject({ ok: false, category: 'auth', frameworkIncompatible: true })
    // A failed probe keeps its own category copy; the pairing message must not replace it.
    expect(result.message).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('keeps omitted model rows only on the same custom connection', async () => {
    const provider = {
      type: 'custom' as const,
      id: 'sample-gateway',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'original',
      localModels: [{ id: 'original', supportsImageInput: true }, { id: 'second' }]
    }
    const read = async (): Promise<StoredProvider> => (await repository.getSettings()).providers[0]
    await module.upsertProvider({ ...provider, localPresetId: 'ollama' })
    const edit = { type: provider.type, id: provider.id }
    await module.upsertProvider({ ...edit, localPresetId: null, model: 'replacement' })
    const switched = await read()
    expect(switched.model).toBe('replacement')
    expect(switched.localModels).toBeUndefined()

    await module.upsertProvider(provider)
    await module.upsertProvider({ ...edit, name: 'Renamed gateway' })
    expect((await read()).localModels).toEqual(provider.localModels)
    await module.upsertProvider({ ...edit, baseUrl: 'http://127.0.0.1:8000/v1', model: 'other' })
    const moved = await read()
    expect(moved.localModels).toBeUndefined()
    expect(moved.model).toBe('other')
  })

  it('moves a custom gateway between loopback and remote with matching key requirements', async () => {
    // A keyless loopback gateway saves; retargeting it at a remote host then requires a key again.
    await module.upsertProvider({
      type: 'custom',
      name: 'Gateway',
      baseUrl: 'http://localhost:11434',
      model: 'qwen3:14b',
      apiEndpoints: ['chat-completions']
    })
    const providerId = (await repository.getSettings()).providers[0].id
    await expect(
      module.upsertProvider({
        id: providerId,
        requireExisting: true,
        type: 'custom',
        name: 'Gateway',
        baseUrl: 'https://gateway.example/v1',
        model: 'qwen3:14b',
        apiEndpoints: ['chat-completions']
      })
    ).rejects.toThrow('API key is required for a custom provider.')

    // Relaxing a keyed remote gateway down to a loopback base keeps its stored key.
    await module.upsertProvider({
      id: providerId,
      requireExisting: true,
      type: 'custom',
      name: 'Gateway',
      baseUrl: 'https://gateway.example/v1',
      model: 'qwen3:14b',
      apiEndpoints: ['chat-completions'],
      key: 'sk-secret'
    })
    await module.upsertProvider({
      id: providerId,
      requireExisting: true,
      type: 'custom',
      name: 'Gateway',
      baseUrl: 'http://localhost:11434',
      model: 'qwen3:14b',
      apiEndpoints: ['chat-completions']
    })
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.baseUrl).toBe('http://localhost:11434')
    expect(stored.keyMask).toBeTruthy()
  })

  it('validates a Claude shared profile by its OAuth state under a foreign framework instead of probing', async () => {
    // claude-shared is framework-bound by credential, not endpoint. Under a foreign framework its
    // auth-status check owns the verdict; no pairing flag, no probe against a base URL it lacks,
    // and no stored failure that would hide the profile from selectors.
    await repository.setAgentFramework('opencode')
    await module.upsertProvider({ type: 'claude-shared' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const providerId = (await repository.getSettings()).providers[0].id

    const result = await module.validateProvider({ providerId })

    expect(result.frameworkIncompatible).toBeUndefined()
    expect(result.category).not.toBe('bad-url')
    expect(fetchMock).not.toHaveBeenCalled()
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidationFailure).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('persists SenseNova regions through the existing settings field without rewriting legacy records', async () => {
    await module.upsertProvider({
      type: 'official',
      vendorId: 'sensenova',
      name: 'SenseNova',
      key: 'synthetic-key'
    })
    const original = (await new SettingsRepository(dir).getSettings()).providers[0]
    expect(original.region).toBeUndefined()
    expect(
      module.resolveRuntimeTarget(
        original,
        { kind: 'provider-default' },
        getAgentFramework('codex')
      ).provider.baseUrl
    ).toBe('https://token.sensenova.cn')
    await module.upsertProvider({
      id: original.id,
      requireExisting: true,
      type: 'official',
      vendorId: 'sensenova',
      name: 'SenseNova',
      region: 'global'
    })
    const restored = (await new SettingsRepository(dir).getSettings()).providers[0]
    expect(restored).toMatchObject({ region: 'global', keyRef: original.keyRef })
    expect(
      module.resolveRuntimeTarget(
        restored,
        { kind: 'provider-default' },
        getAgentFramework('codex')
      ).provider.chatCompletionsBaseUrl
    ).toBe('https://token.sensenova.ai/v1')
  })

  it.each(['account', 'editor'] as const)(
    'discards a pending %s probe when only the Responses URL changes',
    async (source) => {
      await repository.setAgentFramework('open-science-agent')
      const catalog = (path: string): CatalogSnapshot => ({
        fetchedAt: 1,
        models: [{ id: 'model-a', routes: { responses: 'https://opencode.ai/' + path } }]
      })
      const account = {
        id: 'zen',
        type: 'official' as const,
        name: 'Zen',
        vendorId: 'opencode' as const,
        keyRef: 'plain:' + Buffer.from('fixture').toString('base64'),
        modelCatalog: catalog('first')
      }
      await repository.upsertProvider(account)
      const started = deferred<void>()
      const response = deferred<Response>()
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          started.resolve()
          return response.promise
        })
      )
      const probe = module.validateProvider(
        source === 'account'
          ? { providerId: account.id, model: 'model-a' }
          : {
              edit: {
                id: account.id,
                type: account.type,
                vendorId: account.vendorId,
                name: 'Edited'
              }
            }
      )
      await started.promise
      await repository.updateProviderModelCatalogIfTargetMatches(account, ['model-a'], {
        modelCatalog: catalog('second')
      })
      response.resolve(
        source === 'account'
          ? new Response(null, { status: 401 })
          : Response.json({
              object: 'response',
              id: 'test',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'OK' }]
                }
              ]
            })
      )
      expect(await probe).toMatchObject({ ok: source === 'editor', applied: false })
      expect((await repository.getSettings()).providers[0].lastValidationFailure).toBeUndefined()
    }
  )

  it('only discovers non-loopback HTTP gateway drafts with explicit local access', async () => {
    const draft = { type: 'custom' as const, baseUrl: 'http://gateway.test/v1', key: 'fixture' }
    const http = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'model-a' }] }))
    vi.stubGlobal('fetch', http)
    expect(await module.refreshProviderModels({ draft })).toMatchObject({
      ok: false,
      category: 'bad-url'
    })
    expect(http).not.toHaveBeenCalled()
    const result = await module.refreshProviderModels({ draft, allowInsecureHttp: true })
    expect(result).toMatchObject({ ok: true, models: ['model-a'] })
    expect(result.draftToken).toBeUndefined()
    expect(http).toHaveBeenCalledWith(
      'http://gateway.test/v1/models',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual'
      })
    )
    expect((await repository.getSettings()).providers).toHaveLength(0)
  })

  it('requires local HTTP access to refresh a saved preset on a non-loopback host', async () => {
    const providerId = 'sample-local'
    await repository.upsertProvider({
      id: providerId,
      type: 'custom',
      name: 'Sample Local',
      localPresetId: 'ollama',
      baseUrl: 'http://gateway.test/v1',
      keyRef: 'plain:' + Buffer.from('fixture').toString('base64'),
      model: 'model-a'
    })
    const http = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'model-b' }] }))
    vi.stubGlobal('fetch', http)
    expect(await module.refreshProviderModels({ providerId })).toMatchObject({
      ok: false,
      category: 'bad-url'
    })
    expect(http).not.toHaveBeenCalled()
    const result = await module.refreshProviderModels({ providerId, allowInsecureHttp: true })
    expect(result).toMatchObject({ ok: true, models: ['model-b'] })
    expect((await repository.getSettings()).providers[0].modelCatalog?.models).toMatchObject([
      { id: 'model-b' }
    ])
  })

  it('keeps the complete saved catalog when a cursor page lacks its end marker', async () => {
    await module.upsertProvider({
      id: 'anthropic',
      type: 'official',
      vendorId: 'anthropic',
      key: 'fixture'
    })
    const request = { providerId: 'anthropic' }
    const http = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'previous' }], has_more: false }))
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: 'first' }], has_more: true, last_id: 'first' })
      )
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'second' }] }))
    vi.stubGlobal('fetch', http)
    expect((await module.refreshProviderModels(request)).ok).toBe(true)
    const before = (await repository.getSettings()).providers[0]
    expect(await module.refreshProviderModels(request)).toMatchObject({
      ok: false,
      code: 'invalid-response'
    })
    expect(http.mock.calls[2][0]).toContain('after_id=first')
    const saved = (await new SettingsRepository(dir).getSettings()).providers[0]
    expect(saved.modelCatalog).toEqual(before.modelCatalog)
    expect(saved.fetchedModels).toEqual(['previous'])
    expect(saved.modelCatalogStatus?.code).toBe('invalid-response')
  })

  it.each(['save', 'validated save'] as const)(
    'keeps the completed refresh when an older preview reaches %s',
    async (operation) => {
      const account = {
        id: 'p',
        type: 'official' as const,
        vendorId: 'deepseek' as const,
        name: 'DeepSeek'
      }
      // Re-entering the same legacy credential produces a new encrypted reference for the same target.
      await repository.upsertProvider({
        ...account,
        keyRef: 'plain:' + Buffer.from('fixture').toString('base64')
      })
      const edit = {
        ...account,
        name: 'Renamed',
        key: operation === 'save' ? 'fixture' : undefined,
        expectedConfigRevision: 0,
        requireExisting: true
      }
      const previewModels = Response.json({ data: [{ id: 'deepseek-v4-pro' }] })
      const savedModels = Response.json({ data: [{ id: 'deepseek-flash' }] })
      const validating = deferred<void>()
      const validated = deferred<Response>()
      const http = vi
        .fn(async (url: string) => {
          if (url.endsWith('/models')) return savedModels
          validating.resolve()
          return validated.promise
        })
        .mockResolvedValueOnce(previewModels)
      vi.stubGlobal('fetch', http)
      const preview = await module.refreshProviderModels({ providerId: account.id, draft: edit })
      expect(preview.draftToken).toBeTruthy()
      const request = { ...edit, catalogDraftToken: preview.draftToken }
      const saving =
        operation === 'validated save' ? module.saveValidatedProvider(request) : undefined
      if (saving) await validating.promise
      const latest = await module.refreshProviderModels({ providerId: account.id })
      expect(latest.models).toEqual(['deepseek-flash'])
      const refreshed = (await repository.getSettings()).providers[0]
      if (saving) {
        validated.resolve(
          Response.json({
            id: 'ok',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            content: [{ type: 'text', text: 'OK' }],
            role: 'assistant',
            type: 'message',
            usage: { input_tokens: 1, output_tokens: 1 }
          })
        )
        expect(await saving).toMatchObject({
          providerId: account.id,
          validation: { ok: true, applied: false }
        })
        expect((await repository.getSettings()).providers[0].lastValidatedAt).toBe(
          refreshed.lastValidatedAt
        )
      } else {
        await module.upsertProvider(request)
      }
      expect((await new SettingsRepository(dir).getSettings()).providers[0]).toMatchObject({
        name: edit.name,
        fetchedModels: latest.models,
        modelCatalog: refreshed.modelCatalog,
        modelCatalogStatus: refreshed.modelCatalogStatus
      })
    }
  )

  it('persists an ongoing refresh even when a concurrent draft preview is abandoned', async () => {
    const account = { id: 'p', type: 'official' as const, vendorId: 'deepseek' as const }
    await module.upsertProvider({ ...account, key: 'fixture' })
    const started = deferred<void>(),
      response = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(() => {
          started.resolve()
          return response.promise
        })
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'preview' }] }))
    )
    const saving = module.refreshProviderModels({ providerId: account.id })
    await started.promise
    const preview = await module.refreshProviderModels({
      providerId: account.id,
      draft: { ...account, name: 'Renamed' }
    })
    expect(preview.draftToken).toBeTruthy()
    response.resolve(Response.json({ data: [{ id: 'saved' }] }))
    await expect(saving).resolves.toMatchObject({ ok: true, models: ['saved'] })
    expect((await new SettingsRepository(dir).getSettings()).providers[0].fetchedModels).toEqual([
      'saved'
    ])
  })

  it.each([
    [401, 'authentication'],
    [429, 'rate-limit'],
    [200, 'invalid-response']
  ] as const)(
    'retains the saved xAI catalog and records %s discovery failures',
    async (status, code) => {
      await module.upsertProvider({ type: 'xai-subscription' })
      const account = (await repository.getSettings()).providers[0]
      await repository.updateProviderModelCatalogIfTargetMatches(account, ['grok-saved'])
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ data: [{ id: 'image-model' }] }, { status }))
      )
      const result = await module.refreshProviderModels({ providerId: account.id })
      expect(result).toMatchObject({ ok: false, code, catalogStatus: { ok: false, code, status } })
      expect((await new SettingsRepository(dir).getSettings()).providers[0]).toMatchObject({
        fetchedModels: ['grok-saved'],
        modelCatalogStatus: { ok: false, code, status }
      })
    }
  )

  it('discards a model catalog fetched for a provider target changed during refresh', async () => {
    await module.upsertProvider({
      type: 'official',
      name: 'DeepSeek',
      vendorId: 'deepseek',
      model: 'deepseek-v4-pro',
      key: 'old-key'
    })
    const original = (await repository.getSettings()).providers[0]
    const requestStarted = deferred<void>()
    const response = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        requestStarted.resolve()
        return response.promise
      })
    )

    const refresh = module.refreshProviderModels({ providerId: original.id })
    await requestStarted.promise
    await module.upsertProvider({
      id: original.id,
      requireExisting: true,
      type: 'official',
      name: 'OpenAI replacement',
      vendorId: 'openai',
      key: 'new-key'
    })
    const edited = (await repository.getSettings()).providers[0]
    response.resolve(Response.json({ data: [{ id: 'deepseek-v5' }] }))

    await expect(refresh).resolves.toMatchObject({ ok: false })
    await expect(repository.getSettings()).resolves.toMatchObject({
      providers: [
        expect.objectContaining({
          id: original.id,
          name: 'OpenAI replacement',
          vendorId: 'openai',
          keyRef: edited.keyRef
        })
      ]
    })
    expect((await repository.getSettings()).providers[0].fetchedModels).toBeUndefined()
  })

  it('preserves provider edits and rejects a refresh started before the saved revision changed', async () => {
    await module.upsertProvider({
      type: 'official',
      name: 'DeepSeek',
      vendorId: 'deepseek',
      key: 'old-key'
    })
    const original = (await repository.getSettings()).providers[0]
    const requestStarted = deferred<void>()
    const response = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        requestStarted.resolve()
        return response.promise
      })
    )

    const refresh = module.refreshProviderModels({ providerId: original.id })
    await requestStarted.promise
    await module.upsertProvider({
      id: original.id,
      requireExisting: true,
      type: 'official',
      name: 'Renamed DeepSeek',
      vendorId: 'deepseek'
    })
    response.resolve(Response.json({ data: [{ id: 'deepseek-v5' }] }))

    await expect(refresh).resolves.toMatchObject({ ok: false, code: 'stale' })
    const saved = await repository.getSettings()
    expect(saved).toMatchObject({
      providers: [
        expect.objectContaining({
          id: original.id,
          name: 'Renamed DeepSeek',
          keyRef: original.keyRef
        })
      ]
    })
    expect(saved.providers[0].fetchedModels).toEqual(original.fetchedModels)
    expect(saved.providers[0].modelCatalog).toEqual(original.modelCatalog)
  })

  it.each([
    { vendorId: 'deepseek', model: 'deepseek-v4-pro', preserved: false },
    { vendorId: 'anthropic', model: 'claude-opus-5', preserved: false }
  ] as const)(
    'resolves configured models after catalog refresh for $vendorId',
    async ({ vendorId, model, preserved }) => {
      await module.upsertProvider({
        type: 'official',
        name: vendorId,
        vendorId,
        key: 'key'
      })
      const providerId = (await repository.getSettings()).providers[0].id
      await module.setActiveProvider(providerId, model)
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ data: [{ id: 'replacement-model' }], has_more: false })
          )
      )

      await expect(module.refreshProviderModels({ providerId })).resolves.toMatchObject({
        ok: true,
        models: ['replacement-model']
      })
      const settings = await repository.getSettings()
      const provider = settings.providers[0]
      expect(settings.activeModel).toBe(model)

      let outcome: string
      try {
        const target = module.resolveRuntimeTarget(
          provider,
          { kind: 'configured', requestedModel: settings.activeModel },
          getAgentFramework('claude-code')
        )
        outcome = `resolved ${target.effectiveModel}`
      } catch (error) {
        outcome = error instanceof Error ? error.message : String(error)
      }

      expect(outcome).toBe(
        preserved
          ? `resolved ${model}`
          : `The configured model is no longer available from provider "${vendorId}": "${model}". Pick another model in Settings → Model.`
      )
    }
  )

  it('does not recreate a provider deleted while its model catalog refresh is pending', async () => {
    await module.upsertProvider({
      type: 'official',
      name: 'DeepSeek',
      vendorId: 'deepseek',
      key: 'old-key'
    })
    const providerId = (await repository.getSettings()).providers[0].id
    const requestStarted = deferred<void>()
    const response = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        requestStarted.resolve()
        return response.promise
      })
    )

    const refresh = module.refreshProviderModels({ providerId })
    await requestStarted.promise
    await module.deleteProvider(providerId)
    response.resolve(Response.json({ data: [{ id: 'deepseek-v5' }] }))

    await expect(refresh).resolves.toMatchObject({ ok: false })
    await expect(repository.getSettings()).resolves.toMatchObject({ providers: [] })
  })

  it.each(['contextWindow', 'maxInputTokens', 'maxOutputTokens'] as const)(
    'rejects an invalid %s on an unsaved validation draft',
    async (field) => {
      await expect(
        module.validateProvider({
          draft: {
            type: 'custom',
            baseUrl: 'https://lab.example/v1',
            model: 'lab-model',
            key: 'secret-key',
            apiEndpoints: ['chat-completions'],
            [field]: 0
          }
        })
      ).rejects.toThrow(/positive whole number of tokens/)
    }
  )
})

await configureTestElectronHost(await import('electron'))
