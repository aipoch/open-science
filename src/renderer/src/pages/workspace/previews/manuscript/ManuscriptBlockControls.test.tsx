// @vitest-environment jsdom
import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import ManuscriptBlockControls from './ManuscriptBlockControls'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: { level: number }) =>
      vars ? key.replace('{{level}}', String(vars.level)) : key
  })
}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'execCommand')
})

function setup(): {
  host: HTMLElement
  button: HTMLElement
  marker: HTMLElement
  items: Element[]
  change: ReturnType<typeof vi.fn>
  hover: (element: Element) => Promise<void>
} {
  const change = vi.fn()
  function Harness(): React.JSX.Element {
    const editor = useRef<HTMLDivElement>(null),
      viewport = useRef<HTMLDivElement>(null)
    return (
      <div>
        <div ref={viewport}>
          <div contentEditable suppressContentEditableWarning role="textbox" ref={editor}>
            <p>First</p>
            <table>
              <tbody>
                <tr>
                  <td>Cell</td>
                </tr>
              </tbody>
            </table>
            <pre data-markdown-source="">[source]</pre>
          </div>
        </div>
        <ManuscriptBlockControls editor={editor} viewport={viewport} onChange={change} />
      </div>
    )
  }
  render(<Harness />)
  const host = screen.getByRole('textbox')
  const button = screen.getByRole('button', { name: 'Block actions' })
  const marker = document.querySelector<HTMLElement>('.ms-block-history')!
  const items = Array.from(host.children)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.parentElement === host
      ? new DOMRect(30, 30 + Array.from(host.children).indexOf(this) * 50, 200, 40)
      : new DOMRect(0, 0, 300, 300)
  })
  document.execCommand = vi.fn((cmd, _ui, value) => {
    if (cmd === 'insertHTML') {
      expect(document.activeElement).toBe(marker)
      marker.textContent = value!
    }
    return true
  })
  async function hover(element: Element): Promise<void> {
    fireEvent.pointerMove(element)
    await waitFor(() => expect(button.hasAttribute('data-visible')).toBe(true))
  }
  return { host, button, marker, items, change, hover }
}

it('pins a nested table hit to its root, moves without cloning, and replays native history notifications', async () => {
  const { host, button, marker, items, change, hover } = setup()
  await hover(screen.getByRole('cell'))
  fireEvent.click(button)
  expect(screen.queryByRole('menuitem', { name: 'Paragraph' })).toBeNull()
  fireEvent.pointerMove(items[2])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move block up' }))
  expect(Array.from(host.children)).toEqual([items[1], items[0], items[2]])
  expect(host.firstChild).toBe(items[1])
  expect(change).toHaveBeenCalledOnce()
  await waitFor(() => expect(document.activeElement).toBe(host))
  const inputs: string[] = []
  host.addEventListener('input', (event) => inputs.push((event as InputEvent).inputType))
  marker.textContent = ''
  fireEvent.input(marker, { inputType: 'historyUndo' })
  expect(host.children[1]).toBe(items[1])
  marker.textContent = '1'
  fireEvent.input(marker, { inputType: 'historyRedo' })
  expect(host.children[0]).toBe(items[1])
  expect(inputs).toEqual(['historyUndo', 'historyRedo'])
})

it('opens from keyboard focus using the caret owner and limits styles to text blocks', async () => {
  const { host, button, items, change } = setup()
  host.focus()
  document.getSelection()?.collapse(items[0].firstChild, 2)
  button.focus()
  fireEvent.keyDown(button, { key: 'ArrowDown' })
  expect(
    screen.getByRole('menuitem', { name: 'Move block up' }).hasAttribute('data-disabled')
  ).toBe(true)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Heading 2' }))
  expect(document.execCommand).toHaveBeenCalledWith('formatBlock', false, 'h2')
  expect(document.getSelection()?.anchorNode).toBe(items[0])
  expect(change).not.toHaveBeenCalled()
  await waitFor(() => expect(document.activeElement).toBe(host))
  document.getSelection()?.collapse(items[2].firstChild, 2)
  button.focus()
  fireEvent.keyDown(button, { key: 'Enter' })
  expect(screen.queryByRole('menuitem', { name: 'Heading 2' })).toBeNull()
  expect(
    screen.getByRole('menuitem', { name: 'Move block down' }).hasAttribute('data-disabled')
  ).toBe(true)
})

it('abandons stale menu owners and stays out of slash and IME sessions', async () => {
  const { host, button, items, hover, change } = setup()
  await hover(items[0])
  fireEvent.click(button)
  const old = screen.getByRole('menuitem', { name: 'Move block down' })
  act(() => {
    items[0].replaceWith(items[0].cloneNode(true))
    fireEvent.click(old)
  })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(change).not.toHaveBeenCalled()
  fireEvent.compositionStart(host)
  fireEvent.pointerMove(items[2])
  fireEvent.click(button)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(button.tabIndex).toBe(-1)
  fireEvent.compositionEnd(host)
  expect(button.tabIndex).toBe(0)
  host.setAttribute('aria-activedescendant', 'slash-command')
  await waitFor(() => expect(button.tabIndex).toBe(-1))
  fireEvent.click(button)
  expect(screen.queryByRole('menu')).toBeNull()
})

it('uses the captured pointer and a fresh release point for a drag; cancellation leaves content untouched', async () => {
  const { button, host, items, hover, change } = setup()
  button.setPointerCapture = vi.fn()
  button.hasPointerCapture = () => true
  button.releasePointerCapture = vi.fn()
  function pointer(type: string, y: number, id = 1): void {
    const event = new MouseEvent(type, {
      clientX: 40,
      clientY: y,
      button: 0,
      bubbles: true,
      cancelable: true
    })
    Object.defineProperty(event, 'pointerId', { value: id })
    fireEvent(button, event)
  }
  await hover(items[2])
  pointer('pointerdown', 130)
  pointer('pointermove', 31)
  fireEvent.keyDown(document, { key: 'Escape' })
  pointer('pointerup', 31)
  expect(host.lastChild).toBe(items[2])
  expect(change).not.toHaveBeenCalled()
  pointer('pointerdown', 130)
  pointer('pointermove', 80)
  pointer('pointerup', 31, 7)
  expect(change).not.toHaveBeenCalled()
  pointer('pointerup', 31)
  fireEvent.click(button, { detail: 1 })
  expect(host.firstChild).toBe(items[2])
  expect(change).toHaveBeenCalledOnce()
  expect(screen.queryByRole('menu')).toBeNull()
})
