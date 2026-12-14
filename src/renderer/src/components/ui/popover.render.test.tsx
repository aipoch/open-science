// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from './dropdown-menu'
import { Popover, PopoverClose, PopoverPanel, PopoverTrigger } from './popover'
import { Select, SelectContent, SelectItem, SelectTrigger } from './select'

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = (): void => undefined

afterEach(cleanup)

it.each([true, false])('composes a quick edit with an optional footer (%s)', async (withFooter) => {
  render(
    <Popover defaultOpen>
      <PopoverTrigger>Edit year</PopoverTrigger>
      <PopoverPanel aria-label="Edit year" footer={withFooter && <PopoverClose>Done</PopoverClose>}>
        <input aria-label="Year" />
      </PopoverPanel>
    </Popover>
  )
  const panel = screen.getByRole('dialog', { name: 'Edit year' })
  expect(panel.contains(screen.getByRole('textbox', { name: 'Year' }))).toBe(true)
  expect(Boolean(panel.querySelector('[data-slot="popover-panel-footer"]'))).toBe(withFooter)
  if (withFooter) {
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }
})

it('keeps a numeric footer inside the footer region and uses the visible heading as its name', () => {
  render(
    <Popover defaultOpen>
      <PopoverTrigger>Results</PopoverTrigger>
      <PopoverPanel aria-labelledby="results-heading" footer={0}>
        <h2 id="results-heading">Search results</h2>
      </PopoverPanel>
    </Popover>
  )
  const panel = screen.getByRole('dialog', { name: 'Search results' })
  expect(panel.querySelector('[data-slot="popover-panel-footer"]')?.textContent).toBe('0')
})

it.each([true, false])('keeps the action bar independent of the arrow (%s)', (arrow) => {
  render(
    <Popover defaultOpen>
      <PopoverTrigger>Edit</PopoverTrigger>
      <PopoverPanel
        aria-label="Edit note"
        arrow={arrow}
        footerClassName="justify-between"
        footer={<button>Save</button>}
      >
        <textarea aria-label="Note" />
      </PopoverPanel>
    </Popover>
  )
  const panel = screen.getByRole('dialog', { name: 'Edit note' })
  const body = panel.querySelector('[data-slot="popover-panel-body"]')
  const footer = panel.querySelector('[data-slot="popover-panel-footer"]')
  expect(footer?.previousElementSibling).toBe(body)
  expect(footer?.contains(screen.getByRole('button', { name: 'Save' }))).toBe(true)
  expect(footer?.classList.contains('justify-between')).toBe(true)
  expect(panel.querySelector('svg') !== null).toBe(arrow)
  expect(panel.dataset.align).toBe(arrow ? 'end' : 'center')
})

it('mounts content in an explicit portal container', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const { unmount } = render(
    <Popover defaultOpen>
      <PopoverTrigger>Filters</PopoverTrigger>
      <PopoverPanel layout="custom" container={host} aria-label="Filters">
        <input aria-label="Year" />
      </PopoverPanel>
    </Popover>
  )
  expect(host.contains(screen.getByRole('dialog', { name: 'Filters' }))).toBe(true)
  unmount()
  host.remove()
})

const renderPopover = (menu = false): void => {
  render(
    <Popover>
      <PopoverTrigger>Filters</PopoverTrigger>
      <PopoverPanel layout="custom" aria-label="Filters">
        {menu ? (
          <DropdownMenu>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Update</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Select defaultValue="all">
            <SelectTrigger aria-label="Tags">Tags</SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        )}
        <input aria-label="Year" />
      </PopoverPanel>
    </Popover>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
}

const outsideGesture = async (): Promise<void> => {
  // A modal child sets pointer-events:none on the parent, so the second trigger
  // click actually targets HTML. Include click: Radix defers outside dismissal.
  await act(async () => {
    fireEvent.pointerDown(document.documentElement, { button: 0 })
    fireEvent.pointerUp(document.documentElement, { button: 0 })
    fireEvent.click(document.documentElement, { button: 0 })
  })
}

it('dismisses only the select on repeated trigger clicks, then allows normal outside dismissal', async () => {
  renderPopover()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    fireEvent.click(screen.getByRole('combobox', { name: 'Tags' }))
    await screen.findByRole('option', { name: 'All' })
    // Let Radix install its outside-pointer listener after mounting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    await outsideGesture()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('textbox', { name: 'Year' })).not.toBeNull()
  }
  await outsideGesture()
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Year' })).toBeNull())
})

it('protects a parent popover when a nested dropdown menu is dismissed', async () => {
  renderPopover(true)
  fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), { key: 'Enter' })
  await screen.findByRole('menuitem', { name: 'Update' })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  await outsideGesture()
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(screen.getByRole('textbox', { name: 'Year' })).not.toBeNull()
})

it('preserves selection and closes one layer at a time with Escape, restoring focus', async () => {
  renderPopover()
  fireEvent.click(screen.getByRole('combobox', { name: 'Tags' }))
  fireEvent.click(await screen.findByRole('option', { name: 'All' }))
  expect(screen.getByRole('textbox', { name: 'Year' })).not.toBeNull()
  fireEvent.click(screen.getByRole('combobox', { name: 'Tags' }))
  await screen.findByRole('listbox')
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Tags' }))
  )
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Year' })).toBeNull())
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Filters' }))
  )
})

it('uses a theme-matched surface for nested notices and secondary copy', () => {
  renderPopover()
  const content = screen.getByRole('dialog')
  expect(content.hasAttribute('data-popover-panel')).toBe(true)
  expect(content.className).toContain('text-popover-foreground')
  expect(content.className).toContain('border-0')
  expect(content.querySelector('input')?.parentElement).toBe(content)
  expect(content.className).not.toContain('bg-text-000')
  expect(content.className).not.toContain('text-bg-000')
})
