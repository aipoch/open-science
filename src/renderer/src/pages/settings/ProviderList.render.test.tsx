// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentFrameworkId,
  ModelProtocol,
  ClaudeSubscriptionProviderId,
  ProviderView
} from '../../../../shared/settings'
import { defaultVendorModel } from '../../../../shared/provider-model-policy'
import { ProviderList } from './ProviderList'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const provider = (overrides: Partial<ProviderView> = {}): ProviderView => ({
  id: 'p1',
  type: 'custom',
  name: 'Gateway',
  baseUrl: 'https://g/v1',
  model: 'claude-sonnet-4-5',
  models: ['claude-sonnet-4-5'],
  supportsImageInput: false,
  maskedKey: 'sk-a…wxyz',
  hasKey: true,
  needsKey: false,
  lastValidatedAt: 1,
  ...overrides
})

const noop = vi.fn()

const renderList = (
  providers: ProviderView[],
  activeId?: string,
  busyId?: string,
  callbacks: {
    onCancel?: () => void
    onLogin?: () => void
    onLogout?: () => void
    onRefreshModels?: (provider: ProviderView) => void
    onReimport?: (provider: ProviderView) => void
    isCodexLoginPending?: boolean
    isClaudeSharedLoginPending?: boolean
    onLoginSharedClaude?: () => void
    onCancelSharedClaudeLogin?: () => void
    onLogoutSharedClaude?: () => void
    isClaudeIsolatedLoginPending?: boolean
    onLoginIsolatedClaude?: () => void
    onCancelIsolatedClaudeLogin?: () => void
    onLoginIsolatedClaudePaste?: () => void
    onLogoutIsolatedClaude?: () => void
    isXaiLoginPending?: boolean
    onLoginXai?: () => void
    onCancelXaiLogin?: () => void
    onLogoutXai?: () => void
    claudeSubscriptionProviderId?: ClaudeSubscriptionProviderId
    activeModel?: string
    agentFrameworkId?: AgentFrameworkId
    frameworkEndpoints?: readonly ModelProtocol[]
    frameworkName?: string
  } = {}
): void => {
  act(() => {
    root.render(
      <ProviderList
        providers={providers}
        activeProviderId={activeId}
        activeModel={callbacks.activeModel}
        agentFrameworkId={callbacks.agentFrameworkId}
        frameworkEndpoints={callbacks.frameworkEndpoints}
        frameworkName={callbacks.frameworkName}
        busyProviderId={busyId}
        onEdit={noop}
        onDelete={noop}
        onTest={noop}
        onRefreshModels={callbacks.onRefreshModels}
        isCodexLoginPending={callbacks.isCodexLoginPending}
        onCancelCodexLogin={callbacks.onCancel}
        onLoginIsolatedCodex={callbacks.onLogin}
        onLogoutIsolatedCodex={callbacks.onLogout}
        onReimportCodexAuthentication={callbacks.onReimport}
        isClaudeSharedLoginPending={callbacks.isClaudeSharedLoginPending}
        onLoginSharedClaude={callbacks.onLoginSharedClaude}
        onCancelSharedClaudeLogin={callbacks.onCancelSharedClaudeLogin}
        onLogoutSharedClaude={callbacks.onLogoutSharedClaude}
        isClaudeIsolatedLoginPending={callbacks.isClaudeIsolatedLoginPending}
        onLoginIsolatedClaude={callbacks.onLoginIsolatedClaude}
        onCancelIsolatedClaudeLogin={callbacks.onCancelIsolatedClaudeLogin}
        onLoginIsolatedClaudePaste={callbacks.onLoginIsolatedClaudePaste}
        onLogoutIsolatedClaude={callbacks.onLogoutIsolatedClaude}
        isXaiLoginPending={callbacks.isXaiLoginPending}
        onLoginXai={callbacks.onLoginXai}
        onCancelXaiLogin={callbacks.onCancelXaiLogin}
        onLogoutXai={callbacks.onLogoutXai}
        claudeSubscriptionProviderId={callbacks.claudeSubscriptionProviderId}
      />
    )
  })
}

// Finds an icon action button by its accessible name.
const buttonByLabel = (label: string): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll('button')).find(
    (button) => button.getAttribute('aria-label') === label
  )

describe('ProviderList', () => {
  it('shows the masked key and model but never a plaintext key', () => {
    renderList([provider()])

    expect(container.querySelector('[data-slot="settings-list-row"]')).not.toBeNull()
    expect(container.textContent).toContain('sk-a…wxyz')
    expect(container.textContent).toContain('claude-sonnet-4-5')
    // A masked hint is displayed, but there is no way to render a real secret here.
    expect(container.textContent).not.toContain('sk-abcdefwxyz')
  })

  it('does not show any provider-level active/select control (selection is by model)', () => {
    renderList([provider()], 'p1')

    // No per-provider "Select"/"Selected" control, and no "active provider" wording.
    const labels = Array.from(container.querySelectorAll('button')).map((button) =>
      button.textContent?.trim()
    )
    expect(labels).not.toContain('Select')
    expect(container.textContent).not.toContain('Selected')
    expect(container.textContent).not.toContain('Active')
  })

  it('renders edit/delete/test as icon-only buttons with accessible labels', () => {
    renderList([provider()])

    const test = buttonByLabel('Test connection')
    const edit = buttonByLabel('Edit')
    const del = buttonByLabel('Delete')

    expect(test).toBeDefined()
    expect(edit).toBeDefined()
    expect(del).toBeDefined()
    // Icon-only: the button shows an SVG, not a visible text name.
    expect(edit?.querySelector('svg')).not.toBeNull()
    expect(del?.querySelector('svg')).not.toBeNull()
    expect(edit?.textContent?.trim()).toBe('')
    expect(del?.textContent?.trim()).toBe('')
  })

  it('allows deleting the selected or only provider so its sessions can become unavailable', () => {
    renderList([provider({ id: 'p1' })], 'p1')

    expect((buttonByLabel('Delete') as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables a model probe for an empty local catalog and keeps refresh and edit available', () => {
    renderList(
      [provider({ localPresetId: 'magpie', model: undefined, models: [], localModels: [] })],
      undefined,
      undefined,
      { onRefreshModels: vi.fn() }
    )

    expect(buttonByLabel('Test connection')?.disabled).toBe(true)
    expect(buttonByLabel('Refresh model list')?.disabled).toBe(false)
    expect(buttonByLabel('Edit')?.disabled).toBe(false)
  })

  it('exposes an icon action name as a hover tooltip on focus', async () => {
    renderList([provider()])

    const edit = buttonByLabel('Edit')

    await act(async () => {
      edit?.focus()
    })

    // Radix opens the tooltip on focus and portals its content to the document body.
    expect(document.body.textContent).toContain('Edit')
  })

  it('flags a provider whose key needs re-entry', () => {
    renderList([provider({ needsKey: true })])

    expect(container.textContent).toContain('Key needs re-entry')
  })

  it('tags a provider the active framework cannot drive while keeping the card visible', () => {
    renderList(
      [provider({ apiEndpoints: ['chat-completions'], model: 'qwen3:14b', models: ['qwen3:14b'] })],
      undefined,
      undefined,
      {
        agentFrameworkId: 'claude-code',
        frameworkEndpoints: ['messages'],
        frameworkName: 'Claude Code'
      }
    )

    expect(container.textContent).toContain('Not usable with Claude Code')

    // A pairing the framework can drive carries no tag.
    renderList(
      [provider({ apiEndpoints: ['chat-completions'], model: 'qwen3:14b', models: ['qwen3:14b'] })],
      undefined,
      undefined,
      {
        agentFrameworkId: 'opencode',
        frameworkEndpoints: ['chat-completions', 'messages'],
        frameworkName: 'OpenCode'
      }
    )
    expect(container.textContent).not.toContain('Not usable with')
  })

  it('flags a provider whose last test failed with the reason', () => {
    renderList([
      provider({ lastValidatedAt: 1, lastValidationFailure: { at: 2, category: 'auth' } })
    ])

    expect(container.textContent).toContain('authentication rejected')
  })

  it('flags a provider whose last test failed with a server error', () => {
    renderList([
      provider({
        lastValidatedAt: 1,
        lastValidationFailure: {
          at: 2,
          category: 'server-error',
          status: 503,
          message: 'Service temporarily unavailable'
        }
      })
    ])

    expect(container.textContent).toContain('Service temporarily unavailable')
    expect(container.textContent).toContain('HTTP 503')
  })

  it('does not flag a provider whose latest validation succeeded', () => {
    // A stale failure older than the last success is not a warning.
    renderList([
      provider({ lastValidatedAt: 5, lastValidationFailure: { at: 2, category: 'auth' } })
    ])

    expect(container.textContent).not.toContain('Test failed')
  })

  it('marks a provider whose test passed with a verified check', () => {
    renderList([provider({ lastValidatedAt: 5 })])

    expect(container.querySelector('[aria-label="Connection verified"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Test failed')
  })

  it('does not mark the active provider verified for a different model target', () => {
    renderList(
      [
        provider({
          model: 'model-b',
          models: ['model-a', 'model-b'],
          lastValidatedTarget: { model: 'model-a', endpoint: 'messages' }
        })
      ],
      'p1',
      undefined,
      { activeModel: 'model-b' }
    )

    expect(container.querySelector('[aria-label="Connection verified"]')).toBeNull()
  })

  it('does not mark the active provider verified for a different protocol target', () => {
    renderList(
      [
        provider({
          apiEndpoints: ['messages', 'chat-completions'],
          lastValidatedTarget: { model: 'claude-sonnet-4-5', endpoint: 'messages' }
        })
      ],
      'p1',
      undefined,
      {
        activeModel: 'claude-sonnet-4-5',
        agentFrameworkId: 'opencode',
        frameworkEndpoints: ['chat-completions']
      }
    )

    expect(container.querySelector('[aria-label="Connection verified"]')).toBeNull()
  })

  it('matches an official provider validation against its default effective model', () => {
    const model = defaultVendorModel('anthropic')
    renderList(
      [
        provider({
          type: 'official',
          vendorId: 'anthropic',
          model: undefined,
          lastValidatedTarget: { model, endpoint: 'messages' }
        })
      ],
      'p1'
    )

    expect(container.querySelector('[aria-label="Connection verified"]')).not.toBeNull()
  })

  it('shows a testing state (and no check/warning) while a provider is being validated', () => {
    renderList([provider({ id: 'p1', lastValidatedAt: 5 })], undefined, 'p1')

    expect(container.textContent).toContain('Testing…')
    expect(container.querySelector('[aria-label="Connection verified"]')).toBeNull()
  })

  it('describes legacy shared Codex data as imported authentication', () => {
    renderList([
      provider({
        id: 'builtin-codex-shared',
        type: 'codex-shared',
        name: 'Existing Codex profile',
        models: [],
        model: undefined,
        maskedKey: undefined,
        hasKey: false
      })
    ])

    expect(container.textContent).toContain('Authentication imported into Open-Science')
    expect(buttonByLabel('Check Codex login')).toBeDefined()
    expect(buttonByLabel('Edit')).toBeDefined()
    expect(buttonByLabel('Delete')).toBeDefined()
    expect(buttonByLabel('Sign out')).toBeUndefined()
  })

  it('renders a normalized imported Codex provider with imported copy and actions', () => {
    const onReimport = vi.fn()
    const imported = provider({
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      codexAuthMode: 'imported',
      name: 'Codex subscription',
      models: [],
      model: undefined,
      maskedKey: undefined,
      hasKey: false
    })
    renderList([imported], undefined, undefined, { onReimport })

    expect(container.textContent).toContain('Authentication imported into Open-Science')
    expect(buttonByLabel('Check Codex login')).toBeDefined()
    act(() => buttonByLabel('Re-import Codex login')?.click())
    expect(onReimport).toHaveBeenCalledWith(imported)
    expect(buttonByLabel('Sign in')).toBeUndefined()
    expect(buttonByLabel('Sign out')).toBeUndefined()

    const onCancel = vi.fn()
    renderList([imported], undefined, undefined, { onCancel, isCodexLoginPending: true })
    act(() => buttonByLabel('Cancel sign-in')?.click())
    expect(onCancel).toHaveBeenCalledOnce()
    expect(buttonByLabel('Check Codex login')).toBeUndefined()
  })

  it('renders shared and isolated Codex modes as one subscription card', () => {
    renderList([
      provider({
        id: 'builtin-codex-shared',
        type: 'codex-shared',
        name: 'Existing Codex profile'
      }),
      provider({
        id: 'builtin-codex-isolated',
        type: 'codex-isolated',
        name: 'Open-Science Codex login'
      })
    ])

    expect(container.querySelectorAll('[data-slot="settings-list-row"]')).toHaveLength(1)
    expect(container.textContent).toContain('Codex subscription')
  })

  it('offers sign in for an unverified isolated provider, cancel while pending, sign out after', () => {
    const onCancel = vi.fn()
    const onLogin = vi.fn()
    const onLogout = vi.fn()
    const isolated = provider({
      id: 'builtin-codex-isolated',
      type: 'codex-isolated',
      name: 'Open-Science Codex login',
      models: [],
      model: undefined,
      maskedKey: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })

    // Not signed in yet: the explicit sign-in action is offered alongside the read-only check.
    renderList([isolated], undefined, undefined, { onLogin })
    act(() => buttonByLabel('Sign in')?.click())
    expect(onLogin).toHaveBeenCalledOnce()
    expect(buttonByLabel('Check Codex login')).toBeDefined()

    // While the browser login is open: cancel replaces the check and no second sign-in is offered.
    renderList([isolated], undefined, undefined, { onCancel, isCodexLoginPending: true })
    act(() => buttonByLabel('Cancel sign-in')?.click())
    expect(onCancel).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in')).toBeUndefined()
    expect(buttonByLabel('Check Codex login')).toBeUndefined()

    // Signed in (verified): sign-in goes away, sign out is offered.
    renderList([{ ...isolated, lastValidatedAt: 1 }], undefined, undefined, { onLogout })
    act(() => buttonByLabel('Sign out')?.click())
    expect(onLogout).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in')).toBeUndefined()
    expect(buttonByLabel('Edit')).toBeDefined()
    expect(buttonByLabel('Delete')).toBeDefined()
  })

  it('offers browser + setup-token sign-in for claude-isolated, cancel while pending, sign out after', () => {
    const onLoginIsolatedClaude = vi.fn()
    const onLoginIsolatedClaudePaste = vi.fn()
    const onCancelIsolatedClaudeLogin = vi.fn()
    const onLogoutIsolatedClaude = vi.fn()
    const isolated = provider({
      id: 'builtin-claude-isolated',
      type: 'claude-isolated',
      name: 'Claude subscription',
      models: [],
      model: undefined,
      maskedKey: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })

    // Not signed in: the browser sign-in is primary and a setup-token fallback sits beside it.
    renderList([isolated], undefined, undefined, {
      onLoginIsolatedClaude,
      onLoginIsolatedClaudePaste
    })
    act(() => buttonByLabel('Sign in with browser')?.click())
    expect(onLoginIsolatedClaude).toHaveBeenCalledOnce()
    act(() => buttonByLabel('Use setup token')?.click())
    expect(onLoginIsolatedClaudePaste).toHaveBeenCalledOnce()

    // While the browser sign-in is open: cancel is offered and the sign-in actions + test go away.
    renderList([isolated], undefined, undefined, {
      isClaudeIsolatedLoginPending: true,
      onCancelIsolatedClaudeLogin
    })
    act(() => buttonByLabel('Cancel sign-in')?.click())
    expect(onCancelIsolatedClaudeLogin).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in with browser')).toBeUndefined()
    expect(buttonByLabel('Use setup token')).toBeUndefined()
    expect(buttonByLabel('Test connection')).toBeUndefined()
    // The pending row guides the user to the setup-token fallback in case the browser never opened.
    expect(container.textContent).toContain("Didn't open? Cancel and use a setup token")

    // Signed in (verified): sign-in actions go away, sign out is offered.
    renderList([{ ...isolated, lastValidatedAt: 1 }], undefined, undefined, {
      onLogoutIsolatedClaude
    })
    act(() => buttonByLabel('Sign out')?.click())
    expect(onLogoutIsolatedClaude).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in with browser')).toBeUndefined()
  })

  it('swaps the claude-shared sign-in for a cancel action while the browser login is pending', () => {
    const onLoginSharedClaude = vi.fn()
    const onCancelSharedClaudeLogin = vi.fn()
    const onLogoutSharedClaude = vi.fn()
    const shared = provider({
      id: 'builtin-claude-shared',
      type: 'claude-shared',
      name: 'Claude subscription',
      models: [],
      model: undefined,
      maskedKey: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })

    // Not signed in: the browser sign-in is offered.
    renderList([shared], undefined, undefined, { onLoginSharedClaude })
    act(() => buttonByLabel('Sign in with browser')?.click())
    expect(onLoginSharedClaude).toHaveBeenCalledOnce()

    // While the browser sign-in is open: sign-in + test go away, cancel takes over (like OpenAI).
    renderList([shared], undefined, undefined, {
      isClaudeSharedLoginPending: true,
      onCancelSharedClaudeLogin
    })
    expect(buttonByLabel('Sign in with browser')).toBeUndefined()
    expect(buttonByLabel('Test connection')).toBeUndefined()
    act(() => buttonByLabel('Cancel sign-in')?.click())
    expect(onCancelSharedClaudeLogin).toHaveBeenCalledOnce()

    // Signed in (verified): sign-in actions go away, app-local disconnect is offered.
    renderList([{ ...shared, lastValidatedAt: 1 }], undefined, undefined, { onLogoutSharedClaude })
    act(() => buttonByLabel('Disconnect from Open-Science')?.click())
    expect(onLogoutSharedClaude).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in with browser')).toBeUndefined()
  })

  it('shows the xAI account and device sign-in lifecycle actions', () => {
    const onLoginXai = vi.fn()
    const onCancelXaiLogin = vi.fn()
    const onLogoutXai = vi.fn()
    const xai = provider({
      id: 'builtin-xai-subscription',
      type: 'xai-subscription',
      name: 'xAI (Grok) OAuth',
      model: 'grok-4.6',
      models: ['grok-4.6', 'grok-4.5'],
      accountEmail: undefined,
      maskedKey: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })

    renderList([xai], undefined, undefined, { onLoginXai })
    expect(container.textContent).toContain('Not signed in')
    expect(container.textContent).toContain('2 models')
    act(() => buttonByLabel('Sign in')?.click())
    expect(onLoginXai).toHaveBeenCalledOnce()

    renderList([xai], undefined, undefined, { isXaiLoginPending: true, onCancelXaiLogin })
    act(() => buttonByLabel('Cancel sign-in')?.click())
    expect(onCancelXaiLogin).toHaveBeenCalledOnce()
    expect(buttonByLabel('Sign in')).toBeUndefined()

    renderList(
      [{ ...xai, accountEmail: 'researcher@example.com', hasKey: true }],
      undefined,
      undefined,
      { onLogoutXai }
    )
    expect(container.textContent).toContain('researcher@example.com')
    act(() => buttonByLabel('Sign out')?.click())
    expect(onLogoutXai).toHaveBeenCalledOnce()
  })

  it('keeps the preferred Claude mode visible while a custom provider is active', () => {
    const shared = provider({
      id: 'builtin-claude-shared',
      type: 'claude-shared',
      name: 'Claude subscription',
      models: [],
      model: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })
    const isolated = provider({
      id: 'builtin-claude-isolated',
      type: 'claude-isolated',
      name: 'Claude subscription',
      models: [],
      model: undefined,
      hasKey: false,
      lastValidatedAt: undefined
    })

    renderList([shared, isolated, provider()], 'p1', undefined, {
      claudeSubscriptionProviderId: 'builtin-claude-isolated'
    })

    expect(buttonByLabel('Use setup token')).toBeDefined()
  })

  it('renders an empty state with no providers', () => {
    renderList([])

    expect(container.textContent).toContain('No providers yet')
  })

  it('badges the chat endpoint a provider speaks, defaulting to Anthropic when unset', () => {
    renderList([provider({ apiEndpoints: undefined })])

    const badge = container.querySelector('[aria-label="Speaks the /v1/messages endpoint"]')
    expect(badge).not.toBeNull()
    // Shows the raw route path (not a vendor name) plus a route icon, so it can't be read as a provider.
    expect(badge?.textContent).toContain('/v1/messages')
    expect(badge?.querySelector('svg')).not.toBeNull()
  })

  it('badges an OpenAI-compatible provider distinctly', () => {
    renderList([provider({ apiEndpoints: ['chat-completions'] })])

    const badge = container.querySelector('[aria-label="Speaks the /v1/chat/completions endpoint"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toContain('/v1/chat/completions')
  })

  it('badges a Responses provider distinctly', () => {
    renderList([provider({ apiEndpoints: ['responses'] })])

    const badge = container.querySelector('[aria-label="Speaks the /v1/responses endpoint"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toContain('/v1/responses')
  })

  it('badges a dual-endpoint provider with both routes', () => {
    renderList([provider({ apiEndpoints: ['messages', 'chat-completions'] })])

    expect(container.textContent).toContain('/v1/messages / /v1/chat/completions')
  })
})
