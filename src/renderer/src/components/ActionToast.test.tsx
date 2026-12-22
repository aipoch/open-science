// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ActionToast } from './ActionToast'

describe('ActionToast', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  it('runs its action and pauses automatic dismissal while focused', async () => {
    const onAction = vi.fn()
    const onDismiss = vi.fn()
    await act(async () =>
      root.render(
        <ActionToast
          title="Connector needs sign-in"
          detail="OAuth MCP"
          actionLabel="Open Connectors"
          dismissLabel="Dismiss"
          onAction={onAction}
          onDismiss={onDismiss}
          autoDismissMs={6000}
        />
      )
    )

    const action = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Open Connectors'
    )
    const toast = container.firstElementChild
    act(() => {
      action?.focus()
      toast?.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      toast?.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })
      )
    })
    action?.click()
    expect(onAction).toHaveBeenCalledOnce()

    await act(async () => vi.advanceTimersByTime(6000))
    expect(onDismiss).not.toHaveBeenCalled()

    act(() => action?.blur())
    await act(async () => vi.advanceTimersByTime(6000))
    expect(onDismiss).toHaveBeenCalledWith('timeout')
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('emits a single user dismissal if its timer expires before the owner unmounts', async () => {
    const onDismiss = vi.fn()
    await act(async () =>
      root.render(
        <ActionToast
          title="Saved"
          dismissLabel="Close"
          onDismiss={onDismiss}
          autoDismissMs={1000}
        />
      )
    )
    act(() => container.querySelector('button')!.click())
    await act(async () => vi.advanceTimersByTime(1000))
    expect(onDismiss.mock.calls).toEqual([['user']])
  })

  it('keeps its dismissal deadline when a parent passes a new callback', async () => {
    const onDismiss = vi.fn()
    const renderToast = (): void => {
      root.render(
        <ActionToast
          title="Connector needs sign-in"
          actionLabel="Open Connectors"
          dismissLabel="Dismiss"
          onAction={vi.fn()}
          onDismiss={() => onDismiss()}
          autoDismissMs={6000}
        />
      )
    }
    await act(async () => renderToast())

    await act(async () => vi.advanceTimersByTime(3000))
    await act(async () => renderToast())
    await act(async () => vi.advanceTimersByTime(3000))

    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('keeps compact controls and the original timeout when metadata arrives', async () => {
    const onDismiss = vi.fn()
    const renderToast = (meta?: string): void =>
      root.render(
        <ActionToast
          title="Running"
          compactMeta={meta}
          autoDismissMs={6000}
          actionLabel="View"
          onAction={vi.fn()}
          dismissLabel="Close"
          onDismiss={onDismiss}
        />
      )
    await act(async () => renderToast())
    const action = container.querySelector('button')
    await act(async () => vi.advanceTimersByTime(3000))
    await act(async () => renderToast('25%'))
    expect(container.querySelector('[data-action-toast-compact]')?.textContent).toContain('25%')
    expect(container.querySelector('button')).toBe(action)
    await act(async () => vi.advanceTimersByTime(3000))
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('renders a dismiss-only status without an action button', async () => {
    await act(async () =>
      root.render(
        <ActionToast
          title="This session is unavailable"
          dismissLabel="Dismiss"
          onDismiss={vi.fn()}
        />
      )
    )

    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'This session is unavailable'
    )
    expect(container.querySelectorAll('button')).toHaveLength(1)
  })
  it('resumes only remaining time after overlapping pointer and keyboard pauses', async () => {
    const onDismiss = vi.fn()
    await act(async () =>
      root.render(
        <ActionToast
          title="Saved"
          dismissLabel="Close"
          onDismiss={onDismiss}
          autoDismissMs={6000}
        />
      )
    )
    const toast = container.querySelector('[role="status"]')!
    const close = container.querySelector('button')!
    await act(async () => vi.advanceTimersByTime(2000))
    act(() => toast.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    await act(async () => vi.advanceTimersByTime(10000))
    act(() => {
      close.focus()
      toast.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })
      )
    })
    await act(async () => vi.advanceTimersByTime(10000))
    expect(onDismiss).not.toHaveBeenCalled()
    act(() => close.blur())
    await act(async () => vi.advanceTimersByTime(3999))
    expect(onDismiss).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTime(1))
    expect(onDismiss).toHaveBeenCalledOnce()
  })
})
