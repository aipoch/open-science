// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { i18next } from '@/i18n'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { ProvidersPanel } from './ProvidersPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const switchTo = (language: string): void => {
  act(() => {
    void i18next.changeLanguage(language)
  })
}

beforeEach(() => {
  switchTo('en')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useSettingsStore.setState({
    ...createInitialSettingsState(),
    agentFrameworkId: 'claude-code',
    providers: [
      {
        id: 'builtin-claude-isolated',
        type: 'claude-isolated',
        name: 'Claude subscription',
        models: [],
        model: undefined,
        maskedKey: undefined,
        hasKey: false,
        lastValidatedAt: undefined,
        needsKey: false,
        supportsImageInput: false
      }
    ]
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('data-open-science-web-events')
  document.documentElement.removeAttribute('data-open-science-web-caller-location')
  vi.unstubAllGlobals()
  switchTo('en')
  vi.restoreAllMocks()
})

const render = (): void => {
  act(() => {
    root.render(
      <ProvidersPanel
        onCreateProvider={vi.fn()}
        onEditProvider={vi.fn()}
        onBusyProviderChange={vi.fn()}
      />
    )
  })
}

it.each(['desktop', 'local', 'remote'])(
  'shows configured CodeBuddy accounts only on local surfaces (%s)',
  async (surface) => {
    if (surface !== 'desktop') {
      document.documentElement.setAttribute('data-open-science-web-events', 'true')
      document.documentElement.setAttribute('data-open-science-web-caller-location', surface)
      vi.stubGlobal('api', { settings: { codeBuddyAccount: vi.fn() } })
    }
    const [base] = useSettingsStore.getState().providers
    useSettingsStore.setState({
      agentFrameworkId: 'codebuddy',
      providers: [
        {
          ...base,
          id: 'builtin-codebuddy-china',
          name: 'CodeBuddy (China)',
          type: 'codebuddy-subscription',
          model: 'hy4',
          models: ['hy4']
        }
      ],
      codeBuddyAccount: vi.fn().mockResolvedValue({ ok: true })
    })
    await act(async () => render())
    if (surface === 'remote') {
      expect(container.textContent).not.toContain('CodeBuddy (China)')
      expect(useSettingsStore.getState().codeBuddyAccount).not.toHaveBeenCalled()
      return
    }
    expect(container.querySelector('[role="combobox"][aria-label="Main model"]')).not.toBeNull()
    const cards = container.querySelectorAll('[data-slot="settings-list-row"]')
    expect(
      Array.from(cards).filter((row) => row.textContent?.includes('CodeBuddy (China)'))
    ).toHaveLength(1)
    expect(container.textContent).not.toContain('CodeBuddy (International)')
    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Add provider'
      )
    ).toHaveLength(1)
  }
)

describe('ProvidersPanel: unexpected command failures', () => {
  it('shows a deletion failure instead of leaving an unhandled rejection', async () => {
    const deleteProvider = vi.fn().mockRejectedValue(new Error('settings write failed'))
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      providers: [
        {
          id: 'provider-1',
          type: 'custom',
          name: 'Gateway one',
          models: ['model-1'],
          model: 'model-1',
          hasKey: true,
          needsKey: false,
          supportsImageInput: false
        },
        {
          id: 'provider-2',
          type: 'custom',
          name: 'Gateway two',
          models: ['model-2'],
          model: 'model-2',
          hasKey: true,
          needsKey: false,
          supportsImageInput: false
        }
      ],
      activeProviderId: 'provider-1',
      deleteProvider: deleteProvider as never
    })
    render()

    const deleteButtons = document.body.querySelectorAll<HTMLButtonElement>('[aria-label="Delete"]')
    await act(async () => deleteButtons[1]?.click())
    const dialog = document.body.querySelector('[role="alertdialog"]')
    const confirmDelete = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Delete'
    )
    await act(async () => confirmDelete?.click())

    expect(deleteProvider).toHaveBeenCalledWith('provider-2', 'preserve')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not delete the provider.'
    )
  })

  it('localizes a connection-test failure and keeps transport details out of the alert', async () => {
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      validateProvider: vi
        .fn()
        .mockRejectedValue(
          new Error('provider transport failed at /private/provider.sock')
        ) as never
    })
    render()

    const testConnection = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Test connection"]'
    )
    await act(async () => testConnection?.click())
    switchTo('zh-Hans')

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toBe('无法测试模型服务商连接。')
    expect(alert?.textContent).not.toContain('/private/provider.sock')
    const details = container.querySelector('details')
    expect(details?.open).toBe(false)
    expect(details?.textContent).toContain('/private/provider.sock')
  })

  it('localizes a browser-captured oversized Claude token error', async () => {
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      loginIsolatedClaudeBrowser: vi.fn().mockResolvedValue({
        ok: false,
        category: 'unknown',
        message: 'Claude sign-in token must not exceed 16384 bytes.'
      }) as never
    })
    render()

    const signIn = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Sign in with browser"]'
    )
    switchTo('zh-Hans')
    await act(async () => signIn?.click())

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Claude 令牌不得超过 16384 字节。'
    )
  })
})

describe('ProvidersPanel: provider removal impact', () => {
  it('previews every scenario model that will become unavailable before deleting its provider', async () => {
    const deleteProvider = vi.fn().mockResolvedValue(undefined)
    const removedProvider = {
      id: 'removed-provider',
      type: 'custom' as const,
      name: 'Removed gateway',
      models: ['removed-model'],
      model: 'removed-model',
      hasKey: true,
      needsKey: false,
      supportsImageInput: true
    }
    const activeProvider = {
      ...removedProvider,
      id: 'active-provider',
      name: 'Active gateway',
      models: ['active-model'],
      model: 'active-model'
    }
    const fixed = {
      mode: 'fixed' as const,
      providerId: removedProvider.id,
      model: removedProvider.model,
      reasoningEffort: 'high' as const
    }
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      providers: [removedProvider, activeProvider],
      activeProviderId: activeProvider.id,
      activeModel: activeProvider.model,
      subagentModel: fixed,
      reviewerModel: fixed,
      sessionDetailsModel: fixed,
      promptOptimizationModel: fixed,
      visionModel: fixed,
      deleteProvider: deleteProvider as never
    })
    render()

    const deleteButtons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[aria-label="Delete"]')
    )
    await act(async () => deleteButtons[0]?.click())

    const dialog = document.body.querySelector('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('Subagent')
    expect(dialog?.textContent).toContain('Reviewer')
    expect(dialog?.textContent).toContain('Session details')
    expect(dialog?.textContent).toContain('Vision')
    expect(dialog?.textContent).toContain('Prompt optimization')
    expect(deleteProvider).not.toHaveBeenCalled()
    expect(dialog?.textContent).toContain('Cancel')
    expect(dialog?.textContent).toContain('Keep unavailable')
    const reassignFirst = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Reassign first'
    )

    await act(async () => {
      reassignFirst?.click()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })

    const subagentRow = document.body.querySelector<HTMLButtonElement>(
      '[data-scenario-model="subagent"]'
    )
    expect(subagentRow?.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(subagentRow)

    await act(async () => deleteButtons[0]?.click())
    const reopenedForPreserve = document.body.querySelector('[role="alertdialog"]')
    const keepUnavailable = Array.from(reopenedForPreserve?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Keep unavailable'
    )

    await act(async () => keepUnavailable?.click())

    expect(deleteProvider).toHaveBeenCalledWith(removedProvider.id, 'preserve')

    await act(async () => deleteButtons[0]?.click())
    const reopenedDialog = document.body.querySelector('[role="alertdialog"]')
    const useMainModel = Array.from(reopenedDialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Use main model'
    )

    await act(async () => useMainModel?.click())

    expect(deleteProvider).toHaveBeenNthCalledWith(2, removedProvider.id, 'inherit')
  })
})

describe('ProvidersPanel: claude-isolated browser + paste race', () => {
  it('suppresses the cancel error when the user explicitly cancels the browser sign-in', async () => {
    // Browser login that never resolves on its own (simulates waiting for browser callback).
    let resolveLogin!: (r: { ok: boolean; category: string; applied?: boolean }) => void
    const browserLoginPromise = new Promise<{ ok: boolean; category: string; applied?: boolean }>(
      (res) => {
        resolveLogin = res
      }
    )

    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      loginIsolatedClaudeBrowser: vi.fn(() => browserLoginPromise) as never,
      cancelIsolatedClaudeLogin: vi.fn() as never
    })

    render()

    // Click "Sign in with browser" to start the browser flow.
    const signInBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === 'Sign in with browser'
    )
    await act(async () => {
      signInBtn?.click()
    })

    // While pending, click the cancel button.
    const cancelBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === 'Cancel sign-in'
    )
    await act(async () => {
      cancelBtn?.click()
    })

    // Resolve the login as cancelled — should NOT show a "Sign-in cancelled" error.
    await act(async () => {
      resolveLogin({ ok: false, category: 'unknown', applied: false })
    })

    // No error text should be visible in the panel.
    expect(container.textContent).not.toContain('Sign-in cancelled')
    expect(container.textContent).not.toContain('Could not sign in')
  })

  it('auto-closes the paste modal when the browser callback succeeds', async () => {
    let resolveLogin!: (r: { ok: boolean; category: string; applied?: boolean }) => void
    const browserLoginPromise = new Promise<{ ok: boolean; category: string; applied?: boolean }>(
      (res) => {
        resolveLogin = res
      }
    )

    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      loginIsolatedClaudeBrowser: vi.fn(() => browserLoginPromise) as never,
      cancelIsolatedClaudeLogin: vi.fn() as never,
      refreshPreflight: vi.fn(async () => {}) as never
    })

    render()

    // Start browser login — modal opens alongside.
    const signInBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === 'Sign in with browser'
    )
    await act(async () => {
      signInBtn?.click()
    })

    // The paste modal should be visible while the browser flow is pending.
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull()

    // Resolve the browser login as successful.
    await act(async () => {
      resolveLogin({ ok: true, category: 'ok', applied: true })
    })

    // Modal should be closed after success.
    await act(async () => {})
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('cancels the browser flow before submitting a pasted token', async () => {
    let resolveLogin!: (result: {
      ok: boolean
      category: string
      applied?: boolean
      cancelled?: boolean
    }) => void
    const browserLoginPromise = new Promise<{
      ok: boolean
      category: string
      applied?: boolean
      cancelled?: boolean
    }>((resolve) => {
      resolveLogin = resolve
    })
    const cancelIsolatedClaudeLogin = vi.fn().mockImplementation(async () => {
      resolveLogin({ ok: false, category: 'unknown', applied: false, cancelled: true })
    })
    const loginIsolatedClaude = vi
      .fn()
      .mockResolvedValue({ ok: true, category: 'ok', applied: true })

    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      loginIsolatedClaudeBrowser: vi.fn(() => browserLoginPromise) as never,
      cancelIsolatedClaudeLogin: cancelIsolatedClaudeLogin as never,
      loginIsolatedClaude: loginIsolatedClaude as never
    })

    render()
    const signInBtn = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Sign in with browser'
    )
    await act(async () => signInBtn?.click())

    const modal = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    const tokenInput = modal?.querySelector<HTMLInputElement>('[aria-label="Claude setup token"]')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set
      setter?.call(tokenInput, 'sk-ant-pasted')
      tokenInput?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const modalSignIn = Array.from(modal?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Sign in'
    )
    await act(async () => modalSignIn?.click())

    expect(cancelIsolatedClaudeLogin).toHaveBeenCalledOnce()
    expect(loginIsolatedClaude).toHaveBeenCalledWith('sk-ant-pasted')
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('cancels an isolated browser login when the panel unmounts', async () => {
    const cancelIsolatedClaudeLogin = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      loginIsolatedClaudeBrowser: vi.fn(() => new Promise(() => undefined)) as never,
      cancelIsolatedClaudeLogin: cancelIsolatedClaudeLogin as never
    })

    render()
    const signInBtn = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Sign in with browser'
    )
    await act(async () => signInBtn?.click())
    expect(cancelIsolatedClaudeLogin).not.toHaveBeenCalled()

    await act(async () => root.render(<div />))

    expect(cancelIsolatedClaudeLogin).toHaveBeenCalledOnce()
  })
})

describe('ProvidersPanel: claude-shared actions', () => {
  it('surfaces a shared browser login failure inline', async () => {
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      providers: [
        {
          id: 'builtin-claude-shared',
          type: 'claude-shared',
          name: 'Claude subscription',
          models: [],
          model: undefined,
          maskedKey: undefined,
          hasKey: false,
          lastValidatedAt: undefined,
          needsKey: false,
          supportsImageInput: false
        }
      ],
      loginSharedClaude: vi.fn().mockResolvedValue({
        ok: false,
        category: 'unknown'
      }) as never
    })

    render()
    const signIn = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Sign in with browser"]'
    )
    await act(async () => signIn?.click())

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not sign in to Claude. Try again.'
    )
  })

  it('does not surface an error when shared browser login is explicitly cancelled', async () => {
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      providers: [
        {
          id: 'builtin-claude-shared',
          type: 'claude-shared',
          name: 'Claude subscription',
          models: [],
          model: undefined,
          maskedKey: undefined,
          hasKey: false,
          lastValidatedAt: undefined,
          needsKey: false,
          supportsImageInput: false
        }
      ],
      loginSharedClaude: vi.fn().mockResolvedValue({
        ok: false,
        category: 'unknown',
        message: 'Sign-in cancelled.',
        cancelled: true
      }) as never
    })

    render()
    const signIn = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Sign in with browser"]'
    )
    await act(async () => signIn?.click())

    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('uses app-local wording when disconnect fails without a message', async () => {
    useSettingsStore.setState({
      ...useSettingsStore.getState(),
      providers: [
        {
          id: 'builtin-claude-shared',
          type: 'claude-shared',
          name: 'Claude subscription',
          models: [],
          model: undefined,
          maskedKey: undefined,
          hasKey: false,
          lastValidatedAt: 1,
          needsKey: false,
          supportsImageInput: false
        }
      ],
      logoutSharedClaude: vi.fn().mockResolvedValue({ ok: false, category: 'unknown' }) as never
    })

    render()
    const disconnect = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Disconnect from Open-Science"]'
    )
    await act(async () => disconnect?.click())

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not disconnect Claude from Open-Science.'
    )
  })
})

it('routes recovery to the existing account mode and retains it after cancellation', async () => {
  const login = vi.fn().mockResolvedValue({ ok: false, category: 'auth', cancelled: true })
  useSettingsStore.setState({ loginIsolatedClaudeBrowser: login })
  act(() =>
    root.render(
      <ProvidersPanel
        recoveryProviderId="builtin-claude-isolated"
        onCreateProvider={vi.fn()}
        onEditProvider={vi.fn()}
        onBusyProviderChange={vi.fn()}
      />
    )
  )
  const reconnect = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Sign in again'
  )
  expect(reconnect).toBeDefined()
  expect(login).not.toHaveBeenCalled()
  await act(async () => reconnect?.click())
  expect(login).toHaveBeenCalledOnce()
  expect(container.textContent).toContain('Sign in again to restore access to this account.')
})

it('routes API key recovery to the existing editor without starting login', async () => {
  const edit = vi.fn()
  const provider = {
    ...useSettingsStore.getState().providers[0],
    type: 'custom' as const,
    id: 'api-key'
  }
  useSettingsStore.setState({ providers: [provider] })
  act(() =>
    root.render(
      <ProvidersPanel
        recoveryProviderId="api-key"
        onCreateProvider={vi.fn()}
        onEditProvider={edit}
        onBusyProviderChange={vi.fn()}
      />
    )
  )
  const update = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Update credential'
  )
  await act(async () => update?.click())
  expect(edit).toHaveBeenCalledWith(provider)
})

it.each(['claude-isolated', 'xai-subscription', 'custom'] as const)(
  'clears %s recovery after fresh validation while retaining unrelated model failures',
  (type) => {
    const provider = {
      ...useSettingsStore.getState().providers[0],
      type,
      lastValidatedAt: 10,
      lastValidationFailure: {
        at: 20,
        category: 'model-not-found' as const,
        target: { model: 'unavailable-model' }
      }
    }
    useSettingsStore.setState({ providers: [provider] })
    act(() =>
      root.render(
        <ProvidersPanel
          recoveryProviderId={provider.id}
          recoveryModel="available-model"
          onCreateProvider={vi.fn()}
          onEditProvider={vi.fn()}
          onBusyProviderChange={vi.fn()}
        />
      )
    )
    const recoveryCopy =
      type === 'custom'
        ? 'Update the saved credential, then test the connection.'
        : 'Sign in again to restore access to this account.'
    expect(container.textContent).toContain(recoveryCopy)

    const validated = {
      ...provider,
      hasKey: true,
      lastValidatedAt: 30,
      lastValidatedTarget: { model: 'available-model' }
    }
    act(() => useSettingsStore.setState({ providers: [validated] }))
    expect(container.textContent).not.toContain(recoveryCopy)
    expect(useSettingsStore.getState().providers[0].lastValidationFailure).toEqual(
      provider.lastValidationFailure
    )

    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...validated, lastValidationFailure: { ...provider.lastValidationFailure, at: 40 } }
        ]
      })
    )
    expect(container.textContent).not.toContain(recoveryCopy)

    act(() =>
      useSettingsStore.setState({
        providers: [{ ...validated, lastValidationFailure: { at: 30, category: 'auth' } }]
      })
    )
    expect(container.textContent).toContain(recoveryCopy)

    act(() => useSettingsStore.setState({ providers: [{ ...validated, needsKey: true }] }))
    expect(container.textContent).toContain(recoveryCopy)
  }
)

it.each(['pinned-model', undefined])(
  'keeps recovery until the requested model %s is validated',
  (recoveryModel) => {
    const provider = {
      ...useSettingsStore.getState().providers[0],
      type: 'custom' as const,
      model: 'default-model',
      hasKey: true,
      lastValidatedAt: 10
    }
    useSettingsStore.setState({ providers: [provider] })
    const renderRecovery = (model?: string): void =>
      act(() =>
        root.render(
          <ProvidersPanel
            recoveryProviderId={provider.id}
            recoveryModel={model}
            onCreateProvider={vi.fn()}
            onEditProvider={vi.fn()}
            onBusyProviderChange={vi.fn()}
          />
        )
      )
    renderRecovery(recoveryModel)
    const copy = 'Update the saved credential, then test the connection.'
    expect(container.textContent).toContain(copy)
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...provider, lastValidatedAt: 20, lastValidatedTarget: { model: 'other-model' } }
        ]
      })
    )
    expect(container.textContent).toContain(copy)
    act(() =>
      useSettingsStore.setState({
        providers: [
          {
            ...provider,
            lastValidatedAt: 30,
            lastValidatedTarget: { model: recoveryModel ?? provider.model }
          }
        ]
      })
    )
    expect(container.textContent).not.toContain(copy)
    renderRecovery('other-model')
    expect(container.textContent).toContain(copy)
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...provider, lastValidatedAt: 40, lastValidatedTarget: { model: 'other-model' } }
        ]
      })
    )
    expect(container.textContent).not.toContain(copy)
  }
)
