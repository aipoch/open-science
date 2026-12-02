// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { blockMoveHistory } from './block-move-history'
import { editManuscriptLink, linkAt, manuscriptLinkRange, validLink } from './manuscript-link'

afterEach(() => {
  document.body.replaceChildren()
  Reflect.deleteProperty(document, 'execCommand')
})

it('wraps only the selected text, preserves inline marks and can edit, unlink and undo a split link', () => {
  const host = document.createElement('div'),
    marker = document.createElement('div')
  document.body.append(host, marker)
  host.innerHTML = '<p>Intro <em>italic</em> end</p>'
  const before = host.innerHTML
  const history = blockMoveHistory(host, marker)
  document.execCommand = (_command, _ui, value) => {
    marker.textContent = value ?? ''
    return true
  }
  const range = document.createRange(),
    p = host.firstElementChild!
  range.setStart(p.firstChild!, 3)
  range.setEnd(p.lastChild!, 2)
  expect(editManuscriptLink(host, range, 'https://example.test')).toBe(true)
  expect(host.querySelectorAll('a')).toHaveLength(0)
  expect(host.querySelector('em [data-markdown-link]')?.textContent).toBe('italic')
  const active = (): Range => document.getSelection()!.getRangeAt(0)
  expect(active().toString()).toBe('ro italic e')
  expect(linkAt(active())?.dataset.markdownLink).toBe('https://example.test')
  // Hovering one styled fragment edits the logical link, not just that fragment.
  const hoverRange = manuscriptLinkRange(host, host.querySelector('em span')!)!
  expect(hoverRange.toString()).toBe(active().toString())
  expect(editManuscriptLink(host, hoverRange, 'mailto:editor@example.test')).toBe(true)
  expect(host.querySelectorAll('[data-markdown-link="mailto:editor@example.test"]')).toHaveLength(3)
  expect(editManuscriptLink(host, active(), null)).toBe(true)
  expect(host.querySelector('[data-markdown-link]')).toBeNull()
  for (const depth of [2, 1, 0]) {
    marker.textContent = String(depth)
    marker.dispatchEvent(new InputEvent('input', { inputType: 'historyUndo' }))
  }
  expect(host.innerHTML).toBe(before)
  expect(active().toString()).toBe('ro italic e')
  history.dispose()
})

it('accepts only explicit web and email destinations', () => {
  for (const url of ['https://example.org', 'http://example.org', 'mailto:a@example.org'])
    expect(validLink(url)).toBe(true)
  for (const url of [
    'javascript:alert(1)',
    'file:///etc/file',
    'data:text/html,x',
    'https://',
    'https://example.org/ x'
  ])
    expect(validLink(url)).toBe(false)
})
