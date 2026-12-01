// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { editorDomToMarkdown } from './markdown-codec'
import ManuscriptEditor from './ManuscriptEditor'

vi.mock('./markdown-codec', { spy: true })
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { level: number }) =>
      options ? key.replace('{{level}}', String(options.level)) : key
  })
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  Reflect.deleteProperty(document, 'execCommand')
  Reflect.deleteProperty(document, 'caretRangeFromPoint')
})

function setup(initialMarkdown = 'Original'): {
  props: {
    initialMarkdown: string
    documentName: string
    onDirtyChange: Mock<(dirty: boolean) => void>
  }
  view: ReturnType<typeof render>
  host: HTMLElement
} {
  const props = {
    initialMarkdown,
    documentName: 'Study.md',
    onDirtyChange: vi.fn()
  }
  const view = render(<ManuscriptEditor {...props} />)
  const host = screen.getByRole('textbox', { name: 'Study.md' })
  return { props, view, host }
}

function select(node: Node, start: number, end = start): Range {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
  fireEvent(document, new Event('selectionchange'))
  return range
}

function type(host: HTMLElement, text: string): void {
  host.firstElementChild!.textContent = text
  fireEvent.input(host, { inputType: 'insertText', data: text })
}

it('keeps native nodes and the caret across prop changes without serializing each keystroke', () => {
  const { host, props, view } = setup('# Source\n')
  const heading = host.firstElementChild!
  for (let i = 0; i < 50; i++) type(host, `Changed ${i}`)
  const caret = select(heading.firstChild!, 3)
  view.rerender(<ManuscriptEditor {...props} initialMarkdown="Replacement" />)
  expect(host.firstElementChild).toBe(heading)
  expect(document.getSelection()?.getRangeAt(0).startOffset).toBe(caret.startOffset)
  expect(editorDomToMarkdown).not.toHaveBeenCalled()
  expect(props.onDirtyChange.mock.calls).toEqual([[true]])
})

it('routes formatting to the retained native selection and recognizes a native history undo', async () => {
  const { host, props } = setup()
  // jsdom has native ranges but no layout; real positioning and scroll are covered in Electron.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 420, 300)
  )
  Range.prototype.getBoundingClientRect = () => new DOMRect(20, 70, 10, 18)
  expect(screen.queryByRole('toolbar')).toBeNull()
  host.focus()
  select(host.firstElementChild!.firstChild!, 0, 4)
  await screen.findByRole('toolbar', { name: 'Text formatting' })
  document.getSelection()!.removeAllRanges()
  const dispatch = vi.fn(() => {
    expect(document.getSelection()!.toString()).toBe('Orig')
    return true
  })
  document.execCommand = dispatch
  fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
  expect(dispatch).toHaveBeenCalledWith('bold', false, undefined)
  fireEvent.click(screen.getByRole('button', { name: 'Underline' }))
  expect(dispatch).toHaveBeenCalledWith('underline', false, undefined)
  fireEvent.keyDown(screen.getByRole('button', { name: 'Alignment and indentation' }), {
    key: 'ArrowDown'
  })
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Align center' }))
  expect(dispatch).toHaveBeenCalledWith('justifyCenter', false, undefined)
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Redo' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Bulleted list' })).toBeNull()
  type(host, 'Edited')
  host.firstElementChild!.textContent = 'Original'
  fireEvent.input(host, { inputType: 'historyUndo' })
  expect(props.onDirtyChange.mock.calls).toEqual([[true], [false]])
})

it('hides formatting that Markdown cannot save when Save changes is available', async () => {
  render(<ManuscriptEditor initialMarkdown="Original" documentName="Study.md" onSave={vi.fn()} />)
  const host = screen.getByRole('textbox', { name: 'Study.md' })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 420, 300)
  )
  Range.prototype.getBoundingClientRect = () => new DOMRect(20, 70, 10, 18)
  host.focus()
  select(host.firstElementChild!.firstChild!, 0, 4)
  const toolbar = await screen.findByRole('toolbar', { name: 'Text formatting' })
  expect(within(toolbar).queryByRole('button', { name: 'Underline' })).toBeNull()
  expect(within(toolbar).queryByRole('button', { name: 'Text and background color' })).toBeNull()
  expect(within(toolbar).queryByRole('button', { name: 'Alignment and indentation' })).toBeNull()
  expect(within(toolbar).getByRole('button', { name: 'Bold' })).toBeTruthy()
})

it('does not indent a paragraph in a save-capable Markdown manuscript', async () => {
  render(<ManuscriptEditor initialMarkdown="Original" documentName="Study.md" onSave={vi.fn()} />)
  const host = screen.getByRole('textbox', { name: 'Study.md' })
  host.focus()
  select(host.firstElementChild!.firstChild!, 0)
  fireEvent.keyDown(host, { key: 'Tab' })
  expect(host.querySelector('[data-manuscript-indent]')).toBeNull()
})

it('quotes just the current unsaved selection', async () => {
  const { host, props, view } = setup()
  const send = vi.fn()
  view.rerender(<ManuscriptEditor {...props} onAskAI={send} />)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 420, 300)
  )
  Range.prototype.getBoundingClientRect = () => new DOMRect(20, 70, 10, 18)
  type(host, 'Before unsaved after')
  host.focus()
  select(host.firstElementChild!.firstChild!, 7, 14)
  const button = await screen.findByRole('button', { name: 'Send to chat' })
  expect(send).not.toHaveBeenCalled()
  button.focus()
  fireEvent.click(button)
  expect(send.mock.calls).toEqual([['unsaved']])
})

it('offers slash commands only on a blank paragraph; keeps Escape literal and accepts a keyboard choice', () => {
  const { host } = setup()
  const paragraph = host.firstElementChild!
  function slash(text: string): void {
    paragraph.textContent = text
    select(paragraph.firstChild!, text.length)
    fireEvent.input(host, { inputType: 'insertText', data: '/' })
  }
  slash('Original/')
  expect(screen.queryByRole('listbox')).toBeNull()
  slash('/')
  expect(screen.getByRole('listbox', { name: 'Block commands' })).toBeTruthy()
  fireEvent.keyDown(host, { key: 'Escape' })
  expect(paragraph.textContent).toBe('/')
  expect(screen.queryByRole('listbox')).toBeNull()
  slash('/')
  fireEvent.keyDown(host, { key: 'ArrowDown' })
  expect(screen.getByRole('option', { name: 'Heading 1', selected: true })).toBeTruthy()
  document.execCommand = vi.fn(() => true)
  fireEvent.keyDown(host, { key: 'Enter' })
  expect(host.querySelector('h1')).not.toBeNull()
  expect(host.textContent).not.toContain('/')
  expect(screen.queryByRole('listbox')).toBeNull()
})

it('keeps uncommitted IME input literal', () => {
  const { host } = setup('')
  fireEvent.compositionStart(host)
  host.firstElementChild!.textContent = '/'
  select(host.firstElementChild!.firstChild!, 1)
  fireEvent.input(host, { inputType: 'insertText', data: '/', isComposing: true })
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(host.textContent).toBe('/')
  fireEvent.compositionEnd(host)
})

it('cancels rich paste and drop defaults and inserts only literal text at an owned drop point', () => {
  const { host } = setup()
  document.execCommand = vi.fn(() => true)
  const text = '<b>literal</b>'
  const transfer = { getData: (format: string) => (format === 'text/plain' ? text : '<img src=x>') }
  const paste = createEvent.paste(host, { clipboardData: transfer })
  fireEvent(host, paste)
  expect(paste.defaultPrevented).toBe(true)
  expect(document.execCommand).toHaveBeenCalledWith('insertText', false, text)
  fireEvent.paste(host, { clipboardData: { getData: () => '' } })
  document.caretRangeFromPoint = () => select(document.body, 0)
  fireEvent.drop(host, { dataTransfer: transfer })
  expect(document.execCommand).toHaveBeenCalledTimes(1)
  document.caretRangeFromPoint = () => select(host.firstElementChild!.firstChild!, 1)
  const drop = createEvent.drop(host, { dataTransfer: transfer })
  fireEvent(host, drop)
  expect(drop.defaultPrevented).toBe(true)
  expect(document.execCommand).toHaveBeenCalledTimes(2)
  expect(document.execCommand).toHaveBeenLastCalledWith('insertText', false, text)
})
