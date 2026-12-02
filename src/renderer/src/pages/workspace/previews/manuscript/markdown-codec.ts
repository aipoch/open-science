import type {
  AlignType,
  BlockContent,
  Heading,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
  Table,
  TableCell
} from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkStringify from 'remark-stringify'
import { unified } from 'unified'

const markdown = unified()
  .use(remarkParse)
  // Don't repeat the width of the longest cell across every row when saving.
  .use(remarkGfm, { tablePipeAlign: false })
  .use(remarkMath)
  .use(remarkStringify, { bullet: '-', fences: true, listItemIndent: 'one' })

// Only root blocks need provenance. Comparing to the imported shape preserves exact author
// spelling/spacing without depending on input events, and does not add source bytes to the DOM.
type Origin = { source: string; index: number; start: number; end: number; shape: string }
const origins = new WeakMap<Node, Origin>()

function element(tag: string, children: Node[] = []): HTMLElement {
  const el = document.createElement(tag)
  el.append(...children)
  return el
}

// Limit the *expanded rectangle*, not just the source cell count. Large Markdown tables remain
// editable as literal source; DOCX import uses the same budget before constructing a GFM table.
export function fitsEditorTable(rows: number, columns: number): boolean {
  return rows > 0 && columns > 0 && rows <= 1024 && columns <= 128 && rows * columns <= 8192
}

// Keep activation native (mouse, keyboard and assistive technology) but not editable. A real
// label target tracks text edits without updating the checkbox on every manuscript keystroke.
export function addTaskCheckbox(li: HTMLElement, checked: boolean, fallbackLabel?: string): void {
  const box = li.ownerDocument.createElement('input')
  box.type = 'checkbox'
  box.setAttribute('contenteditable', 'false')
  box.dataset.taskCheckbox = ''
  if (fallbackLabel) box.setAttribute('aria-label', fallbackLabel)
  const text = li.querySelector<HTMLElement>(':scope > :is(p, div)')
  if (text?.textContent?.trim()) {
    text.id = `ms-task-${crypto.randomUUID()}`
    box.setAttribute('aria-labelledby', text.id)
  }
  // Keep checked last: toggling it off and back on must reproduce the original outerHTML.
  box.defaultChecked = checked
  li.prepend(box)
}

function renderTable(node: Table): HTMLElement | null {
  const width = node.children[0]?.children.length ?? 0
  if (!fitsEditorTable(node.children.length, width)) return null
  const head = element('thead')
  const body = element('tbody')
  for (const [index, row] of node.children.entries()) {
    // GFM ignores excess body cells. Keep this author's source rather than silently losing them.
    if (row.children.length > width) return null
    const tr = element('tr')
    for (let col = 0; col < width; col++) {
      const cell = element(index === 0 ? 'th' : 'td')
      if (index === 0) cell.setAttribute('scope', 'col')
      const align = node.align?.[col]
      if (align) cell.setAttribute('align', align)
      for (const child of row.children[col]?.children ?? []) {
        const content = render(child)
        if (!content) return null
        cell.append(content)
      }
      tr.append(cell)
    }
    ;(index === 0 ? head : body).append(tr)
  }
  return element('table', [head, body])
}

// Unsupported descendants promote the entire enclosing block to literal source. In particular
// there is never an HTML parser, image element, href, src, style, or event handler on this path.
function render(node: RootContent, taskLabel?: string): Node | null {
  const container = (tag: string, children: RootContent[]): HTMLElement | null => {
    const result = element(tag)
    for (const item of children) {
      const child = render(item, taskLabel)
      if (!child) return null
      result.append(child)
    }
    return result
  }
  switch (node.type) {
    case 'text':
      return document.createTextNode(node.value)
    case 'break':
      return element('br')
    case 'table':
      return renderTable(node)
    case 'thematicBreak':
      return element('hr')
    case 'paragraph':
      return container('p', node.children)
    case 'heading':
      return container(`h${node.depth}`, node.children)
    case 'strong':
      return container('strong', node.children)
    case 'emphasis':
      return container('em', node.children)
    case 'delete':
      return container('del', node.children)
    case 'blockquote':
      return container('blockquote', node.children)
    case 'listItem': {
      const li = container('li', node.children)
      if (li && node.checked != null) {
        const body = li.firstElementChild
        if (
          body?.matches('p') &&
          body.firstChild instanceof Text &&
          body.textContent === ' ' &&
          body.childNodes.length === 1
        )
          body.replaceChildren(element('br'))
        addTaskCheckbox(li, node.checked, taskLabel)
      }
      if (li && node.spread) li.dataset.spread = ''
      return li
    }
    case 'list': {
      const list = container(node.ordered ? 'ol' : 'ul', node.children)
      if (list && node.spread) list.dataset.spread = ''
      if (list && node.ordered && node.start != null && node.start !== 1)
        list.setAttribute('start', String(node.start))
      return list
    }
    case 'inlineCode':
      return element('code', [document.createTextNode(node.value)])
    case 'code': {
      const pre = element('pre', [element('code', [document.createTextNode(node.value)])])
      if (node.lang) pre.dataset.language = node.lang
      if (node.meta) pre.dataset.meta = node.meta
      return pre
    }
    case 'link': {
      const span = container('span', node.children)
      if (span) {
        span.dataset.markdownLink = node.url
        if (node.title != null) span.dataset.markdownTitle = node.title
      }
      return span
    }
    default:
      return null
  }
}

export function markdownToEditorDom(source: string, taskLabel?: string): DocumentFragment {
  const fragment = document.createDocumentFragment()
  let index = 0
  let last: Node | undefined
  function add(el: HTMLElement, start: number, end: number): void {
    origins.set(el, { source, start, end, index: index++, shape: el.outerHTML })
    last = el
    fragment.append(el)
  }
  function literal(start: number, end: number): HTMLElement {
    const pre = element('pre', [document.createTextNode(source.slice(start, end))])
    pre.dataset.markdownSource = ''
    return pre
  }
  // YAML metadata is not part of CommonMark: don't misinterpret its delimiters as rules/headings.
  const bom = source.startsWith('﻿') ? 1 : 0
  const frontmatter = /^---[ \t]*\r?\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(
    source.slice(bom)
  )
  const offset = bom + (frontmatter?.[0].length ?? 0)
  if (frontmatter) add(literal(bom, offset), bom, offset)
  for (const node of markdown.parse(source.slice(offset)).children) {
    const start = offset + node.position!.start.offset!
    const end = offset + node.position!.end.offset!
    const el = render(node, taskLabel)
    add(el instanceof HTMLElement ? el : literal(start, end), start, end)
  }
  if (!last) add(element('p'), 0, source.length)
  return fragment
}

// textContent alone drops line breaks inserted by contenteditable inside a pre (BR/DIV).
function caretText(parent: Element, inherited?: Node | null): Node | null | undefined {
  if (!parent.matches('span[data-markdown-caret]')) return inherited
  return document.createTreeWalker(parent, NodeFilter.SHOW_TEXT).nextNode()
}

function textValue(node: Node, caret?: Node | null): string {
  const value = node.textContent ?? ''
  return node === caret && value.charCodeAt(0) === 0x200b ? value.slice(1) : value
}

function preText(parent: Element, inheritedCaret?: Node | null): string {
  const caret = caretText(parent, inheritedCaret)
  let text = ''
  for (const child of parent.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) text += textValue(child, caret)
    else if (
      !(child instanceof HTMLElement) ||
      ['SCRIPT', 'STYLE', 'TEMPLATE'].includes(child.tagName)
    )
      continue
    else if (child.tagName === 'BR') text += '\n'
    else {
      if (child.tagName === 'DIV' && child.previousSibling) text += '\n'
      text += preText(child, caret)
    }
  }
  return text
}

function inline(node: Node): PhrasingContent[] {
  return readInline(node, false)
}

function readInline(node: Node, inCell: boolean, inheritedCaret?: Node | null): PhrasingContent[] {
  const text = (value: string): PhrasingContent => ({ type: 'text', value })
  if (node.nodeType === Node.TEXT_NODE) {
    const value = textValue(node, inheritedCaret)
    return value ? [text(inCell ? value.replace(/\r\n?|\n/g, ' ') : value)] : []
  }
  if (!(node instanceof HTMLElement)) return []
  const caret = caretText(node, inheritedCaret)
  const children = (): PhrasingContent[] =>
    Array.from(node.childNodes).flatMap((n) => readInline(n, inCell, caret))
  switch (node.tagName) {
    case 'BR':
      return [inCell ? text(' ') : { type: 'break' }]
    case 'DIV':
    case 'P':
      if (inCell)
        return [
          ...(node.previousSibling ? [text(' ')] : []),
          ...children(),
          ...(node.nextSibling &&
          !(
            node.nextSibling instanceof HTMLDivElement ||
            node.nextSibling instanceof HTMLParagraphElement
          )
            ? [text(' ')]
            : [])
        ]
      break
    case 'B':
    case 'STRONG':
      return [{ type: 'strong', children: children() }]
    case 'I':
    case 'EM':
      return [{ type: 'emphasis', children: children() }]
    case 'S':
    case 'STRIKE':
    case 'DEL':
      return [{ type: 'delete', children: children() }]
    case 'CODE': {
      const code = preText(node, caret)
      if (!code) return []
      const value = inCell ? code.replace(/\r\n?|\n/g, ' ') : code
      // In a GFM code span an odd run of backslashes immediately before a pipe can't be
      // escaped losslessly. Prefer visible text over creating another column on re-import.
      if (inCell && /(?:^|[^\\])(?:\\\\)*\\\|/.test(value)) return [text(value)]
      return [{ type: 'inlineCode', value }]
    }
    case 'SPAN': {
      if (node.dataset.markdownLink !== undefined)
        return [
          {
            type: 'link',
            url: node.dataset.markdownLink,
            title: node.dataset.markdownTitle,
            children: children()
          }
        ]
      break
    }
    case 'SCRIPT':
    case 'STYLE':
    case 'TEMPLATE':
      return []
  }
  return children()
}

function tableBlocks(el: HTMLTableElement): BlockContent[] {
  const rows = Array.from(el.rows, (row) => Array.from(row.cells))
  const width = rows.reduce((n, cells) => Math.max(n, cells.length), 0)
  const cellContent = (cell: HTMLTableCellElement): PhrasingContent[] =>
    Array.from(cell.childNodes).flatMap((child) => readInline(child, true))
  if (!fitsEditorTable(rows.length, width)) {
    // A DOM command may have enlarged the grid since import. Retain the content in reading
    // order rather than asking the GFM writer to pad the oversized grid.
    return rows.map((row) => ({
      type: 'paragraph',
      children: row.flatMap((cell, i) => [
        ...(i ? [{ type: 'text' as const, value: ' | ' }] : []),
        ...cellContent(cell)
      ])
    }))
  }
  const align = rows[0].map((cell): AlignType => {
    const value = cell.getAttribute('align')
    return value === 'left' || value === 'right' || value === 'center' ? value : null
  })
  return [
    {
      type: 'table',
      align,
      children: rows.map((row) => ({
        type: 'tableRow',
        children: row.map((cell): TableCell => ({ type: 'tableCell', children: cellContent(cell) }))
      }))
    }
  ]
}

function block(el: HTMLElement): BlockContent[] | undefined {
  if (/^H[1-6]$/.test(el.tagName)) {
    return [
      {
        type: 'heading',
        depth: Number(el.tagName[1]) as Heading['depth'],
        children: Array.from(el.childNodes).flatMap(inline)
      }
    ]
  }
  switch (el.tagName) {
    case 'DIV':
    case 'P':
      return blocks(el)
    case 'TABLE':
      return el instanceof HTMLTableElement ? tableBlocks(el) : undefined
    case 'BLOCKQUOTE':
      return [{ type: 'blockquote', children: blocks(el) }]
    case 'HR':
      return [{ type: 'thematicBreak' }]
    case 'PRE':
      return [
        { type: 'code', lang: el.dataset.language, meta: el.dataset.meta, value: preText(el) }
      ]
    case 'OL':
    case 'UL': {
      const children: ListItem[] = Array.from(el.children)
        .filter((li) => li.tagName === 'LI')
        .map((li) => ({
          type: 'listItem',
          checked: li.querySelector<HTMLInputElement>(':scope > input[data-task-checkbox]')
            ?.checked,
          spread: li.hasAttribute('data-spread'),
          children: blocks(li)
        }))
      const ordered = el.tagName === 'OL'
      return [
        {
          type: 'list',
          spread: el.hasAttribute('data-spread'),
          ordered,
          start: ordered ? Number(el.getAttribute('start') ?? 1) : null,
          children
        }
      ]
    }
    default:
      return undefined
  }
}

// Browser edits can leave text and inline nodes as siblings of P/DIV or a nested UL in an LI.
function blocks(parent: Element): BlockContent[] {
  const result: BlockContent[] = []
  let pending: PhrasingContent[] = []
  function flush(): void {
    if (pending.length) result.push({ type: 'paragraph', children: pending })
    pending = []
  }
  for (const child of parent.childNodes) {
    const items = child instanceof HTMLElement ? block(child) : undefined
    if (items) {
      flush()
      result.push(...items)
    } else pending.push(...inline(child))
  }
  flush()
  return result
}

// Browser formatting/splitting commands can leave adjacent equivalent marks and placeholder BRs.
// '**a****b**' reparses as one strong with literal stars; a trailing hard break reparses as '\\'.
function normalize(node: RootContent): void {
  if (!('children' in node)) return
  for (const child of node.children) normalize(child)
  // GFM requires content after the checkbox. The writer encodes one space as &#x20;,
  // keeping an empty task valid Markdown; render restores the editable placeholder BR.
  if (node.type === 'listItem' && node.checked != null) {
    const body = node.children[0]
    if (!body || body.type !== 'paragraph')
      node.children.unshift({ type: 'paragraph', children: [{ type: 'text', value: ' ' }] })
    else if (!body.children.length) body.children.push({ type: 'text', value: ' ' })
  }
  // A trailing empty quoted line is a browser editing artifact, not content. Saving it as
  // lone `>` lines makes the manuscript reopen with a blank quoted block.
  if (node.type === 'blockquote') {
    while (node.children.length) {
      const last = node.children.at(-1)
      if (last?.type !== 'paragraph' || last.children.length) break
      node.children.pop()
    }
  }
  if (
    node.type !== 'paragraph' &&
    node.type !== 'tableCell' &&
    node.type !== 'heading' &&
    node.type !== 'strong' &&
    node.type !== 'emphasis' &&
    node.type !== 'delete' &&
    node.type !== 'link'
  )
    return
  const children: PhrasingContent[] = []
  for (const child of node.children) {
    const prev = children.at(-1)
    if (child.type === 'strong' || child.type === 'emphasis' || child.type === 'delete') {
      if (!child.children.length) continue
      if (child.type === prev?.type) {
        prev.children.push(...child.children)
        continue
      }
    }
    children.push(child)
  }
  if (node.type === 'paragraph' || node.type === 'heading')
    while (children.at(-1)?.type === 'break') children.pop()
  node.children = children
}

function serialize(children: Root['children']): string {
  children.forEach(normalize)
  const content = children.filter(
    (child) => child.type !== 'blockquote' || child.children.length > 0
  )
  return markdown.stringify({ type: 'root', children: content }).replace(/\n$/, '')
}

export function editorDomToMarkdown(root: HTMLElement): string {
  const parts: { text: string; origin?: Origin; untouched?: boolean }[] = []
  let pending: PhrasingContent[] = []
  function flush(): void {
    if (pending.length) parts.push({ text: serialize([{ type: 'paragraph', children: pending }]) })
    pending = []
  }
  for (const child of root.childNodes) {
    if (!(child instanceof HTMLElement)) {
      pending.push(...inline(child))
      continue
    }
    const origin = origins.get(child)
    if (origin && child.outerHTML === origin.shape) {
      flush()
      parts.push({ text: origin.source.slice(origin.start, origin.end), origin, untouched: true })
    } else if (child.tagName === 'PRE' && child.hasAttribute('data-markdown-source')) {
      flush()
      parts.push({ text: preText(child), origin })
    } else {
      const items = block(child)
      if (items) {
        flush()
        parts.push({ text: serialize(items), origin })
      } else pending.push(...inline(child))
    }
  }
  flush()
  let result = ''
  for (const [index, part] of parts.entries()) {
    const prev = parts[index - 1]
    const origin = part.origin
    if (!prev && origin?.index === 0) result += origin.source.slice(0, origin.start)
    if (prev) {
      let gap = '\n\n'
      if (
        origin &&
        prev.origin?.source === origin.source &&
        prev.origin.index + 1 === origin.index
      ) {
        const original = origin.source.slice(prev.origin.end, origin.start)
        if ((prev.untouched && part.untouched) || /(?:\r?\n)[ \t]*(?:\r?\n)/.test(original))
          gap = original
      }
      result += gap
    }
    result += part.text
    if (index === parts.length - 1 && origin) {
      const suffix = origin.source.slice(origin.end)
      if (!suffix.trim()) result += suffix
    }
  }
  return result
}
