// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'
import { Alert, type AlertProps, type BannerAlertProps } from '@/components/ui/alert'

Element.prototype.scrollIntoView ??= () => undefined
afterEach(cleanup)

it.each(['info', 'warning', 'success', 'error'] as const)(
  'applies %s to the summary and details',
  (level) => {
    const { container } = render(
      <Alert variant="banner" level={level} title="Resources" detailsLabel="Locations" defaultOpen>
        Notes
      </Alert>
    )
    expect(
      container.querySelector('[data-alert-variant="banner"]')?.getAttribute('data-alert-level')
    ).toBe(level)
    expect(screen.getByRole('dialog').getAttribute('data-alert-level')).toBe(level)
  }
)

it('requests changes but waits for the parent to control visibility', () => {
  const change = vi.fn()
  const banner = (open: boolean): React.JSX.Element => (
    <Alert variant="banner" title="Note" detailsLabel="Edit" open={open} onOpenChange={change}>
      <input />
    </Alert>
  )
  const { rerender } = render(banner(false))
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Note Edit' }))
  expect(change.mock.calls).toEqual([[true]])
  expect(screen.queryByRole('dialog')).toBeNull()
  rerender(banner(true))
  expect(screen.getByRole('textbox')).toBeTruthy()
  rerender(banner(false))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(change).toHaveBeenCalledOnce()
})

it('announces only the summary and keeps actions independent of the portaled details', async () => {
  const change = vi.fn()
  const run = vi.fn()
  const locate = vi.fn()
  const dismiss = vi.fn()
  const { container } = render(
    <Alert
      variant="banner"
      title="Resources"
      summary="3 references"
      detailsLabel="Locations"
      announce="polite"
      onOpenChange={change}
      action={<button onClick={run}>Import</button>}
      feedback={<button onClick={dismiss}>Dismiss</button>}
    >
      <button onClick={locate}>Line 6</button>
    </Alert>
  )
  const trigger = screen.getByRole('button', { name: 'Resources 3 references Locations' })
  const action = screen.getByRole('button', { name: 'Import' })
  expect(screen.getByRole('status').textContent).toBe('Resources 3 references')
  expect(trigger.contains(action)).toBe(false)
  fireEvent.click(trigger)
  const panel = await screen.findByRole('dialog', { name: 'Locations' })
  expect(container.contains(panel)).toBe(false)
  expect(trigger.getAttribute('aria-controls')).toBe(panel.id)
  fireEvent.click(screen.getByRole('button', { name: 'Line 6' }))
  expect(locate).toHaveBeenCalledOnce()
  // The action is outside the portal. Radix observes pointerdown and focus before click.
  fireEvent.pointerDown(action, { button: 0 })
  action.focus()
  fireEvent.pointerUp(action, { button: 0 })
  fireEvent.click(action)
  expect(run).toHaveBeenCalledOnce()
  expect(change.mock.calls).toEqual([[true]])
  fireEvent.keyDown(action, { key: 'Escape' })
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(change.mock.calls).toEqual([[true], [false]])
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(dismiss).toHaveBeenCalledOnce()
})

it('preserves variant-specific props when wrapping Alert', () => {
  expectTypeOf<ComponentProps<typeof Alert>>().toEqualTypeOf<AlertProps>()
  expectTypeOf<Extract<AlertProps, { variant: 'banner' }>>().toEqualTypeOf<BannerAlertProps>()
  const banner = { variant: 'banner', title: 'Resources', children: 'Details' } as const
  // @ts-expect-error The portaled panel needs an accessible name.
  void (<Alert {...banner} />)
  // @ts-expect-error A controlled banner needs a change handler.
  void (<Alert {...banner} detailsLabel="Locations" open />)
  // @ts-expect-error A controlled banner cannot also set an initial open state.
  void (<Alert {...banner} detailsLabel="Locations" open onOpenChange={vi.fn()} defaultOpen />)
  // @ts-expect-error The banner has an independent action slot.
  void (<Alert {...banner} detailsLabel="Locations" actions={{}} />)
  // @ts-expect-error Cards do not have a disclosure.
  void (<Alert variant="card" defaultOpen />)
})
