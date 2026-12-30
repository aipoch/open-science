import { join } from 'node:path'
import { createProvider } from '@aipoch/providers/client'
import { buildConfiguredModelInventory } from '../../shared/configured-model-catalog'
import { decodeModelCatalog } from '../../shared/provider-model-catalog-codec'
import { resolveReasoningEffortControl } from '../../shared/reasoning-effort'
import { codeBuddyAccounts } from '../../shared/codebuddy-subscription'
import { configureTestElectronHost } from '../../../test/runtime-host'
import { describe, expect, it, vi } from 'vitest'

import { getAgentFramework } from '../agent-framework'
import { resolveResponsesBaseUrl } from '../agent-framework/codex'
import type { StoredProvider } from './types'
import { resolveProviderDraft } from './provider-draft-projection'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`cipher:${plaintext}`, 'utf8'),
    decryptString: (buffer: Buffer) => buffer.toString('utf8').slice('cipher:'.length)
  }
}))

const { ProviderRuntimeProjectionOwner } = await import('./provider-runtime-projection')
const { encryptKey } = await import('./crypto')

describe('ProviderRuntimeProjectionOwner', () => {
  it.each([
    ['china', 'https://api.minimax.cn/v1/models', 'https://api.minimaxi.com/v1'],
    ['global', 'https://api.minimax.io/v1/models', 'https://api.minimax.io/v1']
  ])(
    'restores the MiniMax %s ID-only catalog without changing account routes or order',
    async (region, source, route) => {
      const ids = [
        'DeepSeek-Flash',
        'MiniMax-M4',
        'MiniMax-M3.1-Flash',
        'MiniMax-M3',
        'MiniMax-M2.7',
        'MiniMax-M2.7-highspeed',
        'MiniMax-M2.5',
        'MiniMax-M2.5-highspeed',
        'MiniMax-M2.1',
        'MiniMax-M2.1-highspeed',
        'MiniMax-M2'
      ]
      const { catalog } = await createProvider({
        id: 'minimax',
        region,
        key: 'test',
        fetch: async () => Response.json({ object: 'list', data: ids.map((id) => ({ id })) })
      }).listModels()
      const saved = { fetchedAt: 1, models: ids.map((id) => ({ id, source })) }
      expect(catalog).toEqual(saved.models)
      const owner = new ProviderRuntimeProjectionOwner()
      const record: StoredProvider = {
        id: 'account',
        name: 'MiniMax',
        type: 'official',
        vendorId: 'minimax',
        region,
        modelCatalog: decodeModelCatalog(saved),
        model: 'MiniMax-M4'
      }
      const view = owner.toProviderView(record)
      expect(view.models).toEqual(ids)
      expect(owner.resolveActiveModel(record)).toBe('MiniMax-M4')
      const entries = buildConfiguredModelInventory({ providers: [view] })
      const targets = owner.resolveRuntimeModelCatalog(
        record,
        getAgentFramework('open-science-agent')
      )
      expect(targets.map((t) => t.effectiveModel)).toEqual(ids)
      for (const [index, id] of ids.entries()) {
        const contextWindow = index < 4 ? 1_000_000 : 204_800
        const supportsImageInput = index < 4
        expect(entries[index].metadata).toMatchObject({
          id,
          contextWindow,
          supportsImageInput,
          supportsReasoning: true,
          routes: { responses: route, 'chat-completions': route }
        })
        expect(targets[index].provider).toMatchObject({
          model: id,
          contextWindow,
          supportsImageInput,
          responsesBaseUrl: route
        })
        expect(targets[index].apiEndpoints).toEqual(['messages', 'chat-completions', 'responses'])
        expect(targets[index].provider.maxOutputTokens).toBeUndefined()
      }
      expect(entries.slice(0, 4).map((entry) => entry.metadata?.maxOutputTokens)).toEqual([
        393_216, 262_144, 524_288, 524_288
      ])
      expect(
        resolveReasoningEffortControl('default', targets[0].reasoningEffortProfile).options.map(
          (option) => option.value
        )
      ).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
      expect(record.modelCatalog).toEqual(saved)
    }
  )

  it('merges valid MiniMax discovery fields individually and keeps missing or invalid fields bundled', async () => {
    const { catalog } = await createProvider({
      id: 'minimax',
      region: 'china',
      key: 'test',
      fetch: async () =>
        Response.json({
          data: [
            {
              id: 'DeepSeek-Flash',
              context_window: 0,
              context_length: 600_000,
              max_output_tokens: 8192,
              supports_image_input: false,
              reasoning_levels: ['unrecognized'],
              supported_reasoning_levels: ['medium', 'high']
            },
            {
              id: 'MiniMax-M4',
              context_window: 0,
              max_output_tokens: -1,
              supports_reasoning: false
            },
            { id: 'MiniMax-M3', reasoning_levels: ['unrecognized'] }
          ]
        })
    }).listModels()
    const record: StoredProvider = {
      id: 'account',
      name: 'MiniMax',
      type: 'official',
      vendorId: 'minimax',
      modelCatalog: { fetchedAt: 1, models: catalog! }
    }
    const owner = new ProviderRuntimeProjectionOwner()
    const targets = owner.resolveRuntimeModelCatalog(
      record,
      getAgentFramework('open-science-agent')
    )
    expect(targets[0].provider).toMatchObject({
      model: 'DeepSeek-Flash',
      contextWindow: 600_000,
      supportsImageInput: false
    })
    const entries = buildConfiguredModelInventory({ providers: [owner.toProviderView(record)] })
    expect(entries[0].metadata?.maxOutputTokens).toBe(8192)
    expect(entries[1].metadata?.maxOutputTokens).toBe(262_144)
    expect(targets[0].provider.maxOutputTokens).toBeUndefined()
    expect(targets[0].reasoningEffortProfile).toMatchObject({
      supported: true,
      slots: ['medium', 'high', 'high', 'high', 'high']
    })
    expect(targets[1].provider).toMatchObject({
      model: 'MiniMax-M4',
      contextWindow: 1_000_000,
      supportsImageInput: true
    })
    expect(targets[1].reasoningEffortProfile).toEqual({ supported: false })
    expect(entries[2].metadata?.reasoningEffort).toEqual({
      supported: true,
      values: ['none', 'high']
    })
  })

  it.each([
    ['internal', 'hy4std', 'default-model'],
    ['external', 'default-model', 'hy4std']
  ] as const)(
    'uses the %s base catalog until an account catalog is available',
    (site, first, otherSite) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        ...codeBuddyAccounts[site],
        type: 'codebuddy-subscription',
        fetchedModels: []
      }
      const base = owner.toProviderView(provider).models
      expect(base[0]).toBe(first)
      expect(base).not.toContain(otherSite)
      expect(owner.resolveActiveModel(provider)).toBe(first)
      expect(owner.toProviderView({ ...provider, model: 'older-model' }).models).toEqual([
        'older-model',
        ...base
      ])
      const refreshed = { ...provider, fetchedModels: ['account-only'] }
      expect(owner.toProviderView(refreshed).models).toEqual(['account-only'])
      expect(owner.resolveActiveModel(refreshed)).toBe('account-only')
    }
  )

  it('routes the same model to the saved CodeBuddy account when both sites are configured', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const framework = getAgentFramework('codebuddy')
    const targets = (['internal', 'external'] as const).map((site) => {
      const record: StoredProvider = {
        ...codeBuddyAccounts[site],
        type: 'codebuddy-subscription',
        model: 'same-model',
        apiEndpoints: ['chat-completions']
      }
      const selection = { kind: 'required', model: 'same-model' } as const
      expect(
        owner.resolveRuntimeTarget(record, selection, getAgentFramework('codex'))
          .frameworkCompatible
      ).toBe(false)
      const target = owner.resolveRuntimeTarget(record, selection, framework)
      expect(target.providerId).toBe(record.id)
      const config = framework.prepareModelConfig(target.provider, {
        storageRoot: 'profiles',
        executablePath: 'codebuddy'
      })
      expect(config.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe(site)
      expect(config.env).not.toHaveProperty('CODEBUDDY_API_KEY')
      expect(config.configFiles?.some((file) => file.path.endsWith('models.json'))).toBe(false)
      return config.env?.HOME
    })
    expect(targets).toEqual([join('profiles', 'codebuddy-cn'), join('profiles', 'codebuddy-intl')])
  })
  it.each([
    { type: 'codex-shared', codexAuthMode: undefined },
    { type: 'codex-isolated', codexAuthMode: 'imported' },
    { type: 'codex-isolated', codexAuthMode: 'isolated' }
  ] as const)('projects $type/$codexAuthMode through the built-in subscription route', (auth) => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'builtin-codex-subscription',
      name: 'Codex subscription',
      ...auth
    }
    const framework = getAgentFramework('open-science-agent')
    const target = owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework)
    expect(target.frameworkCompatible).toBe(true)
    expect(target.effectiveModel).toBeTruthy()
    expect(target.apiEndpoints).toEqual(['responses'])
    expect(target.provider).toMatchObject({
      model: target.effectiveModel,
      apiEndpoints: ['responses']
    })
    expect(
      owner.resolveRuntimeTarget(provider, { kind: 'configured' }, getAgentFramework('codex'))
        .effectiveModel
    ).toBeUndefined()
    const catalog = owner.resolveRuntimeModelCatalog(provider, framework)
    expect(catalog.length).toBeGreaterThan(0)
    expect(
      catalog.every((entry) => entry.frameworkCompatible && entry.apiEndpoints[0] === 'responses')
    ).toBe(true)
    const fixed = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: target.effectiveModel! },
      framework
    )
    expect(fixed.effectiveModel).toBe(target.effectiveModel)
    expect(() =>
      owner.resolveRuntimeTarget(
        provider,
        { kind: 'required', model: 'unavailable-model' },
        framework
      )
    ).toThrow(/not available/)
  })

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'offers only the base DeepSeek model and rejects removed selections for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'deepseek',
        type: 'official',
        vendorId: 'deepseek',
        name: 'DeepSeek',
        fetchedModels: ['deepseek-v4-pro', 'deepseek-v4-pro[1m]']
      }
      const before = structuredClone(provider)
      const framework = getAgentFramework(frameworkId)
      const catalog = owner.resolveRuntimeModelCatalog(provider, framework)
      expect(catalog.every(({ effectiveModel }) => !effectiveModel?.includes('[1m]'))).toBe(true)
      expect(catalog).toContainEqual(
        expect.objectContaining({
          effectiveModel: 'deepseek-v4-pro',
          frameworkCompatible: true,
          provider: expect.objectContaining({ model: 'deepseek-v4-pro', contextWindow: 1_000_000 })
        })
      )
      expect(() =>
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'configured', requestedModel: 'deepseek-v4-pro[1m]' },
          framework
        )
      ).toThrow(/no longer available/)
      expect(() =>
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model: 'deepseek-v4-pro[1m]' },
          framework
        )
      ).toThrow(/not available/)
      expect(provider).toEqual(before)
    }
  )

  it.each(['custom', 'claude-shared', 'claude-isolated'] as const)(
    'preserves manually entered context suffixes for %s providers',
    (type) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'manual',
        type,
        name: 'Manual model',
        model: 'manual-model[1m]'
      }
      expect(owner.toProviderView(provider).models).toEqual(['manual-model[1m]'])
      expect(
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model: 'manual-model[1m]' },
          getAgentFramework('claude-code')
        ).provider
      ).toMatchObject({
        model: 'manual-model[1m]',
        contextWindow: type === 'custom' ? 200_000 : 1_000_000
      })
    }
  )

  it.each([undefined, { fetchedAt: 1, models: [{ id: 'gpt-6.1-sol' }] }])(
    'uses the versioned official OpenAI route with a bundled or refreshed model catalog',
    (modelCatalog) => {
      const provider: StoredProvider = {
        id: 'openai',
        type: 'official',
        vendorId: 'openai',
        name: 'OpenAI',
        modelCatalog
      }
      const target = new ProviderRuntimeProjectionOwner().resolveRuntimeTarget(
        provider,
        { kind: 'configured' },
        getAgentFramework('codex')
      )
      expect(resolveResponsesBaseUrl(target.provider)).toBe('https://api.openai.com/v1')
    }
  )

  it('restores only trusted protocol routes from a saved official catalog', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'saved',
      type: 'official',
      name: 'OpenCode',
      vendorId: 'opencode',
      modelCatalog: {
        fetchedAt: 1,
        models: [
          {
            id: 'mixed',
            routes: {
              responses: 'https://opencode.ai/inference/v1',
              messages: 'https://other.example.invalid/v1'
            }
          },
          { id: 'foreign-only', routes: { responses: 'https://other.example.invalid/v1' } }
        ]
      }
    }
    expect(owner.toProviderView(provider).models).toEqual(['mixed'])
    const [target] = owner.resolveRuntimeModelCatalog(provider, getAgentFramework('codex'))
    expect(target.apiEndpoints).toEqual(['responses'])
    expect(resolveResponsesBaseUrl(target.provider)).toBe('https://opencode.ai/inference/v1')
    expect(owner.toProviderView({ ...provider, vendorId: 'openai' }).models).toEqual([])
  })

  it('passes a discovered MiniMax thinking switch through the OpenCode model options', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const framework = getAgentFramework('opencode')
    const model = 'MiniMax-M4'
    const { provider } = owner.resolveRuntimeTarget(
      {
        id: 'minimax',
        name: 'MiniMax',
        type: 'official',
        vendorId: 'minimax',
        modelCatalog: {
          fetchedAt: 1,
          models: [{ id: model, reasoningEffort: { supported: true, values: ['none', 'high'] } }]
        }
      },
      { kind: 'required', model },
      framework
    )
    const config = framework.prepareModelConfig(provider, {
      storageRoot: 'profiles',
      executablePath: 'opencode',
      reasoningEffort: 'none'
    })
    const models = JSON.parse(config.env!.OPENCODE_CONFIG_CONTENT).provider['openai-compatible']
      .models
    expect(models[model].options).toEqual({ thinking: { type: 'disabled' } })
  })

  it('configures full context limits for discovered Anthropic models in OpenCode', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const framework = getAgentFramework('opencode')
    const model = 'claude-sonnet-4-6'
    const maxInputTokens = 990_000
    const maxOutputTokens = 128_000
    const provider: StoredProvider = {
      id: 'anthropic',
      type: 'official',
      vendorId: 'anthropic',
      name: 'Anthropic',
      modelCatalog: {
        fetchedAt: 1,
        models: [
          ...[model, 'claude-opus-4-6', 'claude-opus-4-7'].map((id) => ({
            id,
            maxInputTokens,
            maxOutputTokens
          })),
          { id: 'directory-only-model', maxInputTokens }
        ]
      }
    }
    const target = owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
    const config = framework.prepareModelConfig(target.provider, {
      storageRoot: 'profiles',
      executablePath: 'opencode',
      providerModelCatalog: owner.resolveRuntimeModelCatalog(provider, framework)
    })
    const models = JSON.parse(config.env!.OPENCODE_CONFIG_CONTENT).provider.anthropic.models
    const limit = { context: 1_000_000, input: maxInputTokens, output: maxOutputTokens }
    expect(models).toMatchObject({
      [model]: { limit },
      'claude-opus-4-6': { limit },
      'claude-opus-4-7': { limit }
    })
    expect(models['directory-only-model']).not.toHaveProperty('limit')
  })

  it('reads a large inventory once while enumerating its runtime targets', () => {
    const models = Array.from({ length: 1000 }, (_, index) => ({ id: 'model-' + index }))
    const readModels = vi.fn(() => models)
    const stored: StoredProvider = {
      id: 'directory',
      type: 'official',
      vendorId: 'opencode',
      name: 'Directory',
      modelCatalog: {
        fetchedAt: 1,
        get models() {
          return readModels()
        }
      }
    }
    const targets = new ProviderRuntimeProjectionOwner().resolveRuntimeModelCatalog(
      stored,
      getAgentFramework('pi')
    )
    expect(targets.map((target) => target.effectiveModel)).toEqual(models.map((model) => model.id))
    expect(readModels).toHaveBeenCalledTimes(1)
  })

  it.each(['openrouter', 'requesty'] as const)(
    'excludes a historical full %s snapshot from views and runtime targets',
    (vendorId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const stored: StoredProvider = {
        id: vendorId,
        name: vendorId,
        type: 'official',
        vendorId
      }
      const models = owner.toProviderView(stored).models
      const historical = {
        ...stored,
        fetchedModels: ['directory-only'],
        modelCatalogStatus: { attemptedAt: 1, ok: true },
        modelCatalog: { fetchedAt: 1, models: [{ id: 'directory-only' }] }
      }
      expect(owner.toProviderView(historical)).toMatchObject({
        models,
        modelCatalog: undefined,
        modelCatalogStatus: undefined
      })
      expect(
        owner
          .resolveRuntimeModelCatalog(historical, getAgentFramework('codex'))
          .map((target) => target.effectiveModel)
      ).toEqual(models)
    }
  )

  it('projects DeepSeek native Responses traffic to its documented origin', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'deepseek',
      type: 'official',
      vendorId: 'deepseek',
      name: 'DeepSeek',
      model: 'deepseek-flash'
    }

    expect(resolveProviderDraft(provider)).toMatchObject({
      baseUrl: 'https://api.deepseek.com/anthropic',
      chatCompletionsBaseUrl: 'https://api.deepseek.com/v1',
      responsesBaseUrl: 'https://api.deepseek.com'
    })
    expect(owner.resolveProvider(provider, 'deepseek-flash')).toMatchObject({
      baseUrl: 'https://api.deepseek.com/anthropic',
      chatCompletionsBaseUrl: 'https://api.deepseek.com/v1',
      responsesBaseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash'
    })
  })

  it.each([
    [undefined, 'cn'],
    ['china', 'cn'],
    ['global', 'ai']
  ])('resolves the SenseNova validation draft for region %s', (region, domain) => {
    expect(
      resolveProviderDraft({
        type: 'official',
        vendorId: 'sensenova',
        region,
        key: 'synthetic-key'
      })
    ).toMatchObject({
      baseUrl: `https://token.sensenova.${domain}`,
      chatCompletionsBaseUrl: `https://token.sensenova.${domain}/v1`,
      model: 'sensenova-6.8-flash-lite',
      apiEndpoints: ['messages', 'chat-completions']
    })
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'projects new gateway models without replacing saved selections for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const framework = getAgentFramework(frameworkId)
      for (const vendorId of ['openrouter', 'requesty'] as const) {
        const provider: StoredProvider = {
          id: vendorId,
          type: 'official',
          vendorId,
          name: vendorId
        }
        const before = structuredClone(provider)
        const model = 'openai/gpt-6.1-sol'
        const { models } = owner.toProviderView(provider)
        expect(models).toContain(model)
        expect(
          owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
        ).toMatchObject({
          effectiveModel: model,
          apiEndpoints: ['messages', 'chat-completions'],
          frameworkCompatible: true,
          reasoningEffortProfile: {
            supported: true,
            slots:
              vendorId === 'openrouter'
                ? ['low', 'medium', 'high', 'xhigh', 'max']
                : ['low', 'medium', 'high', 'xhigh', 'xhigh']
          },
          provider: { model, contextWindow: 1_050_000, supportsImageInput: true }
        })
        expect(
          owner.resolveRuntimeTarget(
            provider,
            {
              kind: 'configured',
              requestedModel: 'openai/gpt-5.5'
            },
            framework
          ).effectiveModel
        ).toBe('openai/gpt-5.5')
        expect(
          owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework).effectiveModel
        ).toBe(models[0])
        expect(provider).toEqual(before)
      }
    }
  )

  it('exposes current OpenAI models to API and Codex subscription providers', () => {
    const owner = new ProviderRuntimeProjectionOwner()

    const openai: StoredProvider = {
      id: 'openai',
      type: 'official',
      vendorId: 'openai',
      name: 'OpenAI'
    }
    const codex: StoredProvider = {
      id: 'builtin-codex-isolated',
      type: 'codex-isolated',
      name: 'Codex subscription'
    }

    expect(owner.toProviderView(openai).models).toEqual(
      expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-6-luna'])
    )
    expect(owner.toProviderView(codex).models).toEqual(
      expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-6-luna'])
    )
  })

  it.each(['official', 'codex-isolated', 'codex-shared'] as const)(
    'resolves the default and explicit GPT models for %s',
    (type) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: type,
        type,
        ...(type === 'official' ? { vendorId: 'openai' as const } : {}),
        name: 'OpenAI',
        apiEndpoints: ['responses']
      }
      const model = 'gpt-6.3-astra'

      expect(owner.toProviderView(provider).models).toContain(model)
      expect(owner.resolveActiveModel(provider)).toBe(
        type === 'official' ? 'gpt-6.2-sol' : undefined
      )
      expect(owner.resolveActiveModel(provider, 'gpt-5.6-sol')).toBe('gpt-5.6-sol')

      for (const frameworkId of ['codex', 'opencode', 'claude-code'] as const) {
        const target = owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model },
          getAgentFramework(frameworkId)
        )
        expect(target).toMatchObject({
          effectiveModel: model,
          apiEndpoints: ['responses'],
          frameworkCompatible: frameworkId === 'codex',
          needsChatResponsesToChatCompletionsBridge: false,
          needsNativeResponsesCompatibility: false,
          reasoningEffortProfile: {
            supported: true,
            slots: ['low', 'medium', 'high', 'xhigh', 'max']
          },
          provider: { model, supportsImageInput: true }
        })
        expect(target.provider.contextWindow).toBe(1_050_000)
      }
    }
  )

  it.each(['official', 'codex-isolated', 'codex-shared'] as const)(
    'requests published OpenAI windows while leaving native caps to Codex for %s',
    (type) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: type,
        type,
        ...(type === 'official' ? { vendorId: 'openai' as const } : {}),
        name: 'OpenAI',
        model: 'gpt-5.4-mini'
      }
      const before = structuredClone(provider)
      const framework = getAgentFramework('codex')
      for (const [model, contextWindow] of [
        ['gpt-6-astra', 1_050_000],
        ['gpt-6.1-sol', 1_050_000],
        ['gpt-6-sol', 1_050_000],
        ['gpt-6-luna', 1_050_000],
        ['gpt-5.6-sol', 1_050_000],
        ['gpt-5.6-terra', 1_050_000],
        ['gpt-5.6-luna', 1_050_000],
        ['gpt-5.5', 1_050_000],
        ['gpt-5.4', 1_050_000],
        ['gpt-5.4-mini', 400_000]
      ] as const) {
        const target = owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
        expect(target.provider).toMatchObject({ model, contextWindow })
        const config = framework.prepareModelConfig(target.provider, {
          storageRoot: '/data',
          executablePath: '/runtime/codex-acp'
        })
        expect(JSON.parse(config.env?.CODEX_CONFIG ?? '')).toMatchObject({
          model,
          model_context_window: contextWindow,
          model_auto_compact_token_limit: contextWindow * 0.9
        })
      }
      expect(provider).toEqual(before)
    }
  )

  it.each(['codex-isolated', 'codex-shared'] as const)(
    'leaves unknown and account-default %s context limits to Codex',
    (type) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = { id: type, type, name: 'Codex' }
      for (const model of [undefined, 'unpublished-model']) {
        const resolved = owner.resolveProvider(provider, model)
        expect(resolved.contextWindow).toBeUndefined()
        const config = getAgentFramework('codex').prepareModelConfig(resolved, {
          storageRoot: '/data',
          executablePath: '/runtime/codex-acp'
        })
        const parsed = JSON.parse(config.env?.CODEX_CONFIG ?? '')
        expect(parsed).not.toHaveProperty('model_context_window')
        expect(parsed).not.toHaveProperty('model_auto_compact_token_limit')
      }
    }
  )

  it.each(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])(
    'resolves %s for API and pinned subscription targets across frameworks',
    (model) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const providers: StoredProvider[] = [
        {
          id: 'anthropic',
          type: 'official',
          vendorId: 'anthropic',
          name: 'Anthropic'
        },
        {
          id: 'builtin-claude-isolated',
          type: 'claude-isolated',
          name: 'Claude subscription',
          model
        },
        {
          id: 'builtin-claude-shared',
          type: 'claude-shared',
          name: 'Shared Claude subscription',
          model
        }
      ]

      for (const provider of providers) {
        const before = structuredClone(provider)
        for (const frameworkId of ['claude-code', 'opencode', 'codex'] as const) {
          const target = owner.resolveRuntimeTarget(
            provider,
            { kind: 'required', model },
            getAgentFramework(frameworkId)
          )

          expect(target).toMatchObject({
            effectiveModel: model,
            apiEndpoints: ['messages'],
            frameworkCompatible:
              frameworkId === 'claude-code' ||
              (provider.type === 'official' && frameworkId === 'opencode'),
            needsChatResponsesToChatCompletionsBridge: false,
            needsNativeResponsesCompatibility: false,
            reasoningEffortProfile: {
              supported: true,
              slots: ['low', 'medium', 'high', 'xhigh', 'max']
            },
            provider: { model, contextWindow: 1_000_000, supportsImageInput: true }
          })
        }
        expect(provider).toEqual(before)
      }
    }
  )

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'resolves an omitted model from the changing provider default for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'anthropic',
        type: 'official',
        vendorId: 'anthropic',
        name: 'Anthropic',
        model: 'claude-opus-4-6',
        fetchedModels: ['claude-sonnet-4-6', 'claude-opus-4-6']
      }
      const framework = getAgentFramework(frameworkId)
      expect(
        owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework).effectiveModel
      ).toBe('claude-opus-4-6')
      const changed = { ...provider, model: 'claude-sonnet-4-6' }
      expect(
        owner.resolveRuntimeTarget(changed, { kind: 'configured' }, framework).effectiveModel
      ).toBe('claude-sonnet-4-6')
      expect(
        owner.resolveRuntimeTarget(
          changed,
          {
            kind: 'configured',
            requestedModel: 'claude-opus-4-6'
          },
          framework
        ).effectiveModel
      ).toBe('claude-opus-4-6')
    }
  )

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'offers Grok 4.7 without replacing saved xAI selections for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const framework = getAgentFramework(frameworkId)
      for (const type of ['official', 'xai-subscription'] as const) {
        const provider: StoredProvider = {
          id: `xai-${type}`,
          type,
          vendorId: 'xai',
          name: 'xAI',
          model: 'grok-4.6'
        }
        const before = structuredClone(provider)
        expect(owner.toProviderView(provider).models).toContain('grok-4.7')
        expect(
          owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework).effectiveModel
        ).toBe('grok-4.6')
        const target = owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model: 'grok-4.7' },
          framework
        )
        expect(target.effectiveModel).toBe('grok-4.7')
        expect(target.frameworkCompatible).toBe(
          type === 'xai-subscription' || frameworkId !== 'claude-code'
        )
        expect(target.provider).toMatchObject({
          model: 'grok-4.7',
          contextWindow: 500_000,
          supportsImageInput: true
        })
        expect(provider).toEqual(before)
      }
    }
  )

  it('fails closed when a required model is outside the provider catalog', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'provider-1',
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      apiEndpoints: ['chat-completions']
    }

    expect(() =>
      owner.resolveRuntimeTarget(
        provider,
        { kind: 'required', model: 'unavailable-model' },
        getAgentFramework('codex')
      )
    ).toThrow(
      'The requested model "unavailable-model" is not available for provider "Lab gateway".'
    )
  })

  it('projects Lab per-model context, output and image capabilities', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'builtin-lab',
      type: 'lab',
      name: 'team',
      baseUrl: 'https://lab.example/v1',
      teamServerUrl: 'https://lab.example.com',
      fetchedModels: ['team:vision-model', 'team:text-model'],
      modelCapabilities: {
        'team:vision-model': {
          reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
          modalities: { input: ['text', 'image'] },
          limit: { context: 1_000_000, output: 64_000 }
        },
        'team:text-model': { modalities: { input: ['text'] } }
      }
    }

    expect(owner.resolveProvider(provider, 'team:vision-model')).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      supportsImageInput: true
    })
    expect(owner.resolveProvider(provider, 'team:text-model')).toMatchObject({
      supportsImageInput: false
    })
    expect(owner.resolveProvider(provider, 'team:text-model')).not.toHaveProperty('contextWindow')
    expect(owner.toProviderView(provider, 'team:vision-model')).toMatchObject({
      labServerUrl: provider.teamServerUrl,
      modelCapabilities: provider.modelCapabilities,
      supportsImageInput: true
    })
    expect(owner.toProviderView(provider)).toMatchObject({ supportsImageInput: false })
    const target = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: 'team:vision-model' },
      getAgentFramework('open-science-agent')
    )
    expect(target.reasoningEffortProfile).toEqual({
      supported: true,
      slots: ['low', 'high', 'max', 'max', 'max']
    })
  })

  it('projects a configured target without mutating or exposing the stored credential', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'provider-1',
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      keyRef: encryptKey('secret-key'),
      keyMask: 'secr…-key',
      apiEndpoints: ['chat-completions']
    }
    const before = structuredClone(provider)

    const target = owner.resolveRuntimeTarget(
      provider,
      { kind: 'configured', requestedModel: 'lab-model' },
      getAgentFramework('codex')
    )
    const view = owner.toProviderView(provider)

    expect(target).toMatchObject({
      providerId: 'provider-1',
      effectiveModel: 'lab-model',
      provider: { model: 'lab-model', key: 'secret-key' },
      needsChatResponsesToChatCompletionsBridge: true
    })
    expect(view).toMatchObject({
      models: ['lab-model'],
      maskedKey: '••••-key',
      hasKey: true,
      needsKey: false
    })
    expect(JSON.stringify(view)).not.toContain('secret-key')
    expect(provider).toEqual(before)
  })

  it('hardens historical persisted key masks before projecting them', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'provider-1',
      type: 'custom',
      name: 'Lab gateway',
      baseUrl: 'https://lab.example/v1',
      model: 'lab-model',
      keyRef: encryptKey('secret-key'),
      keyMask: 'secr…-key',
      apiEndpoints: ['chat-completions']
    }

    expect(owner.toProviderView(provider).maskedKey).toBe('••••-key')
    expect(provider.keyMask).toBe('secr…-key')
  })

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'preserves pinned DeepSeek legacy ids after a cached refresh for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'deepseek',
        type: 'official',
        vendorId: 'deepseek',
        name: 'DeepSeek',
        fetchedModels: ['deepseek-flash', 'deepseek-v4-pro']
      }
      const modelCatalog = { fetchedAt: 1, models: provider.fetchedModels!.map((id) => ({ id })) }
      for (const record of [provider, { ...provider, modelCatalog }]) {
        for (const model of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
          expect(owner.toProviderView(record).models).toContain(model)
          expect(
            owner.resolveRuntimeTarget(
              record,
              { kind: 'required', model },
              getAgentFramework(frameworkId)
            )
          ).toMatchObject({ effectiveModel: model, provider: { model }, frameworkCompatible: true })
        }
      }
    }
  )

  it('routes DeepSeek V4 Pro through native Responses for Codex', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'deepseek',
      type: 'official',
      vendorId: 'deepseek',
      name: 'DeepSeek'
    }

    expect(
      owner.resolveRuntimeTarget(
        provider,
        { kind: 'required', model: 'deepseek-v4-pro' },
        getAgentFramework('codex')
      )
    ).toMatchObject({
      apiEndpoints: ['messages', 'chat-completions', 'responses'],
      frameworkCompatible: true,
      needsChatResponsesToChatCompletionsBridge: false,
      needsNativeResponsesCompatibility: true
    })
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'projects Ark capabilities without changing a saved selection for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'ark',
        type: 'official',
        vendorId: 'volcengine',
        name: 'Ark',
        model: 'doubao-seed-2-1-pro-260628'
      }
      const before = structuredClone(provider)
      const framework = getAgentFramework(frameworkId)
      for (const model of [
        'doubao-seed-2-1-pro-260915',
        'deepseek-v4-1-flash-260910',
        'glm-5-3-flash-260828'
      ]) {
        const target = owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
        expect(target).toMatchObject({
          effectiveModel: model,
          frameworkCompatible: true,
          needsChatResponsesToChatCompletionsBridge: false,
          needsNativeResponsesCompatibility: frameworkId === 'codex',
          provider: { supportsImageInput: true, contextWindow: 1_024_000 }
        })
      }
      expect(
        owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework).effectiveModel
      ).toBe('doubao-seed-2-1-pro-260628')
      expect(provider).toEqual(before)
      expect(
        resolveProviderDraft({ type: 'official', vendorId: 'volcengine', key: 'synthetic-key' })
      ).toMatchObject({ model: 'doubao-seed-2-1-pro-260915' })
    }
  )

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'projects the SenseNova catalog and preserves a pinned legacy model for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'sensenova',
        type: 'official',
        vendorId: 'sensenova',
        name: 'SenseNova'
      }
      const before = structuredClone(provider)
      const framework = getAgentFramework(frameworkId)
      const targets = owner.resolveRuntimeModelCatalog(provider, framework)

      expect(targets.map(({ effectiveModel }) => effectiveModel)).toEqual([
        'sensenova-6.8-flash-lite',
        'deepseek-v4-pro',
        'deepseek-v4-flash',
        'glm-5.2',
        'kimi-k3',
        'sensenova-6.7-flash-lite'
      ])
      for (const target of targets) {
        const messagesSupported = [
          'sensenova-6.8-flash-lite',
          'deepseek-v4-flash',
          'sensenova-6.7-flash-lite'
        ].includes(target.effectiveModel ?? '')
        expect(target).toMatchObject({
          frameworkCompatible: frameworkId !== 'claude-code' || messagesSupported,
          needsChatResponsesToChatCompletionsBridge: frameworkId === 'codex',
          needsNativeResponsesCompatibility: false,
          provider: {
            vendorId: 'sensenova',
            baseUrl: 'https://token.sensenova.cn',
            chatCompletionsBaseUrl: 'https://token.sensenova.cn/v1',
            supportsImageInput: [
              'sensenova-6.8-flash-lite',
              'kimi-k3',
              'sensenova-6.7-flash-lite'
            ].includes(target.effectiveModel ?? '')
          }
        })
      }
      expect(
        owner.resolveRuntimeTarget(provider, { kind: 'provider-default' }, framework).effectiveModel
      ).toBe('sensenova-6.8-flash-lite')
      expect(
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'configured', requestedModel: 'sensenova-6.7-flash-lite' },
          framework
        ).effectiveModel
      ).toBe('sensenova-6.7-flash-lite')
      expect(provider).toEqual(before)
    }
  )

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'routes SenseNova Global and rejects China-only models for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'sensenova-global',
        type: 'official',
        vendorId: 'sensenova',
        name: 'SenseNova Global',
        region: 'global',
        fetchedModels: ['deepseek-v4-pro', 'sensenova-6.7-flash-lite']
      }
      const before = structuredClone(provider)
      const framework = getAgentFramework(frameworkId)
      expect(owner.toProviderView(provider).models).toEqual(['sensenova-6.8-flash-lite'])
      expect(owner.resolveRuntimeModelCatalog(provider, framework)).toEqual([
        expect.objectContaining({
          effectiveModel: 'sensenova-6.8-flash-lite',
          frameworkCompatible: true,
          needsChatResponsesToChatCompletionsBridge: frameworkId === 'codex',
          needsNativeResponsesCompatibility: false,
          provider: expect.objectContaining({
            baseUrl: 'https://token.sensenova.ai',
            chatCompletionsBaseUrl: 'https://token.sensenova.ai/v1',
            supportsImageInput: true
          })
        })
      ])
      for (const model of ['deepseek-v4-pro', 'sensenova-6.7-flash-lite']) {
        expect(() =>
          owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
        ).toThrow('not available')
        expect(() =>
          owner.resolveRuntimeTarget(
            provider,
            { kind: 'configured', requestedModel: model },
            framework
          )
        ).toThrow()
      }
      expect(
        owner.resolveRuntimeTarget(provider, { kind: 'provider-default' }, framework).effectiveModel
      ).toBe('sensenova-6.8-flash-lite')
      expect(provider).toEqual(before)
    }
  )

  it('enables image input for DeepSeek V4.1 Flash and aliases while keeping Flash aliases on Chat Completions', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'deepseek',
      type: 'official',
      vendorId: 'deepseek',
      name: 'DeepSeek'
    }

    expect(
      owner.resolveRuntimeTarget(
        provider,
        { kind: 'required', model: 'deepseek-flash' },
        getAgentFramework('codex')
      )
    ).toMatchObject({
      apiEndpoints: ['messages', 'chat-completions', 'responses'],
      needsNativeResponsesCompatibility: true,
      provider: { supportsImageInput: true, model: 'deepseek-flash' }
    })

    for (const model of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
      expect(
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model },
          getAgentFramework('codex')
        )
      ).toMatchObject({
        apiEndpoints: ['messages', 'chat-completions'],
        needsNativeResponsesCompatibility: false,
        provider: { supportsImageInput: true, model }
      })
    }
    expect(owner.toProviderView(provider).supportsImageInput).toBe(true)
  })

  it.each([
    ['hy4', true],
    ['glm-5.3-flash', true],
    ['deepseek/deepseek-flash', true],
    ['deepseek-v4.1-flash', true],
    ['minimax-m3', true],
    ['hy4-preview', false]
  ] as const)(
    'projects regional Tencent %s across every supported framework',
    (model, supportsImageInput) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'tencent-tokenhub',
        type: 'official',
        vendorId: 'tencent',
        region: 'international',
        name: 'Tencent TokenHub'
      }

      for (const frameworkId of ['claude-code', 'opencode', 'codex', 'codebuddy'] as const) {
        expect(
          owner.resolveRuntimeTarget(
            provider,
            { kind: 'required', model },
            getAgentFramework(frameworkId)
          )
        ).toMatchObject({
          effectiveModel: model,
          apiEndpoints: ['messages', 'chat-completions', 'responses'],
          frameworkCompatible: true,
          provider: {
            vendorId: 'tencent',
            baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com',
            chatCompletionsBaseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/v1',
            model,
            contextWindow: 1_000_000,
            supportsImageInput
          }
        })
      }

      expect(
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model },
          getAgentFramework('codex')
        )
      ).toMatchObject({
        needsChatResponsesToChatCompletionsBridge: false,
        needsNativeResponsesCompatibility: true
      })
    }
  )

  it.each([
    {
      vendorId: 'tencentcodingplan' as const,
      name: 'Tencent Coding Plan',
      model: 'deepseek-v4-flash-202605',
      baseUrl: 'https://api.lkeap.cloud.tencent.com/coding/anthropic',
      chatCompletionsBaseUrl: 'https://api.lkeap.cloud.tencent.com/coding/v3'
    },
    {
      vendorId: 'tencenttokenplan' as const,
      name: 'Tencent Token Plan',
      model: 'glm-5.2',
      baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic',
      chatCompletionsBaseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/plan/v3'
    }
  ])('projects $name across every supported framework', (expected) => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: expected.vendorId,
      type: 'official',
      vendorId: expected.vendorId,
      name: expected.name
    }

    for (const frameworkId of ['claude-code', 'opencode', 'codex', 'codebuddy'] as const) {
      expect(
        owner.resolveRuntimeTarget(
          provider,
          { kind: 'required', model: expected.model },
          getAgentFramework(frameworkId)
        )
      ).toMatchObject({
        effectiveModel: expected.model,
        apiEndpoints: ['messages', 'chat-completions'],
        frameworkCompatible: true,
        needsChatResponsesToChatCompletionsBridge: frameworkId === 'codex',
        needsNativeResponsesCompatibility: false,
        provider: {
          vendorId: expected.vendorId,
          baseUrl: expected.baseUrl,
          chatCompletionsBaseUrl: expected.chatCompletionsBaseUrl,
          model: expected.model
        }
      })
    }
  })

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'projects free gateway models through their supported protocols for %s',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      for (const [vendorId, models] of [
        ['openrouter', ['openrouter/free', 'google/gemma-4-31b-it:free']],
        ['opencode', ['big-pickle', 'mimo-v2.5-free']]
      ] as const) {
        const provider: StoredProvider = {
          id: vendorId,
          type: 'official',
          vendorId,
          name: vendorId
        }
        const framework = getAgentFramework(frameworkId)
        const catalog = owner.resolveRuntimeModelCatalog(provider, framework)
        for (const model of models) {
          expect(catalog.map(({ effectiveModel }) => effectiveModel)).toContain(model)
          expect(
            owner.resolveRuntimeTarget(provider, { kind: 'required', model }, framework)
          ).toMatchObject({
            effectiveModel: model,
            apiEndpoints:
              vendorId === 'openrouter' ? ['messages', 'chat-completions'] : ['chat-completions'],
            frameworkCompatible: vendorId === 'openrouter' || frameworkId !== 'claude-code',
            needsChatResponsesToChatCompletionsBridge: frameworkId === 'codex',
            needsNativeResponsesCompatibility: false,
            provider: { model, supportsImageInput: model !== 'big-pickle' }
          })
        }
      }
    }
  )

  it('routes mixed OpenCode Zen models only through their documented protocol', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'opencode-zen',
      type: 'official',
      vendorId: 'opencode',
      name: 'OpenCode Zen'
    }

    const responsesTarget = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: 'gpt-5.6-sol' },
      getAgentFramework('codex')
    )
    const incompatibleResponsesTarget = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: 'gpt-5.6-sol' },
      getAgentFramework('opencode')
    )
    const messagesTarget = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: 'claude-opus-5' },
      getAgentFramework('claude-code')
    )

    expect(responsesTarget).toMatchObject({
      apiEndpoints: ['responses'],
      frameworkCompatible: true,
      needsChatResponsesToChatCompletionsBridge: false,
      needsNativeResponsesCompatibility: true
    })
    expect(incompatibleResponsesTarget).toMatchObject({
      apiEndpoints: ['responses'],
      frameworkCompatible: false
    })
    expect(messagesTarget).toMatchObject({
      apiEndpoints: ['messages'],
      frameworkCompatible: true,
      needsChatResponsesToChatCompletionsBridge: false,
      needsNativeResponsesCompatibility: false
    })
  })

  it.each([
    ['gpt-6.1-sol', 'responses', 'codex'],
    ['gpt-6-sol', 'responses', 'codex'],
    ['gpt-6-luna', 'responses', 'codex'],
    ['claude-opus-5-5', 'messages', 'claude-code'],
    ['claude-sonnet-5-5', 'messages', 'claude-code'],
    ['qwen3.8-max', 'chat-completions', 'codex'],
    ['deepseek-v4-flash-vision-exp', 'chat-completions', 'codex']
  ] as const)('routes the new Zen model %s through %s', (model, endpoint, framework) => {
    const owner = new ProviderRuntimeProjectionOwner()
    const target = owner.resolveRuntimeTarget(
      { id: 'zen', type: 'official', vendorId: 'opencode', name: 'Zen' },
      { kind: 'required', model },
      getAgentFramework(framework)
    )
    expect(target).toMatchObject({
      effectiveModel: model,
      apiEndpoints: [endpoint],
      frameworkCompatible: true,
      needsChatResponsesToChatCompletionsBridge: endpoint === 'chat-completions',
      needsNativeResponsesCompatibility: endpoint === 'responses'
    })
  })

  it('keeps an exact required model when a subscription catalog is unknown', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'builtin-claude-shared',
      type: 'claude-shared',
      name: 'Claude shared'
    }

    const target = owner.resolveRuntimeTarget(
      provider,
      { kind: 'required', model: 'account-model' },
      getAgentFramework('claude-code')
    )

    expect(target).toMatchObject({
      effectiveModel: 'account-model',
      provider: { model: 'account-model' }
    })
  })

  it.each(['open-science-agent', 'opencode'] as const)(
    'excludes non-streaming Lab models from the %s runtime catalog',
    (frameworkId) => {
      const owner = new ProviderRuntimeProjectionOwner()
      const provider: StoredProvider = {
        id: 'builtin-lab',
        type: 'lab',
        name: 'team',
        baseUrl: 'https://lab.example.com/v1',
        model: 'team:stream',
        fetchedModels: ['team:stream', 'team:batch'],
        modelStreaming: { 'team:stream': true, 'team:batch': false },
        apiEndpoints: ['chat-completions']
      }
      const framework = getAgentFramework(frameworkId)
      expect(owner.resolveRuntimeModelCatalog(provider, framework)).toEqual([
        expect.objectContaining({ effectiveModel: 'team:stream' })
      ])
      expect(() =>
        owner.resolveRuntimeTarget(provider, { kind: 'required', model: 'team:batch' }, framework)
      ).toThrow(/does not support streaming/)
    }
  )

  it('rejects every Lab runtime target when the fetched catalog is empty', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'builtin-lab',
      type: 'lab',
      name: 'team',
      baseUrl: 'https://lab.example.com/v1',
      model: 'team:removed',
      fetchedModels: []
    }
    const framework = getAgentFramework('open-science-agent')
    expect(owner.resolveRuntimeModelCatalog(provider, framework)).toEqual([])
    expect(() =>
      owner.resolveRuntimeTarget(
        provider,
        { kind: 'configured', requestedModel: 'team:removed' },
        framework
      )
    ).toThrow(/no longer available/)
  })

  it('builds a catalog and reasoning profile through the same effective-model policy', () => {
    const owner = new ProviderRuntimeProjectionOwner()
    const provider: StoredProvider = {
      id: 'provider-1',
      type: 'custom',
      name: 'Lab gateway',
      model: 'lab-model',
      apiEndpoints: ['messages']
    }

    expect(owner.resolveRuntimeModelCatalog(provider, getAgentFramework('claude-code'))).toEqual([
      expect.objectContaining({ effectiveModel: 'lab-model', frameworkCompatible: true })
    ])
    expect(owner.resolveRuntimeReasoningEffortProfile(provider, 'unavailable-model')).toMatchObject(
      {
        supported: true
      }
    )
  })
})

it('rejects a persisted remote HTTP provider before projecting credentials into an agent process', () => {
  const owner = new ProviderRuntimeProjectionOwner()
  const provider: StoredProvider = {
    id: 'legacy',
    name: 'Legacy',
    type: 'custom',
    baseUrl: 'http://remote-gateway.invalid',
    model: 'model',
    keyRef: encryptKey('PRIVACY_CANARY')
  }
  expect(() => owner.resolveProvider(provider)).toThrow(
    expect.objectContaining({ code: 'MODEL_HTTP_DESTINATION_NOT_ALLOWED' })
  )
  for (const baseUrl of [
    'http://user:pass@gateway.example',
    'http://gateway.example?token=x',
    'invalid'
  ]) {
    expect(() => owner.resolveProvider({ ...provider, baseUrl })).toThrow()
    expect(() => owner.resolveProvider({ ...provider, baseUrl })).not.toThrow(
      expect.objectContaining({ code: 'MODEL_HTTP_DESTINATION_NOT_ALLOWED' })
    )
  }
  expect(owner.toProviderView(provider).baseUrl).toBe(provider.baseUrl)
})

await configureTestElectronHost(await import('electron'))

it('projects the shared HTTP grant only when the backend supplies it', () => {
  const owner = new ProviderRuntimeProjectionOwner()
  const provider: StoredProvider = {
    id: 'http-gateway',
    type: 'custom',
    name: 'HTTP gateway',
    baseUrl: 'http://gateway.example:8080/v1',
    model: 'model',
    keyRef: 'enc:key',
    apiEndpoints: ['messages']
  }
  const framework = getAgentFramework('claude-code')
  expect(() => owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework)).toThrow(
    expect.objectContaining({ code: 'MODEL_HTTP_DESTINATION_NOT_ALLOWED' })
  )
  expect(
    owner.resolveRuntimeTarget(provider, { kind: 'configured' }, framework, {
      allowInsecureHttp: true
    }).provider.allowInsecureHttp
  ).toBe(true)
})

it('projects MiniMax DeepSeek Flash with the bundled 1M context', () => {
  const owner = new ProviderRuntimeProjectionOwner()
  const provider: StoredProvider = {
    id: 'minimax',
    type: 'official',
    vendorId: 'minimax',
    name: 'MiniMax',
    model: 'deepseek-flash',
    fetchedModels: ['deepseek-flash'],
    modelCatalog: { fetchedAt: 1, models: [{ id: 'deepseek-flash' }] }
  }
  const target = owner.resolveRuntimeTarget(
    provider,
    { kind: 'required', model: 'deepseek-flash' },
    getAgentFramework('open-science-agent')
  )
  expect(target.provider).toMatchObject({ model: 'deepseek-flash', contextWindow: 1_000_000 })
})
