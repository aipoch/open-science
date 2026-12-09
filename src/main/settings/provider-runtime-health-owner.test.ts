import type { CatalogSnapshot } from '@aipoch/providers'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessagesBridge } from './messages-bridge'
import { ResponsesToChatCompletionsBridge } from './responses-to-chat-completions-bridge'
import { NativeResponsesCompatibilityProxy } from './native-responses-compatibility'
import { ChatCompletionsCompatibilityBridge } from './chat-completions-compatibility'
import { BackendRoutePlanner } from './backend-route-planner'
import { ProtocolForwardingBridge } from './protocol-forwarding-bridge'
import { ProviderTransportOwner } from './provider-transport-owner'
import { SettingsRepository } from './repository'
import { providerValidationFailed } from '../../shared/settings-runtime'
import { ProviderRuntimeHealthOwner } from './provider-runtime-health-owner'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import { getAgentFramework } from '../agent-framework'
import type { StoredProvider } from './types'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (s: Buffer) => s.toString()
  }
}))

let dir: string
let repository: SettingsRepository
const projection = new ProviderRuntimeProjectionOwner()
const original: StoredProvider = {
  id: 'gateway',
  type: 'custom',
  name: 'Gateway',
  baseUrl: 'http://localhost:9999/v1',
  model: 'model-a',
  apiEndpoints: ['chat-completions'],
  configRevision: 1,
  lastValidatedAt: 1,
  lastValidatedTarget: { model: 'model-a', endpoint: 'chat-completions' }
}
const target = (
  provider = original
): ReturnType<ProviderRuntimeProjectionOwner['resolveRuntimeTarget']> =>
  projection.resolveRuntimeTarget(provider, { kind: 'configured' }, getAgentFramework('opencode'))
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'provider-health-'))
  repository = new SettingsRepository(dir)
  await repository.upsertProvider(original)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('ProviderRuntimeHealthOwner', () => {
  it('does not apply a late model failure after a scoped ACP recovery', async () => {
    const oldTarget = target()
    await repository.updateProviderValidationIfTargetMatches(
      original.id,
      () => true,
      { ok: true, category: 'ok' },
      {
        model: 'model-a',
        endpoint: 'chat-completions',
        frameworkId: 'opencode',
        route: 'opencode-openai'
      }
    )
    const before = await repository.getSettings()
    await new ProviderRuntimeHealthOwner(repository, projection).observe(oldTarget, {
      category: 'model-not-found',
      status: 404,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it('makes a verified gateway unavailable and publishes after a runtime authentication rejection', async () => {
    const published = vi.fn(async () => {
      expect(providerValidationFailed((await repository.getSettings()).providers[0])).toBe(true)
    })
    const owner = new ProviderRuntimeHealthOwner(repository, projection, published)
    await owner.observe(target(), {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    const stored = (await repository.getSettings()).providers[0]
    expect(stored.lastValidationFailure).toMatchObject({ category: 'auth', status: 401 })
    expect(stored.lastValidationFailure?.target).toBeUndefined()
    expect(published).toHaveBeenCalledOnce()
  })
  it('applies failures from a retained official connection across renames and fences a vendor round trip', async () => {
    const account: StoredProvider = {
      id: 'account',
      name: 'Account',
      type: 'official',
      vendorId: 'deepseek',
      configRevision: 1
    }
    await repository.upsertProvider(account)
    const connected = target(account)
    const owner = new ProviderRuntimeHealthOwner(repository, projection)
    const edit = (
      name: string,
      vendorId: StoredProvider['vendorId'],
      revision: number
    ): ReturnType<SettingsRepository['upsertProvider']> =>
      repository.upsertProvider({ ...account, name, vendorId }, account.id, {
        expectedConfigRevision: revision
      })
    const failure = {
      category: 'auth',
      status: 401,
      startedAt: Date.now(),
      endpoint: 'chat-completions'
    } as const
    await edit('Renamed', 'deepseek', 1)
    await edit('Renamed again', 'deepseek', 2)
    await owner.observe(connected, failure)
    expect(
      (await repository.getSettings()).providers.find((p) => p.id === account.id)
        ?.lastValidationFailure?.status
    ).toBe(401)
    await edit('Changed', 'anthropic', 3)
    await edit('Restored', 'deepseek', 4)
    await edit('Renamed again', 'deepseek', 5)
    await owner.observe(connected, failure)
    expect(
      (await repository.getSettings()).providers.find((p) => p.id === account.id)
        ?.lastValidationFailure
    ).toBeUndefined()
  })

  it.each([
    ['messages', 'auth', 401],
    ['responses', 'model-not-found', 404],
    ['chat-completions', 'auth', 403]
  ] as const)(
    'applies %s failures only from the current catalog route',
    async (endpoint, category, status) => {
      const catalog = (path: string): CatalogSnapshot => ({
        fetchedAt: 1,
        models: [{ id: 'model-a', routes: { [endpoint]: 'https://opencode.ai/' + path } }]
      })
      const account: StoredProvider = {
        id: 'zen',
        type: 'official',
        vendorId: 'opencode',
        name: 'Zen',
        configRevision: 1,
        modelCatalog: catalog('first')
      }
      await repository.upsertProvider(account)
      const connected = target(account)
      await repository.updateProviderModelCatalogIfTargetMatches(account, ['model-a'], {
        modelCatalog: catalog('second')
      })
      const current = (await repository.getSettings()).providers.find(
        ({ id }) => id === account.id
      )!
      const published = vi.fn()
      const health = new ProviderRuntimeHealthOwner(repository, projection, published)
      const failure = { model: 'model-a', endpoint, category, status, startedAt: Date.now() }
      await health.observe(connected, failure)
      expect(published).not.toHaveBeenCalled()
      expect(
        (await repository.getSettings()).providers.find(({ id }) => id === account.id)
      ).toEqual(current)
      await health.observe(target(current), failure)
      expect(published).toHaveBeenCalledOnce()
    }
  )

  it('does not invalidate a replacement configuration when an old request fails late', async () => {
    const oldTarget = target()
    await repository.upsertProvider({ ...original, model: 'model-b' }, original.id, {
      expectedConfigRevision: 1
    })
    const before = await repository.getSettings()
    const published = vi.fn()
    await new ProviderRuntimeHealthOwner(repository, projection, published).observe(oldTarget, {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
    expect(published).not.toHaveBeenCalled()
  })
  it('keeps a newer explicit successful validation when an earlier request fails late', async () => {
    const oldTarget = target()
    await repository.updateProviderValidationIfTargetMatches(
      original.id,
      () => true,
      { ok: true, category: 'ok' },
      { model: 'model-a', endpoint: 'chat-completions' }
    )
    const before = await repository.getSettings()
    await new ProviderRuntimeHealthOwner(repository, projection).observe(oldTarget, {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it.each([
    ['custom', 401, 'invalid_api_key', true],
    ['custom', 403, 'invalid_api_key', true],
    ['official', 401, 'invalid_api_key', true],
    ['official', 403, 'invalid_api_key', true],
    ['custom', 403, 'content_policy_violation', false],
    ['custom', 403, 'permission_denied', false]
  ] as const)(
    'updates %s account health after HTTP %s (%s) only for confirmed credential failures',
    async (type, status, code, invalidCredentials) => {
      const provider: StoredProvider =
        type === 'custom' ? original : { ...original, type, vendorId: 'openai', model: 'gpt-5.4' }
      await repository.upsertProvider(provider)
      const active = target(provider)
      const published = vi.fn()
      const health = new ProviderRuntimeHealthOwner(repository, projection, published)
      const transports = new ProviderTransportOwner({
        onProviderFailure: (source, failure) => health.observe(source, failure),
        createProtocolForwardingBridge: (targets, initial) =>
          new ProtocolForwardingBridge(targets, initial, async () =>
            Response.json({ error: { code, message: 'Request rejected' } }, { status })
          )
      })
      const generation = await transports.acquire({
        activeTarget: active,
        plan: {
          modelRoute: 'opencode-openai',
          backendProviderId: provider.id,
          providerModelCatalog: [],
          transport: { kind: 'opencode-openai', targets: [{ id: 'target', target: active }] }
        }
      })
      try {
        const resolved = generation.provider!
        const response = await fetch(`${resolved.chatCompletionsBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${resolved.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] })
        })
        expect(response.status).toBe(400)
        expect(response.headers.get('x-open-science-upstream-status')).toBe(String(status))
        expect(providerValidationFailed((await repository.getSettings()).providers[0])).toBe(
          invalidCredentials
        )
        expect(published).toHaveBeenCalledTimes(invalidCredentials ? 1 : 0)
      } finally {
        await generation.release()
      }
    }
  )

  it('ignores a credential replacement that preserves the configuration revision', async () => {
    await repository.upsertProvider({
      ...original,
      keyRef: 'enc:' + Buffer.from('replacement').toString('base64')
    })
    const before = await repository.getSettings()
    await new ProviderRuntimeHealthOwner(repository, projection).observe(target(), {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
  })

  it.each([401, 403])(
    'retains provider identity through Claude route planning for upstream %s',
    async (status) => {
      const provider: StoredProvider = { ...original, apiEndpoints: ['messages'] }
      await repository.upsertProvider(provider)
      const framework = getAgentFramework('claude-code')
      const active = projection.resolveRuntimeTarget(provider, { kind: 'configured' }, framework)
      const plan = new BackendRoutePlanner({ providers: projection }).planBackend({
        settings: await repository.getSettings(),
        frameworkId: framework.id,
        target: active,
        effortIntent: 'default',
        conversationSkillImportEnabled: false
      })
      const published = vi.fn()
      const health = new ProviderRuntimeHealthOwner(repository, projection, published)
      const transports = new ProviderTransportOwner({
        onProviderFailure: (source, failure) => health.observe(source, failure),
        createMessagesBridge: (targets, initial) =>
          new MessagesBridge(targets, initial, async () =>
            Response.json({ error: { message: 'invalid key' } }, { status })
          )
      })
      const generation = await transports.acquire({ activeTarget: active, plan })
      try {
        const config = generation.providerConfiguration!
        const response = await fetch(`${config.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { ...config.headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: provider.model,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'Hi' }]
          })
        })
        expect(response.status).toBe(400)
        expect(providerValidationFailed((await repository.getSettings()).providers[0])).toBe(true)
        expect(published).toHaveBeenCalledOnce()
      } finally {
        await generation.release()
      }
    }
  )

  it.each([
    ['codex', 'chat-completions', 401],
    ['codex', 'chat-completions', 403],
    ['codex', 'responses', 401],
    ['codex', 'responses', 403],
    ['codebuddy', 'chat-completions', 401],
    ['codebuddy', 'chat-completions', 403],
    ['codebuddy', 'responses', 401],
    ['codebuddy', 'responses', 403],
    ['codebuddy', 'messages', 401],
    ['codebuddy', 'messages', 403],
    ['opencode', 'messages', 401],
    ['opencode', 'messages', 403]
  ] as const)(
    'publishes confirmed failures through %s / %s for upstream %s',
    async (frameworkId, endpoint, status) => {
      const provider: StoredProvider = { ...original, apiEndpoints: [endpoint] }
      await repository.upsertProvider(provider)
      const framework = getAgentFramework(frameworkId)
      const active = projection.resolveRuntimeTarget(provider, { kind: 'configured' }, framework)
      const plan = new BackendRoutePlanner({ providers: projection }).planBackend({
        settings: await repository.getSettings(),
        frameworkId,
        target: active,
        effortIntent: 'default',
        conversationSkillImportEnabled: false
      })
      const published = vi.fn()
      const health = new ProviderRuntimeHealthOwner(repository, projection, published)
      const upstream = async (): Promise<Response> =>
        Response.json({ error: { message: 'invalid key' } }, { status })
      const transports = new ProviderTransportOwner({
        onProviderFailure: (source, failure) => health.observe(source, failure),
        createProtocolForwardingBridge: (targets, initial) =>
          new ProtocolForwardingBridge(targets, initial, upstream),
        createMessagesBridge: (targets, initial) => new MessagesBridge(targets, initial, upstream),
        createResponsesToChatCompletionsBridge: (source, options) =>
          new ResponsesToChatCompletionsBridge(source, upstream, options),
        createNativeResponsesProxy: (source) =>
          new NativeResponsesCompatibilityProxy(source, upstream),
        createChatCompletionsCompatibilityBridge: (source) =>
          new ChatCompletionsCompatibilityBridge(source, upstream)
      })
      const generation = await transports.acquire({ activeTarget: active, plan })
      try {
        const bridge = generation.responsesConnection
        const local = generation.provider
        const url = bridge
          ? `${bridge.baseUrl}/responses`
          : endpoint === 'messages' && frameworkId === 'opencode'
            ? `${local!.baseUrl}/v1/messages`
            : `${local!.chatCompletionsBaseUrl}/chat/completions`
        const key = bridge?.token ?? local?.key
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key}`,
            'x-api-key': key ?? '',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: 'model-a',
            input: 'Hi',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'Hi' }]
          })
        })
        await response.text()
        expect(providerValidationFailed((await repository.getSettings()).providers[0])).toBe(true)
        expect(published).toHaveBeenCalledOnce()
      } finally {
        await generation.release()
      }
    }
  )

  it('limits missing-model failures to the actual model and protocol, including background models', async () => {
    await new ProviderRuntimeHealthOwner(repository, projection).observe(target(), {
      category: 'model-not-found',
      status: 404,
      startedAt: 2,
      model: 'background-mini',
      endpoint: 'chat-completions'
    })
    const stored = (await repository.getSettings()).providers[0]
    expect(
      providerValidationFailed(stored, { model: 'background-mini', endpoint: 'chat-completions' })
    ).toBe(true)
    expect(
      providerValidationFailed(stored, { model: 'model-a', endpoint: 'chat-completions' })
    ).toBe(false)
    expect(
      providerValidationFailed(stored, { model: 'background-mini', endpoint: 'messages' })
    ).toBe(false)
  })

  it('does not recreate a deleted provider on a late failure', async () => {
    await repository.deleteProvider(original.id)
    const published = vi.fn()
    await new ProviderRuntimeHealthOwner(repository, projection, published).observe(target(), {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect((await repository.getSettings()).providers).toHaveLength(0)
    expect(published).not.toHaveBeenCalled()
  })
  it('never narrows an existing account authentication failure on a later model error', async () => {
    const health = new ProviderRuntimeHealthOwner(repository, projection)
    await health.observe(target(), {
      category: 'auth',
      status: 401,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    const before = await repository.getSettings()
    await health.observe(target(), {
      category: 'model-not-found',
      status: 404,
      startedAt: Date.now() + 1,
      model: 'other',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
    expect(
      providerValidationFailed((await repository.getSettings()).providers[0], {
        model: 'model-a',
        endpoint: 'chat-completions'
      })
    ).toBe(true)
  })
  it('keeps independent model failures when another model is validated successfully', async () => {
    const health = new ProviderRuntimeHealthOwner(repository, projection)
    const failure = {
      category: 'model-not-found' as const,
      status: 404,
      startedAt: 2,
      endpoint: 'chat-completions' as const
    }
    await health.observe(target(), { ...failure, model: 'model-a' })
    await health.observe(target(), { ...failure, model: 'model-b' })
    let stored = (await repository.getSettings()).providers[0]
    expect(
      providerValidationFailed(stored, { model: 'model-a', endpoint: 'chat-completions' })
    ).toBe(true)
    expect(
      providerValidationFailed(stored, { model: 'model-b', endpoint: 'chat-completions' })
    ).toBe(true)
    await repository.updateProviderValidationIfTargetMatches(
      original.id,
      () => true,
      { ok: true, category: 'ok' },
      { model: 'model-a', endpoint: 'chat-completions' }
    )
    await health.observe(target(), { ...failure, model: 'model-c' })
    stored = (await repository.getSettings()).providers[0]
    expect(
      providerValidationFailed(stored, { model: 'model-a', endpoint: 'chat-completions' })
    ).toBe(false)
    expect(
      providerValidationFailed(stored, { model: 'model-b', endpoint: 'chat-completions' })
    ).toBe(true)
    expect(
      providerValidationFailed(stored, { model: 'model-c', endpoint: 'chat-completions' })
    ).toBe(true)
    await health.observe(target(), { ...failure, model: 'model-c', startedAt: Date.now() + 1 })
    stored = (await repository.getSettings()).providers[0]
    expect(
      providerValidationFailed(stored, { model: 'model-c', endpoint: 'chat-completions' })
    ).toBe(true)
  })
  it('does not undo an earlier model recovery after a different model was also validated', async () => {
    const health = new ProviderRuntimeHealthOwner(repository, projection)
    for (const model of ['model-a', 'model-b']) {
      await repository.updateProviderValidationIfTargetMatches(
        original.id,
        () => true,
        { ok: true, category: 'ok' },
        { model, endpoint: 'chat-completions' }
      )
    }
    const before = await repository.getSettings()
    await health.observe(target(), {
      category: 'model-not-found',
      status: 404,
      startedAt: 2,
      model: 'model-a',
      endpoint: 'chat-completions'
    })
    expect(await repository.getSettings()).toEqual(before)
  })
})

await configureTestElectronHost(await import('electron'))
