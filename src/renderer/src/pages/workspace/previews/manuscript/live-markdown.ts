import type { ClipboardEvent, KeyboardEvent } from 'react'
import { addTaskCheckbox, fitsEditorTable, markdownToEditorDom } from './markdown-codec'
import { applyBlockStyle, applyManuscriptIndent, getBlockStyle } from './block-format'
import { focusBlock, recordManuscriptEdit } from './block-move-history'
import { linkAt } from './manuscript-link'

// Only look behind the caret on a delimiter, never parse or serialize the host on input.
const lookbehind = 2048
const editing = new WeakSet<HTMLElement>()
const focusTab = new WeakSet<HTMLElement>()

function elementAt(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function rangeIn(host: HTMLElement): Range | null {
  const selection = host.ownerDocument.getSelection()
  if (editing.has(host) || selection?.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  if (!host.contains(range.commonAncestorContainer)) return null
  for (const end of [range.startContainer, range.endContainer]) {
    const context = elementAt(end)?.closest('pre,code,[contenteditable]')
    if (context && context !== host) return null
  }
  return range
}

// Chromium's insertHTML is one native undo transaction. `html` must come only from our own
// fixed markup or serialized, inert DOM. Do not fall back to Range DOM surgery on failure.
function insert(host: HTMLElement, target: Range, html: string): boolean {
  const doc = host.ownerDocument
  const selection = doc.getSelection()!
  const original = selection.getRangeAt(0).cloneRange()
  if (typeof doc.execCommand !== 'function') return false
  editing.add(host)
  try {
    selection.removeAllRanges()
    selection.addRange(target)
    if (doc.execCommand('insertHTML', false, html)) return true
    selection.removeAllRanges()
    selection.addRange(original)
    return false
  } finally {
    editing.delete(host)
  }
}

// Only replace whole, plain top-level lines. Do not flatten styled siblings, split a list,
// or consume text after the caret. An empty editor can start with bare text instead of a P.
function plainLine(host: HTMLElement, text: Node): Node | null {
  if (text.nodeType !== Node.TEXT_NODE) return null
  // Enter may copy our neutral caret wrapper (without its sentinel) into the next paragraph.
  const wrapper = text.parentElement
  const leaf =
    wrapper?.matches('span[data-markdown-caret]') && wrapper.childNodes.length === 1
      ? wrapper
      : text
  const block = leaf.parentElement
  if (block === host) {
    const prev = leaf.previousSibling
    const next = leaf.nextSibling
    const blockLike = (node: Node | null): boolean =>
      !node ||
      (node instanceof Element &&
        node.matches('p,div,h1,h2,h3,h4,h5,h6,pre,ul,ol,hr,blockquote,table'))
    return blockLike(prev) && blockLike(next) ? leaf : null
  }
  // Leaving a task list can leave empty text nodes before the next paragraph's typed marker.
  let before = leaf.previousSibling
  while (before instanceof Text && !before.length) before = before.previousSibling
  return block?.parentElement === host &&
    block.matches('p,div') &&
    !before &&
    (!leaf.nextSibling || (leaf.nextSibling.nodeName === 'BR' && !leaf.nextSibling.nextSibling))
    ? block
    : null
}

function blockMarkup(marker: string, enter: boolean): string | null {
  if (/^#{1,6}$/.test(marker)) return `<h${marker.length}><br></h${marker.length}>`
  if (marker === '>') return '<blockquote><p><br></p></blockquote>'
  if (/^[-+*]$/.test(marker)) return '<ul><li><br></li></ul>'
  const ordered = /^(\d{1,9})[.)]$/.exec(marker)
  if (ordered) return `<ol start="${Number(ordered[1])}"><li><br></li></ol>`
  const fence = /^(?:`{3,}|~{3,})([\w.+#-]{0,40})$/.exec(marker)
  if (fence) return `<pre${fence[1] ? ` data-language="${fence[1]}"` : ''}><br></pre>`
  if (enter && /^(?:-{3,}|\*{3,}|_{3,})$/.test(marker)) return '<hr><p><br></p>'
  return null
}

function inlineMatch(prefix: string, char: string): { length: number; node: HTMLElement } | null {
  // Exclude escaped/adjacent delimiters. In particular the first closing star in **word**
  // must not match the single-star rule. Underscores inside identifiers are not emphasis.
  const formats: [string, RegExp][] =
    char === '*'
      ? [
          ['strong', /(?<![\\*])\*\*([^*\n]+)\*\*$/],
          ['em', /(?<![\\*])\*([^*\n]+)\*$/]
        ]
      : char === '_'
        ? [
            ['strong', /(?<![\p{L}\p{N}\\_])__([^_\n]+)__$/u],
            ['em', /(?<![\p{L}\p{N}\\_])_([^_\n]+)_$/u]
          ]
        : char === '~'
          ? [['del', /(?<![\\~])~~([^~\n]+)~~$/]]
          : char === '`'
            ? [['code', /(?<![\\`])`([^`\n]+)`$/]]
            : []
  for (const [tag, pattern] of formats) {
    const match = pattern.exec(prefix)
    if (!match || /^\s|\s$|\\$/.test(match[1])) continue
    const node = document.createElement(tag)
    node.textContent = match[1]
    return { length: match[0].length, node }
  }
  if (char === ')') {
    const link = /(?<![!\\])\[([^[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()<>]+)\)$/i.exec(prefix)
    if (link) {
      const node = document.createElement('span')
      node.dataset.markdownLink = link[2] // inert metadata, not href
      node.textContent = link[1]
      return { node, length: link[0].length }
    }
  }
  return null
}

// The first `- ` may already be a native UL by the time the author types `[x] `.
// Match only a whole plain marker line. Replace its own LI or top-level paragraph, not the
// enclosing list, and keep real pre-edit nodes so a single Undo recovers the literal marker.
function typedTask(host: HTMLElement, text: Text): boolean {
  const match = /^(?:-([ \xA0]))?\[([ xX\xA0])\][ \xA0]$/.exec(text.data)
  if (!match) return false
  const parent = text.parentElement,
    item = parent?.closest('li')
  let old: Node | null = null
  if (!item && match[1]) old = plainLine(host, text)
  else if (
    item &&
    item.parentElement?.matches('ul') &&
    (parent === item || (parent?.parentNode === item && parent.matches('p,div'))) &&
    item.textContent === text.data &&
    !item.querySelector(
      'ul,ol,input,pre,code,blockquote,table,[data-markdown-link],b,strong,i,em,del'
    )
  )
    old = item
  if (!old?.parentNode) return false
  const container = old.parentNode,
    anchor = old.nextSibling,
    doc = host.ownerDocument
  const li = doc.createElement('li'),
    body = doc.createElement('p')
  body.append(doc.createElement('br'))
  li.append(body)
  addTaskCheckbox(li, match[2].toLowerCase() === 'x', host.dataset.taskLabel)
  const next = old === item ? li : doc.createElement('ul')
  if (next !== li) next.append(li)
  function swap(out: Node, into: Node, caret: Node, offset: number): void {
    if (out.parentNode === container) container.replaceChild(into, out)
    else container.insertBefore(into, anchor)
    host.focus({ preventScroll: true })
    doc.getSelection()?.collapse(caret, offset)
  }
  const previous = old
  return recordManuscriptEdit(host, {
    redo: () => swap(previous, next, body, 0),
    undo: () => swap(next, previous, text, text.length)
  })
}

export function handleLiveMarkdownInput(host: HTMLElement, input: InputEvent): boolean {
  const char = input.data
  if (input.isComposing || input.inputType !== 'insertText' || !char || !/^[ *_~`)]$/.test(char))
    return false
  const range = rangeIn(host)
  if (!range?.collapsed || !(range.startContainer instanceof Text)) return false
  const text = range.startContainer
  const end = range.startOffset
  const target = range.cloneRange()
  if (char === ' ') {
    if (end !== text.length || end > 64) return false
    if (typedTask(host, text)) return true
    const line = plainLine(host, text)
    if (!line || !/[ \xA0]$/.test(text.data)) return false
    const html = blockMarkup(text.data.slice(0, -1), false)
    if (!html) return false
    target.selectNode(line)
    return insert(host, target, html)
  }
  const prefix = text.substringData(Math.max(0, end - lookbehind), Math.min(end, lookbehind))
  if (!prefix.endsWith(char) || text.parentElement?.closest('[data-markdown-link]')) return false
  const match = inlineMatch(prefix, char)
  if (!match || (end > lookbehind && match.length === lookbehind)) return false
  target.setStart(text, end - match.length)
  // Chromium continues typing inside the mark after collapse-after, and splits the paragraph
  // with an empty noneditable sibling. The codec skips this tagged caret span's leading ZWSP.
  return insert(host, target, match.node.outerHTML + '<span data-markdown-caret>​</span>')
}

function cells(line: string): string[] | null {
  // Be conservative about ambiguous pipes; leave advanced GFM syntax to the paste codec.
  if (!line.includes('|') || line.includes('\\') || /[\r\n]/.test(line)) return null
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((s) => s.trim())
}

function tableOnEnter(host: HTMLElement, line: Node, separator: string, target: Range): boolean {
  const previous = line.previousSibling
  if (!previous || !separator.includes('|')) return false
  const child = previous instanceof Text ? previous : previous.firstChild
  const header =
    child instanceof Element && child.matches('span[data-markdown-caret]')
      ? child.firstChild
      : child
  if (
    !header ||
    plainLine(host, header) !== previous ||
    !(header instanceof Text) ||
    header.length > lookbehind
  )
    return false
  const labels = cells(header.data)
  const dividers = cells(separator)
  if (
    !labels ||
    !dividers ||
    labels.length !== dividers.length ||
    labels.length > 64 ||
    !dividers.every((s) => /^:?-+:?$/.test(s))
  )
    return false
  target.setStartBefore(previous)
  target.setEndAfter(line)
  return insertTable(host, target, labels, dividers, false)
}

/** Replace a slash-command range with one native table insertion, without a preceding delete. */
export function insertManuscriptTable(host: HTMLElement, target: Range): boolean {
  if (
    !rangeIn(host) ||
    !host.contains(target.commonAncestorContainer) ||
    elementAt(target.startContainer)?.closest('pre,code,table,[contenteditable="false"]')
  )
    return false
  return insertTable(host, target, ['', ''], ['', ''], true)
}

function focusTableCell(host: HTMLElement, cell: HTMLTableCellElement, end = false): void {
  host.focus({ preventScroll: true })
  const selection = host.ownerDocument.getSelection()
  const range = host.ownerDocument.createRange()
  range.selectNodeContents(cell)
  range.collapse(!end)
  selection?.removeAllRanges()
  selection?.addRange(range)
}

export function manuscriptTableCellAtSelection(host: HTMLElement): HTMLTableCellElement | null {
  const selection = host.ownerDocument.getSelection()
  if (!selection?.anchorNode || !host.contains(selection.anchorNode)) return null
  const cell = elementAt(selection.anchorNode)?.closest<HTMLTableCellElement>('th,td')
  return cell && host.contains(cell) ? cell : null
}

export function addManuscriptTableColumn(host: HTMLElement, cell: HTMLTableCellElement): boolean {
  const table = cell.closest<HTMLTableElement>('table')
  const rows = table ? Array.from(table.rows) : []
  const index = cell.cellIndex
  const width = rows[0]?.cells.length ?? 0
  if (
    !table ||
    !host.contains(cell) ||
    index < 0 ||
    !rows.length ||
    !fitsEditorTable(rows.length, width + 1)
  )
    return false
  const header = table.tHead?.rows[0]
  const align = header?.cells[index]?.getAttribute('align') ?? cell.getAttribute('align')
  const added: HTMLTableCellElement[] = []
  for (const row of rows) {
    const source = row.cells[index]
    if (!source) return false
    const next = host.ownerDocument.createElement(source.tagName === 'TH' ? 'th' : 'td')
    if (source.tagName === 'TH') next.scope = 'col'
    if (align) next.setAttribute('align', align)
    next.append(host.ownerDocument.createElement('br'))
    added.push(next)
  }
  const place = (): void => {
    rows.forEach((row, i) => {
      const reference = row.cells[index + 1] ?? null
      const next = added[i]
      if (next) row.insertBefore(next, reference)
    })
    focusTableCell(host, added[0]!)
  }
  const undo = (): void => {
    added.forEach((node) => node.remove())
    focusTableCell(host, cell, true)
  }
  if (!recordManuscriptEdit(host, { redo: place, undo })) place()
  return true
}

export function removeManuscriptTableColumn(
  host: HTMLElement,
  cell: HTMLTableCellElement
): boolean {
  const table = cell.closest<HTMLTableElement>('table')
  const rows = table ? Array.from(table.rows) : []
  const index = cell.cellIndex
  if (!table || !host.contains(cell) || index < 0 || (rows[0]?.cells.length ?? 0) <= 1) return false
  const removed = rows.map((row) => row.cells[index])
  if (removed.some((node) => !node)) return false
  const sourceRow = cell.parentElement as HTMLTableRowElement | null
  const place = (): void => {
    rows.forEach((_, i) => removed[i]?.remove())
    const next = sourceRow?.cells[index] ?? sourceRow?.cells[index - 1]
    if (next) focusTableCell(host, next)
  }
  const undo = (): void => {
    rows.forEach((row, i) => {
      const node = removed[i]
      if (node) row.insertBefore(node, row.cells[index] ?? null)
    })
    focusTableCell(host, cell)
  }
  if (!recordManuscriptEdit(host, { redo: place, undo })) place()
  return true
}

// Native Tab leaves the contenteditable host, which makes a GFM table impossible to edit
// from the keyboard. Move through the table's cells in DOM order; Tab on the last cell adds
// a body row, matching common table editors, and Shift+Tab on the first cell leaves the table.
export function handleManuscriptTableTab(
  host: HTMLElement,
  backwards: boolean
): 'moved' | 'added' | false {
  const range = rangeIn(host)
  const cell = range && elementAt(range.startContainer)?.closest<HTMLTableCellElement>('th,td')
  const table = cell?.closest<HTMLTableElement>('table')
  if (!range || !cell || !table || !host.contains(cell)) return false
  const cells = Array.from(table.rows).flatMap((row) => Array.from(row.cells))
  const index = cells.indexOf(cell)
  if (index < 0) return false
  const next = cells[index + (backwards ? -1 : 1)]
  if (next) {
    focusTableCell(host, next, backwards)
    return 'moved'
  }
  if (backwards) {
    const previous = table.previousElementSibling
    host.focus({ preventScroll: true })
    const selection = host.ownerDocument.getSelection()
    const target = host.ownerDocument.createRange()
    if (previous instanceof HTMLElement && previous.parentElement === host) {
      target.selectNodeContents(previous)
      target.collapse(false)
    } else {
      target.selectNodeContents(host)
      target.collapse(true)
    }
    selection?.removeAllRanges()
    selection?.addRange(target)
    return 'moved'
  }
  const body = table.tBodies[0] ?? table.createTBody()
  const last = table.rows[table.rows.length - 1]
  const columns = last?.cells.length ?? 0
  if (!columns) return false
  const row = host.ownerDocument.createElement('tr')
  for (let column = 0; column < columns; column++) {
    const newCell = host.ownerDocument.createElement('td')
    const align = last?.cells[column]?.getAttribute('align')
    if (align) newCell.setAttribute('align', align)
    newCell.append(host.ownerDocument.createElement('br'))
    row.append(newCell)
  }
  const place = (): void => {
    body.append(row)
    focusTableCell(host, row.cells[0])
  }
  const recorded = recordManuscriptEdit(host, {
    redo: place,
    undo: () => {
      row.remove()
      focusTableCell(host, cell, true)
    }
  })
  if (recorded) return 'added'
  place()
  return 'added'
}

function insertTable(
  host: HTMLElement,
  target: Range,
  labels: string[],
  dividers: string[],
  focusHeader: boolean
): boolean {
  const table = host.ownerDocument.createElement('table')
  const head = table.createTHead().insertRow()
  const body = table.createTBody().insertRow()
  labels.forEach((label, i) => {
    const th = host.ownerDocument.createElement('th')
    th.scope = 'col'
    const left = dividers[i].startsWith(':')
    const right = dividers[i].endsWith(':')
    if (left || right) th.setAttribute('align', left && right ? 'center' : left ? 'left' : 'right')
    if (label) th.textContent = label
    else th.append(host.ownerDocument.createElement('br'))
    head.append(th)
    body.insertCell().append(host.ownerDocument.createElement('br'))
  })
  if (!insert(host, target, table.outerHTML)) return false
  // insertHTML leaves Chromium in the last cell. Move within the inserted table, not another
  // table in the host, and do not add a second editing transaction just to position the caret.
  const selection = host.ownerDocument.getSelection()!
  const inserted = selection.anchorNode && elementAt(selection.anchorNode)?.closest('table')
  const section = focusHeader ? inserted?.tHead : inserted?.tBodies[0]
  const first = section?.rows[0]?.cells[0]
  if (first && host.contains(first)) selection.collapse(first, 0)
  return true
}

// Chromium's native list split doesn't carry the checkbox to the new LI and duplicates its
// label ID. Split the editable body (including inline marks) and give the new task a fresh
// unchecked box. Never consume an Enter in a nested table, code block, or unrelated item.
function taskEnter(host: HTMLElement, range: Range): boolean {
  const start = range.startContainer,
    offset = range.startOffset
  const line = elementAt(start)?.closest<HTMLElement>('p,div')
  const item = line?.parentElement
  const box = item?.querySelector<HTMLInputElement>(':scope > input[data-task-checkbox]')
  if (!line || !item?.matches('li') || !box || !line.contains(range.endContainer)) return false
  if (range.collapsed && !line.textContent && item.children.length === 2)
    return applyBlockStyle(host, range, 'p')
  const doc = host.ownerDocument
  const left = item.cloneNode(false) as HTMLElement,
    right = item.cloneNode(false) as HTMLElement
  const prefix = line.cloneNode(false) as HTMLElement,
    suffix = line.cloneNode(false) as HTMLElement
  prefix.removeAttribute('id')
  suffix.removeAttribute('id')
  const cut = range.cloneRange()
  cut.selectNodeContents(line)
  cut.setEnd(start, offset)
  prefix.append(cut.cloneContents())
  cut.selectNodeContents(line)
  cut.setStart(range.endContainer, range.endOffset)
  suffix.append(cut.cloneContents())
  for (const body of [prefix, suffix])
    if (!body.textContent && !body.querySelector('br')) body.append(doc.createElement('br'))
  let current = left
  for (const node of item.childNodes) {
    if (node === line) {
      left.append(prefix)
      right.append(suffix)
      current = right
    } else if (node !== box) current.append(node.cloneNode(true))
  }
  addTaskCheckbox(left, box.checked, host.dataset.taskLabel)
  addTaskCheckbox(right, false, host.dataset.taskLabel)
  const end = range.endContainer,
    endOffset = range.endOffset
  return recordManuscriptEdit(host, {
    redo() {
      item.replaceWith(left, right)
      host.focus({ preventScroll: true })
      doc.getSelection()?.collapse(suffix, 0)
    },
    undo() {
      left.replaceWith(item)
      right.remove()
      host.focus({ preventScroll: true })
      doc.getSelection()?.setBaseAndExtent(start, offset, end, endOffset)
    }
  })
}

function emptyQuoteLine(
  host: HTMLElement,
  range: Range
): { line: HTMLElement; quote: HTMLElement } | null {
  if (!range.collapsed) return null
  const line = elementAt(range.startContainer)?.closest<HTMLElement>('p,div')
  const quote = line?.parentElement
  if (!line || !quote || quote.localName !== 'blockquote' || !host.contains(line)) return null
  if (
    line.textContent?.replace(/\u200b/g, '') ||
    line.querySelector('input,ul,ol,table,pre,blockquote') ||
    quote.lastElementChild !== line
  )
    return null
  return { line, quote }
}

function trailingLinkLine(
  host: HTMLElement,
  range: Range
): { line: HTMLElement; link: HTMLElement } | null {
  if (!range.collapsed) return null
  const link = linkAt(range)
  if (!link || !host.contains(link) || !link.contains(range.startContainer)) return null
  const line = link.closest<HTMLElement>('p,div,h1,h2,h3,h4,h5,h6')
  if (!line || line.parentElement !== host) return null
  const after = range.cloneRange()
  after.selectNodeContents(link)
  after.setStart(range.startContainer, range.startOffset)
  if (after.toString().replace(/\u200b/g, '')) return null
  // Enter at the absolute end of a link is the natural way to start the next paragraph. Native
  // editing keeps that paragraph inside the link; leave the inline mark explicitly instead.
  for (let current: Node | null = link; current && current !== line; current = current.parentNode) {
    for (let sibling = current.nextSibling; sibling; sibling = sibling.nextSibling) {
      if (sibling instanceof Element) return null
      if (sibling instanceof Text && sibling.data.trim()) return null
    }
  }
  return { line, link }
}

// A native Enter at the end of a blockquote keeps adding empty quoted lines. When the last
// quoted line is empty, leave the quote and put the caret in a fresh root paragraph instead.
export function handleManuscriptBlockquoteEnter(host: HTMLElement, range: Range): boolean {
  const found = emptyQuoteLine(host, range)
  if (!found) return false
  const { line, quote } = found
  const parent = quote.parentElement
  if (!parent) return false
  const next = quote.nextSibling
  const paragraph = host.ownerDocument.createElement('p')
  paragraph.append(host.ownerDocument.createElement('br'))
  const place = (): void => {
    line.remove()
    if (!quote.childNodes.length) quote.remove()
    parent.insertBefore(paragraph, next)
    focusBlock(host, paragraph)
  }
  const undo = (): void => {
    paragraph.remove()
    if (!quote.parentNode) parent.insertBefore(quote, next)
    quote.append(line)
    focusBlock(host, line)
  }
  if (recordManuscriptEdit(host, { redo: place, undo })) return true
  place()
  return true
}

export function handleManuscriptLinkEnter(host: HTMLElement, range: Range): boolean {
  const found = trailingLinkLine(host, range)
  if (!found) return false
  const { line, link } = found
  const parent = line.parentElement
  if (!parent) return false
  const next = line.nextSibling
  const paragraph = host.ownerDocument.createElement('p')
  paragraph.append(host.ownerDocument.createElement('br'))
  const place = (): void => {
    parent.insertBefore(paragraph, next)
    focusBlock(host, paragraph)
  }
  const undo = (): void => {
    paragraph.remove()
    host.focus({ preventScroll: true })
    const selection = host.ownerDocument.getSelection()
    const target = host.ownerDocument.createRange()
    target.selectNodeContents(link)
    target.collapse(false)
    selection?.removeAllRanges()
    selection?.addRange(target)
  }
  if (recordManuscriptEdit(host, { redo: place, undo })) return true
  place()
  return true
}

export function handleLiveMarkdownKeyDown(
  host: HTMLElement,
  event: KeyboardEvent<HTMLElement>,
  options: { markdownOnly?: boolean } = {}
): boolean {
  const bypass = focusTab.delete(host)
  if (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229
  )
    return false
  if (event.key === 'Escape') {
    if (event.target === host) focusTab.add(host)
    return false
  }
  if (
    !['Enter', 'Tab', 'Backspace', 'Delete'].includes(event.key) ||
    (event.key !== 'Tab' && event.shiftKey)
  )
    return false
  const range = rangeIn(host)
  if (event.key !== 'Enter') {
    if (!range || event.target !== host || host.ownerDocument.activeElement !== host) return false
    if (event.key === 'Tab') {
      // The floating toolbar is the next Tab stop for selected prose; Escape then Tab also
      // lets keyboard users leave an indented paragraph or list without modifying it.
      const style = getBlockStyle(host, range)
      // Paragraph indentation has no Markdown representation. On a save-capable manuscript
      // let native Tab navigate instead of creating an indent that Save must reject; lists
      // still nest because that is expressible in Markdown.
      const editorOnlyIndent =
        options.markdownOnly && style !== 'ul' && style !== 'ol' && style !== 'task'
      if (
        bypass ||
        editorOnlyIndent ||
        (!range.collapsed && style === 'p') ||
        !applyManuscriptIndent(host, range, event.shiftKey ? 'outdent' : 'indent')
      )
        return false
    } else {
      const line = elementAt(range.startContainer)?.closest('p,div'),
        item = line?.parentElement
      if (
        !range.collapsed ||
        !line ||
        line.textContent ||
        !item?.matches('li') ||
        !item.querySelector(':scope > input[data-task-checkbox]') ||
        !applyBlockStyle(host, range, 'p')
      )
        return false
    }
    event.preventDefault()
    return true
  }
  if (range && taskEnter(host, range)) {
    event.preventDefault()
    return true
  }
  if (range && handleManuscriptBlockquoteEnter(host, range)) {
    event.preventDefault()
    return true
  }
  if (range && handleManuscriptLinkEnter(host, range)) {
    event.preventDefault()
    return true
  }
  if (!range?.collapsed || !(range.startContainer instanceof Text)) return false
  const text = range.startContainer
  if (range.startOffset !== text.length || text.length > lookbehind) return false
  const line = plainLine(host, text)
  if (!line) return false
  const target = range.cloneRange()
  const marker = text.data.trimEnd()
  const html = blockMarkup(marker, true)
  target.selectNode(line)
  const handled = html ? insert(host, target, html) : tableOnEnter(host, line, marker, target)
  if (handled) event.preventDefault()
  return handled
}

/** Only consumes multiline plain text. On false the owner must use its ordinary plain-text
 * paste policy, never allow the clipboard's text/html flavor into a rich editing host. */
export function handleLiveMarkdownPaste(
  host: HTMLElement,
  event: ClipboardEvent<HTMLElement>
): boolean {
  if (event.defaultPrevented) return false
  const text = event.clipboardData.getData('text/plain')
  if (text.length > 64 * 1024 || !/[\r\n]/.test(text)) return false
  const range = rangeIn(host)
  if (!range || elementAt(range.startContainer)?.closest('table,li,blockquote')) return false
  const wrapper = host.ownerDocument.createElement('div')
  wrapper.append(markdownToEditorDom(text, host.dataset.taskLabel))
  if (!insert(host, range, wrapper.innerHTML)) return false
  event.preventDefault()
  return true
}
