// @vitest-environment jsdom
import type { ClipboardEvent, KeyboardEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addManuscriptTableColumn,
  handleLiveMarkdownInput,
  handleLiveMarkdownKeyDown,
  handleLiveMarkdownPaste,
  handleManuscriptBlockquoteEnter,
  handleManuscriptLinkEnter,
  insertManuscriptTable,
  manuscriptTableCellAtSelection,
  removeManuscriptTableColumn
} from './live-markdown'

function editor(html: string): HTMLElement {
  const host = document.createElement('div')
  host.setAttribute('contenteditable', 'true')
  host.innerHTML = html
  document.body.append(host)
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  let text: Text | undefined
  while (walker.nextNode()) text = walker.currentNode as Text
  document.getSelection()!.collapse(text ?? host, text?.length ?? 0)
  return host
}

const input = (data: string, options: InputEventInit = {}): InputEvent =>
  new InputEvent('input', { inputType: 'insertText', data, ...options })
const enter = (overrides = {}): KeyboardEvent<HTMLElement> =>
  ({
    key: 'Enter',
    preventDefault: vi.fn(),
    nativeEvent: {},
    ...overrides
  }) as unknown as KeyboardEvent<HTMLElement>
const paste = (text: string): ClipboardEvent<HTMLElement> =>
  ({
    clipboardData: { getData: vi.fn((type) => (type === 'text/plain' ? text : '<img src="bad">')) },
    preventDefault: vi.fn()
  }) as unknown as ClipboardEvent<HTMLElement>

// JSDOM has no editing engine. Exercise the selected range and insertion payload; failure
// cases verify the editor never substitutes a destructive, non-undoable range mutation.
const insert = vi.fn((command: string, _ui: boolean, html: string) => {
  expect(command).toBe('insertHTML')
  const selection = document.getSelection()!
  const range = selection.getRangeAt(0)
  const fragment = range.createContextualFragment(html)
  const last = fragment.lastChild!
  range.deleteContents()
  range.insertNode(fragment)
  if (last instanceof HTMLTableElement)
    selection.collapse(last.rows[1].cells[1] ?? last.rows[1].cells[0], 0)
  else {
    range.setStartAfter(last)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return true
})
beforeEach(() => {
  document.execCommand = insert
  insert.mockClear()
})
afterEach(() => {
  document.body.replaceChildren()
  Reflect.deleteProperty(document, 'execCommand')
})

describe('live Markdown editing', () => {
  it.each([
    ['#', 'h1'],
    ['######', 'h6'],
    ['>', 'blockquote p'],
    ['+', 'ul li'],
    ['15.', 'ol[start="15"] li'],
    ['~~~js', 'pre[data-language="js"]']
  ])('converts %s plus a space in one native command', (marker, selector) => {
    const host = editor(`<p>keep</p><div>${marker}&nbsp;</div>`)
    const keep = host.firstChild
    expect(handleLiveMarkdownInput(host, input(' '))).toBe(true)
    expect(host.querySelector(selector)).not.toBeNull()
    expect(host.firstChild).toBe(keep)
    expect(insert).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['---', 'hr + p'],
    ['```python', 'pre[data-language="python"]']
  ])('converts a bare %s line on Enter', (marker, selector) => {
    const host = editor(marker)
    const event = enter()
    expect(handleLiveMarkdownKeyDown(host, event)).toBe(true)
    expect(host.querySelector(selector)).not.toBeNull()
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })

  it.each([
    ['**<x>**', 'strong', '<x>'],
    ['__bold__', 'strong', 'bold'],
    ['*italic*', 'em', 'italic'],
    ['_italic_', 'em', 'italic'],
    ['~~strike~~', 'del', 'strike'],
    ['`literal *`', 'code', 'literal *'],
    ['[site](https://example.test/a?b=c)', 'span[data-markdown-link]', 'site']
  ])('replaces only the %s match before the caret', (syntax, selector, label) => {
    const host = editor('<p>unrelated</p><p>placeholder</p>')
    const text = host.lastChild!.firstChild as Text
    text.data = `before ${syntax} after`
    document.getSelection()!.collapse(text, 7 + syntax.length)
    expect(handleLiveMarkdownInput(host, input(syntax.at(-1)!))).toBe(true)
    expect(host.querySelector(selector)?.textContent).toBe(label)
    expect(host.querySelector('x,a,[href],[src]')).toBeNull()
    expect(host.textContent?.replace('​', '')).toBe(`unrelatedbefore ${label} after`)
    expect(insert).toHaveBeenCalledTimes(1)
  })

  it.each([
    '\\*literal*',
    'identifier_with_underscores_',
    '**not yet*',
    '![alt](https://example.test)',
    '[bad](javascript:bad)',
    '* leading*',
    'left ***'
  ])('leaves ambiguous or unsafe input unchanged: %s', (text) => {
    const host = editor(text)
    expect(handleLiveMarkdownInput(host, input(text.at(-1)!))).toBe(false)
    expect(insert).not.toHaveBeenCalled()
  })

  it('guards rewriting on composition, undo, code contexts, later text and foreign or expanded selections', () => {
    const host = editor('<p>### </p>')
    expect(handleLiveMarkdownInput(host, input(' ', { isComposing: true }))).toBe(false)
    expect(handleLiveMarkdownInput(host, input(' ', { inputType: 'historyUndo' }))).toBe(false)
    const code = editor('<pre>## </pre>')
    expect(handleLiveMarkdownInput(code, input(' '))).toBe(false)
    const literal = editor('<p>**ok**</p>')
    expect(handleLiveMarkdownInput(host, input('*'))).toBe(false)
    document.getSelection()!.selectAllChildren(literal)
    expect(handleLiveMarkdownInput(literal, input('*'))).toBe(false)
    const mid = editor('<p>## text</p>')
    document.getSelection()!.collapse(mid.firstChild!.firstChild, 3)
    expect(handleLiveMarkdownInput(mid, input(' '))).toBe(false)
    const styled = editor('<p><em>keep</em># </p>')
    expect(handleLiveMarkdownInput(styled, input(' '))).toBe(false)
    const rule = editor('---')
    for (const overrides of [
      { shiftKey: true },
      { nativeEvent: { isComposing: true } },
      { nativeEvent: { keyCode: 229 } }
    ])
      expect(handleLiveMarkdownKeyDown(rule, enter(overrides))).toBe(false)
    expect(insert).not.toHaveBeenCalled()
  })

  it('restores the caret and leaves native Enter alone if the browser refuses the command', () => {
    const host = editor('<p>---</p>')
    insert.mockReturnValueOnce(false)
    const event = enter()
    expect(handleLiveMarkdownKeyDown(host, event)).toBe(false)
    expect(event.preventDefault).not.toHaveBeenCalled()
    const selection = document.getSelection()!
    expect(selection.isCollapsed).toBe(true)
    expect(selection.anchorNode).toBe(host.firstChild!.firstChild)
    expect(selection.anchorOffset).toBe(3)
    expect(host.innerHTML).toBe('<p>---</p>')
  })

  it('leaves a blockquote from its empty last line and creates a root paragraph', () => {
    const host = editor('<blockquote><p>Quoted</p><p><br></p></blockquote>')
    const empty = host.querySelector('blockquote p:last-child')!
    const range = document.createRange()
    range.selectNodeContents(empty)
    range.collapse(true)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const event = enter()
    expect(handleLiveMarkdownKeyDown(host, event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(host.querySelector('blockquote')?.textContent).toBe('Quoted')
    expect(host.querySelector('blockquote')?.children).toHaveLength(1)
    const after = host.querySelector('blockquote + p')
    expect(after?.querySelector('br')).not.toBeNull()
    expect(selection.anchorNode).toBe(after)
    expect(selection.anchorOffset).toBe(0)
  })

  it('removes a whole empty quote when its only line is left', () => {
    const host = editor('<blockquote><p><br></p></blockquote>')
    const range = document.createRange()
    range.selectNodeContents(host.querySelector('blockquote p')!)
    range.collapse(true)
    expect(handleManuscriptBlockquoteEnter(host, range)).toBe(true)
    expect(host.querySelector('blockquote')).toBeNull()
    expect(host.querySelector('p br')).not.toBeNull()
  })

  it('starts a root paragraph after a trailing link instead of extending the link', () => {
    const host = editor(
      '<p>Read <span data-markdown-link="https://example.test">this link</span></p>'
    )
    const link = host.querySelector('[data-markdown-link]')!
    const range = document.createRange()
    range.selectNodeContents(link)
    range.collapse(false)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const event = enter()
    expect(handleLiveMarkdownKeyDown(host, event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(host.querySelector('p')?.textContent).toBe('Read this link')
    const after = host.querySelector('p + p')
    expect(after?.querySelector('br')).not.toBeNull()
    expect(after?.querySelector('[data-markdown-link]')).toBeNull()
    expect(selection.anchorNode).toBe(after)
    expect(selection.anchorOffset).toBe(0)
  })

  it('does not start a paragraph when the caret is inside a link', () => {
    const host = editor(
      '<p>Read <span data-markdown-link="https://example.test">this link</span></p>'
    )
    const link = host.querySelector('[data-markdown-link]')!
    const range = document.createRange()
    range.selectNodeContents(link)
    range.setStart(link.firstChild!, 2)
    range.collapse(true)
    expect(handleManuscriptLinkEnter(host, range)).toBe(false)
  })

  it('does not leave a quote from a line with content', () => {
    const host = editor('<blockquote><p>Quoted</p></blockquote>')
    const range = document.createRange()
    range.selectNodeContents(host.querySelector('blockquote p')!)
    range.collapse(false)
    expect(handleManuscriptBlockquoteEnter(host, range)).toBe(false)
    expect(host.querySelector('blockquote')?.textContent).toBe('Quoted')
  })

  it('turns adjacent header and divider lines into aligned, text-only editable cells', () => {
    const host = editor('<p>keep</p>| &lt;img&gt; | Method | C |<div>| :--- | :---: | ---: |</div>')
    expect(handleLiveMarkdownKeyDown(host, enter())).toBe(true)
    expect(
      Array.from(host.querySelectorAll('th[scope="col"]'), (th) => [
        th.getAttribute('align'),
        th.textContent
      ])
    ).toEqual([
      ['left', '<img>'],
      ['center', 'Method'],
      ['right', 'C']
    ])
    expect(host.querySelectorAll('tbody td')).toHaveLength(3)
    expect(host.querySelector('img')).toBeNull()
    expect(document.getSelection()!.anchorNode).toBe(host.querySelector('td'))
    expect(host.firstChild?.textContent).toBe('keep')
  })

  it.each([
    '<p>|A|B|</p><p>|---|</p>',
    '<p>A</p><p>|---|</p>',
    '<p><b>|A|</b></p><p>|---|</p>',
    '<p>|A|</p><p>|--x|</p>'
  ])('leaves mismatched or non-plain table lines untouched', (html) => {
    expect(handleLiveMarkdownKeyDown(editor(html), enter())).toBe(false)
    expect(insert).not.toHaveBeenCalled()
  })

  it('accepts the neutral caret wrapper Chromium copies to new lines after a completed mark', () => {
    const host = editor(
      '<div><span data-markdown-caret>| A | B |</span></div><div><span data-markdown-caret>| :--- | ---: |</span></div>'
    )
    expect(handleLiveMarkdownKeyDown(host, enter())).toBe(true)
    expect(host.querySelector('th')?.textContent).toBe('A')
  })

  it('replaces the slash range with one editable 2x2 table and selects its first header', () => {
    const host = editor('<p>/</p>')
    const range = document.createRange()
    range.selectNodeContents(host.firstChild!)
    expect(insertManuscriptTable(host, range)).toBe(true)
    expect(host.querySelectorAll('th,td')).toHaveLength(4)
    expect(document.getSelection()!.anchorNode).toBe(host.querySelector('th'))
    expect(host.textContent).not.toContain('/')
    expect(insert).toHaveBeenCalledOnce()
  })

  it('adds and removes one aligned table column at the selected cell', () => {
    const host = editor(
      '<p>before</p><table><thead><tr><th align="right">A</th><th align="left">B</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>'
    )
    const table = host.querySelector('table')!
    const first = table.tHead!.rows[0].cells[0]
    const range = document.createRange()
    range.selectNodeContents(first)
    range.collapse(true)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    expect(manuscriptTableCellAtSelection(host)).toBe(first)
    expect(addManuscriptTableColumn(host, first)).toBe(true)
    expect(Array.from(table.rows, (row) => row.cells.length)).toEqual([3, 3])
    expect(
      Array.from(table.rows, (row) => Array.from(row.cells, (cell) => cell.textContent))
    ).toEqual([
      ['A', '', 'B'],
      ['a', '', 'b']
    ])
    expect(table.tHead!.rows[0].cells[1].getAttribute('align')).toBe('right')
    expect(document.getSelection()!.anchorNode).toBe(table.tHead!.rows[0].cells[1])
    const added = table.tHead!.rows[0].cells[1]
    expect(removeManuscriptTableColumn(host, added)).toBe(true)
    expect(Array.from(table.rows, (row) => row.cells.length)).toEqual([2, 2])
    expect(Array.from(table.rows[0].cells, (cell) => cell.textContent)).toEqual(['A', 'B'])
    expect(document.getSelection()!.anchorNode).toBe(table.tHead!.rows[0].cells[1])
  })

  it('refuses to remove the last table column', () => {
    const host = editor(
      '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>a</td></tr></tbody></table>'
    )
    const cell = host.querySelector('th')!
    expect(removeManuscriptTableColumn(host, cell)).toBe(false)
    expect(host.querySelectorAll('th,td')).toHaveLength(2)
  })

  it('uses only the plain clipboard flavor and keeps pasted raw HTML and links inert', () => {
    const host = editor('replace')
    document.getSelection()!.selectAllChildren(host)
    const event = paste(
      '# Title\n\n**bold** and [site](https://example.test)\n\n<img src=x onerror=bad()>'
    )
    expect(handleLiveMarkdownPaste(host, event)).toBe(true)
    expect(event.clipboardData.getData).toHaveBeenCalledExactlyOnceWith('text/plain')
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(host.querySelector('h1')?.textContent).toBe('Title')
    expect(host.querySelector('strong')?.textContent).toBe('bold')
    expect(host.querySelector('[src],[href],img,a,[onerror]')).toBeNull()
    expect(host.textContent).toContain('<img src=x onerror=bad()>')
  })

  it('declines single-line, oversized, or in-code paste so the owner can paste plain text', () => {
    expect(handleLiveMarkdownPaste(editor('plain'), paste('**literal**'))).toBe(false)
    expect(handleLiveMarkdownPaste(editor('plain'), paste('x'.repeat(65536) + '\n'))).toBe(false)
    expect(handleLiveMarkdownPaste(editor('<pre><code>plain</code></pre>'), paste('# a\nb'))).toBe(
      false
    )
    expect(insert).not.toHaveBeenCalled()
  })
})
