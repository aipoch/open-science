// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '@/stores/settings-store'
import { i18next } from '@/i18n'
import type { AgentFrameworkView } from '../../../../shared/settings'
import { ProviderForm } from './ProviderForm'
import { getApiKeySecurityCopyKeys } from './provider-key-security'
import {
  createEmptyProviderFormValue,
  providerKindPatch,
  type ProviderFormErrors,
  type ProviderFormValue
} from './provider-form-value'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  useSettingsStore.setState({ credentialStore: 'os' })
  container.remove()
})

const render = (
  value: ProviderFormValue,
  {
    onChange = vi.fn(),
    errors,
    supportedModels,
    hasStoredKey = false,
    showCodexSubscriptions = false,
    showClaudeIsolated = false,
    disabled = false,
    framework
  }: {
    onChange?: () => void
    supportedModels?: string[]
    errors?: ProviderFormErrors
    hasStoredKey?: boolean
    showCodexSubscriptions?: boolean
    showClaudeIsolated?: boolean
    disabled?: boolean
    framework?: AgentFrameworkView
  } = {}
): void => {
  act(() => {
    root.render(
      <ProviderForm
        value={value}
        onChange={onChange}
        errors={errors}
        supportedModels={supportedModels}
        hasStoredKey={hasStoredKey}
        showCodexSubscriptions={showCodexSubscriptions}
        showClaudeIsolated={showClaudeIsolated}
        disabled={disabled}
        framework={framework}
      />
    )
  })
}

describe('ProviderForm field switching', () => {
  it('opens model discovery for an HTTP gateway and undoes imports without changing the original draft', () => {
    const initial = createEmptyProviderFormValue({
      type: 'custom',
      baseUrl: 'http://gateway.test/v1',
      key: 'fixture',
      model: 'original',
      contextWindow: '8192'
    })
    const refresh = vi.fn()
    const renderDraft = (value: ProviderFormValue): void => {
      root.render(
        <ProviderForm
          value={value}
          onChange={(patch) => renderDraft({ ...value, ...patch })}
          onRefreshModels={refresh}
          modelCatalog={{ fetchedAt: 1, models: [{ id: 'original' }, { id: 'new-model' }] }}
        />
      )
    }
    act(() => renderDraft(initial))
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"][aria-expanded]'
    )!
    act(() => trigger.click())
    expect(refresh).toHaveBeenCalledOnce()
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.querySelector('input[type="search"]')).toBe(document.activeElement)
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull()
    expect(dialog.textContent).toContain('gateway.test/v1')
    const group = dialog.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded]')!
    expect(group.getAttribute('aria-expanded')).toBe('false')
    expect(dialog.textContent).not.toContain('original')
    act(() => group.click())
    expect(dialog.textContent).toContain('original')
    expect(dialog.textContent).toContain('Configured')
    act(() => group.click())
    const input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'GIN ori'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(dialog.textContent).toContain('original')
    expect(dialog.textContent).not.toContain('new-model')
    expect(dialog.querySelector('button[aria-controls]')?.getAttribute('aria-expanded')).toBe(
      'true'
    )
    act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click())
    act(() =>
      dialog.querySelector<HTMLButtonElement>('[aria-label="Add model · new-model"]')!.click()
    )
    expect(container.querySelectorAll('input[aria-label="Model ID"]')).toHaveLength(2)
    act(() =>
      dialog.querySelector<HTMLButtonElement>('[aria-label="Remove model · new-model"]')!.click()
    )
    expect(container.querySelector<HTMLInputElement>('#provider-model')?.value).toBe('original')
    expect(container.querySelector<HTMLInputElement>('#provider-context-window')?.value).toBe(
      '8192'
    )
  })

  it('shows the picked provider with a Change action instead of the type dropdown', () => {
    const onChangeProviderKind = vi.fn()
    const value = createEmptyProviderFormValue({
      type: 'custom',
      name: 'Ollama',
      baseUrl: 'http://localhost:11434',
      apiEndpoint: 'chat-completions'
    })
    act(() => {
      root.render(
        <ProviderForm
          value={value}
          onChange={vi.fn()}
          onChangeProviderKind={onChangeProviderKind}
        />
      )
    })

    const header = container.querySelector('[role="group"][aria-label="Provider type"]')
    expect(header?.textContent).toContain('Ollama')
    expect(container.querySelector('button[aria-label="Provider type"]')).toBeNull()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Change provider"]')!.click())
    expect(onChangeProviderKind).toHaveBeenCalledOnce()
  })

  it.each(['Provider type', 'Endpoint'])(
    'locks %s while saving and restores it after saving settles',
    (label) => {
      const value = createEmptyProviderFormValue({
        type: 'official',
        vendorId: 'bailian',
        region: 'china'
      })
      const onChange = vi.fn()
      render(value, { disabled: true, onChange })
      const trigger = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
      expect(trigger).not.toBeNull()
      expect(trigger.disabled).toBe(true)
      act(() => trigger.click())
      expect(document.querySelector('[role="listbox"]')).toBeNull()
      expect(onChange).not.toHaveBeenCalled()

      render(value, { disabled: false, onChange })
      expect(trigger.disabled).toBe(false)
    }
  )

  it('quick-fills a local model preset into the draft on tap', () => {
    // The seed/revert patch semantics are pinned as unit tests on localModelPresetPatch; this
    // smoke test only wires the preset buttons to onChange.
    const onChange = vi.fn()
    render(createEmptyProviderFormValue({ type: 'custom' }), { onChange })

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-controls="provider-local-model-server"]')
        ?.click()
    })
    const ollama = [...container.querySelectorAll<HTMLButtonElement>('button[type="button"]')].find(
      (button) => button.textContent?.includes('Ollama')
    )
    act(() => ollama?.click())

    expect(onChange).toHaveBeenCalledWith({
      baseUrl: 'http://localhost:11434',
      apiEndpoint: 'chat-completions',
      name: 'Ollama'
    })
  })

  it('uses the shared disclosure for local model server presets', () => {
    render(createEmptyProviderFormValue({ type: 'custom' }))

    const disclosure = container.querySelector<HTMLButtonElement>(
      'button[aria-controls="provider-local-model-server"]'
    )
    expect(disclosure?.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('details')).toBeNull()

    act(() => disclosure?.click())

    expect(disclosure?.getAttribute('aria-expanded')).toBe('true')
    expect(
      container.querySelector('[role="group"][aria-label="Local model server"]')
    ).not.toBeNull()
  })

  it('opens local model presets for a loopback gateway', () => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'http://localhost:11434'
      })
    )

    const disclosure = container.querySelector<HTMLButtonElement>(
      'button[aria-controls="provider-local-model-server"]'
    )
    expect(disclosure?.getAttribute('aria-expanded')).toBe('true')

    act(() => disclosure?.click())

    expect(disclosure?.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens local model presets when the base URL becomes loopback', () => {
    const onChange = vi.fn()
    render(createEmptyProviderFormValue({ type: 'custom' }), { onChange })

    const baseUrl = container.querySelector<HTMLInputElement>('[aria-label="Base URL"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    act(() => {
      setter?.call(baseUrl, 'http://localhost:11434')
      baseUrl?.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(
      container
        .querySelector<HTMLButtonElement>('button[aria-controls="provider-local-model-server"]')
        ?.getAttribute('aria-expanded')
    ).toBe('true')
  })

  it('marks the API key optional for a loopback custom gateway', () => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'http://localhost:11434',
        model: 'qwen3:14b'
      })
    )

    const keyLabel = container.querySelector('label[for="provider-key"]')
    expect(keyLabel?.textContent).toContain('(optional)')
    expect(container.querySelector('#provider-key')?.getAttribute('aria-required')).toBeNull()
  })

  it('explains a framework the draft cannot drive while keeping the save unblocked', () => {
    const value = createEmptyProviderFormValue({
      type: 'custom',
      baseUrl: 'http://localhost:11434',
      model: 'qwen3:14b',
      apiEndpoint: 'chat-completions'
    })
    render(value, {
      framework: {
        id: 'claude-code',
        displayName: 'Claude Code',
        supportedApiTypes: ['messages'],
        supportsSkills: true
      }
    })

    expect(container.textContent).toContain('Not usable with Claude Code')
    expect(container.textContent).toContain('/v1/messages')

    // The same draft under a framework that speaks its format shows no warning.
    render(value, {
      framework: {
        id: 'opencode',
        displayName: 'OpenCode',
        supportedApiTypes: ['chat-completions', 'messages'],
        supportsSkills: true
      }
    })
    expect(container.textContent).not.toContain('Not usable with')
  })

  it('links to Xindu and keeps discovery disabled until a key is supplied', () => {
    const value = createEmptyProviderFormValue(providerKindPatch('official:xindu'))
    const onRefreshModels = vi.fn()
    const renderWithKey = (key: string): void => {
      act(() =>
        root.render(
          <ProviderForm
            value={{ ...value, key }}
            onChange={vi.fn()}
            onRefreshModels={onRefreshModels}
          />
        )
      )
    }
    renderWithKey('')

    expect(container.querySelector('a[href="https://xindu.xyz"]')?.textContent).toBe(
      'Get an API key'
    )
    const refresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Refresh model list'
    )
    expect(refresh?.disabled).toBe(true)
    renderWithKey('fixture')
    expect(refresh?.disabled).toBe(false)
    expect(onRefreshModels).not.toHaveBeenCalled()
    act(() => refresh?.click())
    expect(onRefreshModels).toHaveBeenCalledOnce()
  })

  it('shows the expanded SenseNova chat catalog and links directly to API keys', () => {
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'sensenova' }))

    for (const model of [
      'sensenova-6.8-flash-lite',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'glm-5.2',
      'kimi-k3',
      'sensenova-6.7-flash-lite'
    ]) {
      expect(container.textContent).toContain(model)
    }
    expect(container.textContent).not.toContain('sensenova-u1')
    const refreshButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Refresh model list'
    )
    expect(refreshButton).not.toBeNull()
    expect(refreshButton?.disabled).toBe(true)
    expect(
      container.querySelector('a[href="https://platform.sensenova.cn/console/keys"]')?.textContent
    ).toBe('Get an API key')
  })

  it('shows only the Global chat model even when an edit carries the China catalog', () => {
    render(
      createEmptyProviderFormValue({ type: 'official', vendorId: 'sensenova', region: 'global' }),
      {
        supportedModels: ['deepseek-v4-pro', 'sensenova-6.7-flash-lite']
      }
    )
    expect(container.querySelector('[aria-label="Endpoint"]')?.textContent).toBe('Global')
    expect(container.textContent).toContain('sensenova-6.8-flash-lite')
    expect(container.textContent).not.toContain('deepseek-v4-pro')
    expect(container.textContent).not.toContain('sensenova-6.7-flash-lite')
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Refresh model list'
      )
    ).toBeUndefined()
    expect(
      container.querySelector('a[href="https://platform.sensenova.ai/console/keys"]')?.textContent
    ).toBe('Get an API key')
  })

  it('describes unencrypted file storage without claiming OS protection', () => {
    useSettingsStore.setState({ credentialStore: 'file' })
    render(createEmptyProviderFormValue({ type: 'custom' }))
    expect(container.textContent).toContain('stored unencrypted in local application files')
    expect(container.textContent).not.toContain('Your OS secure storage protects it')
  })

  it.each(['codex-shared', 'codex-isolated', 'claude-shared'] as const)(
    'does not claim Settings file storage for %s auth',
    (type) => {
      useSettingsStore.setState({ credentialStore: 'file' })
      render(createEmptyProviderFormValue({ type }))
      expect(container.textContent).not.toContain('stored unencrypted in local application files')
    }
  )

  it('shows gateway/key/model fields for a custom provider and no auth-style control', () => {
    render(createEmptyProviderFormValue({ type: 'custom' }))

    expect(container.querySelector('[aria-label="Base URL"]')).not.toBeNull()
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Provider name"]')?.placeholder
    ).toBe('Optional display name')
    expect(container.querySelector<HTMLInputElement>('[aria-label="API key"]')?.placeholder).toBe(
      'Paste API key'
    )
    expect(container.querySelector<HTMLInputElement>('[aria-label="Model"]')?.placeholder).toBe(
      'e.g. deepseek-v4-flash'
    )
    expect(container.querySelector('[aria-label="Context window"]')).toBeNull()
    expect(container.querySelector('[aria-label="Maximum input tokens"]')).toBeNull()
    expect(container.querySelector('[aria-label="Maximum output tokens"]')).toBeNull()

    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Advanced settings')
        ?.click()
    })

    expect(
      container
        .querySelector<HTMLInputElement>('[aria-label="Maximum input tokens"]')
        ?.getAttribute('role')
    ).toBeNull()
    expect(
      container
        .querySelector<HTMLInputElement>('[aria-label="Maximum output tokens"]')
        ?.getAttribute('role')
    ).toBeNull()
    // The auth style selector was removed; custom always uses a bearer token.
    expect(container.querySelector('[aria-label="Auth style"]')).toBeNull()
  })

  it.each([
    ['cloudflare-ai-gateway', '#provider-cloudflare-mode', '@cf/openai/gpt-oss-120b'],
    ['aws-bedrock', '#provider-manual-format', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0']
  ])(
    'shows editable default model rows without a refresh control for %s',
    (vendorId, formatSelector, modelId) => {
      render(createEmptyProviderFormValue(providerKindPatch(`official:${vendorId}`)))
      const format = container.querySelector(formatSelector)!
      const key = container.querySelector('#provider-key')!
      const model = container.querySelector<HTMLInputElement>('[aria-label="Model ID"]')!

      expect(format.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(key.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(model.value).toBe(modelId)
      expect(container.textContent).toContain('Add model')
      expect(container.textContent).not.toContain('Refresh model list')
      expect(container.textContent).not.toContain('Advanced settings')
    }
  )

  it('shows the Vectrust API format up front and selects models directly from the shortlist', () => {
    const onChange = vi.fn()
    render(createEmptyProviderFormValue(providerKindPatch('official:vectrust')), { onChange })
    const format = container.querySelector('#provider-manual-format')!
    const key = container.querySelector('#provider-key')!

    expect(format.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('#provider-model')).toBeNull()
    expect(container.querySelector('#provider-manual-context-window')).toBeNull()
    expect(container.querySelector('[aria-label="Model ID"]')).toBeNull()
    expect(container.textContent).not.toContain('Add model')
    expect(container.textContent).not.toContain('Advanced settings')
    expect(container.textContent).not.toContain('Refresh model list')

    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'glm-5.3')
        ?.click()
    })
    expect(onChange).toHaveBeenCalledWith({ model: 'glm-5.3', contextWindow: '' })
  })

  it('shows the required Foundry resource and deployment with the API key', () => {
    render(createEmptyProviderFormValue(providerKindPatch('official:microsoft-foundry')))
    const location = container.querySelector('#provider-manual-location')!
    const key = container.querySelector('#provider-key')!
    const deployment = container.querySelector('[aria-label="Deployment name"]')!
    expect(location.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(key.compareDocumentPosition(deployment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('#provider-manual-format')).not.toBeNull()
    expect(container.querySelector('[aria-label="Context window"]')).not.toBeNull()
    expect((deployment as HTMLInputElement).value).toBe('')
    expect(deployment.getAttribute('placeholder')).toBe('claude-sonnet-5-5')
    expect(container.textContent).not.toContain('Advanced settings')
    expect(container.textContent).toContain('Add model')
    expect(container.textContent).not.toContain('Refresh model list')
  })

  it('opens Advanced settings when saved model limits would otherwise be hidden', () => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        maxInputTokens: '272000'
      })
    )

    const disclosure = container.querySelector<HTMLButtonElement>(
      'button[aria-controls="provider-advanced-settings"]'
    )
    expect(disclosure?.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('#provider-advanced-settings')).not.toBeNull()
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="Maximum input tokens"]')?.value
    ).toBe('272000')
  })

  it('shows context and input/output presets as inline shortcuts', () => {
    render(createEmptyProviderFormValue({ type: 'custom' }))

    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Advanced settings')
        ?.click()
    })

    expect(
      container.querySelector('[role="group"][aria-labelledby="provider-context-window-label"]')
        ?.textContent
    ).toBe('32K64K128K200K256K1M')
    expect(
      container.querySelector('[role="group"][aria-labelledby="provider-max-input-tokens-label"]')
        ?.textContent
    ).toBe('32K64K128K200K256K1M')
    expect(
      container.querySelector('[role="group"][aria-labelledby="provider-max-output-tokens-label"]')
        ?.textContent
    ).toBe('4K8K16K32K64K128K')
  })

  it('shows OpenAI as an official provider with a model catalog', () => {
    render(
      createEmptyProviderFormValue({
        type: 'official',
        name: 'OpenAI',
        vendorId: 'openai',
        apiEndpoint: 'responses'
      })
    )

    expect(container.querySelector('[aria-label="Provider type"]')?.textContent).toContain('OpenAI')
    expect(container.querySelector('[aria-label="Base URL"]')).toBeNull()
    expect(container.querySelector('[aria-label="API format"]')).toBeNull()
    expect(container.querySelector('[aria-label="Model"]')).toBeNull()
    expect(container.querySelector('[aria-label="Context window"]')).toBeNull()
    expect(container.textContent).toContain('gpt-5.6-sol')
    expect(container.querySelector<HTMLAnchorElement>('a')?.href).toBe(
      'https://platform.openai.com/api-keys'
    )
  })

  it('renders the bundled Grok brand mark for the xAI provider', () => {
    render(
      createEmptyProviderFormValue({
        type: 'official',
        name: 'xAI (Grok)',
        vendorId: 'xai',
        apiEndpoint: 'responses'
      })
    )

    const providerType = container.querySelector('[aria-label="Provider type"]')
    const icon = providerType?.querySelector('img')

    expect(providerType?.textContent).toContain('xAI (Grok)')
    expect(icon?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(decodeURIComponent(icon?.getAttribute('src') ?? '')).toContain('<title>Grok</title>')
    expect(container.textContent).toContain('grok-4.7')
    expect(container.textContent).toContain('grok-4.6')
  })

  it.each(['grok-4.7', 'grok-4.6', 'grok-4.3'])(
    'labels the xAI catalog default without changing the saved %s selection',
    (model) => {
      const value = createEmptyProviderFormValue({ type: 'xai-subscription', model })
      const onChange = vi.fn()
      render(value, { onChange })

      expect(container.querySelector('code')?.textContent).toBe('Default model: grok-4.7: 500K')
      expect(value.model).toBe(model)
      expect(onChange).not.toHaveBeenCalled()
    }
  )

  it('renders the bundled Bailian brand mark and regional catalog', () => {
    render(
      createEmptyProviderFormValue({
        type: 'official',
        name: 'Bailian',
        vendorId: 'bailian',
        region: 'china',
        apiEndpoint: 'responses'
      })
    )

    const providerType = container.querySelector('[aria-label="Provider type"]')
    const icon = providerType?.querySelector('img')

    expect(providerType?.textContent).toContain('Bailian')
    expect(icon?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(decodeURIComponent(icon?.getAttribute('src') ?? '')).toContain('<title>BaiLian</title>')
    expect(container.querySelector('[aria-label="Endpoint"]')?.textContent).toContain('China')
    expect(container.textContent).toContain('qwen4-max-preview')
    expect(container.textContent).toContain('qwen3.8-max')
    expect(container.textContent).toContain('qwen4-max')
    const text = container.textContent ?? ''
    expect(text.indexOf('Workspace ID')).toBeLessThan(text.indexOf('Supported models'))
  })

  it('reuses the bundled Bailian brand mark for Bailian for Plan', () => {
    render(
      createEmptyProviderFormValue({
        type: 'official',
        name: 'Bailian for Plan',
        vendorId: 'bailianplan',
        apiEndpoint: 'chat-completions'
      })
    )

    const providerType = container.querySelector('[aria-label="Provider type"]')
    const icon = providerType?.querySelector('img')

    expect(providerType?.textContent).toContain('Bailian for Plan')
    expect(icon?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(decodeURIComponent(icon?.getAttribute('src') ?? '')).toContain('<title>BaiLian</title>')
    expect(container.textContent).toContain('qwen4-max-preview')
  })

  it('allows a custom gateway to select the Responses endpoint', () => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'https://gateway.example/v1',
        model: 'custom-responses-model',
        apiEndpoint: 'responses'
      })
    )

    expect(container.querySelector('[aria-label="API format"]')?.textContent).toContain(
      '/v1/responses'
    )
    expect(container.querySelector<HTMLInputElement>('[aria-label="Base URL"]')?.value).toBe(
      'https://gateway.example/v1'
    )
    expect(container.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe(
      'custom-responses-model'
    )
  })

  it('lets a custom model declare its reasoning effort group', async () => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        apiEndpoint: 'chat-completions',
        reasoningEffortPreset: 'none-high',
        reasoningEffortTransport: 'deepseek'
      })
    )

    expect(
      container.querySelector('[aria-label="Supports thinking mode"]')?.getAttribute('data-state')
    ).toBe('checked')
    expect(
      container.querySelector('[aria-label="Reasoning effort levels"]')?.textContent
    ).toContain('None / High')
    expect(container.textContent).not.toContain('exact levels accepted by this model')
    const effortHelp = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-slot="field-help"]')
    ).find((button) => button.parentElement?.textContent?.includes('Supported effort levels'))
    await act(async () => effortHelp?.focus())
    expect(document.body.textContent).toContain('exact levels accepted by this model')
    expect(document.body.textContent).toContain(
      'Examples reflect common native model APIs. A gateway may use different mappings.'
    )
    expect(
      container.querySelector('[aria-label="Reasoning effort request format"]')?.textContent
    ).toContain('DeepSeek — thinking + reasoning_effort')
  })

  it('keeps thinking controls off by default and reveals them only after enabling', () => {
    const onChange = vi.fn()
    render(createEmptyProviderFormValue({ type: 'custom' }), { onChange })

    expect(container.querySelector('[aria-label="Supports thinking mode"]')).toBeNull()
    expect(container.querySelector('[aria-label="Reasoning effort levels"]')).toBeNull()

    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Advanced settings')
        ?.click()
    })

    expect(
      container.querySelector('[aria-label="Supports thinking mode"]')?.getAttribute('data-state')
    ).toBe('unchecked')

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Supports thinking mode"]')?.click()
    })

    expect(onChange).toHaveBeenCalledWith({ reasoningEffortPreset: 'standard-5' })
  })

  it.each([
    [
      'messages' as const,
      "Messages API uses the framework's Anthropic-compatible thinking request automatically."
    ],
    ['responses' as const, 'Responses API uses its native reasoning request automatically.']
  ])('does not ask for a separate reasoning request format on %s', async (apiEndpoint, copy) => {
    render(
      createEmptyProviderFormValue({
        type: 'custom',
        apiEndpoint,
        reasoningEffortPreset: 'standard-5'
      })
    )

    expect(container.textContent).not.toContain(copy)
    expect(container.querySelector('[aria-label="Reasoning effort request format"]')).toBeNull()
    const effortHelp = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-slot="field-help"]')
    ).find((button) => button.parentElement?.textContent?.includes('Supported effort levels'))
    await act(async () => effortHelp?.focus())
    expect(document.body.textContent).toContain(copy)
  })

  it('describes existing Codex authentication as a one-time import', () => {
    render(
      createEmptyProviderFormValue({
        type: 'codex-shared',
        name: 'Existing Codex profile',
        apiEndpoint: 'responses'
      }),
      { showCodexSubscriptions: true }
    )

    expect(container.querySelector('[aria-label="Provider name"]')).toBeNull()
    expect(container.querySelector('[aria-label="API key"]')).toBeNull()
    expect(container.querySelector('[aria-label="Model"]')).toBeNull()
    expect(container.textContent).toContain(
      "Copies Codex authentication and, when compatible, the active provider's non-secret loopback route into Open-Science"
    )
    expect(container.textContent).toContain('Skills and sessions are not imported')
  })

  it('chooses the Codex authentication mode inside the single provider form', () => {
    render(createEmptyProviderFormValue({ type: 'codex-shared', name: 'Codex subscription' }), {
      showCodexSubscriptions: true
    })

    const trigger = container.querySelector('[aria-label="Codex authentication"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('Import existing Codex sign-in')
    expect(container.querySelector('[aria-label="Transport"]')).toBeNull()

    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Advanced settings')
        ?.click()
    })

    expect(container.querySelector('[aria-label="Transport"]')?.textContent).toContain(
      'Auto (recommended)'
    )
  })

  it('opens Codex Advanced settings when a manual transport would otherwise be hidden', () => {
    render(
      createEmptyProviderFormValue({
        type: 'codex-isolated',
        codexTransport: 'https'
      }),
      { showCodexSubscriptions: true }
    )

    const disclosure = container.querySelector<HTMLButtonElement>(
      'button[aria-controls="provider-advanced-settings"]'
    )
    expect(disclosure?.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[aria-label="Transport"]')?.textContent).toContain('HTTPS')
  })

  it('shows a fixed Claude subscription without an editable name or API key', () => {
    render(
      createEmptyProviderFormValue({
        type: 'claude-isolated',
        name: 'Claude subscription',
        apiEndpoint: 'messages'
      }),
      { showClaudeIsolated: true }
    )

    // Mirrors the Codex subscription: the identity is a fixed builtin, so no editable name, and the
    // browser sign-in (both isolated and shared modes) lives in the Settings card, not an inline
    // API-key field. The authentication mode selector is shown.
    expect(container.querySelector('[aria-label="Provider name"]')).toBeNull()
    expect(container.querySelector('[aria-label="API key"]')).toBeNull()
    expect(container.querySelector('[aria-label="Model"]')).not.toBeNull()
    expect(container.textContent).toContain('Claude authentication')
    expect(container.textContent).toContain('Sign in separately')
    expect(container.textContent).toContain('claude setup-token')
    expect(container.textContent).toContain('nothing is read from or written to')
  })

  it('surfaces the provider-type picker with the current selection', () => {
    // The picker is a styled (non-native) control; option/selection behavior is unit-tested via
    // providerKindPatch, so here we just assert the trigger renders the current kind.
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek' }))
    const trigger = container.querySelector('[aria-label="Provider type"]')

    expect(trigger?.tagName).toBe('BUTTON')
    expect(trigger?.textContent).toContain('DeepSeek')
  })

  it('explains DeepSeek routing and retains legacy tags after refresh', () => {
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek' }), {
      supportedModels: ['deepseek-flash', 'deepseek-v4-pro']
    })
    const link = container.querySelector(
      'a[href="https://api-docs.deepseek.com/quick_start/pricing/"]'
    )
    expect(link?.textContent).toBe('DeepSeek API model and routing details')
    expect(container.textContent).toContain('with Flash pricing')
    expect(container.textContent).toContain('original model IDs')
    const tags = Array.from(container.querySelectorAll('span')).map((span) => span.textContent)
    expect(tags).toContain('deepseek-v4-flash')
    expect(tags).toContain('deepseek-v4-flash-vision-exp')
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'anthropic' }))
    expect(
      container.querySelector('a[href="https://api-docs.deepseek.com/quick_start/pricing/"]')
    ).toBeNull()
  })

  it('shows a key field but no base URL or model control for an official vendor', () => {
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek' }))

    expect(container.querySelector('[aria-label="API key"]')).not.toBeNull()
    // Official vendors expose neither a base URL nor a model control at add time — Add is add & test;
    // the model is chosen from the global selector afterwards.
    expect(container.querySelector('[aria-label="Base URL"]')).toBeNull()
    expect(container.querySelector('[aria-label="Model"]')).toBeNull()
    // The supported models are shown read-only as reference tags.
    expect(container.textContent).toContain('Supported models')
    expect(container.textContent).toContain('deepseek-v4-pro')
    expect(container.textContent).toContain('deepseek-v4-flash-vision-exp')
  })

  it.each([
    {
      vendorId: 'openrouter',
      label: 'OpenRouter',
      models: ['openrouter/free', 'google/gemma-4-31b-it:free']
    },
    { vendorId: 'opencode', label: 'OpenCode Zen', models: ['big-pickle', 'mimo-v2.5-free'] }
  ] as const)(
    'shows $label and its free models in the provider form',
    ({ vendorId, label, models }) => {
      render(createEmptyProviderFormValue({ type: 'official', vendorId }))

      expect(container.querySelector('[aria-label="Provider type"]')?.textContent).toContain(label)
      for (const model of models) expect(container.textContent).toContain(model)
    }
  )

  it('shows a region-specific "get a key" link for an official vendor', () => {
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'zhipu', region: 'china' }))
    const link = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find((anchor) =>
      anchor.textContent?.includes('Get an API key')
    )

    // China GLM points at the BigModel console, not Z.AI's.
    expect(link?.getAttribute('href')).toBe('https://open.bigmodel.cn/usercenter/apikeys')
    expect(link?.getAttribute('target')).toBe('_blank')
  })

  it('shows no "get a key" link for a custom provider', () => {
    render(createEmptyProviderFormValue({ type: 'custom' }))
    const link = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find((anchor) =>
      anchor.textContent?.includes('Get an API key')
    )

    expect(link).toBeUndefined()
  })

  it('shows an endpoint selector only for a multi-region official vendor', () => {
    render(
      createEmptyProviderFormValue({ type: 'official', vendorId: 'minimax', region: 'global' })
    )
    expect(container.querySelector('[aria-label="Endpoint"]')).not.toBeNull()

    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek' }))
    expect(container.querySelector('[aria-label="Endpoint"]')).toBeNull()
  })

  it('never renders a stored plaintext key: the key input stays empty and masked-only', () => {
    // The form is given no plaintext key (the renderer never receives one); only a mask is shown.
    render(createEmptyProviderFormValue({ type: 'custom', key: '' }))
    const keyInput = container.querySelector<HTMLInputElement>('[aria-label="API key"]')

    expect(keyInput?.getAttribute('type')).toBe('password')
    expect(keyInput?.value).toBe('')
  })

  it('lets the user reveal and hide only the API key in the current draft', () => {
    render(createEmptyProviderFormValue({ type: 'custom', key: 'draft-secret' }))
    const keyInput = container.querySelector<HTMLInputElement>('[aria-label="API key"]')

    expect(keyInput?.type).toBe('password')
    expect(keyInput?.value).toBe('draft-secret')

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show API key"]')?.click()
    })
    expect(keyInput?.type).toBe('text')
    expect(container.querySelector('[aria-label="Hide API key"]')).not.toBeNull()

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Hide API key"]')?.click()
    })
    expect(keyInput?.type).toBe('password')
  })

  it('masks the API key again when the provider kind or record changes', () => {
    render(createEmptyProviderFormValue({ type: 'custom', key: 'draft-secret' }))

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show API key"]')?.click()
    })
    expect(container.querySelector<HTMLInputElement>('[aria-label="API key"]')?.type).toBe('text')

    render(
      createEmptyProviderFormValue({
        type: 'official',
        vendorId: 'deepseek',
        key: 'draft-secret'
      })
    )
    expect(container.querySelector<HTMLInputElement>('[aria-label="API key"]')?.type).toBe(
      'password'
    )

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Show API key"]')?.click()
    })
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek', key: '' }))
    render(
      createEmptyProviderFormValue({
        type: 'official',
        vendorId: 'deepseek',
        key: 'next-draft-secret'
      })
    )
    expect(container.querySelector<HTMLInputElement>('[aria-label="API key"]')?.type).toBe(
      'password'
    )
  })

  it('identifies field-help tooltips by the field they explain', async () => {
    render(createEmptyProviderFormValue({ type: 'custom' }))
    const helpButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-slot="field-help"]')
    )

    expect(helpButtons).toHaveLength(4)
    expect(
      helpButtons.every((button) => button.getAttribute('aria-label')?.startsWith('Help for '))
    ).toBe(true)
    expect(container.textContent).not.toContain(
      'Base URL, key, and model for an Anthropic or OpenAI-compatible endpoint'
    )
    expect(container.textContent).not.toContain('Which chat API this gateway speaks')

    await act(async () => helpButtons[0]?.focus())
    expect(document.body.textContent).toContain(
      'Base URL, key, and model for a Messages or Chat Completions endpoint'
    )

    await act(async () => helpButtons[1]?.focus())
    expect(document.body.textContent).toContain('The gateway root')

    await act(async () => helpButtons[2]?.focus())
    expect(document.body.textContent).toContain('Choose the protocol documented by the gateway')

    await act(async () => helpButtons[3]?.focus())
    expect(document.body.textContent).toContain('Your key stays private.')
  })

  it('uses field help for provider, key, and supported-model descriptions for official vendors', async () => {
    render(createEmptyProviderFormValue({ type: 'official', vendorId: 'deepseek' }))
    const helpButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-slot="field-help"]')
    )

    expect(helpButtons).toHaveLength(3)
    expect(container.textContent).not.toContain('API key — models provided')
    expect(container.textContent).not.toContain('Bundled with the app.')

    await act(async () => helpButtons[2]?.focus())
    expect(document.body.textContent).toContain(
      'Bundled with the app. Refresh from the vendor to pull the latest.'
    )
  })

  it('describes encrypted and unavailable storage accurately', () => {
    // The selector returns keys, which under natural-language keys are themselves the English copy.
    // Resolving them through t() still matters: it proves the fail-closed promise reaches the user in
    // the resolved language instead of only existing as a constant.
    const resolve = (encryptionAvailable: boolean): { title: string; description: string } => {
      const keys = getApiKeySecurityCopyKeys(encryptionAvailable)
      return {
        title: i18next.t(keys.title),
        description: i18next.t(keys.description)
      }
    }

    expect(resolve(true)).toEqual({
      title: 'Your key stays private.',
      description:
        'It is stored only on this device and never uploaded to Open-Science. Your OS secure storage protects it, and it is sent only to the selected provider when you make a request.'
    })
    expect(resolve(false)).toEqual({
      title: 'Secure storage is unavailable.',
      description:
        'Open-Science will not save API keys until the operating-system credential vault is available. Unlock or authorize the system keychain, then retry.'
    })
  })

  it('renders inline required-field errors for a custom provider', () => {
    // Errors arrive as catalog keys; the assertions below are on the rendered English, so this covers
    // both the key→copy resolution and the fact that each field renders its own message.
    render(createEmptyProviderFormValue({ type: 'custom' }), {
      errors: {
        baseUrl: 'Base URL is required.',
        key: 'API key is required.',
        model: 'Model is required.'
      }
    })

    const baseUrl = container.querySelector<HTMLInputElement>('[aria-label="Base URL"]')
    const key = container.querySelector<HTMLInputElement>('[aria-label="API key"]')
    const model = container.querySelector<HTMLInputElement>('[aria-label="Model"]')

    for (const [field, errorId] of [
      [baseUrl, 'provider-base-url-error'],
      [key, 'provider-key-error'],
      [model, 'provider-model-error']
    ] as const) {
      expect(field?.getAttribute('aria-required')).toBe('true')
      expect(field?.getAttribute('aria-invalid')).toBe('true')
      expect(field?.getAttribute('aria-describedby')).toBe(errorId)
      expect(container.querySelector(`#${errorId}`)).not.toBeNull()
    }

    expect(container.querySelector('#provider-base-url-error')?.textContent).toBe(
      'Base URL is required.'
    )
    expect(container.querySelector('#provider-key-error')?.textContent).toBe('API key is required.')
    expect(container.querySelector('#provider-model-error')?.textContent).toBe('Model is required.')
  })

  it('does not require a replacement API key when an edit keeps the stored key', () => {
    render(createEmptyProviderFormValue({ type: 'official' }), { hasStoredKey: true })

    expect(
      container
        .querySelector<HTMLInputElement>('[aria-label="API key"]')
        ?.getAttribute('aria-required')
    ).toBeNull()
  })
})
