// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { editorDomToMarkdown, markdownToEditorDom } from './markdown-codec'

function editor(source: string): HTMLDivElement {
  const root = document.createElement('div')
  root.append(markdownToEditorDom(source))
  return root
}

describe('Markdown editor codec', () => {
  it.each([
    '',
    '   \n\n',
    '﻿# Heading\r\n',
    '\n\nTitle\n=====\n\n  * one\n  * two\n\n',
    'text  \r\nbreak\r\n\r\n---\r\n'
  ])('retains exact untouched input: %j', (source) => {
    expect(editorDomToMarkdown(editor(source))).toBe(source)
  })

  it.each([false, true])(
    'round-trips an empty task (checked: %s) between ordinary bullets',
    (checked) => {
      const root = editor('- Before\n- [x] Label\n- After')
      const item = root.querySelectorAll('li')[1]
      item.querySelector('input')!.checked = checked
      item.querySelector('p')!.replaceChildren(document.createElement('br'))
      const saved = editorDomToMarkdown(root)
      const reopened = editor(saved)
      const items = reopened.querySelectorAll('li')
      expect(Array.from(items, (li) => li.textContent)).toEqual(['Before', '', 'After'])
      expect(items[1].querySelector('input')?.checked).toBe(checked)
      items[1].querySelector('p')!.textContent = 'Edited'
      expect(editorDomToMarkdown(reopened)).toBe(
        `- Before\n- [${checked ? 'x' : ' '}] Edited\n- After`
      )
    }
  )

  it('renders supported blocks and inline formats and preserves unrelated source after edits', () => {
    const source =
      '## Methods ##\r\n\r\n> __keep__ _this_ ~~style~~ and `code`\r\n\r\n7. First\r\n   - Nested\r\n\r\n~~~~js info\r\nexample\r\n~~~~\r\n'
    const root = editor(source)
    expect(root.querySelector('blockquote p')?.innerHTML).toBe(
      '<strong>keep</strong> <em>this</em> <del>style</del> and <code>code</code>'
    )
    expect(root.querySelector('ol[start="7"] li ul li')?.textContent).toBe('Nested')
    expect(root.querySelector('pre code')?.textContent).toBe('example')
    root.querySelector('h2')!.textContent = 'Edited'
    expect(editorDomToMarkdown(root)).toBe(source.replace('## Methods ##', '## Edited'))
  })

  it('keeps unsupported blocks as literal, editable source, including raw HTML and image URLs', () => {
    const unsupported = [
      '---\ntitle: experiment\n---',
      '| A | B |\n|---|---|\n| <img src=x> | 2 |',
      '| ![p](https://example.test/image) |\n|---|',
      'An image ![p](https://example.test/image)',
      '<img src="https://example.test" onerror="alert(1)">',
      '<script>throw Error()</script>',
      'An equation $x^2$ and a footnote[^x].',
      '[^x]: Explanation'
    ]
    const source = unsupported.join('\n\n')
    const root = editor(source)
    expect(
      Array.from(root.querySelectorAll('pre[data-markdown-source]'), (el) => el.textContent)
    ).toEqual(unsupported)
    expect(root.querySelector('img,script,[src],[href],[onerror]')).toBeNull()
    root.children[1].append(document.createTextNode('\n| 3 | 4 |'))
    expect(editorDomToMarkdown(root)).toBe(source.replace(' | 2 |', ' | 2 |\n| 3 | 4 |'))
  })

  it('renders semantic header/body cells with column alignment; untouched source stays exact', () => {
    const source =
      'H1 | H2 | H3 | H4\r\n:--- | :---: | ---: | ---\r\n**bold** | `a\\|b` | [ref](doc)\r\n'
    const root = editor(source)
    const table = root.querySelector('table')!
    expect(table.parentNode).toBe(root)
    expect(table.tHead!.rows[0].cells.length).toBe(4)
    expect(Array.from(table.tHead!.rows[0].cells, (c) => c.getAttribute('scope'))).toEqual(
      Array(4).fill('col')
    )
    for (const row of table.rows) {
      expect(Array.from(row.cells, (c) => c.getAttribute('align'))).toEqual([
        'left',
        'center',
        'right',
        null
      ])
    }
    expect(table.querySelector('tbody td strong')?.textContent).toBe('bold')
    expect(table.querySelector('td code')?.textContent).toBe('a|b')
    expect(table.querySelector('[href],a')).toBeNull()
    expect(editorDomToMarkdown(root)).toBe(source)
    table.tHead!.rows[0].cells[3].setAttribute('align', 'right')
    expect(
      editor(editorDomToMarkdown(root)).querySelector('tbody td:last-child')?.getAttribute('align')
    ).toBe('right')
  })

  it('serializes edited inline content, pipe escaping, and browser line splits without emitting HTML', () => {
    const root = editor('| H | H2 |\n| - | - |\n| x | y |')
    const cells = root.querySelectorAll('td')
    cells[0].innerHTML =
      '<strong>one</strong><b>two</b><div>next<br>line</div><code>x|y</code><script>bad()</script>'
    cells[1].textContent = String.raw`\| <img src=x> [a](b) **no**`
    const saved = editorDomToMarkdown(root)
    const restored = editor(saved)
    expect(saved).not.toContain('bad()')
    expect(restored.querySelector('script,img,pre,[href],[src]')).toBeNull()
    expect(restored.querySelectorAll('td')).toHaveLength(2)
    expect(restored.querySelector('td')?.textContent).toBe('onetwo next line x|y')
    expect(restored.querySelector('td strong')?.textContent).toBe('onetwo')
    expect(restored.querySelector('td code')?.textContent).toBe('x|y')
    expect(restored.querySelector('td:last-child')?.textContent).toBe(cells[1].textContent)
    cells[0].innerHTML = String.raw`<code>a\|b</code>`
    expect(editor(editorDomToMarkdown(root)).querySelector('td')?.textContent).toBe(
      String.raw`a\|b`
    )
  })

  it.each([
    ['text', 'p'],
    ['| H |\n| - |\n| x |', 'td']
  ])('removes only a tagged caret sentinel when saving %j', (source, selector) => {
    const root = editor(source)
    root.querySelector(selector)!.innerHTML =
      '<b><span data-markdown-caret>&#8203;typed<i> here</i></span></b><span data-markdown-caret>&#8203;&#8203;</span><code><span data-markdown-caret>&#8203;code</span></code>&#8203;'
    const restored = editor(editorDomToMarkdown(root)).querySelector(selector)!
    expect(restored.textContent).toBe('typed here​code​')
    expect(restored.querySelector('strong em')?.textContent?.trim()).toBe('here')
    expect(restored.querySelector('code')?.textContent).toBe('code')
  })

  it('retains oversized sparse tables as literal source rather than expanding a grid', () => {
    const source = [
      '| h '.repeat(100) + '|',
      '| - '.repeat(100) + '|',
      ...Array(99).fill('| x |')
    ].join('\n')
    const root = editor(source)
    expect(root.querySelector('table')).toBeNull()
    expect(root.querySelector('pre[data-markdown-source]')?.textContent).toBe(source)
  })

  it('imports links as non-navigable text and preserves their destinations/titles when edited', () => {
    const root = editor('[first](https://example.test "title") and [second](javascript:alert)')
    expect(root.querySelector('[href],a')).toBeNull()
    root.querySelector('span')!.textContent = 'changed'
    expect(editorDomToMarkdown(root)).toBe(
      '[changed](https://example.test "title") and [second](javascript:alert)'
    )
  })

  it('drops an entirely empty quote when saving', () => {
    const root = editor('> Quoted')
    root.querySelector('blockquote')!.replaceChildren()
    expect(editorDomToMarkdown(root)).toBe('')
  })

  it('drops trailing empty quoted lines when saving', () => {
    const root = editor('> Quoted')
    const quote = root.querySelector('blockquote')!
    const empty = document.createElement('p')
    empty.append(document.createElement('br'))
    quote.append(empty)
    expect(editorDomToMarkdown(root)).toBe('> Quoted')
  })

  it('serializes contenteditable formatting, hard breaks, lists, and quote commands', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<div><b>bold</b> <i>italic</i> <strike>removed</strike><br>next line</div><blockquote><div>Quote</div></blockquote><ol start="3"><li>First<ul><li>nested</li></ul></li></ol><hr>'
    const restored = editor(editorDomToMarkdown(root))
    for (const [selector, text] of [
      ['strong', 'bold'],
      ['em', 'italic'],
      ['del', 'removed'],
      ['blockquote p', 'Quote'],
      ['ol[start="3"] ul li', 'nested']
    ]) {
      expect(restored.querySelector(selector)?.textContent).toBe(text)
    }
    expect(restored.querySelector('br')).not.toBeNull()
    expect(restored.querySelector('hr')).not.toBeNull()
  })

  it('does not write literal stars or backslashes for adjacent browser marks and placeholder breaks', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p><strong>one</strong><b>two</b><br></p><div><br></div>'
    expect(editorDomToMarkdown(root).trim()).toBe('**onetwo**')
  })

  it('escapes typed Markdown metacharacters rather than silently changing meaning', () => {
    const root = editor('paragraph')
    const literal = '# **not bold** <img src=x> [no link](https://example.test) $notMath$'
    root.firstChild!.textContent = literal
    const restored = editor(editorDomToMarkdown(root))
    expect(restored.firstElementChild?.tagName).toBe('P')
    expect(restored.firstElementChild?.textContent).toBe(literal)
    expect(restored.querySelector('strong,img,[data-markdown-source]')).toBeNull()
  })
})
