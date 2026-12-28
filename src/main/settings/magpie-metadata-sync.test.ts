import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildConfiguredModelCatalog } from '../../shared/configured-model-catalog'
import type { ProviderDraft } from '../../shared/settings'
import {
  resolveReasoningEffortControl,
  resolveReasoningEffortValue
} from '../../shared/reasoning-effort'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { getAgentFramework } from '../agent-framework'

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
await configureTestElectronHost(await import('electron'))

describe('Magpie local preset metadata sync and override layering', () => {
  let dir: string
  let repository: InstanceType<typeof SettingsRepository>
  let module: InstanceType<typeof ProviderAccountsModule>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'osci-magpie-sync-'))
    repository = new SettingsRepository(dir)
    let seq = 0
    module = new ProviderAccountsModule({
      repository,
      storageRoot: dir,
      userClaudeDir: join(dir, 'user-claude'),
      userCodexDir: join(dir, 'user-codex'),
      allocateSettingsIdSequence: () => ++seq,
      resolveCodeBuddyExecutable: async () => 'test-codebuddy',
      resolveCodexExecutable: vi.fn(async () => '/codex-acp'),
      resolveCodexProxyEnvironment: vi.fn(async () => undefined),
      runClaudeSubscriptionProbe: vi.fn(async () => ({ ok: true, category: 'ok' as const }))
    })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  it('syncs full Magpie model metadata on draft refresh, persists via draftToken, and projects per-model capabilities', async () => {
    const reasoningLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'openai/gpt-5.4',
              display_name: 'GPT-5.4',
              context_window: 1_000_000,
              max_output_tokens: 128_000,
              reasoning: true,
              reasoning_levels: reasoningLevels,
              modalities: { input: ['text', 'image', 'video', 'audio'] }
            },
            {
              id: 'local/text-only',
              display_name: 'Text Only',
              context_length: 128_000,
              max_output_tokens: 8_192,
              reasoning: false,
              modalities: { input: ['text'] }
            },
            {
              id: 'local/sparse-model'
            }
          ]
        })
      }
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const refresh = await module.refreshProviderModels({
      draft: {
        type: 'custom',
        localPresetId: 'magpie',
        name: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiEndpoints: ['chat-completions']
      }
    })

    expect(refresh.ok).toBe(true)
    expect(refresh.draftToken).toBeTruthy()
    expect(refresh.catalog?.models).toHaveLength(3)
    expect(refresh.catalog?.models[0]).toMatchObject({
      id: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportsImageInput: true,
      reasoningEffort: { supported: true, values: reasoningLevels }
    })

    await module.upsertProvider({
      type: 'custom',
      localPresetId: 'magpie',
      name: 'Magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiEndpoints: ['chat-completions'],
      model: 'openai/gpt-5.4',
      localModels: [
        { id: 'openai/gpt-5.4' },
        { id: 'local/text-only' },
        { id: 'local/sparse-model', contextWindow: 65_536, maxOutputTokens: 4_096 }
      ],
      catalogDraftToken: refresh.draftToken
    })

    const saved = (await repository.getSettings()).providers[0]
    expect(saved.modelCatalog?.models).toHaveLength(3)

    const framework = getAgentFramework('open-science-agent')
    const visionTarget = module.resolveRuntimeTarget(
      saved,
      { kind: 'required', model: 'openai/gpt-5.4' },
      framework
    )
    expect(visionTarget.provider).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportsImageInput: true
    })
    const effortProfile = visionTarget.reasoningEffortProfile
    const { options } = resolveReasoningEffortControl('default', effortProfile)
    expect(options.map(({ value }) => value)).toEqual(reasoningLevels)
    for (const option of options)
      expect(resolveReasoningEffortValue(option.intent, effortProfile)).toBe(option.value)

    const textTarget = module.resolveRuntimeTarget(
      saved,
      { kind: 'required', model: 'local/text-only' },
      framework
    )
    expect(textTarget.provider).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsImageInput: false
    })
    expect(textTarget.reasoningEffortProfile).toEqual({ supported: false })

    const sparseTarget = module.resolveRuntimeTarget(
      saved,
      { kind: 'required', model: 'local/sparse-model' },
      framework
    )
    expect(sparseTarget.provider).toMatchObject({
      contextWindow: 65_536,
      maxOutputTokens: 4_096,
      supportsImageInput: false
    })

    const catalogEntries = buildConfiguredModelCatalog({
      providers: [module.toProviderView(saved)],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['chat-completions']
    })
    expect(
      catalogEntries.find((entry) => entry.model === 'openai/gpt-5.4')?.supportsImageInput
    ).toBe(true)
    expect(
      catalogEntries.find((entry) => entry.model === 'local/text-only')?.supportsImageInput
    ).toBe(false)
  })

  it('retires old synced models on a saved refresh after changing the address without a preview', async () => {
    const originalUrl = 'http://127.0.0.1:3425/v1'
    const nextUrl = 'http://127.0.0.1:3426/v1'
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.endsWith('/models')) {
          const data = url.startsWith(originalUrl)
            ? [{ id: 'retired', context_window: 1_000_000 }, { id: 'overridden' }]
            : [{ id: 'new-model' }]
          return Response.json({ data })
        }
        return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
      })
    )
    const draft: ProviderDraft = {
      type: 'custom',
      localPresetId: 'magpie',
      name: 'Magpie',
      baseUrl: originalUrl,
      apiEndpoints: ['chat-completions'],
      model: 'retired',
      localModels: [
        { id: 'retired' },
        { id: 'overridden', contextWindow: 80_000 },
        { id: 'manual-model' }
      ]
    }
    const preview = await module.refreshProviderModels({ draft })
    expect(preview.draftToken).toBeTruthy()
    await module.upsertProvider({ ...draft, catalogDraftToken: preview.draftToken })
    const { id } = (await repository.getSettings()).providers[0]
    await repository.setActiveProvider(id, 'retired')

    const save = await module.saveValidatedProvider({
      ...draft,
      id,
      baseUrl: nextUrl,
      requireExisting: true
    })
    expect(save.providerId).toBe(id)
    const reloaded = await new SettingsRepository(dir).getSettings()
    expect(reloaded.providers[0]).toMatchObject({
      baseUrl: nextUrl,
      fetchedModels: ['retired', 'overridden']
    })
    expect(reloaded.providers[0].modelCatalog).toBeUndefined()

    expect(await module.refreshProviderModels({ providerId: id })).toMatchObject({
      ok: true,
      models: ['new-model']
    })
    const refreshed = await repository.getSettings()
    expect(refreshed.activeModel).toBe('new-model')
    expect(refreshed.providers[0]).toMatchObject({
      model: 'new-model',
      localModels: [
        { id: 'overridden', contextWindow: 80_000 },
        { id: 'manual-model' },
        { id: 'new-model' }
      ]
    })
  })

  it('reloads an empty Magpie catalog without restoring its retired default model', async () => {
    let models = ['retired-model']
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: models.map((id) => ({ id })) }))
    )
    const draft: ProviderDraft = {
      type: 'custom',
      localPresetId: 'magpie',
      name: 'Magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiEndpoints: ['chat-completions'],
      localModels: [{ id: 'retired-model' }]
    }
    const preview = await module.refreshProviderModels({ draft })
    await module.upsertProvider({ ...draft, catalogDraftToken: preview.draftToken })
    const { id } = (await repository.getSettings()).providers[0]
    await repository.setActiveProvider(id, 'retired-model')

    models = []
    expect(await module.refreshProviderModels({ providerId: id })).toMatchObject({
      ok: true,
      models: []
    })
    const settings = await new SettingsRepository(dir).getSettings()
    const [saved] = settings.providers
    expect(saved).toMatchObject({ localModels: [], modelCatalog: { models: [] } })
    expect(saved.model).toBeUndefined()
    expect(settings.activeModel).toBeUndefined()
    expect(() =>
      module.resolveRuntimeTarget(
        saved,
        { kind: 'required', model: 'retired-model' },
        getAgentFramework('open-science-agent')
      )
    ).toThrow('no longer available')
  })

  it('saves and reopens an empty Magpie editor draft without a model', async () => {
    let catalogIds = ['retired-model']
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: catalogIds.map((id) => ({ id })) }))
    )
    const draft: ProviderDraft = {
      type: 'custom',
      localPresetId: 'magpie',
      name: 'Magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiEndpoints: ['chat-completions'],
      localModels: [{ id: 'retired-model' }]
    }
    const initial = await module.refreshProviderModels({ draft })
    await module.upsertProvider({ ...draft, catalogDraftToken: initial.draftToken })
    const [saved] = (await repository.getSettings()).providers
    await repository.setActiveProvider(saved.id, 'retired-model')

    const edit = {
      ...draft,
      id: saved.id,
      requireExisting: true,
      expectedConfigRevision: saved.configRevision,
      model: '',
      localModels: []
    }
    await expect(module.upsertProvider(edit)).rejects.toThrow('Enter a valid local model list.')
    catalogIds = []
    const preview = await module.refreshProviderModels({ providerId: saved.id, draft: edit })
    expect(preview).toMatchObject({ ok: true, models: [], draftToken: expect.any(String) })
    await module.upsertProvider({ ...edit, catalogDraftToken: preview.draftToken })

    const reloaded = await new SettingsRepository(dir).getSettings()
    expect(reloaded.activeProviderId).toBe(saved.id)
    expect(reloaded.activeModel).toBeUndefined()
    expect(reloaded.providers[0]).toMatchObject({ localModels: [], modelCatalog: { models: [] } })
    expect(reloaded.providers[0].model).toBeUndefined()
    expect(reloaded.providers[0].fetchedModels).toBeUndefined()
    const persisted = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    expect(persisted).not.toHaveProperty('activeModel')
    expect(persisted.providers[0]).not.toHaveProperty('model')
    expect(persisted.providers[0].fetchedModels ?? []).toEqual([])
    expect(persisted.providers[0].localModels).toEqual([])

    await module.upsertProvider({
      ...edit,
      name: 'Renamed Magpie',
      expectedConfigRevision: reloaded.providers[0].configRevision
    })
    expect((await new SettingsRepository(dir).getSettings()).providers[0]).toMatchObject({
      name: 'Renamed Magpie',
      localModels: [],
      modelCatalog: { models: [] }
    })
  })

  it('refreshes a saved Magpie provider in place while preserving user overrides and manual models', async () => {
    let phase = 1
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        if (phase === 1) {
          return Response.json({
            data: [
              {
                id: 'openai/gpt-5.4',
                display_name: 'GPT-5.4',
                context_window: 200_000,
                max_output_tokens: 32_000,
                reasoning: true,
                reasoning_levels: ['low', 'high'],
                modalities: { input: ['text', 'image'] }
              },
              {
                id: 'deprecated/model',
                context_window: 64_000
              },
              {
                id: 'deprecated/customized',
                context_window: 64_000
              }
            ]
          })
        }
        if (phase === 2) {
          return Response.json({
            data: [
              {
                id: 'openai/gpt-5.4',
                display_name: 'GPT-5.4 Updated',
                context_window: 1_000_000,
                max_output_tokens: 128_000,
                reasoning: true,
                reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
                modalities: { input: ['text', 'image', 'video'] }
              },
              {
                id: 'google/gemini-new',
                display_name: 'Gemini New',
                context_window: 2_000_000,
                modalities: { input: ['text', 'image', 'audio', 'video'] }
              }
            ]
          })
        }
        return Response.json({ error: { message: 'Gateway unreachable' } }, { status: 503 })
      })
    )

    const initialRefresh = await module.refreshProviderModels({
      draft: {
        type: 'custom',
        localPresetId: 'magpie',
        name: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiEndpoints: ['chat-completions']
      }
    })
    expect(initialRefresh.ok).toBe(true)
    await module.upsertProvider({
      type: 'custom',
      localPresetId: 'magpie',
      name: 'Magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiEndpoints: ['chat-completions'],
      model: 'openai/gpt-5.4',
      localModels: [
        {
          id: 'openai/gpt-5.4',
          contextWindow: 512_000,
          reasoningEffortPreset: 'unsupported'
        },
        { id: 'deprecated/model' },
        { id: 'deprecated/customized', maxOutputTokens: 16_000 },
        { id: 'manual/model', contextWindow: 32_000 }
      ],
      catalogDraftToken: initialRefresh.draftToken
    })

    const saved = (await repository.getSettings()).providers[0]
    await repository.setActiveProvider(saved.id, 'deprecated/model')
    const draft = {
      type: 'custom' as const,
      localPresetId: 'magpie' as const,
      baseUrl: saved.baseUrl
    }
    const preview = await module.refreshProviderModels({ providerId: saved.id, draft })
    expect(preview.draftToken).toBeTruthy()

    phase = 2
    const secondRefresh = await module.refreshProviderModels({ providerId: saved.id })
    expect(secondRefresh.ok).toBe(true)
    await expect(
      module.upsertProvider({ ...draft, id: saved.id, catalogDraftToken: preview.draftToken })
    ).rejects.toThrow('The provider changed while loading models.')

    const settings = await repository.getSettings()
    expect(settings.activeModel).toBe('openai/gpt-5.4')
    const updated = settings.providers[0]
    expect(updated.localModels?.map(({ id }) => id)).toEqual([
      'openai/gpt-5.4',
      'deprecated/customized',
      'manual/model',
      'google/gemini-new'
    ])

    const framework = getAgentFramework('open-science-agent')
    const gpt = module.resolveRuntimeTarget(
      updated,
      { kind: 'required', model: 'openai/gpt-5.4' },
      framework
    )
    // User overrides stay intact while non-overridden fields pick up the updated Magpie snapshot.
    expect(gpt.provider).toMatchObject({
      contextWindow: 512_000,
      maxOutputTokens: 128_000,
      supportsImageInput: true
    })
    expect(gpt.reasoningEffortProfile).toEqual({ supported: false })

    // A failed refresh preserves the last valid snapshot and localModels while updating status.
    phase = 3
    const failedRefresh = await module.refreshProviderModels({ providerId: saved.id })
    expect(failedRefresh.ok).toBe(false)
    expect(failedRefresh.code).toBe('service')
    const afterFailure = (await repository.getSettings()).providers[0]
    expect(afterFailure.modelCatalog?.models.map(({ id }) => id)).toEqual([
      'openai/gpt-5.4',
      'google/gemini-new'
    ])
    expect(afterFailure.modelCatalogStatus?.ok).toBe(false)
    expect(afterFailure.localModels?.map(({ id }) => id)).toEqual([
      'openai/gpt-5.4',
      'deprecated/customized',
      'manual/model',
      'google/gemini-new'
    ])
  })
})
