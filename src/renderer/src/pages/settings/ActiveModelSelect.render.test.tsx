// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentFrameworkView, ProviderView } from '../../../../shared/settings'
import { initI18n } from '@/i18n'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { ActiveModelSelect } from './ActiveModelSelect'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Radix Select calls pointer-capture and scroll APIs jsdom does not implement.
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = (): void => undefined
}
if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {
      /* no-op shim for Radix layout measurement in jsdom */
    }
    unobserve(): void {
      /* no-op */
    }
    disconnect(): void {
      /* no-op */
    }
  }
}

let container: HTMLDivElement
let root: Root

const FRAMEWORKS: AgentFrameworkView[] = [
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    supportsSkills: true,
    supportedApiTypes: ['messages']
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    supportsSkills: true,
    supportedApiTypes: ['chat-completions', 'messages']
  },
  {
    id: 'codex',
    displayName: 'Codex',
    supportsSkills: true,
    supportedApiTypes: ['responses']
  }
]

const provider = (overrides: Partial<ProviderView>): ProviderView => ({
  id: 'p',
  type: 'custom',
  name: 'Gateway',
  models: ['m'],
  supportsImageInput: false,
  hasKey: true,
  needsKey: false,
  ...overrides
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useSettingsStore.setState(createInitialSettingsState())
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const render = (): void => {
  act(() => root.render(<ActiveModelSelect />))
}

// Open the Select trigger and click an option by its visible text (portalled to body).
const openSelect = (label = 'Main model'): void => {
  const trigger = document.body.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
  act(() => {
    trigger?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

const optionByText = (text: string): HTMLElement | undefined =>
  Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((candidate) =>
    candidate.textContent?.includes(text)
  )

const clickOption = (text: string): void => {
  const item = optionByText(text)
  act(() => {
    item?.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    item?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('ActiveModelSelect', () => {
  it('renders nothing when no provider exposes a model', () => {
    useSettingsStore.setState({ providers: [] })
    render()

    expect(container.querySelector('[aria-label="Main model"]')).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('shows the active model and its source provider in the trigger', () => {
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: FRAMEWORKS,
      providers: [provider({ id: 'p1', name: 'Gateway', models: ['claude-sonnet-4-5'] })],
      activeProviderId: 'p1',
      activeModel: 'claude-sonnet-4-5'
    })
    render()

    const trigger = container.querySelector('[aria-label="Main model"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('claude-sonnet-4-5')
    expect(trigger?.textContent).toContain('Gateway')
  })

  it('shows the placeholder when no model is active', () => {
    useSettingsStore.setState({
      providers: [provider({ id: 'p1', models: ['m1'] })],
      activeProviderId: undefined,
      activeModel: undefined
    })
    render()

    expect(container.querySelector('[aria-label="Main model"]')?.textContent).toContain(
      'Select a model'
    )
  })

  it('calls setActiveProvider with the picked provider and model', () => {
    const setActiveProvider = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({ id: 'p1', name: 'Gateway', apiEndpoints: ['messages'], models: ['m1'] })
      ],
      setActiveProvider
    })
    render()

    openSelect()
    clickOption('m1')

    expect(setActiveProvider).toHaveBeenCalledWith('p1', 'm1')
  })

  it('marks a provider that cannot drive the current framework as not usable and disables its models', () => {
    // Claude Code speaks Anthropic only, so an OpenAI-only provider is incompatible.
    useSettingsStore.setState({
      agentFrameworkId: 'claude-code',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'p1',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          models: ['deepseek-chat']
        })
      ],
      setActiveProvider: vi.fn().mockResolvedValue(undefined)
    })
    render()

    openSelect()

    expect(document.body.textContent).toContain('not usable with this framework')
    const option = optionByText('deepseek-chat')
    expect(option).toBeDefined()
    expect(option?.getAttribute('data-disabled')).not.toBeNull()
    expect(option?.getAttribute('aria-disabled')).toBe('true')
  })

  it('leaves a compatible provider selectable and unlabelled', () => {
    // OpenCode drives both endpoints, so the OpenAI provider is compatible.
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'p1',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          models: ['ds-1']
        })
      ],
      setActiveProvider: vi.fn().mockResolvedValue(undefined)
    })
    render()

    openSelect()

    expect(document.body.textContent).not.toContain('not usable with this framework')
    const option = optionByText('ds-1')
    expect(option?.getAttribute('data-disabled')).toBeNull()
  })

  it.each([
    ['codebuddy-subscription', 'CodeBuddy', 'chat-completions'],
    ['claude-shared', 'Claude Code', 'messages'],
    ['claude-isolated', 'Claude Code', 'messages'],
    ['codex-shared', 'Codex or Open-Science Agent', 'responses'],
    ['codex-isolated', 'Codex', 'responses']
  ] as const)('explains the framework restriction for %s', (type, required, endpoint) => {
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'subscription',
          type,
          codexHarnessAvailable: type !== 'codex-isolated',
          apiEndpoints: [endpoint],
          models: ['subscription-model']
        })
      ]
    })
    render()
    openSelect()

    expect(document.body.querySelector('[data-slot="select-label"]')?.textContent).toContain(
      `Requires ${required}`
    )
    const option = optionByText('subscription-model')
    expect(option?.getAttribute('aria-disabled')).toBe('true')
    expect(option?.getAttribute('aria-label')).toBe(
      `Switch the agent framework to ${required} to use subscription-model with this subscription.`
    )
  })

  it('explains a model-specific endpoint mismatch on hover', async () => {
    const setActiveProvider = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'mixed',
          type: 'official',
          vendorId: 'opencode',
          name: 'Mixed catalog',
          apiEndpoints: ['chat-completions'],
          models: ['kimi-k2.7-code', 'gpt-5.6-sol']
        })
      ],
      setActiveProvider
    })
    render()

    openSelect()

    expect(optionByText('kimi-k2.7-code')?.getAttribute('data-disabled')).toBeNull()
    const unavailableOption = optionByText('gpt-5.6-sol')
    expect(unavailableOption?.getAttribute('aria-disabled')).toBe('true')

    const reason = unavailableOption?.getAttribute('aria-label')
    expect(reason).toContain('gpt-5.6-sol')
    expect(reason).toContain('/v1/responses')
    expect(reason).toContain('OpenCode')
    expect(reason).toContain('/v1/chat/completions')

    await act(async () => {
      unavailableOption?.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 250))
    })

    expect(document.body.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain(
      reason
    )
    expect(setActiveProvider).not.toHaveBeenCalled()
  })

  it('keeps every Chat provider model selectable under Codex (bridge support is static)', () => {
    // A custom provider has no vendorId, so isModelBridgeSupported is always true — every model of a
    // bridge-compatible Chat provider is selectable under Codex without a per-model runtime probe.
    useSettingsStore.setState({
      agentFrameworkId: 'codex',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'p1',
          name: 'DeepSeek',
          apiEndpoints: ['chat-completions'],
          models: ['ds-a', 'ds-b']
        })
      ]
    })
    render()
    openSelect()

    expect(optionByText('ds-a')?.getAttribute('data-disabled')).toBeNull()
    expect(optionByText('ds-b')?.getAttribute('data-disabled')).toBeNull()
  })

  it('groups each provider under its own name and lists every catalog model', () => {
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: FRAMEWORKS,
      providers: [
        provider({
          id: 'p1',
          name: 'Anthropic',
          apiEndpoints: ['messages'],
          models: ['opus', 'sonnet']
        }),
        provider({ id: 'p2', name: 'OpenAI', apiEndpoints: ['chat-completions'], models: ['gpt'] })
      ],
      setActiveProvider: vi.fn().mockResolvedValue(undefined)
    })
    render()

    openSelect()

    const options = Array.from(document.body.querySelectorAll('[role="option"]'))
    expect(options).toHaveLength(3)
    expect(document.body.textContent).toContain('Anthropic')
    expect(document.body.textContent).toContain('OpenAI')
    expect(optionByText('opus')).toBeDefined()
    expect(optionByText('sonnet')).toBeDefined()
    expect(optionByText('gpt')).toBeDefined()
  })

  it('localizes the team provider and lets the user replace an old model selection', () => {
    const setActiveProvider = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: FRAMEWORKS,
      activeProviderId: 'builtin-lab',
      activeModel: 'lab:research-default',
      providers: [
        provider({ id: 'p1', name: 'Gateway', apiEndpoints: ['messages'], models: ['m1'] }),
        provider({
          id: 'builtin-lab',
          type: 'lab',
          name: 'team',
          apiEndpoints: ['chat-completions', 'responses'],
          models: ['team:research-default'],
          hasKey: false
        })
      ],
      setActiveProvider
    })
    act(() =>
      root.render(
        <I18nextProvider i18n={initI18n('zh-Hans')}>
          <ActiveModelSelect />
        </I18nextProvider>
      )
    )
    expect(container.textContent).toContain('选择模型')
    openSelect('主模型')
    expect(document.body.textContent).toContain('团队')

    const teamOption = optionByText('research-default')
    expect(teamOption).toBeDefined()
    expect(teamOption?.getAttribute('aria-disabled')).not.toBe('true')
    clickOption('research-default')
    expect(setActiveProvider).toHaveBeenCalledWith('builtin-lab', 'team:research-default')
  })
})
