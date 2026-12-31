// @vitest-environment jsdom
import { act } from 'react'
import { waitFor } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { TEAM_PROVIDER_TYPE } from '../../../../shared/team'
import { ScenarioModelList } from './ScenarioModelList'

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = (): void => undefined

const renderList = (onManageSpeech?: (target: 'local' | 'services') => void): Root => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(<ScenarioModelList onManageSpeech={onManageSpeech} />))
  return root
}

const rowButton = (scenario: string): HTMLButtonElement | null =>
  document.body.querySelector<HTMLButtonElement>(`[aria-label="Expand ${scenario} settings"]`) ??
  document.body.querySelector<HTMLButtonElement>(`[aria-label="Collapse ${scenario} settings"]`)

describe('ScenarioModelList', () => {
  beforeEach(() => {
    vi.stubGlobal('api', {
      settings: { getImageModels: vi.fn(async () => ({ services: [], availableProviders: [] })) }
    })
    useSettingsStore.setState({
      ...createInitialSettingsState(),
      agentFrameworkId: 'opencode',
      agentFrameworks: [
        {
          id: 'opencode',
          displayName: 'OpenCode',
          supportsSkills: true,
          supportedApiTypes: ['chat-completions']
        }
      ],
      setSubagentModel: vi.fn(async () => undefined),
      setReviewerModel: vi.fn(async () => undefined),
      setSessionDetailsModel: vi.fn(async () => undefined),
      setVisionModel: vi.fn(async () => undefined),
      setPromptOptimizationModel: vi.fn(async () => undefined)
    })
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it.each([
    [{ availability: 'notInstalled' }, 'Not installed'],
    [{ availability: 'installing' }, 'Downloading…'],
    [{ availability: 'ready' }, 'Installed'],
    [{ availability: 'ready', updateAvailable: true }, 'Update available'],
    [{ availability: 'error', error: 'download' }, 'Download failed'],
    [{ availability: 'notInstalled', recommendedRevision: '' }, 'Unavailable'],
    [null, 'Unavailable']
  ] as const)('only checks local voice status on expansion (%j)', async (model, label) => {
    const getSnapshot = vi.fn(async () => {
      if (!model) throw Error('offline')
      return { recommendedRevision: 'current', ...model }
    })
    const install = vi.fn()
    const manage = vi.fn()
    vi.stubGlobal('api', {
      settings: { ...window.api.settings, getSpeechModels: async () => ({ services: [] }) },
      localModels: { getSnapshot, install }
    })
    const root = renderList(manage)
    await act(async () => {})
    expect(getSnapshot).not.toHaveBeenCalled()
    await act(async () => rowButton('Text to speech')!.click())
    expect(getSnapshot).toHaveBeenCalledExactlyOnceWith('research-narration')
    await waitFor(() =>
      expect(
        document.querySelector('[aria-label="Default voice"] [role="status"]')?.textContent
      ).toBe(label)
    )
    expect(document.body.textContent?.includes('Install before first use.')).toBe(
      label === 'Not installed'
    )
    const link = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Manage local model')
    )
    link!.click()
    expect(manage).toHaveBeenCalledWith('local')
    expect(install).not.toHaveBeenCalled()
    act(() => root.unmount())
  })

  it.each(['legacy', 'assistant', 'default'])(
    'discloses only external AI answer routing (%s)',
    async (target) => {
      const binding = { serviceId: 'service', choiceId: 'voice' }
      vi.stubGlobal('api', {
        settings: {
          ...window.api.settings,
          getSpeechModels: async () => ({
            services: [
              {
                id: 'service',
                name: 'Voice lab',
                configured: true,
                choices: [{ id: 'voice', modelId: 'demo', voiceId: 'first', language: 'en' }]
              }
            ],
            ...(target === 'legacy'
              ? { binding }
              : target === 'assistant'
                ? { defaultBinding: null, assistantBinding: binding }
                : { defaultBinding: binding, binding })
          })
        },
        localModels: {
          getSnapshot: async () => ({ availability: 'ready', recommendedRevision: 'current' })
        }
      })
      const root = renderList(vi.fn())
      await act(async () => rowButton('Text to speech')!.click())
      expect(document.querySelector('[aria-label="Default voice"]')?.textContent).toContain(
        target === 'default' ? 'Voice lab' : 'Local Kokoro'
      )
      expect(document.body.textContent?.includes('Reading aloud sends the AI answer text')).toBe(
        target !== 'legacy'
      )
      expect(document.querySelector('[aria-label="Research film voice"]')?.textContent).toContain(
        target === 'legacy' ? 'Voice lab' : 'Same as default voice'
      )
      act(() => root.unmount())
    }
  )

  it('shows local languages in the default selector and only inheritance or external voices in scenarios', async () => {
    const getSnapshot = vi.fn(async () => ({
      availability: 'notInstalled',
      recommendedRevision: 'v11'
    }))
    vi.stubGlobal('api', {
      settings: {
        ...window.api.settings,
        getSpeechModels: async () => ({
          services: [],
          defaultLocalLanguage: 'zh',
          availableLocalLanguages: ['en', 'zh', 'ja', 'es', 'fr']
        })
      },
      localModels: { getSnapshot }
    })
    const root = renderList(vi.fn())
    await act(async () => rowButton('Text to speech')!.click())
    expect(getSnapshot).toHaveBeenCalledWith('kokoro-zh')
    expect(document.body.textContent).toContain('Manage local model')
    expect(document.body.textContent).toContain('Install before first use.')
    expect(document.querySelector('[aria-label="Default voice"]')?.textContent).toContain('Chinese')
    expect(document.querySelector('[aria-label="AI answer voice"]')?.textContent).toContain(
      'Same as default voice'
    )
    expect(document.querySelector('[aria-label="Research film voice"]')?.textContent).toContain(
      'Same as default voice'
    )
    expect(document.body.textContent).not.toContain('Test voice')
    act(() => root.unmount())
  })

  it('does not suggest an API key or the basic bundle for an unavailable local language', async () => {
    const getSnapshot = vi.fn()
    vi.stubGlobal('api', {
      settings: {
        ...window.api.settings,
        getSpeechModels: async () => ({
          services: [],
          defaultLocalLanguage: 'unavailable',
          availableLocalLanguages: ['en']
        })
      },
      localModels: { getSnapshot }
    })
    const root = renderList(vi.fn())
    await act(async () => rowButton('Text to speech')!.click())
    expect(document.querySelector('[aria-label="Default voice"]')?.textContent).toContain(
      'Unavailable'
    )
    expect(document.body.textContent).not.toContain('Check the speech service and API key')
    expect(getSnapshot).not.toHaveBeenCalled()
    act(() => root.unmount())
  })

  it('does not fall back to Kokoro when an external binding is missing', async () => {
    const getSnapshot = vi.fn()
    vi.stubGlobal('api', {
      settings: {
        ...window.api.settings,
        getSpeechModels: async () => ({
          services: [],
          defaultBinding: { serviceId: 'missing', choiceId: 'voice' }
        })
      },
      localModels: { getSnapshot }
    })
    const root = renderList(vi.fn())
    await act(async () => rowButton('Text to speech')!.click())
    expect(document.body.textContent).toContain('Check the speech service and API key')
    expect(document.body.textContent).not.toContain('Manage local model')
    expect(getSnapshot).not.toHaveBeenCalled()
    act(() => root.unmount())
  })

  it('summarizes inherited, follow-active, and unconfigured scenarios without badges', () => {
    const root = renderList()

    expect(document.body.textContent).toContain('Scenario models')
    expect(document.body.textContent).toContain(
      'Models for session details, subagents, review, and image understanding.'
    )

    const sessionDetailsRow = rowButton('Session details')
    const subagentRow = rowButton('Subagent')
    const reviewerRow = rowButton('Reviewer')
    const visionRow = rowButton('Vision')
    const promptOptimizationRow = rowButton('Prompt optimization')
    expect(sessionDetailsRow?.getAttribute('aria-expanded')).toBe('false')
    expect(subagentRow?.getAttribute('aria-expanded')).toBe('false')
    expect(reviewerRow?.getAttribute('aria-expanded')).toBe('false')
    expect(visionRow?.getAttribute('aria-expanded')).toBe('false')
    expect(promptOptimizationRow?.getAttribute('aria-expanded')).toBe('false')
    expect(visionRow?.compareDocumentPosition(sessionDetailsRow!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '[aria-controls^="scenario-model-panel-"]'
        )
      ).map((row) => row.getAttribute('aria-label'))
    ).toEqual([
      'Expand Subagent settings',
      'Expand Reviewer settings',
      'Expand Vision settings',
      'Expand Image generation settings',
      'Expand Session details settings',
      'Expand Prompt optimization settings'
    ])

    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.textContent).not.toContain('Low')
    expect(sessionDetailsRow?.querySelector('[data-slot="badge"]')).toBeNull()
    expect(subagentRow?.textContent).toContain('Same as main model')
    expect(reviewerRow?.textContent).toContain('Follow main model')
    expect(visionRow?.textContent).toContain('Not configured')
    // Inherited and unconfigured rows state their routing and nothing more — no effort badge.
    expect(subagentRow?.querySelector('[data-slot="badge"]')).toBeNull()
    expect(reviewerRow?.querySelector('[data-slot="badge"]')).toBeNull()
    expect(visionRow?.querySelector('[data-slot="badge"]')).toBeNull()

    act(() => root.unmount())
  })

  it('expands rows as an accordion and renders the matching policy selector inline', () => {
    const root = renderList()

    act(() => rowButton('Subagent')?.click())
    expect(rowButton('Subagent')?.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[aria-label="Subagent model Model"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Runs delegated tasks spawned by the main agent.')

    // Opening another row closes the first one.
    act(() => rowButton('Reviewer')?.click())
    expect(rowButton('Subagent')?.getAttribute('aria-expanded')).toBe('false')
    expect(rowButton('Reviewer')?.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[aria-label="Subagent model Model"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Reviewer model Model"]')).not.toBeNull()

    // Clicking the open row collapses it.
    act(() => rowButton('Reviewer')?.click())
    expect(rowButton('Reviewer')?.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[aria-label="Reviewer model Model"]')).toBeNull()

    act(() => root.unmount())
  })

  it('summarizes a fixed scenario with its catalog label, provider, and effort', () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'provider-b',
          type: 'custom',
          name: 'Provider B',
          apiEndpoints: ['chat-completions'],
          model: 'model-b',
          models: ['model-b'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ],
      reviewerModel: {
        mode: 'fixed',
        providerId: 'provider-b',
        model: 'model-b',
        reasoningEffort: 'high'
      }
    })
    const root = renderList()

    const reviewerRow = rowButton('Reviewer')
    // Model and provider render as separate groups split by the divider, not one joined string.
    expect(reviewerRow?.textContent).toContain('model-b')
    expect(reviewerRow?.textContent).toContain('Provider B')
    expect(reviewerRow?.textContent).toContain('High')
    expect(reviewerRow?.textContent).not.toContain('Inherits')

    act(() => root.unmount())
  })

  it('keeps an unavailable fixed reference visible with its effort badge', () => {
    useSettingsStore.setState({
      subagentModel: {
        mode: 'fixed',
        providerId: 'removed-provider',
        model: 'removed-model',
        reasoningEffort: 'medium'
      }
    })
    const root = renderList()

    const subagentRow = rowButton('Subagent')
    expect(subagentRow?.textContent).toContain('removed-model')
    expect(subagentRow?.textContent).toContain('Unavailable')
    expect(subagentRow?.textContent).toContain('Medium')

    act(() => root.unmount())
  })

  it("projects a fixed scenario badge onto that scenario's own provider ladder", () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'provider-ds',
          type: 'custom',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          model: 'deepseek-v4-flash',
          models: ['deepseek-v4-flash'],
          reasoningEffortPreset: 'none-high-max',
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ],
      reviewerModel: {
        mode: 'fixed',
        providerId: 'provider-ds',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'medium'
      }
    })
    const root = renderList()

    const reviewerRow = rowButton('Reviewer')
    expect(reviewerRow?.textContent).toContain('deepseek-v4-flash')
    expect(reviewerRow?.textContent).toContain('DeepSeek')
    expect(reviewerRow?.textContent).toContain('High')
    expect(reviewerRow?.textContent).not.toContain('Medium')

    act(() => root.unmount())
  })

  it('summarizes a configured Vision model against the image-capable catalog', () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'provider-v',
          type: 'custom',
          name: 'Provider V',
          apiEndpoints: ['chat-completions'],
          model: 'vision-model',
          models: ['vision-model'],
          supportsImageInput: true,
          hasKey: true,
          needsKey: false
        }
      ],
      visionModel: {
        providerId: 'provider-v',
        model: 'vision-model',
        reasoningEffort: 'low'
      }
    })
    const root = renderList()

    const visionRow = rowButton('Vision')
    expect(visionRow?.textContent).toContain('vision-model')
    expect(visionRow?.textContent).toContain('Provider V')
    expect(visionRow?.textContent).toContain('Low')
    expect(visionRow?.textContent).not.toContain('Not configured')

    act(() => root.unmount())
  })

  it('summarizes an image-capable Codex subscription Vision model as available', () => {
    useSettingsStore.setState({
      agentFrameworkId: 'codex',
      agentFrameworks: [
        {
          id: 'codex',
          displayName: 'Codex',
          supportsSkills: true,
          supportedApiTypes: ['responses']
        }
      ],
      providers: [
        {
          id: 'builtin-codex-isolated',
          type: 'codex-isolated',
          name: 'Codex subscription',
          apiEndpoints: ['responses'],
          models: ['gpt-5.6-sol'],
          supportsImageInput: true,
          hasKey: false,
          needsKey: false
        }
      ],
      visionModel: {
        providerId: 'builtin-codex-isolated',
        model: 'gpt-5.6-sol',
        reasoningEffort: 'high'
      }
    })
    const root = renderList()

    const visionRow = rowButton('Vision')
    expect(visionRow?.textContent).toContain('gpt-5.6-sol')
    expect(visionRow?.textContent).toContain('Codex subscription')
    expect(visionRow?.textContent).not.toContain('Unavailable')

    act(() => root.unmount())
  })

  it('marks a Vision model without image input as unavailable', () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'provider-t',
          type: 'custom',
          name: 'Provider T',
          apiEndpoints: ['chat-completions'],
          model: 'text-only-model',
          models: ['text-only-model'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ],
      visionModel: {
        providerId: 'provider-t',
        model: 'text-only-model',
        reasoningEffort: 'low'
      }
    })
    const root = renderList()

    const visionRow = rowButton('Vision')
    expect(visionRow?.textContent).toContain('text-only-model')
    expect(visionRow?.textContent).toContain('Unavailable')
    // The provider still exists, so the tail keeps its name rather than the raw id.
    expect(visionRow?.textContent).toContain('Provider T')

    act(() => root.unmount())
  })

  it('marks a persisted Codex subscription Session details target unavailable', () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'codex-shared',
          type: 'codex-shared',
          name: 'Codex subscription',
          apiEndpoints: ['chat-completions'],
          model: 'gpt-5.6',
          models: ['gpt-5.6'],
          supportsImageInput: true,
          hasKey: true,
          needsKey: false
        }
      ],
      sessionDetailsModel: {
        mode: 'fixed',
        providerId: 'codex-shared',
        model: 'gpt-5.6',
        reasoningEffort: 'low'
      }
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('gpt-5.6')
    expect(sessionDetailsRow?.textContent).toContain('Unavailable')

    act(() => root.unmount())
  })

  it('keeps the provider name and icon in the tail when only the model went missing', () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'provider-b',
          type: 'custom',
          name: 'Provider B',
          apiEndpoints: ['chat-completions'],
          model: 'model-b',
          models: ['model-b'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ],
      subagentModel: {
        mode: 'fixed',
        providerId: 'provider-b',
        model: 'removed-model',
        reasoningEffort: 'high'
      }
    })
    const root = renderList()

    const subagentRow = rowButton('Subagent')
    expect(subagentRow?.textContent).toContain('removed-model')
    expect(subagentRow?.textContent).toContain('Unavailable')
    expect(subagentRow?.textContent).toContain('Provider B')
    expect(subagentRow?.textContent).not.toContain('provider-b')

    act(() => root.unmount())
  })

  it('shows the muted effort badge on inherited Session details when an active main model supports effort', () => {
    useSettingsStore.setState({
      activeProviderId: 'provider-a',
      activeModel: 'model-a',
      providers: [
        {
          id: 'provider-a',
          type: 'custom',
          name: 'Provider A',
          apiEndpoints: ['chat-completions'],
          model: 'model-a',
          models: ['model-a'],
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.textContent).toContain('Low')
    const badge = sessionDetailsRow?.querySelector('[data-slot="badge"]')
    expect(badge?.className).toContain('bg-muted')
    expect(badge?.className).toContain('text-muted-foreground')
    expect(badge?.className).not.toContain('status-info')

    act(() => root.unmount())
  })

  it('resolves effective model effort for an official provider without a saved provider.model', () => {
    useSettingsStore.setState({
      activeProviderId: 'deepseek',
      activeModel: undefined,
      providers: [
        {
          id: 'deepseek',
          type: 'official',
          vendorId: 'deepseek',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          models: ['deepseek-flash'],
          supportsImageInput: true,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.textContent).toContain('None')
    expect(sessionDetailsRow?.textContent).not.toContain('Low')

    act(() => root.unmount())
  })

  it('shows Not supported badge on inherited Session details when the main model has no effort support', () => {
    useSettingsStore.setState({
      activeProviderId: 'provider-a',
      activeModel: 'model-a',
      providers: [
        {
          id: 'provider-a',
          type: 'custom',
          name: 'Provider A',
          apiEndpoints: ['chat-completions'],
          model: 'model-a',
          models: ['model-a'],
          reasoningEffortPreset: 'unsupported',
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.textContent).toContain('Not supported')

    act(() => root.unmount())
  })

  it('omits the effort badge and disables the effort select for unpinned Codex subscription inheritance', () => {
    useSettingsStore.setState({
      agentFrameworkId: 'codex',
      agentFrameworks: [
        {
          id: 'codex',
          displayName: 'Codex',
          supportsSkills: true,
          supportedApiTypes: ['responses']
        }
      ],
      activeProviderId: 'builtin-codex-isolated',
      activeModel: undefined,
      providers: [
        {
          id: 'builtin-codex-isolated',
          type: 'codex-isolated',
          name: 'Codex subscription',
          apiEndpoints: ['responses'],
          models: ['gpt-5.6-sol'],
          supportsImageInput: true,
          hasKey: false,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.querySelector('[data-slot="badge"]')).toBeNull()

    act(() => sessionDetailsRow?.click())
    const effort = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Session details model Reasoning effort"]'
    )
    expect(effort?.disabled).toBe(true)
    expect(effort?.textContent).toContain('Same as main model')

    act(() => root.unmount())
  })

  it('resolves inherited Session details effort against the first framework-compatible Team model', () => {
    useSettingsStore.setState({
      activeProviderId: 'team-provider',
      activeModel: undefined,
      providers: [
        {
          id: 'team-provider',
          type: TEAM_PROVIDER_TYPE,
          name: 'Team',
          models: ['team:responses-only', 'team:chat-compat'],
          modelProtocols: {
            'team:responses-only': ['responses'],
            'team:chat-compat': ['chat-completions']
          },
          modelCapabilities: {
            'team:responses-only': {
              reasoning_options: [{ type: 'effort', values: ['high', 'max'] }]
            },
            'team:chat-compat': {
              reasoning_options: [{ type: 'effort', values: ['none', 'high'] }]
            }
          },
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.textContent).toContain('None')
    expect(sessionDetailsRow?.textContent).not.toContain('High')

    act(() => sessionDetailsRow?.click())
    const effort = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Session details model Reasoning effort"]'
    )
    expect(effort?.disabled).toBe(false)
    expect(effort?.textContent).toContain('None')

    act(() => root.unmount())
  })

  it('omits the effort badge and disables the effort select when no Team model is framework-compatible', () => {
    useSettingsStore.setState({
      activeProviderId: 'team-provider',
      activeModel: undefined,
      providers: [
        {
          id: 'team-provider',
          type: TEAM_PROVIDER_TYPE,
          name: 'Team',
          models: ['team:responses-only'],
          modelProtocols: {
            'team:responses-only': ['responses']
          },
          modelCapabilities: {
            'team:responses-only': {
              reasoning_options: [{ type: 'effort', values: ['high', 'max'] }]
            }
          },
          supportsImageInput: false,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.querySelector('[data-slot="badge"]')).toBeNull()

    act(() => sessionDetailsRow?.click())
    const effort = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Session details model Reasoning effort"]'
    )
    expect(effort?.disabled).toBe(true)
    expect(effort?.textContent).toContain('Same as main model')

    act(() => root.unmount())
  })

  it('omits the effort badge and disables the effort select when the active model is stale', () => {
    useSettingsStore.setState({
      activeProviderId: 'deepseek',
      activeModel: 'removed-model',
      providers: [
        {
          id: 'deepseek',
          type: 'official',
          vendorId: 'deepseek',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          models: ['deepseek-flash'],
          supportsImageInput: true,
          hasKey: true,
          needsKey: false
        }
      ]
    })
    const root = renderList()

    const sessionDetailsRow = rowButton('Session details')
    expect(sessionDetailsRow?.textContent).toContain('Same as main model')
    expect(sessionDetailsRow?.querySelector('[data-slot="badge"]')).toBeNull()

    act(() => sessionDetailsRow?.click())
    const effort = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Session details model Reasoning effort"]'
    )
    expect(effort?.disabled).toBe(true)
    expect(effort?.textContent).toContain('Same as main model')

    act(() => root.unmount())
  })
})
