import { describe, expect, it } from 'vitest'

import {
  CLAUDE_ISOLATED_PROVIDER_ID,
  CLAUDE_SHARED_PROVIDER_ID,
  type ProviderView
} from './settings'
import {
  buildConfiguredModelCatalog,
  configuredModelKey,
  parseConfiguredModelKey,
  resolveEffectiveCatalogModel
} from './configured-model-catalog'
import { TEAM_PROVIDER_TYPE } from './team'

const provider = (
  id: string,
  models: string[],
  overrides: Partial<ProviderView> = {}
): ProviderView => ({
  id,
  type: 'custom',
  name: id,
  apiEndpoints: ['chat-completions'],
  baseUrl: 'https://example.test/v1',
  model: models[0],
  models,
  supportsImageInput: false,
  hasKey: true,
  needsKey: false,
  lastValidatedAt: 10,
  ...overrides
})

describe('configured model catalog', () => {
  it('uses native recovery evidence only for its tested framework in model selectors', () => {
    const recovered = provider('gateway', ['model'], {
      apiEndpoints: ['messages'],
      lastValidationFailure: {
        at: 10,
        category: 'model-not-found',
        target: { model: 'model', endpoint: 'messages' }
      },
      lastValidatedAt: 20,
      lastValidatedTarget: {
        model: 'model',
        endpoint: 'messages',
        frameworkId: 'claude-code',
        route: 'claude-anthropic'
      }
    })
    const catalog = (
      frameworkId: 'claude-code' | 'opencode'
    ): ReturnType<typeof buildConfiguredModelCatalog> =>
      buildConfiguredModelCatalog({
        providers: [recovered],
        frameworkId,
        frameworkEndpoints: ['messages']
      })
    expect(catalog('claude-code')).toMatchObject([{ model: 'model', selectable: true }])
    expect(catalog('opencode')).toEqual([])
  })

  it.each([
    { type: 'codex-shared', codexAuthMode: undefined },
    { type: 'codex-isolated', codexAuthMode: 'imported' },
    { type: 'codex-isolated', codexAuthMode: 'isolated' }
  ] as const)('offers $type/$codexAuthMode in primary and fixed-model catalogs', (auth) => {
    const entries = buildConfiguredModelCatalog({
      providers: [
        provider('builtin-codex-subscription', ['gpt-5.5'], {
          ...auth,
          apiEndpoints: [],
          hasKey: false
        })
      ],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['responses', 'chat-completions', 'messages']
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      providerId: 'builtin-codex-subscription',
      model: 'gpt-5.5',
      selectable: true,
      supportsImageInput: true
    })
  })

  it("derives Lab image support from each model's capability profile", () => {
    const team = provider('builtin-lab', ['team:vision', 'team:text'], {
      type: 'lab',
      model: 'team:vision',
      modelCapabilities: {
        'team:vision': { modalities: { input: ['text', 'image'] } },
        'team:text': { modalities: { input: ['text'] } }
      }
    })
    const entries = buildConfiguredModelCatalog({
      providers: [team],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['chat-completions']
    })
    expect(entries).toEqual([
      expect.objectContaining({ model: 'team:vision', supportsImageInput: true }),
      expect.objectContaining({ model: 'team:text', supportsImageInput: false })
    ])
  })

  it('derives per-model image, multimodal, and token metadata for local presets with overrides', () => {
    const magpie = provider('magpie-1', ['openai/gpt-5.4', 'local/text-only'], {
      localPresetId: 'magpie',
      model: 'openai/gpt-5.4',
      localModels: [
        { id: 'openai/gpt-5.4' },
        { id: 'local/text-only', contextWindow: 64_000, supportsImageInput: false }
      ],
      modelCatalog: {
        fetchedAt: 100,
        models: [
          {
            id: 'openai/gpt-5.4',
            name: 'GPT-5.4',
            contextWindow: 1_000_000,
            maxOutputTokens: 128_000,
            supportsImageInput: true,
            reasoningEffort: { supported: true, values: ['low', 'medium', 'high'] }
          },
          {
            id: 'local/text-only',
            name: 'Text Only',
            contextWindow: 32_000,
            supportsImageInput: true
          }
        ]
      }
    })
    const entries = buildConfiguredModelCatalog({
      providers: [magpie],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['chat-completions']
    })
    expect(entries).toEqual([
      expect.objectContaining({
        model: 'openai/gpt-5.4',
        label: 'GPT-5.4',
        selectable: true,
        supportsImageInput: true,
        metadata: expect.objectContaining({
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
          supportsImageInput: true,
          reasoningEffort: { supported: true, values: ['low', 'medium', 'high'] }
        })
      }),
      expect.objectContaining({
        model: 'local/text-only',
        label: 'Text Only',
        selectable: true,
        supportsImageInput: false,
        metadata: expect.objectContaining({
          contextWindow: 64_000,
          supportsImageInput: false
        })
      })
    ])
  })

  it.each(['open-science-agent', 'opencode'] as const)(
    'marks a non-streaming Team model unavailable to streaming framework %s',
    (frameworkId) => {
      const team = provider('builtin-lab', ['team:stream', 'team:batch'], {
        type: 'lab',
        model: 'team:stream',
        modelStreaming: { 'team:stream': true, 'team:batch': false }
      })
      const entries = buildConfiguredModelCatalog({
        providers: [team],
        frameworkId,
        frameworkEndpoints: ['chat-completions']
      })
      expect(entries).toEqual([
        expect.objectContaining({ model: 'team:stream', selectable: true }),
        expect.objectContaining({
          model: 'team:batch',
          selectable: false,
          unavailableReason: 'streaming-unsupported'
        })
      ])
    }
  )

  it('does not synthesize a default entry for an empty Lab catalog', () => {
    const team = provider('builtin-lab', [], {
      type: 'lab',
      model: 'team:removed'
    })
    expect(
      buildConfiguredModelCatalog({
        providers: [team],
        frameworkId: 'open-science-agent',
        frameworkEndpoints: ['chat-completions']
      })
    ).toEqual([])
  })

  it('keeps same-named models distinct by compound provider identity', () => {
    const entries = buildConfiguredModelCatalog({
      providers: [provider('first', ['shared']), provider('second', ['shared'])],
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(entries.map((entry) => entry.key)).toEqual([
      configuredModelKey('first', 'shared'),
      configuredModelKey('second', 'shared')
    ])
    expect(parseConfiguredModelKey(entries[1].key)).toEqual({
      providerId: 'second',
      model: 'shared'
    })
  })

  it('owns validation and framework compatibility for every model selector', () => {
    const entries = buildConfiguredModelCatalog({
      providers: [
        provider('failed', ['a'], { lastValidationFailure: { at: 11, category: 'auth' } }),
        provider('incompatible', ['b'], { apiEndpoints: ['messages'] }),
        provider('ready', ['c'])
      ],
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(
      entries.map((entry) => [entry.providerId, entry.selectable, entry.unavailableReason])
    ).toEqual([
      ['incompatible', false, 'framework-incompatible'],
      ['ready', true, undefined]
    ])
  })

  it('grays out a verified local model instead of hiding it when the framework cannot drive it', () => {
    // The framework-agnostic probe records its target against the provider's own route, so a
    // verified-but-incompatible entry must stay in the catalog (grayed, with its reason) rather
    // than being filtered out as unvalidated.
    const entries = buildConfiguredModelCatalog({
      providers: [
        provider('ollama', ['qwen3:14b'], {
          lastValidatedAt: 20,
          lastValidatedTarget: { model: 'qwen3:14b', endpoint: 'chat-completions' }
        })
      ],
      frameworkId: 'claude-code',
      frameworkEndpoints: ['messages']
    })

    expect(
      entries.map((entry) => [
        entry.providerId,
        entry.model,
        entry.selectable,
        entry.unavailableReason
      ])
    ).toEqual([['ollama', 'qwen3:14b', false, 'framework-incompatible']])
  })

  it('excludes only the model target whose validation reported it missing', () => {
    const failedTargetProvider = provider('multi-model', ['model-a', 'model-b'], {
      lastValidationFailure: {
        at: 11,
        category: 'model-not-found',
        target: { model: 'model-b', endpoint: 'chat-completions' }
      }
    } as Partial<ProviderView>)

    const entries = buildConfiguredModelCatalog({
      providers: [failedTargetProvider],
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(entries.map((entry) => entry.model)).toEqual(['model-a'])
  })

  it('checks each official model against its documented protocol', () => {
    const entries = buildConfiguredModelCatalog({
      providers: [
        provider('opencode-zen', ['kimi-k2.7-code', 'gpt-5.6-sol', 'claude-opus-5'], {
          type: 'official',
          vendorId: 'opencode'
        })
      ],
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions', 'messages']
    })

    expect(
      entries.map(({ model, selectable, unavailableReason }) => [
        model,
        selectable,
        unavailableReason
      ])
    ).toEqual([
      ['kimi-k2.7-code', true, undefined],
      ['gpt-5.6-sol', false, 'framework-incompatible'],
      ['claude-opus-5', true, undefined]
    ])
  })

  it.each([
    { frameworkId: 'claude-code', frameworkEndpoints: ['messages'] },
    { frameworkId: 'opencode', frameworkEndpoints: ['chat-completions', 'messages'] },
    { frameworkId: 'codex', frameworkEndpoints: ['responses'] }
  ] as const)('offers the new Ark vision models to $frameworkId', (framework) => {
    const models = [
      'doubao-seed-2-1-pro-260915',
      'deepseek-v4-1-flash-260910',
      'glm-5-3-flash-260828'
    ]
    const entries = buildConfiguredModelCatalog({
      providers: [provider('ark', models, { type: 'official', vendorId: 'volcengine' })],
      ...framework
    })
    expect(
      entries.map(({ model, selectable, supportsImageInput }) => ({
        model,
        selectable,
        supportsImageInput
      }))
    ).toEqual(models.map((model) => ({ model, selectable: true, supportsImageInput: true })))
  })

  it('projects xAI subscription models as image-capable', () => {
    const [entry] = buildConfiguredModelCatalog({
      providers: [
        provider('builtin-xai-subscription', ['grok-4.6'], {
          type: 'xai-subscription',
          apiEndpoints: ['messages', 'chat-completions', 'responses'],
          supportsImageInput: true
        })
      ],
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(entry.supportsImageInput).toBe(true)
  })

  it('uses a custom provider singular model when its catalog array is empty', () => {
    const entries = buildConfiguredModelCatalog({
      providers: [provider('custom', [], { model: 'custom-model' })],
      activeProviderId: 'custom',
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(entries).toMatchObject([
      { providerId: 'custom', model: 'custom-model', label: 'custom-model', selectable: true }
    ])
  })

  it('includes every Claude subscription only for Session catalogs', () => {
    const providers = [
      provider(CLAUDE_SHARED_PROVIDER_ID, ['shared-model'], {
        type: 'claude-shared',
        apiEndpoints: ['messages']
      }),
      provider(CLAUDE_ISOLATED_PROVIDER_ID, ['isolated-model'], {
        type: 'claude-isolated',
        apiEndpoints: ['messages']
      })
    ]
    const input = {
      providers,
      activeProviderId: CLAUDE_SHARED_PROVIDER_ID,
      frameworkId: 'claude-code' as const,
      frameworkEndpoints: ['messages' as const]
    }

    expect(buildConfiguredModelCatalog(input).map((entry) => entry.providerId)).toEqual([
      CLAUDE_SHARED_PROVIDER_ID
    ])
    expect(
      buildConfiguredModelCatalog({
        ...input,
        includeAllClaudeSubscriptions: true
      }).map((entry) => entry.providerId)
    ).toEqual([CLAUDE_SHARED_PROVIDER_ID, CLAUDE_ISOLATED_PROVIDER_ID])
  })
})

it('keeps a native-only Codex subscription selectable only for native Codex', () => {
  const provider = {
    id: 'subscription',
    name: 'Codex subscription',
    type: 'codex-isolated' as const,
    codexHarnessAvailable: false,
    supportsImageInput: true,
    models: ['gpt-6.1-sol'],
    hasKey: false,
    needsKey: false
  }
  for (const frameworkId of ['codex', 'open-science-agent'] as const) {
    const catalog = buildConfiguredModelCatalog({
      providers: [provider],
      frameworkId,
      frameworkEndpoints: ['responses']
    })
    expect(catalog[0].selectable).toBe(frameworkId === 'codex')
  }
})

describe('resolveEffectiveCatalogModel', () => {
  it('returns undefined instead of falling back when requestedModel is stale', () => {
    const official = provider('deepseek', ['deepseek-flash'], {
      type: 'official',
      vendorId: 'deepseek',
      model: undefined
    })
    const catalog = buildConfiguredModelCatalog({
      providers: [official],
      activeProviderId: official.id,
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(resolveEffectiveCatalogModel(official, 'removed-model', catalog)).toBeUndefined()
  })

  it('returns undefined instead of falling back when requestedModel is stale on a Team provider', () => {
    const team = provider('team', ['team:chat-compat'], {
      type: TEAM_PROVIDER_TYPE,
      model: undefined,
      modelProtocols: { 'team:chat-compat': ['chat-completions'] }
    })
    const catalog = buildConfiguredModelCatalog({
      providers: [team],
      activeProviderId: team.id,
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(resolveEffectiveCatalogModel(team, 'team:removed', catalog)).toBeUndefined()
  })

  it('returns undefined when provider.model is stale against provider.modelCatalog', () => {
    const synced = provider('gateway', ['available-model'], {
      model: 'removed-default',
      modelCatalog: {
        fetchedAt: 100,
        models: [{ id: 'available-model' }]
      }
    })
    const catalog = buildConfiguredModelCatalog({
      providers: [synced],
      activeProviderId: synced.id,
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(resolveEffectiveCatalogModel(synced, undefined, catalog)).toBeUndefined()
  })

  it('selects the first framework-compatible Team model when no default is requested', () => {
    const team = provider('team', ['team:responses-only', 'team:chat-compat'], {
      type: TEAM_PROVIDER_TYPE,
      model: undefined,
      modelProtocols: {
        'team:responses-only': ['responses'],
        'team:chat-compat': ['chat-completions']
      }
    })
    const catalog = buildConfiguredModelCatalog({
      providers: [team],
      activeProviderId: team.id,
      frameworkId: 'opencode',
      frameworkEndpoints: ['chat-completions']
    })

    expect(resolveEffectiveCatalogModel(team, undefined, catalog)).toBe('team:chat-compat')
  })
})
