// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { KeyboardEvent } from 'react'
import { handleLiveMarkdownInput, handleLiveMarkdownKeyDown } from './live-markdown'
import {
  applyBlockStyle,
  applyManuscriptIndent,
  getManuscriptIndentState,
  getBlockStyle,
  handleTaskCheckboxClick,
  type ManuscriptBlockStyle
} from './block-format'
import { blockMoveHistory } from './block-move-history'
import { editorDomToMarkdown, markdownToEditorDom } from './markdown-codec'

function setup(source: string): {
  host: HTMLElement
  contents(node: Node): Range
  replay(redo: boolean): void
  selection(): Range
} {
  const host = document.createElement('div'),
    marker = document.createElement('div')
  for (const el of [host, marker]) el.setAttribute('contenteditable', 'true')
  host.dataset.taskLabel = 'Task list'
  host.append(markdownToEditorDom(source, host.dataset.taskLabel))
  document.body.append(host, marker)
  document.execCommand = vi.fn((_cmd, _ui, value) => {
    marker.textContent = value!
    return true
  })
  blockMoveHistory(host, marker)
  host.addEventListener('click', (event) => handleTaskCheckboxClick(host, event))
  function replay(redo: boolean): void {
    marker.textContent = String(Number(marker.textContent) + (redo ? 1 : -1))
    marker.dispatchEvent(
      new InputEvent('input', { inputType: redo ? 'historyRedo' : 'historyUndo' })
    )
  }
  function contents(node: Node): Range {
    const range = document.createRange()
    range.selectNodeContents(node)
    return range
  }
  return { host, contents, replay, selection: () => document.getSelection()!.getRangeAt(0) }
}

afterEach(() => {
  Reflect.deleteProperty(document, 'execCommand')
  document.body.replaceChildren()
})

it.each<ManuscriptBlockStyle>([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'task',
  'blockquote',
  'pre'
])('recognizes and converts mixed styles to %s as one reversible edit', (style) => {
  const source = '## __one__\n\n> two\n\n- [x] three\n\nUntouched ###'
  const { host, contents, replay, selection } = setup(source)
  const unchanged = host.lastChild,
    original = Array.from(host.childNodes)
  const range = contents(host.querySelector('strong')!.firstChild!)
  range.setStart(range.startContainer, 1)
  range.setEnd(host.querySelector('li p')!.firstChild!, 3)
  const text = range.toString()
  expect(getBlockStyle(host, range)).toBe('mixed')
  expect(applyBlockStyle(host, range, style)).toBe(true)
  expect(host.lastChild).toBe(unchanged)
  expect(selection().toString()).toBe(text)
  expect(getBlockStyle(host, selection())).toBe(style)
  expect(document.execCommand).toHaveBeenCalledTimes(1)
  expect(host.textContent).toBe('onetwothreeUntouched ###')
  expect(host.querySelector('strong')?.textContent).toBe('one')
  replay(false)
  original.forEach((node, i) => expect(host.childNodes[i]).toBe(node))
  expect(editorDomToMarkdown(host)).toBe(source)
  expect(selection().toString()).toBe(text)
  replay(true)
  expect(getBlockStyle(host, selection())).toBe(style)
  expect(selection().toString()).toBe(text)
})

it('splits a selected list item without stripping sibling ordinals, nested lists or marks', () => {
  const { host, contents } = setup('7. keep\n8. **change**\n   - child\n9. after')
  expect(applyBlockStyle(host, contents(host.querySelector('strong')!), 'h4')).toBe(true)
  expect(host.innerHTML).toBe(
    '<ol start="7"><li><p>keep</p></li></ol><h4><strong>change</strong></h4><ul><li><p>child</p></li></ul><ol start="9"><li><p>after</p></li></ol>'
  )
})

it('does not format the endpoint at offset zero of the following line', () => {
  const { host, contents } = setup('> first\n>\n> second')
  const [a, b] = host.querySelectorAll('p')
  const r = contents(a)
  r.setEnd(b.firstChild!, 0)
  expect(applyBlockStyle(host, r, 'p')).toBe(true)
  expect(host.innerHTML).toBe('<p>first</p><blockquote><p>second</p></blockquote>')
})

it('keeps tables intact, including a partial-column selection and a range through a table', () => {
  const { host, contents } = setup('a\n\n| A | B |\n| - | - |\n| c | d |\n\nafter')
  const table = host.querySelector('table')!,
    cell = host.querySelector('td')!
  expect(getBlockStyle(host, contents(cell))).toBeNull()
  expect(applyBlockStyle(host, contents(cell), 'ul')).toBe(false)
  expect(applyBlockStyle(host, contents(host), 'ul')).toBe(true)
  expect(host.children[1]).toBe(table)
  expect(table.querySelector('td')).toBe(cell)
  expect(host.querySelectorAll(':scope > ul')).toHaveLength(2)
})

it('removes only the slash and focuses the editable task body; undo restores slash', () => {
  const { host, contents, replay, selection } = setup('/')
  const range = contents(host.firstChild!.firstChild!)
  expect(applyBlockStyle(host, range, 'task', { removeTrigger: true })).toBe(true)
  expect(host.querySelector('li > p')!.contains(selection().startContainer)).toBe(true)
  expect(host.textContent).toBe('')
  expect(host.querySelector('input')?.getAttribute('aria-label')).toBe('Task list')
  expect(selection().collapsed).toBe(true)
  replay(false)
  expect(selection().toString()).toBe('/')
  expect(editorDomToMarkdown(host)).toBe('/')
})

it('imports, toggles, serializes and undoes checked state without altering neighboring text', () => {
  const source = '## Keep ##\r\n\r\n+ [X] **Done**\n+ ordinary\n  - [ ] nested\n'
  const { host, replay } = setup(source)
  const [done, nested] = host.querySelectorAll('input')
  expect(done.checked).toBe(true)
  expect(nested.checked).toBe(false)
  expect(document.getElementById(done.getAttribute('aria-labelledby')!)?.textContent).toBe('Done')
  expect(editorDomToMarkdown(host)).toBe(source)
  done.click()
  const saved = editorDomToMarkdown(host)
  expect(saved).toContain('- [ ] **Done**')
  expect(saved).toContain('  - [ ] nested')
  expect(saved).toMatch(/^## Keep ##\r\n/)
  replay(false)
  expect(done.checked).toBe(true)
  expect(editorDomToMarkdown(host)).toBe(source)
  replay(true)
  expect(done.checked).toBe(false)
  expect(editorDomToMarkdown(host)).toBe(saved)
  const roundtrip = markdownToEditorDom(saved)
  expect(roundtrip.querySelectorAll('input')).toHaveLength(2)
  expect(roundtrip.querySelector('input')!.checked).toBe(false)
})

it('does not remove content on a stale range, a rejected native edit, or reapplying the current style', () => {
  const { host, contents } = setup('one')
  const range = contents(host.firstChild!)
  expect(applyBlockStyle(host, range, 'p')).toBe(false)
  expect(applyBlockStyle(host, range, 'h1', { removeTrigger: true })).toBe(false)
  document.execCommand = () => false
  expect(applyBlockStyle(host, range, 'ol')).toBe(false)
  expect(host.innerHTML).toBe('<p>one</p>')
  expect(applyBlockStyle(host, contents(document.createTextNode('stale')), 'p')).toBe(false)
})

it('continues and exits tasks on Enter, retaining inline marks, distinct boxes, labels, and undo', () => {
  const source = '- [X] __ab__\n- [ ] later'
  const { host, replay, selection } = setup(source)
  const press = (): boolean =>
    handleLiveMarkdownKeyDown(host, {
      key: 'Enter',
      nativeEvent: {},
      preventDefault: vi.fn()
    } as unknown as KeyboardEvent<HTMLElement>)
  document.getSelection()!.collapse(host.querySelector('strong')!.firstChild, 1)
  expect(press()).toBe(true)
  expect(Array.from(host.querySelectorAll('input'), (box) => box.checked)).toEqual([
    true,
    false,
    false
  ])
  expect(Array.from(host.querySelectorAll('li strong'), (node) => node.textContent)).toEqual([
    'a',
    'b'
  ])
  expect(new Set(Array.from(host.querySelectorAll('li p'), (node) => node.id)).size).toBe(3)
  expect(host.querySelectorAll('li')[1].contains(selection().startContainer)).toBe(true)
  replay(false)
  expect(editorDomToMarkdown(host)).toBe(source)
  const last = host.querySelector('li:last-child p')!.firstChild as Text
  document.getSelection()!.collapse(last, last.length)
  expect(press()).toBe(true)
  expect(host.querySelectorAll('input')).toHaveLength(3)
  expect(press()).toBe(true)
  expect(host.querySelectorAll('input')).toHaveLength(2)
  expect(host.lastElementChild?.outerHTML).toBe('<p><br></p>')
  expect(host.lastElementChild?.contains(selection().startContainer)).toBe(true)
  replay(false)
  replay(false)
  expect(editorDomToMarkdown(host)).toBe(source)
})

it('recognizes the paragraph inside a Chromium indent wrapper, not a semantic quote', () => {
  const { host, contents, selection } = setup('indented')
  const wrapper = document.createElement('blockquote')
  wrapper.setAttribute('style', 'margin: 0 0 0 40px; border: none; padding: 0px;')
  wrapper.append(host.firstChild!)
  host.append(wrapper)
  const range = contents(wrapper.querySelector('p')!)
  expect(getBlockStyle(host, range)).toBe('p')
  expect(applyBlockStyle(host, range, 'h2')).toBe(true)
  expect(getBlockStyle(host, selection())).toBe('h2')
  expect(host.querySelector('blockquote[style] > h2')?.textContent).toBe('indented')
})

it('indents a contiguous task run beneath its predecessor without replacing labels, nested content or the backward selection', () => {
  const source = '- parent\n  - [x] earlier\n- [X] first\n  - nested\n- [ ] second\n- [x] last'
  const { host, selection, replay } = setup(source)
  const [parent, first, second, after] = host.querySelectorAll(':scope > ul > li')
  const previousList = parent.querySelector('ul')!,
    nested = first.querySelector('li'),
    box = first.querySelector('input')!
  const a = first.querySelector('p')!.firstChild!,
    b = second.querySelector('p')!.firstChild!
  document.getSelection()!.setBaseAndExtent(b, 3, a, 1)
  const range = selection(),
    originalText = range.toString()
  expect(getManuscriptIndentState(host, range)).toEqual({ indent: true, outdent: false })
  expect(applyManuscriptIndent(host, range, 'indent')).toBe(true)
  expect(Array.from(previousList.children).slice(-2)).toEqual([first, second])
  expect(host.querySelector(':scope > ul > li:last-child')).toBe(after)
  expect(first.querySelector('li')).toBe(nested)
  expect(first.querySelector('input')).toBe(box)
  expect(box.checked).toBe(true)
  expect(document.getElementById(box.getAttribute('aria-labelledby')!)).toBe(a.parentNode)
  expect(document.getSelection()!.anchorNode).toBe(b)
  expect(document.getSelection()!.focusNode).toBe(a)
  expect(selection().toString()).toBe(originalText)
  expect(getManuscriptIndentState(host, selection())).toEqual({ indent: true, outdent: true })
  replay(false)
  expect(editorDomToMarkdown(host)).toBe(source)
  expect(selection().toString()).toBe(originalText)
  replay(true)
  expect(second.parentNode).toBe(previousList)
})

it('outdents one task without reordering remaining siblings or leaving empty bullet lists', () => {
  const source = '- [ ] owner\n  - [X] promote\n  - [ ] following\n- after'
  const { host, contents, selection, replay } = setup(source)
  const [owner, promote, following, after] = host.querySelectorAll('li')
  const originalList = owner.querySelector('ul')!
  const range = contents(promote.querySelector('p')!.firstChild!)
  range.collapse(false)
  expect(getManuscriptIndentState(host, range)).toEqual({ indent: false, outdent: true })
  expect(applyManuscriptIndent(host, range, 'outdent')).toBe(true)
  expect(Array.from(host.querySelectorAll(':scope > ul > li'))).toEqual([owner, promote, after])
  expect(owner.querySelector('ul')).toBeNull()
  expect(promote.querySelector('li')).toBe(following)
  expect(selection().collapsed).toBe(true)
  expect(selection().startOffset).toBe(7)
  expect(editorDomToMarkdown(host)).toBe('- [ ] owner\n- [x] promote\n  - [ ] following\n- after')
  replay(false)
  expect(owner.querySelector('ul')).toBe(originalList)
  expect(editorDomToMarkdown(host)).toBe(source)
  replay(true)
  expect(promote.querySelector('li')).toBe(following)
})

it('handles only eligible editor Tab and Shift+Tab, leaving ordinary focus navigation to the browser', () => {
  const { host, contents } = setup('para\n\n- [ ] one\n- [x] two\n- plain')
  host.tabIndex = 0
  host.focus()
  const [, one, two, plain] = host.querySelectorAll('p')
  const caret = (el: Element): void => {
    document.getSelection()!.collapse(el.firstChild, 1)
  }
  const tab = (params = {}): boolean =>
    handleLiveMarkdownKeyDown(host, {
      key: 'Tab',
      preventDefault: vi.fn(),
      nativeEvent: {},
      target: host,
      ...params
    } as unknown as KeyboardEvent<HTMLElement>)
  caret(one)
  expect(tab()).toBe(false)
  expect(tab({ shiftKey: true })).toBe(false)
  caret(two)
  expect(tab({ target: host.querySelector('input') })).toBe(false)
  expect(tab({ ctrlKey: true })).toBe(false)
  expect(tab({ nativeEvent: { isComposing: true } })).toBe(false)
  expect(tab({ nativeEvent: { keyCode: 229 } })).toBe(false)
  expect(tab()).toBe(true)
  expect(host.querySelector('ul ul li p')).toBe(two)
  expect(tab({ shiftKey: true })).toBe(true)
  expect(host.querySelector('ul ul')).toBeNull()
  caret(plain)
  expect(tab()).toBe(true)
  expect(getManuscriptIndentState(host, contents(plain))).toEqual({ indent: false, outdent: true })
  expect(tab({ shiftKey: true })).toBe(true)
  const mixed = contents(host.firstChild!)
  mixed.setEndAfter(plain)
  expect(getManuscriptIndentState(host, mixed)).toEqual({ indent: false, outdent: false })
  expect(applyManuscriptIndent(host, mixed, 'indent')).toBe(false)
})

it.each([' ', 'x', 'X'])(
  'converts complete and native-bullet task markers (%j), only on the delimiter',
  (mark) => {
    for (const autoBullet of [true, false]) {
      const { host, replay } = setup('keep')
      const marker = (autoBullet ? '' : '- ') + '[' + mark + ']\u00a0'
      const text = document.createTextNode(marker)
      const previous = document.createElement(autoBullet ? 'ul' : 'p')
      if (autoBullet) {
        const li = document.createElement('li')
        li.append(text)
        previous.append(li)
      } else previous.append(text)
      host.append(previous)
      document.getSelection()!.collapse(text, text.length)
      const input = (data: string): InputEvent =>
        new InputEvent('input', { inputType: 'insertText', data })
      expect(handleLiveMarkdownInput(host, input(']'))).toBe(false)
      expect(handleLiveMarkdownInput(host, input(' '))).toBe(true)
      expect(host.querySelector('input')?.checked).toBe(mark !== ' ')
      expect(host.textContent).toBe('keep')
      replay(false)
      expect(host.textContent).toBe('keep' + marker)
      expect(previous.contains(text)).toBe(true)
      replay(true)
      expect(host.querySelector('li > p')?.contains(document.getSelection()!.focusNode)).toBe(true)
    }
  }
)

it.each(['Backspace', 'Delete'])(
  'removes the empty task marker on %s without consuming adjacent content',
  (key) => {
    const { host, replay, contents } = setup('before\n\n/\n\nafter')
    host.tabIndex = 0
    host.focus()
    const [before, line, after] = host.querySelectorAll('p')
    expect(applyBlockStyle(host, contents(line.firstChild!), 'task', { removeTrigger: true })).toBe(
      true
    )
    const box = host.querySelector('input'),
      press = (): boolean =>
        handleLiveMarkdownKeyDown(host, {
          key,
          target: host,
          nativeEvent: {},
          preventDefault: vi.fn()
        } as unknown as KeyboardEvent<HTMLElement>)
    expect(press()).toBe(true)
    expect(host.querySelector('input')).toBeNull()
    expect(host.firstChild).toBe(before)
    expect(host.lastChild).toBe(after)
    replay(false)
    expect(host.querySelector('input')).toBe(box)
    const body = host.querySelector('li p')!
    body.textContent = 'actual text'
    document.getSelection()!.collapse(body.firstChild, 0)
    expect(press()).toBe(false)
  }
)

it('indents plain paragraphs with bounded reusable toolbar levels, selection and native focus escape', () => {
  const { host, contents, replay, selection } = setup('one\n\ntwo')
  host.tabIndex = 0
  host.focus()
  const [a, b] = host.querySelectorAll('p')
  const r = contents(a.firstChild!)
  r.setEnd(b.firstChild!, 2)
  const text = r.toString()
  expect(applyManuscriptIndent(host, r, 'indent')).toBe(true)
  expect(a.dataset.manuscriptIndent).toBe('1')
  expect(b.dataset.manuscriptIndent).toBe('1')
  expect(selection().toString()).toBe(text)
  replay(false)
  expect(a.hasAttribute('data-manuscript-indent')).toBe(false)
  replay(true)
  document.getSelection()!.collapse(a.firstChild, 1)
  const press = (key: string, shiftKey = false): boolean =>
    handleLiveMarkdownKeyDown(host, {
      key,
      shiftKey,
      target: host,
      nativeEvent: {},
      preventDefault: vi.fn()
    } as unknown as KeyboardEvent<HTMLElement>)
  for (let i = 1; i < 8; i++) expect(press('Tab')).toBe(true)
  expect(press('Tab')).toBe(false)
  expect(a.dataset.manuscriptIndent).toBe('8')
  expect(b.dataset.manuscriptIndent).toBe('1')
  expect(press('Escape')).toBe(false)
  expect(press('Tab', true)).toBe(false)
  expect(press('Tab', true)).toBe(true)
  expect(a.dataset.manuscriptIndent).toBe('7')
  expect(selection().startOffset).toBe(1)
})

it.each(['ul', 'ol'])(
  'indents ordinary %s list siblings, preserving ordinal source and selection through undo',
  (tag) => {
    const source = tag === 'ul' ? '+ alpha\n+ beta\n+ gamma' : '7. alpha\n8. beta\n9. gamma'
    const { host, contents, selection, replay } = setup(source)
    const [a, b, c] = host.querySelectorAll('li')
    const r = contents(b.querySelector('p')!.firstChild!)
    expect(applyManuscriptIndent(host, r, 'indent')).toBe(true)
    expect(a.querySelector(tag)?.firstChild).toBe(b)
    expect(b.parentNode).not.toBe(c.parentNode)
    expect(selection().toString()).toBe('beta')
    expect(applyManuscriptIndent(host, selection(), 'outdent')).toBe(true)
    expect(a.nextSibling).toBe(b)
    expect(b.nextSibling).toBe(c)
    replay(false)
    replay(false)
    expect(editorDomToMarkdown(host)).toBe(source)
  }
)
