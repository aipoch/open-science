// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent } from '@testing-library/react'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmPopover } from './BrowserPanel'

describe('BrowserPanel confirmation popovers', () => {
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

  const renderPopover = async (
    title: 'Clear cookies' | 'Clear selected',
    onConfirm = vi.fn(),
    disabled = false
  ): Promise<void> => {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <div data-testid="outside" />
          <ConfirmPopover
            title={title}
            description="Affected pages will stop."
            cancelLabel="Cancel"
            confirmLabel={title}
            disabled={disabled}
            details={
              <div data-testid="affected-pages">
                <div>First page</div>
                <div>Second page</div>
              </div>
            }
            onConfirm={onConfirm}
          >
            <Button aria-label={title}>Delete</Button>
          </ConfirmPopover>
        </TooltipProvider>
      )
    })
  }

  it.each(['Clear cookies', 'Clear selected'] as const)(
    'opens %s with every affected page and confirms',
    async (title) => {
      const onConfirm = vi.fn()
      await renderPopover(title, onConfirm)
      await act(async () => container.querySelector('button')?.click())

      const popover = document.querySelector('[role="dialog"]') as HTMLElement
      expect(popover).not.toBeNull()
      expect(popover.textContent).toContain('First page')
      expect(popover.textContent).toContain('Second page')

      await act(async () =>
        Array.from(popover.querySelectorAll<HTMLButtonElement>('button'))
          .find((button) => button.textContent === title)
          ?.click()
      )
      expect(onConfirm).toHaveBeenCalledOnce()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    }
  )

  it('closes on cancel, Escape and outside interaction without confirming', async () => {
    const onConfirm = vi.fn()
    await renderPopover('Clear cookies', onConfirm)
    const trigger = container.querySelector('button')!

    await act(async () => trigger.click())
    const popover = document.querySelector('[role="dialog"]') as HTMLElement
    await act(async () => popover.querySelector('button')?.click())
    expect(onConfirm).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => trigger.click())
    await act(async () => fireEvent.keyDown(document, { key: 'Escape' }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => trigger.click())
    await act(async () => {
      fireEvent.pointerDown(document.documentElement, { button: 0 })
      fireEvent.pointerUp(document.documentElement, { button: 0 })
      fireEvent.click(document.documentElement, { button: 0 })
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('keeps a busy destructive trigger disabled', async () => {
    await renderPopover('Clear selected', vi.fn(), true)
    const trigger = container.querySelector('button')!
    await act(async () => trigger.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})
