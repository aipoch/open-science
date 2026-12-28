import { resolvePromptCachePlacement } from './prompt-cache'
import { describe, expect, it } from 'vitest'

import { getProviderModels, resolveProviderImageBaseUrl } from './definitions'
import { OFFICIAL_VENDORS } from './data'
import type { ModelProtocol } from '../protocols/types'
import {
  manualProviderDefaultContextWindow,
  manualProviderPresetModels
} from './manual-connections'
import {
  getOfficialVendor,
  getVendorModelIds,
  isOfficialVendorId,
  isVendorModelMultimodal,
  isVendorModelResponsesSupported,
  getVendorModelContextWindow,
  resolveVendorApiEndpoints,
  resolveVendorApiKeyUrl,
  resolveVendorBaseUrl,
  resolveVendorModelApiEndpoints,
  resolveVendorModelsUrl,
  getVendorModelReasoningCapability,
  resolveVendorChatCompletionsBaseUrl,
  resolveVendorResponsesBaseUrl,
  usesVendorMessagesApiKeyHeader,
  vendorHasRegions
} from './lookup'
import { type OfficialVendorId } from './types'

describe('provider registry', () => {
  it.each([
    ['anthropic', 'messages', 'claude', 'top-level'],
    ['anthropic', 'responses', 'claude', undefined],
    ['openrouter', 'messages', 'anthropic/claude-sonnet', 'top-level'],
    ['openrouter', 'messages', 'openai/gpt', undefined],
    ['openrouter', 'messages', 'openrouter/auto', undefined],
    ['openrouter', 'messages', 'openrouter/free', undefined],
    ['openrouter', 'messages', '~anthropic/claude-sonnet-latest', undefined],
    ['openrouter', 'chat-completions', 'anthropic/claude-sonnet', undefined],
    ['microsoft-foundry', 'messages', 'research-prod', 'top-level'],
    ['microsoft-foundry', 'chat-completions', 'research-prod', undefined],
    [
      'aws-bedrock',
      'messages',
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'last-eligible-block'
    ],
    ['aws-bedrock', 'messages', 'us.anthropic.claude-sonnet-4-6', undefined],
    ['aws-bedrock', 'messages', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', undefined],
    ['aws-bedrock', 'messages', 'eu.anthropic.claude-haiku-4-5-20251001-v1:0', undefined],
    ['aws-bedrock', 'messages', 'custom-deployment', undefined],
    ['aws-bedrock', 'chat-completions', 'us.anthropic.claude-haiku-4-5-20251001-v1:0', undefined],
    ['deepseek', 'messages', 'claude', undefined],
    [undefined, 'messages', 'claude', undefined]
  ] as const)(
    'resolves prompt cache placement for %s %s %s',
    (vendor, protocol, model, expected) => {
      expect(resolvePromptCachePlacement(vendor, protocol, model)).toBe(expected)
    }
  )

  it('excludes context suffix aliases from every bundled official catalog', () => {
    for (const vendor of OFFICIAL_VENDORS) {
      for (const model of vendor.models) {
        expect(model.id, vendor.id).not.toMatch(/\[1m\]$/i)
      }
    }
  })

  it.each([
    ['anthropic', 'claude-opus-4-8'],
    ['deepseek', 'deepseek-v4-pro'],
    ['minimax', 'MiniMax-M3']
  ] as const)('retains the 1M context window on %s/%s', (vendorId, model) => {
    expect(getVendorModelIds(vendorId)).toContain(model)
    expect(getVendorModelContextWindow(vendorId, model)).toBe(1_000_000)
  })

  it.each(['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'])(
    'offers %s with published capabilities on the Kimi API',
    (model) => {
      expect(getVendorModelIds('kimi')).toContain(model)
      expect(getVendorModelContextWindow('kimi', model)).toBe(1_048_576)
      expect(getVendorModelReasoningCapability('kimi', model)).toEqual({
        supported: true,
        values: ['low', 'high', 'max']
      })
      expect(isVendorModelMultimodal('kimi', model)).toBe(true)
      expect(resolveVendorModelApiEndpoints('kimi', model)).toEqual([
        'messages',
        'chat-completions'
      ])
      expect(isVendorModelResponsesSupported('kimi', model)).toBe(false)
      expect(getVendorModelIds('kimiforcode')).not.toContain(model)
    }
  )

  it.each([
    ['kimi', 'kimi-k3.2-flash'],
    ['kimiforcode', 'k3.2-flash']
  ] as const)('offers Kimi K3.2 Flash as %s/%s', (vendor, model) => {
    expect(getVendorModelContextWindow(vendor, model)).toBe(1_048_576)
    expect(isVendorModelMultimodal(vendor, model)).toBe(true)
    expect(getVendorModelReasoningCapability(vendor, model)).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
  })

  it.each(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-astra'])(
    'offers %s with its published capabilities',
    (model) => {
      expect(getOfficialVendor('openai')?.models).toContainEqual(
        expect.objectContaining({ id: model, contextWindow: 1_050_000, maxOutputTokens: 128_000 })
      )
      expect(isVendorModelMultimodal('openai', model)).toBe(true)
      expect(resolveVendorModelApiEndpoints('openai', model)).toEqual(['responses'])
      expect(getVendorModelReasoningCapability('openai', model)).toEqual({
        supported: true,
        values: ['low', 'medium', 'high', 'xhigh', 'max']
      })
    }
  )

  it('offers GPT-6.1 Terra with its published capabilities', () => {
    const model = 'gpt-6.1-terra'
    expect(getVendorModelIds('openai')).toContain(model)
    expect(getVendorModelContextWindow('openai', model)).toBe(1_050_000)
    expect(isVendorModelMultimodal('openai', model)).toBe(true)
    expect(resolveVendorModelApiEndpoints('openai', model)).toEqual(['responses'])
    expect(getVendorModelReasoningCapability('openai', model)).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
  })

  it.each([
    'claude-sonnet-5-6',
    'claude-opus-5-6',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-fable-5-2'
  ])('offers %s with its published capabilities on the Anthropic Messages API', (model) => {
    expect(getVendorModelIds('anthropic')).toContain(model)
    expect(
      getOfficialVendor('anthropic')?.models.find(({ id }) => id === model)?.maxOutputTokens
    ).toBe(128_000)
    expect(getVendorModelContextWindow('anthropic', model)).toBe(1_000_000)
    expect(isVendorModelMultimodal('anthropic', model)).toBe(true)
    expect(resolveVendorModelApiEndpoints('anthropic', model)).toEqual(['messages'])
    expect(getVendorModelReasoningCapability('anthropic', model)).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
  })

  it('defines a static endpoint and catalog unless the connection supplies both', () => {
    for (const vendor of OFFICIAL_VENDORS) {
      const hasBaseUrl = Boolean(vendor.baseUrl)
      const hasRegions = (vendor.regions?.length ?? 0) > 0

      expect(vendor.reasoningEffort).toBeDefined()
      if (vendor.requiresConnectionConfiguration) {
        expect(hasBaseUrl || hasRegions).toBe(false)
        expect(vendor.models).toHaveLength(0)
        continue
      }
      expect(hasBaseUrl).not.toBe(hasRegions) // exactly one is set
      expect(vendor.models.length).toBeGreaterThan(0)
      for (const region of vendor.regions ?? []) {
        if (!region.modelIds) continue
        expect(region.modelIds.length).toBeGreaterThan(0)
        expect(new Set(region.modelIds).size).toBe(region.modelIds.length)
        for (const modelId of region.modelIds) {
          expect(vendor.models.some(({ id }) => id === modelId)).toBe(true)
        }
      }
    }
  })

  it('narrows known vendor ids and rejects unknown values', () => {
    expect(isOfficialVendorId('deepseek')).toBe(true)
    expect(isOfficialVendorId('openai')).toBe(true)
    expect(isOfficialVendorId('xai')).toBe(true)
    expect(isOfficialVendorId('apodex')).toBe(true)
    expect(isOfficialVendorId('tencent')).toBe(true)
    expect(isOfficialVendorId('tencentcodingplan')).toBe(true)
    expect(isOfficialVendorId('tencenttokenplan')).toBe(true)
    expect(isOfficialVendorId('nvidia')).toBe(true)
    expect(isOfficialVendorId('requesty')).toBe(true)
    expect(isOfficialVendorId('trustedrouter')).toBe(true)
    expect(isOfficialVendorId(undefined)).toBe(false)
    expect(isOfficialVendorId(42)).toBe(false)
  })

  it('places Grok immediately after Anthropic in the official provider picker', () => {
    const anthropicIndex = OFFICIAL_VENDORS.findIndex((vendor) => vendor.id === 'anthropic')

    expect(anthropicIndex).toBeGreaterThanOrEqual(0)
    expect(OFFICIAL_VENDORS[anthropicIndex + 1]?.id).toBe('xai')
  })

  it('places OpenCode Go and Zen before OpenRouter with curated mixed-protocol catalogs', () => {
    const openRouterIndex = OFFICIAL_VENDORS.findIndex((vendor) => vendor.id === 'openrouter')
    const goModels = getOfficialVendor('opencode-go')?.models.map(({ id }) => id)
    const zenModels = getOfficialVendor('opencode')?.models.map(({ id }) => id)

    expect(
      OFFICIAL_VENDORS.slice(openRouterIndex - 2, openRouterIndex + 1).map(({ id }) => id)
    ).toEqual(['opencode-go', 'opencode', 'openrouter'])
    expect(resolveVendorBaseUrl('opencode-go')).toBe('https://opencode.ai/zen/go/v1')
    expect(resolveVendorBaseUrl('opencode')).toBe('https://opencode.ai/zen/v1')
    expect(resolveVendorApiEndpoints('opencode-go')).toEqual(['chat-completions'])
    expect(resolveVendorApiEndpoints('opencode')).toEqual(['chat-completions'])
    expect(resolveVendorModelsUrl('opencode-go')).toBe('https://opencode.ai/inference/go/v1/models')
    expect(resolveVendorModelsUrl('opencode')).toBe('https://opencode.ai/inference/v1/models')

    expect(goModels).toEqual([
      'kimi-k2.7-code',
      'grok-4.7',
      'grok-4.6',
      'gpt-5.6-luna',
      'glm-5.3-flash',
      'glm-5.3',
      'glm-5.2',
      'glm-5.1',
      'kimi-k3',
      'kimi-k2.6',
      'longcat-2.0',
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'mimo-v2.6-flash',
      'mimo-v2.6-pro',
      'mimo-v2.5',
      'mimo-v2.5-pro',
      'minimax-m3',
      'muse-spark-1.3-contributor',
      'muse-spark-1.2-contributor',
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'hy4-preview',
      'hy3'
    ])
    expect(zenModels).toEqual([
      'kimi-k2.7-code',
      'gpt-6.3-astra',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'claude-fable-5-1',
      'claude-fable-5',
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'grok-4.7',
      'grok-4.6',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4',
      'gpt-5.4-pro',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5.3-codex',
      'gpt-5.3-codex-spark',
      'gpt-5.2',
      'gpt-5.1',
      'gpt-5',
      'gpt-5-nano',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-opus-4-5',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'grok-4.5',
      'grok-build-0.1',
      'muse-spark-1.3',
      'muse-spark-1.2',
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.5-plus',
      'kimi-k3',
      'kimi-k2.6',
      'deepseek-v4.1-flash',
      'deepseek-v4-flash-vision-exp',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'minimax-m3',
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.2',
      'glm-5.1',
      'big-pickle',
      'mimo-v2.5-free'
    ])
    // Deliberately curated out, two standing policies: legacy lower-tier models are not backfilled
    // (m2.x MiniMax, qwen3.6-plus, glm-5, kimi-k2.5, gpt-5.x codex variants older than gpt-5.3-codex),
    // and the transient limited-time free entries stay out — the free roster churns too fast to ship
    // bundled (big-pickle and mimo-v2.5-free predate this policy and are grandfathered).
    for (const excluded of [
      'minimax-m2.7',
      'minimax-m2.5',
      'qwen3.6-plus',
      'glm-5',
      'kimi-k2.5',
      'gpt-5-codex',
      'gpt-5.1-codex',
      'muse-spark-1.3-contributor-free',
      'mimo-v2.6-flash-free',
      'nemotron-3-ultra-free'
    ]) {
      expect(goModels).not.toContain(excluded)
      expect(zenModels).not.toContain(excluded)
    }
    expect(resolveVendorModelApiEndpoints('opencode-go', 'kimi-k2.7-code')).toEqual([
      'chat-completions'
    ])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'grok-4.6')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'minimax-m3')).toEqual(['messages'])
    expect(resolveVendorModelApiEndpoints('opencode', 'gpt-5.6-sol')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode', 'claude-opus-5')).toEqual(['messages'])
    expect(resolveVendorModelApiEndpoints('opencode', 'minimax-m3')).toEqual(['chat-completions'])
    expect(isVendorModelMultimodal('opencode-go', 'glm-5.3-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'gpt-5.3-codex-spark')).toBe(false)
  })

  it.each([
    ['gpt-6.3-astra', 'responses', 1_050_000, ['low', 'medium', 'high', 'xhigh', 'max']],
    ['gpt-6.1-sol', 'responses', 1_050_000, ['low', 'medium', 'high', 'xhigh', 'max']],
    ['gpt-6-sol', 'responses', 1_050_000, ['none', 'low', 'medium', 'high', 'max']],
    ['gpt-6-luna', 'responses', 1_050_000, ['none', 'low', 'medium', 'high', 'max']],
    ['claude-opus-5-5', 'messages', 1_000_000, ['low', 'medium', 'high', 'xhigh', 'max']],
    ['claude-sonnet-5-5', 'messages', 1_000_000, ['low', 'medium', 'high', 'xhigh', 'max']],
    ['qwen3.8-max', 'chat-completions', 262_144, ['none', 'high', 'high', 'high', 'high']],
    [
      'deepseek-v4-flash-vision-exp',
      'chat-completions',
      1_000_000,
      ['low', 'high', 'max', 'max', 'max']
    ]
  ] as const)('exposes the verified Zen capabilities for %s', (model, endpoint, context, slots) => {
    // Protocol: opencode.ai/docs/zen; availability: opencode.ai/zen/v1/models;
    // context, vision, effort, and Sonnet 5.5 SDK: models.dev/api.json (opencode), 2026-10-03.
    expect(resolveVendorModelApiEndpoints('opencode', model)).toEqual([endpoint])
    expect(getVendorModelContextWindow('opencode', model)).toBe(context)
    expect(getVendorModelReasoningCapability('opencode', model)).toEqual({
      supported: true,
      values: [...new Set(slots)]
    })
    expect(isVendorModelMultimodal('opencode', model)).toBe(true)
    expect(getOfficialVendor('opencode')?.models.map(({ id }) => id)).not.toContain('jev-1.13')
    expect(getOfficialVendor('opencode')?.models.map(({ id }) => id)).not.toContain('jev-1.13-free')
  })

  it('exposes the 2026-09 OpenCode Zen additions with their documented capabilities', () => {
    // Protocol per https://opencode.ai/docs/zen; context/vision/effort per
    // https://models.dev/api.json (opencode), checked 2026-09-22.
    expect(resolveVendorModelApiEndpoints('opencode', 'gpt-6-astra')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode', 'claude-fable-5-1')).toEqual(['messages'])
    expect(resolveVendorModelApiEndpoints('opencode', 'grok-4.7')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode', 'muse-spark-1.3')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode', 'qwen3.8-flash')).toEqual(['messages'])
    expect(resolveVendorModelApiEndpoints('opencode', 'deepseek-v4.1-flash')).toEqual([
      'chat-completions'
    ])
    expect(resolveVendorModelApiEndpoints('opencode', 'glm-5.3')).toEqual(['chat-completions'])
    expect(resolveVendorModelApiEndpoints('opencode', 'glm-5.3-flash')).toEqual([
      'chat-completions'
    ])
    expect(getVendorModelContextWindow('opencode', 'gpt-6-astra')).toBe(1_050_000)
    expect(getVendorModelContextWindow('opencode', 'claude-fable-5-1')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode', 'grok-4.7')).toBe(500_000)
    expect(getVendorModelContextWindow('opencode', 'muse-spark-1.3')).toBe(1_048_576)
    expect(getVendorModelContextWindow('opencode', 'qwen3.8-flash')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode', 'deepseek-v4.1-flash')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode', 'glm-5.3')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode', 'glm-5.3-flash')).toBe(1_000_000)
    expect(getVendorModelReasoningCapability('opencode', 'gpt-6-astra')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('opencode', 'claude-fable-5-1')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('opencode', 'grok-4.7')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('opencode', 'muse-spark-1.3')).toEqual({
      supported: true,
      // models.dev lists a fifth xhigh rung; the shipped preset keeps the 1.2 ceiling.
      values: ['minimal', 'low', 'medium', 'high']
    })
    expect(getVendorModelReasoningCapability('opencode', 'qwen3.8-flash')).toEqual({
      supported: true,
      values: ['low', 'medium', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('opencode', 'deepseek-v4.1-flash')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('opencode', 'glm-5.3')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('opencode', 'glm-5.3-flash')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(isVendorModelMultimodal('opencode', 'gpt-6-astra')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'claude-fable-5-1')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'grok-4.7')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'muse-spark-1.3')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'qwen3.8-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'deepseek-v4.1-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode', 'glm-5.3')).toBe(false)
    expect(isVendorModelMultimodal('opencode', 'glm-5.3-flash')).toBe(true)
  })

  it('exposes the 2026-09 OpenCode Go additions with their documented capabilities', () => {
    // Protocol per https://opencode.ai/docs/go; context/vision/effort per
    // https://models.dev/api.json (opencode-go), checked 2026-09-22.
    expect(resolveVendorModelApiEndpoints('opencode-go', 'grok-4.7')).toEqual(['responses'])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'deepseek-v4.1-flash')).toEqual([
      'chat-completions'
    ])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'mimo-v2.6-flash')).toEqual([
      'chat-completions'
    ])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'mimo-v2.6-pro')).toEqual([
      'chat-completions'
    ])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'muse-spark-1.3-contributor')).toEqual([
      'responses'
    ])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'qwen3.8-flash')).toEqual(['messages'])
    expect(resolveVendorModelApiEndpoints('opencode-go', 'hy4-preview')).toEqual([
      'chat-completions'
    ])
    expect(getVendorModelContextWindow('opencode-go', 'grok-4.7')).toBe(500_000)
    expect(getVendorModelContextWindow('opencode-go', 'deepseek-v4.1-flash')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode-go', 'mimo-v2.6-flash')).toBe(1_048_576)
    expect(getVendorModelContextWindow('opencode-go', 'mimo-v2.6-pro')).toBe(1_048_576)
    expect(getVendorModelContextWindow('opencode-go', 'muse-spark-1.3-contributor')).toBe(1_048_576)
    expect(getVendorModelContextWindow('opencode-go', 'qwen3.8-flash')).toBe(1_000_000)
    expect(getVendorModelContextWindow('opencode-go', 'hy4-preview')).toBe(1_024_000)
    expect(getVendorModelReasoningCapability('opencode-go', 'grok-4.7')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'deepseek-v4.1-flash')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'qwen3.8-flash')).toEqual({
      supported: true,
      values: ['low', 'medium', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'muse-spark-1.3-contributor')).toEqual({
      supported: true,
      values: ['minimal', 'low', 'medium', 'high']
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'hy4-preview')).toEqual({
      supported: true,
      values: ['none', 'high']
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'mimo-v2.6-flash')).toEqual({
      supported: false
    })
    expect(getVendorModelReasoningCapability('opencode-go', 'mimo-v2.6-pro')).toEqual({
      supported: false
    })
    expect(isVendorModelMultimodal('opencode-go', 'grok-4.7')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'deepseek-v4.1-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'mimo-v2.6-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'mimo-v2.6-pro')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'muse-spark-1.3-contributor')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'qwen3.8-flash')).toBe(true)
    expect(isVendorModelMultimodal('opencode-go', 'hy4-preview')).toBe(false)
  })

  it.each([
    { vendorId: 'openrouter', model: 'openrouter/free', contextWindow: 200_000, vision: true },
    {
      vendorId: 'openrouter',
      model: 'google/gemma-4-31b-it:free',
      contextWindow: 262_144,
      vision: true
    },
    { vendorId: 'opencode', model: 'big-pickle', contextWindow: 200_000, vision: false },
    { vendorId: 'opencode', model: 'mimo-v2.5-free', contextWindow: 200_000, vision: true }
  ] as const)('offers $vendorId/$model with its documented capabilities', (entry) => {
    expect(getVendorModelIds(entry.vendorId)).toContain(entry.model)
    expect(resolveVendorModelApiEndpoints(entry.vendorId, entry.model)).toEqual(
      entry.vendorId === 'openrouter' ? ['messages', 'chat-completions'] : ['chat-completions']
    )
    expect(isVendorModelResponsesSupported(entry.vendorId, entry.model)).toBe(false)
    expect(getVendorModelContextWindow(entry.vendorId, entry.model)).toBe(entry.contextWindow)
    expect(isVendorModelMultimodal(entry.vendorId, entry.model)).toBe(entry.vision)
    expect(getVendorModelReasoningCapability(entry.vendorId, entry.model)).toEqual({
      supported: false
    })
  })

  it('routes NVIDIA through Chat Completions with a curated agent catalog', () => {
    expect(resolveVendorApiEndpoints('nvidia')).toEqual(['chat-completions'])
    expect(resolveVendorBaseUrl('nvidia')).toBe('https://integrate.api.nvidia.com/v1')
    expect(resolveVendorApiKeyUrl('nvidia')).toBe('https://build.nvidia.com/settings/api-keys')
    expect(resolveVendorModelsUrl('nvidia')).toBe('https://integrate.api.nvidia.com/v1/models')

    expect(getOfficialVendor('nvidia')?.models.map(({ id }) => id)).toEqual([
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'deepseek-ai/deepseek-v4-pro-0813',
      'minimaxai/minimax-m3',
      'poolside/laguna-xs-2.1',
      'meta/muse-glimmer-30b',
      'moonshotai/kimi-k3'
    ])
    expect(isVendorModelMultimodal('nvidia', 'minimaxai/minimax-m3')).toBe(true)
    expect(isVendorModelMultimodal('nvidia', 'meta/muse-glimmer-30b')).toBe(true)
    expect(isVendorModelMultimodal('nvidia', 'moonshotai/kimi-k3')).toBe(true)
    expect(isVendorModelMultimodal('nvidia', 'poolside/laguna-xs-2.1')).toBe(false)
  })

  it('resolves a single-endpoint vendor base URL', () => {
    expect(resolveVendorBaseUrl('openai')).toBe('https://api.openai.com')
    expect(getOfficialVendor('openai')?.apiEndpoints).toEqual(['responses'])
    expect(resolveVendorBaseUrl('deepseek')).toBe('https://api.deepseek.com/anthropic')
    expect(getOfficialVendor('deepseek')?.label).toBe('DeepSeek')
  })

  it('resolves V4.1 Flash protocol, context and reasoning capabilities', () => {
    expect(resolveVendorModelApiEndpoints('deepseek', 'deepseek-flash')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(isVendorModelResponsesSupported('deepseek', 'deepseek-flash')).toBe(true)
    expect(getVendorModelContextWindow('deepseek', 'deepseek-flash')).toBe(1_000_000)
    expect(getVendorModelReasoningCapability('deepseek', 'deepseek-flash')).toEqual({
      supported: true,
      values: ['none', 'high', 'max']
    })
  })

  it('ships DeepSeek V4.1 Flash under its official API id while retaining legacy models', () => {
    expect(
      getOfficialVendor('deepseek')?.models.map(({ id, contextWindow }) => ({ id, contextWindow }))
    ).toEqual([
      { id: 'deepseek-flash', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-pro', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-flash', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-flash-vision-exp', contextWindow: 1_000_000 }
    ])

    expect(resolveVendorChatCompletionsBaseUrl('deepseek')).toBe('https://api.deepseek.com/v1')
    expect(resolveVendorResponsesBaseUrl('deepseek')).toBe('https://api.deepseek.com')
    expect(resolveVendorApiEndpoints('deepseek')).toEqual(['messages', 'chat-completions'])
  })

  it('resolves a multi-region vendor by region, defaulting to the first', () => {
    expect(vendorHasRegions('minimax')).toBe(true)
    expect(resolveVendorBaseUrl('minimax', 'china')).toBe('https://api.minimaxi.com/anthropic')
    // Unknown / missing region falls back to the first region.
    expect(resolveVendorBaseUrl('minimax', 'nope')).toBe('https://api.minimax.io/anthropic')
    expect(resolveVendorBaseUrl('minimax')).toBe('https://api.minimax.io/anthropic')
  })

  it('serves MiniMax over Anthropic, OpenAI, and Responses per region', () => {
    // MiniMax exposes the Anthropic route plus the OpenAI /v1/chat/completions and /v1/responses.
    expect(resolveVendorApiEndpoints('minimax')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(resolveVendorChatCompletionsBaseUrl('minimax', 'global')).toBe(
      'https://api.minimax.io/v1'
    )
    expect(resolveVendorChatCompletionsBaseUrl('minimax', 'china')).toBe(
      'https://api.minimaxi.com/v1'
    )
    // Unknown / missing region falls back to the first region's OpenAI base.
    expect(resolveVendorChatCompletionsBaseUrl('minimax')).toBe('https://api.minimax.io/v1')
    expect(resolveVendorChatCompletionsBaseUrl('minimax', 'nope')).toBe('https://api.minimax.io/v1')
  })

  it.each(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash-Preview'])(
    'offers %s in both MiniMax regions',
    (model) => {
      for (const region of ['global', 'china']) {
        expect(getVendorModelIds('minimax', region)).toContain(model)
      }
      expect(getVendorModelContextWindow('minimax', model)).toBe(1_000_000)
      expect(isVendorModelMultimodal('minimax', model)).toBe(true)
      expect(resolveVendorModelApiEndpoints('minimax', model)).toEqual([
        'messages',
        'chat-completions',
        'responses'
      ])
      expect(getVendorModelReasoningCapability('minimax', model)).toEqual({
        supported: true,
        values: ['low', 'medium', 'high', 'xhigh', 'max']
      })
    }
  )

  it('routes GLM to Z.AI overseas and BigModel in China, on both endpoints', () => {
    expect(vendorHasRegions('zhipu')).toBe(true)
    expect(resolveVendorBaseUrl('zhipu', 'global')).toBe('https://api.z.ai/api/anthropic')
    expect(resolveVendorBaseUrl('zhipu', 'china')).toBe('https://open.bigmodel.cn/api/anthropic')
    // GLM also serves an OpenAI route under /api/paas/v4 (not /v1), so Codex can bridge it.
    expect(resolveVendorApiEndpoints('zhipu')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorChatCompletionsBaseUrl('zhipu', 'global')).toBe(
      'https://api.z.ai/api/paas/v4'
    )
    expect(resolveVendorChatCompletionsBaseUrl('zhipu', 'china')).toBe(
      'https://open.bigmodel.cn/api/paas/v4'
    )
  })

  it('offers GLM-4.5-Air through the official Zhipu provider', () => {
    expect(getOfficialVendor('zhipu')?.models).toContainEqual({
      id: 'glm-4.5-air',
      contextWindow: 128_000,
      maxOutputTokens: 98_304
    })
  })

  it('offers GLM-5.3 through the pay-as-you-go Zhipu provider', () => {
    expect(getOfficialVendor('zhipu')?.models).toContainEqual({
      id: 'glm-5.3',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      reasoningEffort: { supported: true, values: ['low', 'high', 'max'] }
    })
  })

  it('offers GLM-5.3-Flash through both Zhipu provider types', () => {
    const expected = {
      id: 'glm-5.3-flash',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      reasoningEffort: { supported: true, values: ['low', 'high', 'max'] }
    }

    expect(getOfficialVendor('zhipu')?.models).toContainEqual(expected)
    expect(getOfficialVendor('glmcodingplan')?.models).toContainEqual(expected)
  })

  it.each(['zhipu', 'glmcodingplan'] as const)('lists GLM-5.4 with vision for %s', (vendor) => {
    expect(getVendorModelContextWindow(vendor, 'glm-5.4')).toBe(1_000_000)
    expect(isVendorModelMultimodal(vendor, 'glm-5.4')).toBe(true)
  })

  it('routes the GLM Coding Plan through the /api/coding OpenAI path, per region', () => {
    expect(vendorHasRegions('glmcodingplan')).toBe(true)
    expect(resolveVendorApiEndpoints('glmcodingplan')).toEqual(['messages', 'chat-completions'])
    // The Anthropic route is unchanged from pay-as-you-go GLM.
    expect(resolveVendorBaseUrl('glmcodingplan', 'global')).toBe('https://api.z.ai/api/anthropic')
    expect(resolveVendorBaseUrl('glmcodingplan', 'china')).toBe(
      'https://open.bigmodel.cn/api/anthropic'
    )
    // The OpenAI route swaps /api/paas/v4 for the coding-plan /api/coding/paas/v4.
    expect(resolveVendorChatCompletionsBaseUrl('glmcodingplan', 'global')).toBe(
      'https://api.z.ai/api/coding/paas/v4'
    )
    expect(resolveVendorChatCompletionsBaseUrl('glmcodingplan', 'china')).toBe(
      'https://open.bigmodel.cn/api/coding/paas/v4'
    )
    // Quota-based plan: fixed catalog, no live model-list refresh.
    expect(resolveVendorModelsUrl('glmcodingplan')).toBeUndefined()

    expect(isVendorModelMultimodal('glmcodingplan', 'glm-5v-turbo')).toBe(false)
    expect(isVendorModelMultimodal('glmcodingplan', 'glm-5.3-flash')).toBe(true)
    expect(isVendorModelMultimodal('glmcodingplan', 'glm-5.3')).toBe(false)
    expect(isVendorModelMultimodal('glmcodingplan', 'glm-5.2')).toBe(false)
    // Each region points at its own subscription console.
    expect(resolveVendorApiKeyUrl('glmcodingplan', 'global')).toBe('https://z.ai/subscribe')
    expect(resolveVendorApiKeyUrl('glmcodingplan', 'china')).toBe('https://bigmodel.cn/glm-coding')
  })

  it('resolves model-specific static reasoning effort profiles without network discovery', () => {
    expect(getVendorModelReasoningCapability('openai', 'gpt-6-astra')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('openai', 'gpt-6-sol')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('openai', 'gpt-6-luna')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('anthropic', 'claude-fable-5-1')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('anthropic', 'claude-opus-5-5')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('openai', 'gpt-5.5')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('deepseek', 'deepseek-v4-pro')).toEqual({
      supported: true,
      values: ['none', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('glmcodingplan', 'glm-5.3')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('zhipu', 'glm-5.3-flash')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('glmcodingplan', 'glm-5.3-flash')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('stepfun', 'step-3.7-flash')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high']
    })
    expect(getVendorModelReasoningCapability('stepfun', 'step-5-preview')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high']
    })
    expect(getVendorModelReasoningCapability('anthropic', 'claude-haiku-4-5-20251001')).toEqual({
      supported: false
    })
    expect(getVendorModelReasoningCapability('xai', 'grok-4.5')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('xai', 'grok-4.3')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('xai', 'grok-build-0.1')).toEqual({
      supported: false
    })
    expect(getVendorModelReasoningCapability('minimax', 'MiniMax-M3')).toEqual({
      supported: true,
      values: ['none', 'high']
    })
    expect(getVendorModelReasoningCapability('minimax', 'MiniMax-M2.7')).toEqual({
      supported: false
    })
    expect(getVendorModelReasoningCapability('openrouter', 'deepseek/deepseek-v4-pro')).toEqual({
      supported: true,
      values: ['none', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'z-ai/glm-5.2')).toEqual({
      supported: true,
      values: ['none', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'anthropic/claude-haiku-4.5')).toEqual({
      supported: false
    })
    expect(getVendorModelReasoningCapability('openrouter', 'anthropic/claude-opus-5')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'openai/gpt-5.6-terra')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'openai/gpt-5.5-pro')).toEqual({
      supported: true,
      values: ['medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'openai/gpt-5.5')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'moonshotai/kimi-k3')).toEqual({
      supported: true,
      values: ['low', 'high', 'max']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'google/gemini-3.6-flash')).toEqual({
      supported: true,
      values: ['minimal', 'low', 'medium', 'high']
    })
    expect(
      getVendorModelReasoningCapability('openrouter', 'google/gemini-3.1-pro-preview')
    ).toEqual({ supported: true, values: ['low', 'medium', 'high'] })
    expect(getVendorModelReasoningCapability('openrouter', 'x-ai/grok-4.5')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high']
    })
    expect(getVendorModelReasoningCapability('openrouter', 'qwen/qwen3.7-max')).toEqual({
      supported: true,
      values: ['none', 'high']
    })
    expect(getVendorModelReasoningCapability('deepseek', undefined)).toEqual({
      supported: true,
      values: ['none', 'high', 'max']
    })
  })

  it('ships only unsupported or two-to-five-choice static model profiles', () => {
    for (const vendor of OFFICIAL_VENDORS) {
      for (const model of vendor.models) {
        const profile = getVendorModelReasoningCapability(vendor.id, model.id)
        if (!profile.supported) continue

        expect(new Set(profile.values).size).toBeGreaterThanOrEqual(2)
        expect(new Set(profile.values).size).toBeLessThanOrEqual(5)
      }
    }
  })

  it('exposes a model-list URL only for vendors that provide one', () => {
    expect(resolveVendorModelsUrl('deepseek')).toBe('https://api.deepseek.com/v1/models')
    // GLM/MiniMax don't expose a model-list endpoint yet, so refresh is hidden for them.
    expect(resolveVendorModelsUrl('zhipu')).toBeUndefined()
    expect(resolveVendorModelsUrl('minimax')).toBe('https://api.minimax.io/v1/models')
  })

  it('routes OpenRouter through both APIs with a curated catalog and no live refresh', () => {
    expect(getVendorModelIds('openrouter')[0]).toBe('openai/gpt-6.3-astra')
    expect(resolveVendorApiEndpoints('openrouter')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('openrouter')).toBe('https://openrouter.ai/api')
    expect(resolveVendorChatCompletionsBaseUrl('openrouter')).toBe('https://openrouter.ai/api/v1')
    expect(resolveVendorApiKeyUrl('openrouter')).toBe(
      'https://openrouter.ai/workspaces/default/keys'
    )
    // Curated (300+ live ids would flood the picker), so refresh-from-vendor is hidden.
    expect(resolveVendorModelsUrl('openrouter')).toBeUndefined()
  })

  it('routes Requesty through both APIs after OpenRouter with a curated catalog', () => {
    const openRouterIndex = OFFICIAL_VENDORS.findIndex((vendor) => vendor.id === 'openrouter')

    expect(
      OFFICIAL_VENDORS.slice(openRouterIndex + 1, openRouterIndex + 3).map(({ id }) => id)
    ).toEqual(['vectrust', 'requesty'])
    expect(getVendorModelIds('requesty')[0]).toBe('openai/gpt-6.3-astra')
    expect(resolveVendorApiEndpoints('requesty')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('requesty')).toBe('https://router.requesty.ai')
    expect(resolveVendorChatCompletionsBaseUrl('requesty')).toBe('https://router.requesty.ai/v1')
    expect(resolveVendorApiKeyUrl('requesty')).toBe('https://app.requesty.ai/api-keys')
    expect(resolveVendorModelsUrl('requesty')).toBeUndefined()
    expect(usesVendorMessagesApiKeyHeader('requesty')).toBe(false)

    expect(getVendorModelContextWindow('requesty', 'openai/gpt-5.4-mini')).toBe(400_000)
    expect(isVendorModelMultimodal('requesty', 'google/gemini-3.5-flash')).toBe(true)
    expect(isVendorModelMultimodal('requesty', 'somevendor/unknown-model')).toBe(false)
    expect(getVendorModelReasoningCapability('requesty', 'openai/gpt-5.5')).toEqual({
      supported: true,
      values: ['none', 'low', 'medium', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('requesty', 'anthropic/claude-haiku-4-5')).toEqual({
      supported: false
    })
  })

  it('routes TrustedRouter through both APIs with a public live catalog', () => {
    expect(getVendorModelIds('trustedrouter')[0]).toBe('openai/gpt-6.3-astra')
    expect(resolveVendorApiEndpoints('trustedrouter')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('trustedrouter')).toBe('https://api.trustedrouter.com')
    expect(resolveVendorChatCompletionsBaseUrl('trustedrouter')).toBe(
      'https://api.trustedrouter.com/v1'
    )
    expect(resolveVendorApiKeyUrl('trustedrouter')).toBe(
      'https://trustedrouter.com/console/api-keys?utm_source=open-science'
    )
    expect(usesVendorMessagesApiKeyHeader('trustedrouter')).toBe(false)
    expect(resolveVendorModelsUrl('trustedrouter')).toBe(
      'https://api.trustedrouter.com/v1/models?output_modalities=text&view=compact'
    )
    // An unlisted id gets no guessed capability before a refresh describes it.
    expect(isVendorModelMultimodal('trustedrouter', 'somevendor/unknown-model')).toBe(false)
    expect(getVendorModelReasoningCapability('trustedrouter', 'somevendor/unknown-model')).toEqual({
      supported: false
    })
  })

  it('defaults to GPT-6.3 Astra on both OpenAI-compatible Vectrust protocols', () => {
    const model = 'gpt-6.3-astra'
    const location = 'api.openai-next.com'
    const presets = (protocol: ModelProtocol): readonly string[] =>
      manualProviderPresetModels('vectrust', { location, protocol })

    expect(presets('chat-completions')[0]).toBe(model)
    expect(presets('responses')[0]).toBe(model)
    expect(presets('messages')).not.toContain(model)
    expect(manualProviderDefaultContextWindow('vectrust', model)).toBe(1_050_000)
  })

  it.each([
    ['openrouter', 'anthropic/claude-opus-5.5', 1_000_000, true],
    ['openrouter', 'anthropic/claude-sonnet-5.5', 1_000_000, true],
    ['openrouter', 'anthropic/claude-fable-5.1', 1_000_000, true],
    ['openrouter', 'openai/gpt-6.3-astra', 1_050_000, true],
    ['openrouter', 'openai/gpt-6.1-sol', 1_050_000, true],
    ['openrouter', 'openai/gpt-6.1-sol-pro', 1_050_000, true],
    ['openrouter', 'openai/gpt-6-astra', 1_050_000, true],
    ['openrouter', 'openai/gpt-6-astra-pro', 1_050_000, true],
    ['openrouter', 'openai/gpt-6-luna', 1_050_000, true],
    ['openrouter', 'openai/gpt-6-luna-pro', 1_050_000, true],
    ['openrouter', 'x-ai/grok-4.7', 500_000, true],
    ['openrouter', 'deepseek/deepseek-v4.1-flash', 1_048_576, true],
    ['openrouter', 'z-ai/glm-5.3', 1_048_576, false],
    ['openrouter', 'z-ai/glm-5.3-flash', 1_048_576, true],
    ['openrouter', 'qwen/qwen3.8-max-0902', 1_000_000, true],
    ['openrouter', 'minimax/minimax-m3', 1_048_576, true],
    ['openrouter', 'xiaomi/mimo-v2.6-pro', 1_050_000, true],
    ['openrouter', 'xiaomi/mimo-v2.6-flash', 1_050_000, true],
    ['requesty', 'anthropic/claude-sonnet-5-5', 1_000_000, true],
    ['requesty', 'anthropic/claude-fable-5.1', 1_000_000, true],
    ['requesty', 'openai/gpt-6.3-astra', 1_050_000, true],
    ['requesty', 'openai/gpt-6.1-sol', 1_050_000, true],
    ['requesty', 'openai/gpt-6-astra', 1_050_000, true],
    ['requesty', 'openai/gpt-6-luna', 1_050_000, true],
    ['requesty', 'google/gemini-3.6-flash', 1_048_576, true],
    ['requesty', 'xai/grok-4.7', 500_000, true],
    ['requesty', 'deepseek/deepseek-v4.1-flash', 1_000_000, true],
    ['requesty', 'zai/glm-5.3', 1_000_000, true],
    ['requesty', 'zai/glm-5.3-flash', 1_000_000, true],
    ['requesty', 'xiaomi/mimo-v2.6-pro', 1_048_576, true],
    ['requesty', 'xiaomi/mimo-v2.6-flash', 1_048_576, true],
    ['trustedrouter', 'openai/gpt-6.3-astra', 1_050_000, true],
    ['trustedrouter', 'anthropic/claude-sonnet-5.6', 1_000_000, true],
    ['trustedrouter', 'google/gemini-4-neon', 1_048_576, true],
    ['trustedrouter', 'x-ai/grok-4.7', 500_000, true],
    ['trustedrouter', 'z-ai/glm-5.4', 1_048_576, true]
  ] as const)(
    'offers %s %s with gateway-specific capabilities',
    (vendor, model, context, vision) => {
      expect(getVendorModelIds(vendor)).toContain(model)
      expect(getVendorModelContextWindow(vendor, model)).toBe(context)
      expect(isVendorModelMultimodal(vendor, model)).toBe(vision)
      expect(resolveVendorModelApiEndpoints(vendor, model)).toEqual([
        'messages',
        'chat-completions'
      ])
    }
  )

  it.each([
    ['openrouter', 'openai/gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['openrouter', 'openai/gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['openrouter', 'openai/gpt-6-luna', ['none', 'low', 'medium', 'high', 'max']],
    ['openrouter', 'x-ai/grok-4.7', ['low', 'medium', 'high', 'xhigh', 'xhigh']],
    ['openrouter', 'deepseek/deepseek-v4.1-flash', ['none', 'low', 'high', 'max', 'max']],
    ['openrouter', 'z-ai/glm-5.3', ['low', 'high', 'max', 'max', 'max']],
    ['openrouter', 'qwen/qwen3.8-max-0902', ['low', 'medium', 'high', 'xhigh', 'xhigh']],
    ['openrouter', 'google/gemini-3.5-flash', ['minimal', 'low', 'medium', 'high', 'high']],
    ['requesty', 'openai/gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['requesty', 'openai/gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'xhigh']],
    ['requesty', 'openai/gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'xhigh']],
    ['requesty', 'openai/gpt-6-luna', ['low', 'medium', 'high', 'xhigh', 'xhigh']],
    ['requesty', 'anthropic/claude-sonnet-5-5', ['low', 'medium', 'high', 'max', 'max']],
    ['requesty', 'google/gemini-3.6-flash', ['low', 'medium', 'high', 'high', 'high']],
    ['trustedrouter', 'openai/gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['trustedrouter', 'anthropic/claude-haiku-5.5', ['none', 'low', 'medium', 'high', 'high']],
    ['trustedrouter', 'deepseek/deepseek-v4.1-flash', ['none', 'low', 'high', 'max', 'max']]
  ] as const)('uses gateway effort semantics for %s %s', (vendor, model, slots) => {
    expect(getVendorModelReasoningCapability(vendor, model)).toEqual({
      supported: true,
      values: [...new Set(slots)]
    })
  })

  it.each([
    ['openrouter', 'minimax/minimax-m3'],
    ['openrouter', 'xiaomi/mimo-v2.6-pro'],
    ['openrouter', 'xiaomi/mimo-v2.6-flash'],
    ['requesty', 'xai/grok-4.7'],
    ['requesty', 'deepseek/deepseek-v4.1-flash'],
    ['requesty', 'zai/glm-5.3'],
    ['requesty', 'zai/glm-5.3-flash'],
    ['requesty', 'xiaomi/mimo-v2.6-pro'],
    ['requesty', 'xiaomi/mimo-v2.6-flash']
  ] as const)('hides undocumented effort controls for %s %s', (vendor, model) => {
    expect(getVendorModelReasoningCapability(vendor, model)).toEqual({ supported: false })
  })

  it('routes Xiaomi MIMO through both APIs with a live model list', () => {
    expect(resolveVendorApiEndpoints('xiaomimimo')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('xiaomimimo')).toBe('https://api.xiaomimimo.com/anthropic')
    expect(resolveVendorChatCompletionsBaseUrl('xiaomimimo')).toBe('https://api.xiaomimimo.com/v1')
    expect(resolveVendorModelsUrl('xiaomimimo')).toBe('https://api.xiaomimimo.com/v1/models')

    expect(getVendorModelIds('xiaomimimo')).toEqual([
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
      'mimo-v2.6-pro-ultraspeed',
      'mimo-v2.5-pro',
      'mimo-v2.5'
    ])
  })

  it.each(['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'])(
    'resolves Xiaomi MIMO %s capabilities',
    (model) => {
      expect(getVendorModelContextWindow('xiaomimimo', model)).toBe(1_000_000)
      expect(resolveVendorModelApiEndpoints('xiaomimimo', model)).toEqual([
        'messages',
        'chat-completions'
      ])
      expect(isVendorModelMultimodal('xiaomimimo', model)).toBe(true)
      expect(getVendorModelReasoningCapability('xiaomimimo', model)).toEqual({
        supported: true,
        values: ['none', 'high']
      })
    }
  )

  it.each([undefined, 'china', 'unknown'])(
    'preserves the China endpoint for SenseNova region %s',
    (region) => {
      expect(resolveVendorBaseUrl('sensenova', region)).toBe('https://token.sensenova.cn')
      expect(resolveVendorChatCompletionsBaseUrl('sensenova', region)).toBe(
        'https://token.sensenova.cn/v1'
      )
      expect(getVendorModelIds('sensenova', region)).toContain('sensenova-6.7-flash-lite')
    }
  )

  it('keeps the Global SenseNova catalog independent of China and stale discovery', () => {
    expect(resolveVendorBaseUrl('sensenova', 'global')).toBe('https://token.sensenova.ai')
    expect(resolveVendorChatCompletionsBaseUrl('sensenova', 'global')).toBe(
      'https://token.sensenova.ai/v1'
    )
    expect(resolveVendorApiKeyUrl('sensenova', 'global')).toBe(
      'https://platform.sensenova.ai/console/keys'
    )
    expect(resolveVendorModelsUrl('sensenova', 'global')).toBeUndefined()

    expect(getVendorModelIds('minimax', 'china')).toEqual(getVendorModelIds('minimax', 'global'))
  })

  it('routes SenseNova through both APIs with a curated chat catalog', () => {
    expect(resolveVendorApiEndpoints('sensenova')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('sensenova')).toBe('https://token.sensenova.cn')
    expect(resolveVendorChatCompletionsBaseUrl('sensenova')).toBe('https://token.sensenova.cn/v1')
    expect(resolveVendorApiKeyUrl('sensenova')).toBe('https://platform.sensenova.cn/console/keys')
    // The live list also serves the image-generation-only sensenova-u1-fast, which the refresh
    // cannot filter out — so refresh-from-vendor is hidden and the chat catalog stays curated.
    expect(resolveVendorModelsUrl('sensenova')).toBe('https://token.sensenova.cn/v1/models')

    expect(getVendorModelIds('sensenova')).toEqual([
      'sensenova-6.8-flash-lite',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'glm-5.2',
      'kimi-k3',
      'sensenova-6.7-flash-lite'
    ])
    expect(getVendorModelContextWindow('sensenova', 'sensenova-6.8-flash-lite')).toBe(262_144)
    for (const model of ['deepseek-v4-pro', 'glm-5.2', 'kimi-k3']) {
      expect(resolveVendorModelApiEndpoints('sensenova', model)).toEqual(['chat-completions'])
      expect(getVendorModelContextWindow('sensenova', model)).toBe(1_000_000)
    }
    for (const model of [
      'sensenova-6.8-flash-lite',
      'deepseek-v4-flash',
      'sensenova-6.7-flash-lite'
    ]) {
      expect(resolveVendorModelApiEndpoints('sensenova', model)).toEqual([
        'messages',
        'chat-completions'
      ])
    }
  })

  it('routes Volcengine Ark through all three APIs with a curated chat catalog', () => {
    expect(resolveVendorApiEndpoints('volcengine')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(resolveVendorBaseUrl('volcengine')).toBe(
      'https://ark.cn-beijing.volces.com/api/compatible'
    )
    expect(resolveVendorChatCompletionsBaseUrl('volcengine')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3'
    )
    expect(resolveVendorApiKeyUrl('volcengine')).toBe(
      'https://console.volcengine.com/ark/region:ark+cn-beijing/apikey'
    )
    // Ark's catalog also serves embedding/image/video models the refresh cannot filter out —
    // so refresh-from-vendor is hidden and the chat catalog stays curated.
    expect(resolveVendorModelsUrl('volcengine')).toBeUndefined()
  })

  it.each([
    ['doubao-seed-2-1-pro-260915', ['minimal', 'low', 'medium', 'high', 'high']],
    ['deepseek-v4-1-flash-260910', ['none', 'low', 'high', 'max', 'max']],
    ['glm-5-3-flash-260828', ['low', 'high', 'max', 'max', 'max']]
  ])('exposes the documented Ark capabilities for %s', (model, slots) => {
    expect(getVendorModelIds('volcengine')).toContain(model)
    expect(getVendorModelContextWindow('volcengine', model)).toBe(1_024_000)
    expect(isVendorModelMultimodal('volcengine', model)).toBe(true)
    expect(resolveVendorModelApiEndpoints('volcengine', model)).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(getVendorModelReasoningCapability('volcengine', model)).toEqual({
      supported: true,
      values: [...new Set(slots)]
    })
  })

  it('keeps the previous dated Ark models and their context limits', () => {
    for (const model of [
      'doubao-seed-2-1-pro-260628',
      'doubao-seed-2-1-turbo-260628',
      'doubao-seed-2-0-pro-260215',
      'doubao-seed-2-0-lite-260215',
      'doubao-seed-2-0-mini-260215',
      'doubao-seed-2-0-code-preview-260215'
    ]) {
      expect(getVendorModelIds('volcengine')).toContain(model)
      expect(getVendorModelContextWindow('volcengine', model)).toBe(256_000)
    }
  })

  it('routes Tencent TokenHub through all three APIs with regional keys and curated models', () => {
    expect(resolveVendorApiEndpoints('tencent')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(usesVendorMessagesApiKeyHeader('tencent')).toBe(true)
    expect(usesVendorMessagesApiKeyHeader('deepseek')).toBe(false)
    expect(vendorHasRegions('tencent')).toBe(true)
    expect(resolveVendorBaseUrl('tencent')).toBe('https://tokenhub-intl.tencentcloudmaas.com')
    expect(resolveVendorChatCompletionsBaseUrl('tencent')).toBe(
      'https://tokenhub-intl.tencentcloudmaas.com/v1'
    )
    expect(resolveVendorApiKeyUrl('tencent')).toBe(
      'https://console.tencentcloud.com/tokenhub/apikey'
    )
    expect(resolveVendorBaseUrl('tencent', 'china')).toBe('https://tokenhub.tencentmaas.com')
    expect(resolveVendorChatCompletionsBaseUrl('tencent', 'china')).toBe(
      'https://tokenhub.tencentmaas.com/v1'
    )
    expect(resolveVendorApiKeyUrl('tencent', 'china')).toBe(
      'https://console.cloud.tencent.com/tokenhub/apikey'
    )
    expect(resolveVendorModelsUrl('tencent')).toBe(
      'https://tokenhub-intl.tencentcloudmaas.com/v1/models'
    )

    expect(getOfficialVendor('tencent')?.models.map(({ id }) => id)).toEqual([
      'hy4',
      'hy4-preview',
      'glm-5.3',
      'glm-5.3-flash',
      'kimi-k3',
      'deepseek/deepseek-flash',
      'deepseek-v4.1-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'minimax-m3'
    ])
    expect(getVendorModelContextWindow('tencent', 'hy4')).toBe(1_000_000)
    expect(getVendorModelContextWindow('tencent', 'hy4-preview')).toBe(1_000_000)
    expect(getVendorModelContextWindow('tencent', 'kimi-k3')).toBe(1_048_576)
    expect(isVendorModelResponsesSupported('tencent', 'glm-5.3')).toBe(true)
    expect(isVendorModelResponsesSupported('tencent', 'deepseek-v4-flash')).toBe(true)
    expect(isVendorModelResponsesSupported('tencent', 'deepseek-v4-pro')).toBe(true)
    expect(isVendorModelResponsesSupported('tencent', 'minimax-m3')).toBe(true)
    expect(isVendorModelResponsesSupported('tencent', 'hy4-preview')).toBe(true)
    expect(resolveVendorModelApiEndpoints('tencent', 'hy4')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(isVendorModelMultimodal('tencent', 'hy4')).toBe(true)
    for (const model of ['glm-5.3-flash', 'deepseek/deepseek-flash', 'deepseek-v4.1-flash']) {
      expect(getVendorModelContextWindow('tencent', model)).toBe(1_000_000)
      expect(isVendorModelResponsesSupported('tencent', model)).toBe(true)
      expect(isVendorModelMultimodal('tencent', model)).toBe(true)
    }
    expect(isVendorModelMultimodal('tencent', 'kimi-k3')).toBe(true)
    expect(isVendorModelMultimodal('tencent', 'minimax-m3')).toBe(true)
    for (const model of ['glm-5.3', 'deepseek-v4-flash', 'deepseek-v4-pro']) {
      expect(isVendorModelMultimodal('tencent', model)).toBe(false)
    }
    expect(isVendorModelMultimodal('tencent', 'hy4-preview')).toBe(false)
    expect(getVendorModelReasoningCapability('tencent', 'hy4-preview')).toEqual({
      supported: false
    })
  })

  it('routes Tencent Coding Plan through its mainland subscription endpoints', () => {
    expect(resolveVendorApiEndpoints('tencentcodingplan')).toEqual(['messages', 'chat-completions'])
    expect(vendorHasRegions('tencentcodingplan')).toBe(false)
    expect(resolveVendorBaseUrl('tencentcodingplan')).toBe(
      'https://api.lkeap.cloud.tencent.com/coding/anthropic'
    )
    expect(resolveVendorChatCompletionsBaseUrl('tencentcodingplan')).toBe(
      'https://api.lkeap.cloud.tencent.com/coding/v3'
    )
    expect(resolveVendorApiKeyUrl('tencentcodingplan')).toBe(
      'https://console.cloud.tencent.com/tokenhub/codingplan'
    )
    expect(getOfficialVendor('tencentcodingplan')?.models.map(({ id }) => id)).toEqual([
      'deepseek-v4-flash-202605',
      'deepseek-v4-pro-202606',
      'minimax-m2.7',
      'glm-5',
      'glm-5.1',
      'glm-5.2',
      'hy3'
    ])

    expect(resolveVendorModelsUrl('tencentcodingplan')).toBeUndefined()
    expect(isVendorModelResponsesSupported('tencentcodingplan', 'glm-5.2')).toBe(false)
  })

  it('routes Tencent Token Plan through its international subscription endpoints', () => {
    expect(resolveVendorApiEndpoints('tencenttokenplan')).toEqual(['messages', 'chat-completions'])
    expect(vendorHasRegions('tencenttokenplan')).toBe(false)
    expect(resolveVendorBaseUrl('tencenttokenplan')).toBe(
      'https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic'
    )
    expect(resolveVendorChatCompletionsBaseUrl('tencenttokenplan')).toBe(
      'https://tokenhub-intl.tencentcloudmaas.com/plan/v3'
    )
    expect(resolveVendorApiKeyUrl('tencenttokenplan')).toBe(
      'https://console.intl.cloud.tencent.com/tokenhub/tokenplan'
    )
    expect(getOfficialVendor('tencenttokenplan')?.models.map(({ id }) => id)).toEqual([
      'glm-5.2',
      'kimi-k2.6',
      'deepseek-v4-pro-202606',
      'deepseek-v4-flash-202605',
      'minimax-m3'
    ])

    expect(resolveVendorModelsUrl('tencenttokenplan')).toBeUndefined()
    expect(isVendorModelMultimodal('tencenttokenplan', 'kimi-k2.6')).toBe(true)
    expect(isVendorModelMultimodal('tencenttokenplan', 'glm-5.2')).toBe(false)
  })

  it('routes Grok through xAI Chat Completions and Responses with a curated model catalog', () => {
    expect(resolveVendorApiEndpoints('xai')).toEqual(['chat-completions', 'responses'])
    expect(resolveVendorBaseUrl('xai')).toBe('https://api.x.ai')
    expect(resolveVendorChatCompletionsBaseUrl('xai')).toBe('https://api.x.ai/v1')
    expect(resolveVendorApiKeyUrl('xai')).toBe('https://console.x.ai/team/default/api-keys')
    // xAI's live catalog also includes image, audio, and video generation models, so keep refresh
    // hidden and expose only the curated language-model catalog.
    expect(resolveVendorModelsUrl('xai')).toBe('https://api.x.ai/v1/language-models')
  })

  it('exposes Grok 4.7 with its documented capabilities and keeps existing xAI models', () => {
    expect(getVendorModelIds('xai')).toEqual([
      'grok-4.7',
      'grok-4.6',
      'grok-4.5',
      'grok-4.3',
      'grok-build-0.1'
    ])
    expect(getVendorModelContextWindow('xai', 'grok-4.7')).toBe(500_000)
    expect(isVendorModelMultimodal('xai', 'grok-4.7')).toBe(true)
    expect(resolveVendorModelApiEndpoints('xai', 'grok-4.7')).toEqual([
      'chat-completions',
      'responses'
    ])
    expect(getVendorModelReasoningCapability('xai', 'grok-4.7')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh']
    })
  })

  it('routes Apodex core models through Messages and Chat Completions', () => {
    expect(resolveVendorApiEndpoints('apodex')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('apodex')).toBe('https://api.apodex.ai')
    expect(resolveVendorChatCompletionsBaseUrl('apodex')).toBe('https://api.apodex.ai/v1')
    expect(resolveVendorApiKeyUrl('apodex')).toBe('https://platform.apodex.ai/console')
    expect(resolveVendorModelsUrl('apodex')).toBeUndefined()
    expect(usesVendorMessagesApiKeyHeader('apodex')).toBe(true)
    expect(getOfficialVendor('apodex')?.models).toEqual([
      { id: 'apodex-1.1', contextWindow: 262_144, maxOutputTokens: 262_144 },
      { id: 'apodex-1.1-mini', contextWindow: 262_144, maxOutputTokens: 262_144 }
    ])

    expect(isVendorModelMultimodal('apodex', 'apodex-1.1')).toBe(false)
    expect(isVendorModelResponsesSupported('apodex', 'apodex-1.1')).toBe(false)
  })

  it('routes Kimi through both APIs so Codex can bridge it', () => {
    expect(resolveVendorApiEndpoints('kimi')).toEqual(['messages', 'chat-completions'])
    expect(resolveVendorBaseUrl('kimi')).toBe('https://api.moonshot.cn/anthropic')
    expect(resolveVendorChatCompletionsBaseUrl('kimi')).toBe('https://api.moonshot.cn/v1')
    expect(resolveVendorModelsUrl('kimi')).toBe('https://api.moonshot.cn/v1/models')
  })

  it.each(['stepfun', 'stepplan'] as const)('exposes Step 5 capabilities on %s', (vendor) => {
    expect(getOfficialVendor(vendor)?.models.find(({ id }) => id === 'step-5')).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536
    })
    expect(getVendorModelReasoningCapability(vendor, 'step-5')).toEqual({
      supported: true,
      values: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(isVendorModelMultimodal(vendor, 'step-5')).toBe(true)
  })

  it('routes StepFun through all three APIs, per region, with a live model list', () => {
    expect(resolveVendorApiEndpoints('stepfun')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(vendorHasRegions('stepfun')).toBe(true)
    // Global (.ai) is the first region and the fallback for an unknown region.
    expect(resolveVendorBaseUrl('stepfun')).toBe('https://api.stepfun.ai')
    expect(resolveVendorChatCompletionsBaseUrl('stepfun')).toBe('https://api.stepfun.ai/v1')
    expect(resolveVendorModelsUrl('stepfun')).toBe('https://api.stepfun.ai/v1/models')
    expect(resolveVendorApiKeyUrl('stepfun')).toBe('https://platform.stepfun.ai/interface-key')
    // China (.com) console.
    expect(resolveVendorBaseUrl('stepfun', 'china')).toBe('https://api.stepfun.com')
    expect(resolveVendorChatCompletionsBaseUrl('stepfun', 'china')).toBe(
      'https://api.stepfun.com/v1'
    )
    expect(resolveVendorModelsUrl('stepfun', 'china')).toBe('https://api.stepfun.com/v1/models')
    expect(resolveVendorApiKeyUrl('stepfun', 'china')).toBe(
      'https://platform.stepfun.com/interface-key'
    )

    expect(getVendorModelContextWindow('stepfun', 'step-5-preview')).toBe(1_000_000)
    expect(isVendorModelResponsesSupported('stepfun', 'step-5-preview')).toBe(true)
  })

  it('routes Bailian Responses only for the documented Qwen models', () => {
    const bailianId = 'bailian' as OfficialVendorId

    expect(isOfficialVendorId('bailian')).toBe(true)
    expect(resolveVendorApiEndpoints(bailianId)).toEqual(['messages', 'chat-completions'])
    expect(isVendorModelResponsesSupported(bailianId, 'qwen3.8-max')).toBe(true)
    expect(isVendorModelResponsesSupported(bailianId, 'qwen4-max-preview')).toBe(true)
    expect(isVendorModelResponsesSupported(bailianId, 'qwen4-max')).toBe(true)
    expect(isVendorModelResponsesSupported(bailianId, 'qwen3.7-max')).toBe(true)
    expect(isVendorModelResponsesSupported(bailianId, 'qwen3.6-flash')).toBe(true)
    expect(isVendorModelResponsesSupported(bailianId, 'deepseek-v4-pro')).toBe(false)
    expect(isVendorModelResponsesSupported(bailianId, 'deepseek-v4-flash')).toBe(false)
    expect(vendorHasRegions(bailianId)).toBe(true)

    // Mainland China is the default; the overseas region swaps only the DashScope host.
    expect(resolveVendorBaseUrl(bailianId)).toBe(
      'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages'
    )
    expect(resolveVendorChatCompletionsBaseUrl(bailianId)).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1'
    )
    expect(resolveVendorBaseUrl(bailianId, 'global')).toBe(
      'https://dashscope-us.aliyuncs.com/apps/anthropic/v1/messages'
    )
    expect(resolveVendorChatCompletionsBaseUrl(bailianId, 'global')).toBe(
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1'
    )
    expect(resolveVendorApiKeyUrl(bailianId)).toBe(
      'https://bailian.console.aliyun.com/cn-beijing?tab=model#/api-key'
    )
    expect(resolveVendorApiKeyUrl(bailianId, 'global')).toBe(
      'https://modelstudio.console.alibabacloud.com/us-east-1?tab=model#/api-key'
    )

    expect(
      getOfficialVendor(bailianId)?.models.map(({ id, contextWindow }) => ({ id, contextWindow }))
    ).toEqual([
      { id: 'qwen4-max-preview', contextWindow: 1_000_000 },
      { id: 'qwen3.8-max', contextWindow: 983_616 },
      { id: 'qwen4-max', contextWindow: 1_000_000 },
      { id: 'qwen3.7-plus', contextWindow: 1_000_000 },
      { id: 'qwen3.7-max', contextWindow: 1_000_000 },
      { id: 'qwen3.7-flash', contextWindow: 1_000_000 },
      { id: 'qwen3.6-plus', contextWindow: 1_000_000 },
      { id: 'qwen3.6-flash', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-flash-0731', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-pro', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-flash', contextWindow: 1_000_000 }
    ])

    expect(resolveVendorModelsUrl(bailianId)).toBe(
      'https://{workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/models'
    )
  })

  it('defaults Bailian for Plan to Beijing and resolves the Singapore subscription separately', () => {
    const planId = 'bailianplan' as OfficialVendorId

    expect(isOfficialVendorId('bailianplan')).toBe(true)
    expect(resolveVendorApiEndpoints(planId)).toEqual(['messages', 'chat-completions'])
    expect(vendorHasRegions(planId)).toBe(true)
    expect(resolveVendorBaseUrl(planId)).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
    )
    expect(resolveVendorChatCompletionsBaseUrl(planId)).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    )
    expect(resolveVendorApiKeyUrl(planId)).toBe(
      'https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/overview'
    )

    expect(resolveVendorBaseUrl(planId, 'global')).toBe(
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic'
    )
    expect(resolveVendorChatCompletionsBaseUrl(planId, 'global')).toBe(
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
    )
    expect(resolveVendorApiKeyUrl(planId, 'global')).toBe(
      'https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=plan#/efm/subscription/overview'
    )
    expect(getVendorModelIds(planId, 'global')).toEqual(getVendorModelIds(planId, 'china'))
    expect(getVendorModelIds(planId)).toEqual([
      'qwen4-max-preview',
      'qwen3.8-max',
      'qwen4-max',
      'auto',
      'qwen3.8-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.6-flash',
      'glm-5.3',
      'glm-5.2',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
      'deepseek-v4-pro',
      'deepseek-v4-pro-0813',
      'deepseek-v4-flash-0731'
    ])
    expect(
      getOfficialVendor(planId)?.models.find(({ id }) => id === 'qwen4-max-preview')
    ).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 393_216
    })
    expect(getOfficialVendor(planId)?.models.find(({ id }) => id === 'qwen4-max')).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 262_144
    })
    expect(resolveVendorModelsUrl(planId)).toBeUndefined()

    expect(resolveVendorModelApiEndpoints(planId, 'qwen4-max-preview')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(resolveVendorModelApiEndpoints(planId, 'qwen4-max')).toEqual([
      'messages',
      'chat-completions',
      'responses'
    ])
    expect(isVendorModelResponsesSupported(planId, 'qwen3.8-max')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'qwen3.7-max')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'qwen3.7-plus')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'qwen3.6-flash')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'glm-5.2')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'deepseek-v4-pro')).toBe(false)
    expect(isVendorModelResponsesSupported(planId, 'deepseek-v4-flash-0731')).toBe(false)
  })

  it('exposes the documented Qwen reasoning effort levels for both Bailian plans', () => {
    const expectedProfile = {
      supported: true,
      values: ['low', 'medium', 'xhigh']
    }

    expect(getVendorModelReasoningCapability('bailian', 'qwen3.8-max')).toEqual(expectedProfile)
    expect(getVendorModelReasoningCapability('bailian', 'qwen4-max-preview')).toEqual(
      expectedProfile
    )
    expect(getVendorModelReasoningCapability('bailianplan', 'qwen4-max')).toEqual({
      supported: true,
      values: ['low', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('bailianplan', 'qwen4-max-preview')).toEqual(
      expectedProfile
    )
    expect(getVendorModelReasoningCapability('bailian', 'qwen4-max')).toEqual({
      supported: true,
      values: ['low', 'high', 'xhigh']
    })
    expect(getVendorModelReasoningCapability('bailianplan', 'qwen3.8-max')).toEqual(expectedProfile)
    expect(getVendorModelReasoningCapability('bailianplan', 'qwen3.8-flash')).toEqual(
      expectedProfile
    )
  })

  it('limits Bailian Chat reasoning effort to the documented model families', () => {
    const highMaxProfile = {
      supported: true,
      values: ['high', 'max']
    }

    expect(getVendorModelReasoningCapability('bailian', 'deepseek-v4-pro')).toEqual(highMaxProfile)
    expect(getVendorModelReasoningCapability('bailian', 'deepseek-v4-flash')).toEqual(
      highMaxProfile
    )
    expect(getVendorModelReasoningCapability('bailian', 'deepseek-v4-flash-0731')).toEqual(
      highMaxProfile
    )
    expect(getVendorModelReasoningCapability('bailianplan', 'glm-5.2')).toEqual(highMaxProfile)
    expect(getVendorModelReasoningCapability('bailianplan', 'deepseek-v4-pro')).toEqual(
      highMaxProfile
    )
    expect(getVendorModelReasoningCapability('bailianplan', 'deepseek-v4-flash-0731')).toEqual(
      highMaxProfile
    )
    expect(getVendorModelReasoningCapability('bailian', 'qwen3.7-plus')).toEqual({
      supported: false
    })
  })

  it('uses the qwen3.8 context window published for Codex integrations', () => {
    expect(getVendorModelContextWindow('bailian', 'qwen3.8-max')).toBe(983_616)
    expect(getVendorModelContextWindow('bailianplan', 'qwen3.8-max')).toBe(983_616)
  })

  it('routes Step Plan over Anthropic and OpenAI in China and globally, no live model list', () => {
    expect(resolveVendorApiEndpoints('stepplan')).toEqual(['messages', 'chat-completions'])
    expect(vendorHasRegions('stepplan')).toBe(true)
    expect(resolveVendorBaseUrl('stepplan')).toBe('https://api.stepfun.com/step_plan')
    expect(resolveVendorChatCompletionsBaseUrl('stepplan')).toBe(
      'https://api.stepfun.com/step_plan/v1'
    )
    expect(resolveVendorBaseUrl('stepplan', 'global')).toBe('https://api.stepfun.ai/step_plan')
    expect(resolveVendorChatCompletionsBaseUrl('stepplan', 'global')).toBe(
      'https://api.stepfun.ai/step_plan/v1'
    )
    // Quota-based plan: fixed catalog, no "refresh from vendor" endpoint.
    expect(resolveVendorModelsUrl('stepplan')).toBeUndefined()
    expect(resolveVendorApiKeyUrl('stepplan')).toBe('https://platform.stepfun.com/plan-subscribe')
    expect(resolveVendorApiKeyUrl('stepplan', 'global')).toBe(
      'https://platform.stepfun.ai/plan-subscribe'
    )

    expect(getVendorModelContextWindow('stepplan', 'step-5-preview')).toBe(1_000_000)
    expect(isVendorModelResponsesSupported('stepplan', 'step-5-preview')).toBe(false)
  })

  it('resolves the key-console URL, preferring the selected region', () => {
    // Single-endpoint vendor: the vendor-level URL.
    expect(resolveVendorApiKeyUrl('deepseek')).toBe('https://platform.deepseek.com/api_keys')
    // Multi-region vendor: the region's own console, defaulting to the first region.
    expect(resolveVendorApiKeyUrl('zhipu', 'china')).toBe(
      'https://open.bigmodel.cn/usercenter/apikeys'
    )
    expect(resolveVendorApiKeyUrl('zhipu')).toBe('https://z.ai')
  })

  it('returns undefined for unknown vendors', () => {
    // @ts-expect-error deliberately passing an unknown id
    expect(resolveVendorBaseUrl('unknown')).toBeUndefined()
    // @ts-expect-error deliberately passing an unknown id
    expect(resolveVendorApiKeyUrl('unknown')).toBeUndefined()
  })

  describe('isVendorModelMultimodal', () => {
    it('returns true for OpenAI GPT-5 models', () => {
      expect(isVendorModelMultimodal('openai', 'gpt-5.6-sol')).toBe(true)
      expect(isVendorModelMultimodal('openai', 'gpt-5.5')).toBe(true)
      expect(isVendorModelMultimodal('openai', 'gpt-5.4-mini')).toBe(true)
      expect(isVendorModelMultimodal('openai', 'gpt-6-sol')).toBe(true)
      expect(isVendorModelMultimodal('openai', 'gpt-6-luna')).toBe(true)
    })

    it('returns true for all Anthropic Claude models', () => {
      expect(isVendorModelMultimodal('anthropic', 'claude-opus-4-8')).toBe(true)
      expect(isVendorModelMultimodal('anthropic', 'claude-sonnet-5')).toBe(true)
      expect(isVendorModelMultimodal('anthropic', 'claude-haiku-4-5-20251001')).toBe(true)
      expect(isVendorModelMultimodal('anthropic', 'claude-opus-5-5')).toBe(true)
    })

    it('returns true for all curated Grok language models', () => {
      expect(isVendorModelMultimodal('xai', 'grok-4.5')).toBe(true)
      expect(isVendorModelMultimodal('xai', 'grok-4.3')).toBe(true)
      expect(isVendorModelMultimodal('xai', 'grok-build-0.1')).toBe(true)
    })

    it('treats Anthropic/OpenAI as vision-capable for live-fetched ids not in the bundled catalog', () => {
      // allMultimodal vendors must cover models the live model-list refresh surfaces, not just the
      // shipped ids — otherwise a refreshed Claude/GPT model would wrongly be flagged text-only.
      expect(isVendorModelMultimodal('anthropic', 'claude-opus-5-future')).toBe(true)
      expect(isVendorModelMultimodal('openai', 'gpt-6-turbo')).toBe(true)
    })

    it('recognizes DeepSeek V4.1 Flash and its legacy aliases as multimodal', () => {
      expect(isVendorModelMultimodal('deepseek', 'deepseek-v4-flash-vision-exp')).toBe(true)
      expect(isVendorModelMultimodal('deepseek', 'deepseek-v4-pro')).toBe(false)
      expect(isVendorModelMultimodal('deepseek', 'deepseek-v4-flash')).toBe(true)
      expect(isVendorModelMultimodal('deepseek', 'deepseek-flash')).toBe(true)
      expect(isVendorModelMultimodal('deepseek', 'unknown-model')).toBe(false)
    })

    it('matches the multimodal Qwen models in the Bailian catalog', () => {
      const bailianId = 'bailian' as OfficialVendorId

      expect(isVendorModelMultimodal(bailianId, 'qwen3.8-max')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen4-max')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen3.7-plus')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen3.7-flash')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen3.6-plus')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen3.6-flash')).toBe(true)
      expect(isVendorModelMultimodal(bailianId, 'qwen3.7-max')).toBe(false)
      expect(isVendorModelMultimodal(bailianId, 'deepseek-v4-pro')).toBe(false)
    })

    it('matches the visual-understanding models in the Bailian for Plan catalog', () => {
      const planId = 'bailianplan' as OfficialVendorId

      expect(isVendorModelMultimodal(planId, 'qwen3.8-max')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'qwen4-max-preview')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'qwen4-max')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'deepseek-v4.1-flash-1017')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'qwen3.7-plus')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'qwen3.6-flash')).toBe(true)
      expect(isVendorModelMultimodal(planId, 'qwen3.7-max')).toBe(false)
      expect(isVendorModelMultimodal(planId, 'glm-5.2')).toBe(false)
      expect(isVendorModelMultimodal(planId, 'deepseek-v4-pro')).toBe(false)
    })

    it('matches Zhipu vision variants by pattern plus GLM-5.3-Flash explicitly', () => {
      expect(isVendorModelMultimodal('zhipu', 'glm-5v-turbo')).toBe(true)
      expect(isVendorModelMultimodal('zhipu', 'glm-5.3-flash')).toBe(true)
      // The pattern generalizes to future vision variants the live refresh may surface.
      expect(isVendorModelMultimodal('zhipu', 'glm-6v')).toBe(true)
      expect(isVendorModelMultimodal('zhipu', 'glm-5.2')).toBe(false)
      expect(isVendorModelMultimodal('zhipu', 'glm-5.1')).toBe(false)
      expect(isVendorModelMultimodal('zhipu', 'glm-5-turbo')).toBe(false)
    })

    it('returns true only for MiniMax M3 models', () => {
      expect(isVendorModelMultimodal('minimax', 'MiniMax-M3')).toBe(true)
      expect(isVendorModelMultimodal('minimax', 'MiniMax-M3[1m]')).toBe(false)
      expect(isVendorModelMultimodal('minimax', 'MiniMax-M2.7')).toBe(false)
      expect(isVendorModelMultimodal('minimax', 'MiniMax-M2.5')).toBe(false)
    })

    it('returns true only for declared Kimi vision models', () => {
      expect(isVendorModelMultimodal('kimi', 'kimi-k3')).toBe(true)
      expect(isVendorModelMultimodal('kimi', 'kimi-k2.7-code')).toBe(false)
      expect(isVendorModelMultimodal('kimi', 'kimi-k2.6')).toBe(false)
    })

    it('recognizes the vision-capable Kimi Code models', () => {
      expect(isVendorModelMultimodal('kimiforcode', 'k3.1-pro')).toBe(true)
      expect(isVendorModelMultimodal('kimiforcode', 'kimi-k3')).toBe(true)
      expect(isVendorModelMultimodal('kimiforcode', 'kimi-for-coding')).toBe(true)
      expect(isVendorModelMultimodal('kimiforcode', 'kimi-for-coding-highspeed')).toBe(false)
    })

    it('preserves Xiaomi MIMO legacy and unknown model vision defaults', () => {
      expect(isVendorModelMultimodal('xiaomimimo', 'mimo-v2.5-pro')).toBe(false)
      expect(isVendorModelMultimodal('xiaomimimo', 'mimo-v2.5')).toBe(false)
      expect(isVendorModelMultimodal('xiaomimimo', 'mimo-unknown')).toBe(false)
    })

    it('enables SenseNova Flash Lite and hosted Kimi vision without enabling text-only models', () => {
      expect(isVendorModelMultimodal('sensenova', 'sensenova-6.8-flash-lite')).toBe(true)
      expect(isVendorModelMultimodal('sensenova', 'kimi-k3')).toBe(true)
      expect(isVendorModelMultimodal('sensenova', 'deepseek-v4-pro')).toBe(false)
      expect(isVendorModelMultimodal('sensenova', 'glm-5.2')).toBe(false)
      expect(isVendorModelMultimodal('sensenova', 'sensenova-6.7-flash-lite')).toBe(true)
      expect(isVendorModelMultimodal('sensenova', 'deepseek-v4-flash')).toBe(false)
    })

    it('returns true for Volcengine Ark Seed 2.x general models but not the coding model', () => {
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-1-pro-260628')).toBe(true)
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-1-turbo-260628')).toBe(true)
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-0-pro-260215')).toBe(true)
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-0-lite-260215')).toBe(true)
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-0-mini-260215')).toBe(true)
      expect(isVendorModelMultimodal('volcengine', 'doubao-seed-2-0-code-preview-260215')).toBe(
        false
      )
    })

    it('returns true for StepFun multimodal models only', () => {
      expect(isVendorModelMultimodal('stepfun', 'step-5-preview')).toBe(true)
      expect(isVendorModelMultimodal('stepfun', 'step-3.7-flash')).toBe(true)
      expect(isVendorModelMultimodal('stepfun', 'step-3.5-flash')).toBe(false)
      expect(isVendorModelMultimodal('stepplan', 'step-5-preview')).toBe(true)
      expect(isVendorModelMultimodal('stepplan', 'step-3.7-flash')).toBe(true)
      expect(isVendorModelMultimodal('stepplan', 'step-3.5-flash-2603')).toBe(false)
      expect(isVendorModelMultimodal('stepplan', 'step-router-v1')).toBe(false)
    })

    it('returns true for OpenRouter vision-capable models', () => {
      expect(isVendorModelMultimodal('openrouter', 'anthropic/claude-opus-5')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'anthropic/claude-opus-4.8')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'openai/gpt-5.5')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'google/gemini-3.6-flash')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'google/gemini-3.5-flash')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'moonshotai/kimi-k3')).toBe(true)
    })

    it('returns false for OpenRouter text-only models', () => {
      expect(isVendorModelMultimodal('openrouter', 'openai/gpt-5.3-codex')).toBe(true)
      expect(isVendorModelMultimodal('openrouter', 'qwen/qwen3.7-max')).toBe(false)
      expect(isVendorModelMultimodal('openrouter', 'deepseek/deepseek-v4-pro')).toBe(false)
      expect(isVendorModelMultimodal('openrouter', 'z-ai/glm-5.2')).toBe(false)
    })

    it('returns false for undefined or empty model id', () => {
      expect(isVendorModelMultimodal('anthropic', undefined)).toBe(false)
      expect(isVendorModelMultimodal('openai', '')).toBe(false)
    })

    it('returns false for an unknown model id on an explicit-list vendor', () => {
      // OpenRouter uses an explicit list (no blanket rule), so an unlisted id stays text-only.
      expect(isVendorModelMultimodal('openrouter', 'somevendor/unknown-model')).toBe(false)
      // Kimi's list is k3-only; an unknown id is not vision-capable.
      expect(isVendorModelMultimodal('kimi', 'kimi-k9-imaginary')).toBe(false)
    })
  })

  describe('isVendorModelResponsesSupported', () => {
    it('returns true for every model of a vendor that declares responses in apiEndpoints', () => {
      // xAI and MiniMax declare vendor-level 'responses', so their whole catalog supports it.
      expect(isVendorModelResponsesSupported('xai', 'grok-4.5')).toBe(true)
      expect(isVendorModelResponsesSupported('xai', 'grok-build-0.1')).toBe(true)
      expect(isVendorModelResponsesSupported('minimax', 'MiniMax-M3')).toBe(true)
      expect(isVendorModelResponsesSupported('volcengine', 'doubao-seed-2-1-pro-260628')).toBe(true)
    })

    it('keeps DeepSeek Responses support limited to the documented model ids', () => {
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-v4-pro')).toBe(true)
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-v4-pro[1m]')).toBe(false)
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-flash')).toBe(true)
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-v4-flash')).toBe(false)
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-v4-flash-vision-exp')).toBe(
        false
      )
      expect(resolveVendorModelApiEndpoints('deepseek', 'deepseek-v4-flash')).toEqual([
        'messages',
        'chat-completions'
      ])
      expect(resolveVendorModelApiEndpoints('deepseek', 'deepseek-v4-pro')).toEqual([
        'messages',
        'chat-completions',
        'responses'
      ])
    })

    it('returns false for unknown DeepSeek models', () => {
      expect(isVendorModelResponsesSupported('deepseek', 'deepseek-v3')).toBe(false)
    })

    it('returns false for vendors with no Responses support at all', () => {
      expect(isVendorModelResponsesSupported('zhipu', 'glm-5.2')).toBe(false)
      expect(isVendorModelResponsesSupported('kimi', 'kimi-k3')).toBe(false)
      expect(isVendorModelResponsesSupported('anthropic', 'claude-opus-5')).toBe(false)
    })

    it('returns false for an undefined model id', () => {
      expect(isVendorModelResponsesSupported('deepseek', undefined)).toBe(false)
      expect(isVendorModelResponsesSupported('xai', undefined)).toBe(false)
    })
  })

  describe('getVendorModelContextWindow', () => {
    it('declares a positive context window directly on every bundled model', () => {
      for (const vendor of OFFICIAL_VENDORS) {
        for (const model of vendor.models) {
          expect(model.contextWindow, `${vendor.id}/${model.id}`).toBeGreaterThan(0)
          expect(getVendorModelContextWindow(vendor.id, model.id)).toBe(model.contextWindow)
        }
      }
    })

    it('resolves shipped models with vendor-published per-model limits', () => {
      expect(getVendorModelContextWindow('anthropic', 'claude-fable-5-1')).toBe(1_000_000)
      expect(getVendorModelContextWindow('anthropic', 'claude-opus-5-5')).toBe(1_000_000)
      expect(getVendorModelContextWindow('anthropic', 'claude-opus-4-8')).toBe(1_000_000)
      expect(getVendorModelContextWindow('anthropic', 'claude-haiku-4-5-20251001')).toBe(200_000)
      expect(getVendorModelContextWindow('openai', 'gpt-6-astra')).toBe(1_050_000)
      expect(getVendorModelContextWindow('openai', 'gpt-6-sol')).toBe(1_050_000)
      expect(getVendorModelContextWindow('openai', 'gpt-6-luna')).toBe(1_050_000)
      expect(getVendorModelContextWindow('openai', 'gpt-5.6-sol')).toBe(1_050_000)
      expect(getVendorModelContextWindow('openai', 'gpt-5.4-mini')).toBe(400_000)
      expect(getVendorModelContextWindow('xai', 'grok-4.5')).toBe(500_000)
      expect(getVendorModelContextWindow('xai', 'grok-4.3')).toBe(1_000_000)
      expect(getVendorModelContextWindow('xai', 'grok-build-0.1')).toBe(256_000)
      expect(getVendorModelContextWindow('deepseek', 'deepseek-v4-flash')).toBe(1_000_000)
      expect(getVendorModelContextWindow('deepseek', 'deepseek-v4-flash-vision-exp')).toBe(
        1_000_000
      )
      expect(getVendorModelContextWindow('glmcodingplan', 'glm-5.3')).toBe(1_000_000)
      expect(getVendorModelContextWindow('zhipu', 'glm-5.3-flash')).toBe(1_000_000)
      expect(getVendorModelContextWindow('glmcodingplan', 'glm-5.3-flash')).toBe(1_000_000)
      expect(getVendorModelContextWindow('zhipu', 'glm-5.2')).toBe(1_000_000)
      expect(getVendorModelContextWindow('zhipu', 'glm-5.1')).toBe(200_000)
      expect(getVendorModelContextWindow('kimi', 'kimi-k3')).toBe(1_000_000)
      expect(getVendorModelContextWindow('kimi', 'kimi-k2.7-code')).toBe(256_000)
    })

    it('resolves OpenRouter cross-vendor slugs from OpenRouter metadata', () => {
      expect(getVendorModelContextWindow('openrouter', 'anthropic/claude-opus-5')).toBe(1_000_000)
      expect(getVendorModelContextWindow('openrouter', 'anthropic/claude-opus-4.8')).toBe(1_000_000)
      expect(getVendorModelContextWindow('openrouter', 'google/gemini-3.6-flash')).toBe(1_048_576)
      expect(getVendorModelContextWindow('openrouter', 'google/gemini-3.1-pro-preview')).toBe(
        1_048_576
      )
      expect(getVendorModelContextWindow('openrouter', 'x-ai/grok-4.5')).toBe(500_000)
      expect(getVendorModelContextWindow('openrouter', 'deepseek/deepseek-v4-pro')).toBe(1_048_576)
    })
  })
})

it('protects provider metadata and query results from external mutation', () => {
  const vendor = getOfficialVendor('openai')!
  expect(Object.isFrozen(OFFICIAL_VENDORS)).toBe(true)
  expect(Object.isFrozen(vendor.models)).toBe(true)
  expect(Object.isFrozen(vendor.reasoningEffort)).toBe(true)
  expect(() => Reflect.set(vendor.models[0], 'id', 'changed')).not.toThrow()
  expect(vendor.models[0].id).not.toBe('changed')
  const ids = getVendorModelIds('openai')
  ids.length = 0
  expect(getVendorModelIds('openai').length).toBeGreaterThan(0)
  expect(getVendorModelContextWindow('openai', 'unknown')).toBeUndefined()
})

describe('image provider capability', () => {
  it.each([
    ['china', 'https://api.minimax.cn/v1'],
    ['global', 'https://api.minimax.io/v1'],
    [undefined, 'https://api.minimax.io/v1']
  ])('resolves MiniMax images for region %s independently of chat', (region, expected) => {
    expect(resolveProviderImageBaseUrl('minimax', region)).toBe(expected)
    expect(
      getProviderModels('minimax', 'image-generation', region).map((model) => model.modelId)
    ).toEqual(['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'])
    expect(
      getProviderModels('minimax', 'text-generation', region).map((model) => model.modelId)
    ).not.toContain('MiniMax-H3-Image')
  })
  it('does not substitute another capability or region for an unavailable image connection', () => {
    expect(resolveProviderImageBaseUrl('minimax', 'unknown-region')).toBeUndefined()
    expect(getProviderModels('minimax', 'image-generation', 'unknown-region')).toEqual([])
    for (const providerId of ['anthropic', 'typesafe', 'custom']) {
      expect(resolveProviderImageBaseUrl(providerId)).toBeUndefined()
      expect(getProviderModels(providerId, 'image-generation')).toEqual([])
    }
  })
})

it.each([
  ['openai', undefined, 'https://api.openai.com/v1', 'gpt-image-2.6-sunburst'],
  ['tencent', 'china', 'https://tokenhub.tencentmaas.com/v1', 'hy-image-v3.5'],
  ['tencent', 'international', 'https://tokenhub-intl.tencentcloudmaas.com/v1', 'hy-image-v3.5'],
  ['bailian', 'china', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-image-3.0-pro'],
  [
    'volcengine',
    undefined,
    'https://ark.cn-beijing.volces.com/api/v3',
    'doubao-seedream-5-5-261028'
  ]
])(
  'separates the %s image catalog and region from conversation models',
  (vendor, region, url, model) => {
    expect(resolveProviderImageBaseUrl(vendor, region)).toBe(url)
    expect(
      getProviderModels(vendor, 'image-generation', region).map((entry) => entry.modelId)
    ).toContain(model)
    expect(
      getProviderModels(vendor, 'text-generation', region).map((entry) => entry.modelId)
    ).not.toContain(model)
    expect(resolveProviderImageBaseUrl('bailian', 'global')).toBeUndefined()
  }
)
