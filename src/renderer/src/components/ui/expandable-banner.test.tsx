// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ExpandableBanner } from './expandable-banner'

Element.prototype.scrollIntoView ??= () => undefined
afterEach(cleanup)

it.each(['info', 'warning', 'success', 'error'] as const)(
  'uses the same %s level on the anchor and portaled details and announces only the summary',
  (level) => {
    const { container } = render(
      <ExpandableBanner
        level={level}
        title="Resources"
        summary="3 references"
        detailsLabel="Locations"
        announce="polite"
        defaultOpen
      >
        <button>Line 6</button>
      </ExpandableBanner>
    )
    const trigger = screen.getByRole('button', { name: 'Resources 3 references Locations' })
    const panel = screen.getByRole('dialog', { name: 'Locations' })
    expect(trigger.closest('[data-alert-level]')?.getAttribute('data-alert-level')).toBe(level)
    expect(panel.getAttribute('data-alert-level')).toBe(level)
    expect(container.contains(panel)).toBe(false)
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id)
    expect(screen.getByRole('status').textContent).toContain('3 references')
    expect(screen.getByRole('status').textContent).not.toContain('Line 6')
    expect(panel.contains(screen.getByRole('button', { name: 'Line 6' }))).toBe(true)
  }
)

it('keeps actions and persistent feedback independent of the disclosure', async () => {
  const change = vi.fn()
  const run = vi.fn()
  render(
    <ExpandableBanner
      title="Not imported"
      detailsLabel="Import details"
      onOpenChange={change}
      action={<button onClick={run}>Import</button>}
      feedback={
        <div role="alert">
          <button>Dismiss</button>
        </div>
      }
    >
      <button>Inspect</button>
    </ExpandableBanner>
  )
  const trigger = screen.getByRole('button', { name: 'Not imported Import details' })
  const action = screen.getByRole('button', { name: 'Import' })
  expect(trigger.contains(action)).toBe(false)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(action)
  expect(run).toHaveBeenCalledOnce()
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  fireEvent.click(screen.getByText('Inspect'))
  fireEvent.focusIn(action)
  fireEvent.click(screen.getByText('Dismiss'))
  expect(change.mock.calls).toEqual([[true]])
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(change.mock.calls).toEqual([[true], [false]])
})

it('respects controlled visibility, unique ids and a caller-owned custom draft', () => {
  function Editor(): React.JSX.Element {
    const [draft, setDraft] = useState('')
    const [open, setOpen] = useState(false)
    return (
      <ExpandableBanner
        title="Note"
        detailsLabel="Edit"
        bodyLayout="custom"
        open={open}
        onOpenChange={setOpen}
      >
        <input value={draft} onChange={(e) => setDraft(e.target.value)} />
      </ExpandableBanner>
    )
  }
  render(
    <>
      <Editor />
      <Editor />
    </>
  )
  const [first, second] = screen.getAllByRole('button')
  fireEvent.click(first)
  const id = screen.getByRole('dialog').id
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep me' } })
  fireEvent.click(first)
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(second)
  expect(screen.getByRole('dialog').id).not.toBe(id)
  expect(screen.queryByDisplayValue('Keep me')).toBeNull()
  fireEvent.click(second)
  fireEvent.click(first)
  expect(screen.getByDisplayValue('Keep me')).toBeTruthy()
})
