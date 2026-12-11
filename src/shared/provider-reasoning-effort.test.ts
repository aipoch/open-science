import { describe, expect, it } from 'vitest'

import {
  resolveProviderEffectiveModel,
  resolveProviderReasoningEffortProfile,
  type ProviderReasoningEffortSource
} from './provider-reasoning-effort'

describe('resolveProviderEffectiveModel', () => {
  it('uses the catalog default when an official provider has no active override', () => {
    expect(
      resolveProviderEffectiveModel(
        {
          type: 'official',
          vendorId: 'openai',
          models: ['gpt-5.6-sol', 'gpt-5.5']
        },
        undefined
      )
    ).toBe('gpt-5.6-sol')
  })

  it('prefers a saved provider default and rejects a stale active override', () => {
    expect(
      resolveProviderEffectiveModel(
        {
          type: 'claude-isolated',
          model: 'claude-haiku-4-5-20251001',
          models: ['claude-haiku-4-5-20251001']
        },
        'removed-model'
      )
    ).toBe('claude-haiku-4-5-20251001')
  })

  it('keeps an unpinned Codex subscription model unknown', () => {
    expect(
      resolveProviderEffectiveModel(
        {
          type: 'codex-isolated',
          model: 'gpt-5.6-sol',
          models: ['gpt-5.6-sol']
        },
        undefined
      )
    ).toBeUndefined()
  })

  it('keeps an unpinned Claude subscription model unknown instead of using its catalog', () => {
    expect(
      resolveProviderEffectiveModel(
        {
          type: 'claude-shared',
          models: ['claude-opus-5', 'claude-haiku-4-5-20251001']
        },
        undefined
      )
    ).toBeUndefined()
  })
})

describe('resolveProviderReasoningEffortProfile', () => {
  it.each<
    [
      name: string,
      provider: ProviderReasoningEffortSource | undefined,
      model: string | undefined,
      expected: ReturnType<typeof resolveProviderReasoningEffortProfile>
    ]
  >([
    [
      'descending discovery with more effort values than preference slots',
      {
        type: 'official',
        vendorId: 'opencode',
        modelCatalog: {
          fetchedAt: 1,
          models: [
            {
              id: 'live',
              reasoningEffort: {
                supported: true,
                values: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none']
              }
            }
          ]
        }
      },
      'live',
      { supported: true, slots: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ],
    [
      'empty settings default',
      undefined,
      undefined,
      { supported: true, slots: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ],
    [
      'official model override',
      { type: 'official', vendorId: 'anthropic' },
      'claude-haiku-4-5-20251001',
      { supported: false }
    ],
    [
      'pinned Codex subscription',
      { type: 'codex-isolated' },
      'gpt-5.6-sol',
      { supported: true, slots: ['low', 'medium', 'high', 'xhigh', 'ultra'] }
    ],
    ['unpinned Codex subscription', { type: 'codex-shared' }, undefined, { supported: false }],
    [
      'Claude subscription',
      { type: 'claude-isolated' },
      'claude-haiku-4-5-20251001',
      { supported: false }
    ],
    ['unpinned Claude subscription', { type: 'claude-shared' }, undefined, { supported: false }],
    [
      'CodeBuddy model catalog capability',
      {
        type: 'codebuddy-subscription',
        modelReasoningEfforts: { 'hy4-preview': ['high'] }
      },
      'hy4-preview',
      { supported: true, slots: ['high', 'high', 'high', 'high', 'high'] }
    ],
    [
      'CodeBuddy model without catalog capability',
      { type: 'codebuddy-subscription', modelReasoningEfforts: { other: ['low', 'high'] } },
      'hy4-preview',
      { supported: false }
    ],
    [
      'Lab model with explicit effort values',
      {
        type: 'lab',
        modelCapabilities: {
          'team:deepseek-v4.1-flash': {
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }]
          }
        }
      },
      'team:deepseek-v4.1-flash',
      { supported: true, slots: ['low', 'high', 'max', 'max', 'max'] }
    ],
    [
      'Lab toggle-only model',
      {
        type: 'lab',
        modelCapabilities: {
          'team:longcat-2.5-free': { reasoning_options: [{ type: 'toggle' }] }
        }
      },
      'team:longcat-2.5-free',
      { supported: true, slots: ['none', 'high', 'high', 'high', 'high'] }
    ],
    ['Lab model without capabilities', { type: 'lab' }, 'team:unknown', { supported: false }],
    [
      'custom model preset',
      { type: 'custom', reasoningEffortPreset: 'none-high' },
      'custom-model',
      { supported: true, slots: ['none', 'high', 'high', 'high', 'high'] }
    ],
    [
      'legacy custom model default',
      { type: 'custom' },
      'custom-model',
      { supported: true, slots: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ],
    [
      'local preset synced catalog reasoning levels when not overridden',
      {
        type: 'custom',
        localModels: [{ id: 'openai/gpt-5.4' }],
        modelCatalog: {
          fetchedAt: 1,
          models: [
            {
              id: 'openai/gpt-5.4',
              reasoningEffort: {
                supported: true,
                values: ['minimal', 'low', 'medium', 'high', 'xhigh']
              }
            }
          ]
        }
      },
      'openai/gpt-5.4',
      {
        supported: true,
        slots: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        exactValues: ['minimal', 'low', 'medium', 'high', 'xhigh']
      }
    ],
    [
      'local preset explicit off override over synced catalog reasoning levels',
      {
        type: 'custom',
        localModels: [{ id: 'openai/gpt-5.4', reasoningEffortPreset: 'unsupported' }],
        modelCatalog: {
          fetchedAt: 1,
          models: [
            {
              id: 'openai/gpt-5.4',
              reasoningEffort: {
                supported: true,
                values: ['low', 'medium', 'high']
              }
            }
          ]
        }
      },
      'openai/gpt-5.4',
      { supported: false }
    ],
    ['malformed official provider', { type: 'official' }, 'model', { supported: false }]
  ])('resolves the %s profile', (_name, provider, model, expected) => {
    expect(resolveProviderReasoningEffortProfile(provider, model)).toEqual(expected)
  })
})
