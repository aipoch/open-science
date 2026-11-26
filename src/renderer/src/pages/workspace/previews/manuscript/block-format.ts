import { recordManuscriptEdit } from './block-move-history'
import { addTaskCheckbox } from './markdown-codec'
import './block-format.css'

export type ManuscriptBlockStyle =
  'p' | `h${1 | 2 | 3 | 4 | 5 | 6}` | 'ul' | 'ol' | 'task' | 'blockquote' | 'pre'
const blocks = 'p,div,h1,h2,h3,h4,h5,h6,li,ol,ul,blockquote,pre,hr,table'
const checkbox = 'input[type="checkbox"][data-task-checkbox]'
const isBlock = (node: Node): node is HTMLElement =>
  node instanceof HTMLElement && node.matches(blocks)
const isBox = (node: Node): node is HTMLInputElement =>
  node instanceof HTMLInputElement && node.matches(checkbox)
const indented = (el: HTMLElement): boolean =>
  el.tagName === 'BLOCKQUOTE' &&
  !!el.style.margin &&
  el.style.padding === '0px' &&
  /(?:^|;)\s*border:\s*none\s*(?:;|$)/i.test(el.getAttribute('style') ?? '')
const isList = (style: ManuscriptBlockStyle): boolean =>
  style === 'ul' || style === 'ol' || style === 'task'

type Unit = { nodes: Node[]; style: ManuscriptBlockStyle }

// A style applies to a logical line, not its selected substring. A list/quote can contain
// multiple lines, nested containers and tables; never treat its entire textContent as a line.
function selectedUnits(host: HTMLElement, original: Range): Unit[] {
  if (!host.contains(original.commonAncestorContainer)) return []
  const range = original.cloneRange()
  function edge(node: Node, offset: number, end: boolean): boolean {
    return offset === (end ? (node instanceof Text ? node.length : node.childNodes.length) : 0)
  }
  if (!range.collapsed) {
    // Range.intersectsNode alone includes the next paragraph when the selection *ends* at
    // offset zero in its first text node (common for Shift+Down / line selection).
    while (range.startContainer !== host && edge(range.startContainer, range.startOffset, true))
      range.setStartAfter(range.startContainer)
    while (range.endContainer !== host && edge(range.endContainer, range.endOffset, false))
      range.setEndBefore(range.endContainer)
    if (range.collapsed) return []
  }
  const point = range.startContainer
  let caret: Node | null = null
  if (range.collapsed) {
    caret =
      point instanceof Text
        ? point
        : (point.childNodes[range.startOffset] ?? point.lastChild ?? point)
    if (isBox(caret)) caret = caret.nextSibling ?? caret
  }
  function hits(node: Node): boolean {
    return caret
      ? node.contains(caret) || (caret === point && caret.contains(node))
      : range.intersectsNode(node)
  }
  const units: Unit[] = []
  function add(nodes: Node[], style: ManuscriptBlockStyle): void {
    if (nodes.some(hits)) units.push({ nodes, style })
  }
  function walk(parent: HTMLElement, context?: ManuscriptBlockStyle): void {
    let inline: Node[] = []
    function flush(): void {
      if (inline.length) add(inline, context ?? 'p')
      inline = []
    }
    for (const node of parent.childNodes) {
      if (!isBlock(node)) {
        if (!isBox(node)) inline.push(node)
        continue
      }
      flush()
      if (
        !hits(node) ||
        node.matches('table, hr, [data-markdown-source], [contenteditable="false"]')
      )
        continue
      const tag = node.localName
      if (tag === 'li') {
        const list = node.parentElement?.localName === 'ol' ? 'ol' : 'ul'
        walk(node, node.querySelector(`:scope > ${checkbox}`) ? 'task' : list)
      } else if (tag === 'blockquote') walk(node, indented(node) ? context : 'blockquote')
      else if (node.matches('ul,ol') || (tag === 'div' && Array.from(node.children).some(isBlock)))
        walk(node, context)
      else add([node], context ?? (tag === 'div' ? 'p' : (tag as ManuscriptBlockStyle)))
    }
    flush()
  }
  walk(host)
  return units
}

export function getBlockStyle(
  host: HTMLElement,
  range: Range
): ManuscriptBlockStyle | 'mixed' | null {
  const units = selectedUnits(host, range)
  if (!units.length) return null
  return units.some((unit) => unit.style !== units[0].style) ? 'mixed' : units[0].style
}

type IndentState = { indent: boolean; outdent: boolean }
type ListRun = {
  list: HTMLElement
  items: HTMLElement[]
  previous: HTMLElement | null
  owner: HTMLElement | null
}

// Null means this is not a list operation. A false result means a selection touches lists but
// cannot safely be moved as contiguous siblings (so don't fall back to Chromium's indent).
function listRun(host: HTMLElement, units: Unit[]): ListRun | null | false {
  if (!units.some((unit) => isList(unit.style))) return null
  const items: HTMLElement[] = []
  for (const unit of units) {
    const node = unit.nodes[0],
      el = node instanceof Element ? node : node.parentElement
    const li = el?.closest<HTMLElement>('li')
    // Descendants travel with an already selected parent, whatever their own list style.
    if (li && items.at(-1)?.contains(li)) continue
    if (!li || !isList(unit.style) || (items.length && items.at(-1)!.nextElementSibling !== li))
      return false
    items.push(li)
  }
  const first = items[0],
    list = first.parentElement
  if (!list?.matches('ul,ol')) return false
  let depth = 0
  for (let el: HTMLElement | null = list; el && el !== host; el = el.parentElement)
    if (el.matches('ul,ol')) depth++
  const previous = depth >= 8 ? null : first.previousElementSibling,
    owner = list.parentElement
  return {
    list,
    items,
    previous: previous instanceof HTMLLIElement ? previous : null,
    // If a loose item continues *after* this sublist, promotion would reorder that content.
    owner:
      owner instanceof HTMLLIElement &&
      owner.parentElement?.matches('ul,ol') &&
      !list.nextElementSibling
        ? owner
        : null
  }
}

type ParagraphIndent = { unit: Unit; line: HTMLElement | null; level: number }
function paragraphIndent(units: Unit[]): ParagraphIndent[] | null {
  if (!units.length || units.some((unit) => unit.style !== 'p')) return null
  return units.map((unit) => {
    const first = unit.nodes[0]
    const line = first instanceof HTMLElement && first.matches('p,div') ? first : null
    return { unit, line, level: Number(line?.dataset.manuscriptIndent ?? 0) }
  })
}

export function getManuscriptIndentState(host: HTMLElement, range: Range): IndentState | null {
  const units = selectedUnits(host, range),
    run = listRun(host, units)
  if (run !== null) return { indent: !!(run && run.previous), outdent: !!(run && run.owner) }
  const paragraphs = paragraphIndent(units)
  return paragraphs
    ? { indent: paragraphs.some((p) => p.level < 8), outdent: paragraphs.some((p) => p.level > 0) }
    : null
}

function indentParagraphs(
  host: HTMLElement,
  range: Range,
  paragraphs: ParagraphIndent[],
  step: number
): boolean {
  const start: Point = [range.startContainer, range.startOffset],
    end: Point = [range.endContainer, range.endOffset]
  const selection = host.ownerDocument.getSelection(),
    backwards =
      !range.collapsed && selection?.anchorNode === end[0] && selection.anchorOffset === end[1]
  const changes = paragraphs
    .filter((p) => p.level + step >= 0 && p.level + step <= 8)
    .map((p) => ({
      ...p,
      block: p.line ?? host.ownerDocument.createElement('p'),
      parent: p.unit.nodes[0].parentNode!
    }))
  if (!changes.length) return false
  function change(undo: boolean): void {
    for (const { line, block, unit, parent, level } of changes) {
      if (!line) {
        if (undo) {
          block.replaceWith(...block.childNodes)
          continue
        }
        parent.insertBefore(block, unit.nodes[0])
        block.append(...unit.nodes)
      }
      const value = undo ? level : level + step
      if (value) block.dataset.manuscriptIndent = String(value)
      else delete block.dataset.manuscriptIndent
    }
    const remap = (point: Point, last: boolean): Point => {
      if (!undo && changes.some((c) => !c.line && c.parent === point[0])) {
        const block = (last ? changes.at(-1)! : changes[0]).block
        return [block, last ? block.childNodes.length : 0]
      }
      return point
    }
    select(host, remap(start, false), remap(end, !range.collapsed), backwards)
  }
  return recordManuscriptEdit(host, { redo: () => change(false), undo: () => change(true) })
}

export function applyManuscriptIndent(
  host: HTMLElement,
  range: Range,
  direction: keyof IndentState
): boolean {
  const units = selectedUnits(host, range),
    run = listRun(host, units)
  if (run === null) {
    const paragraphs = paragraphIndent(units)
    return (
      !!paragraphs && indentParagraphs(host, range, paragraphs, direction === 'indent' ? 1 : -1)
    )
  }
  if (!run) return false
  const { items, list, previous, owner } = run
  const first = items[0],
    last = items.at(-1)!,
    next = last.nextSibling
  const selection = host.ownerDocument.getSelection()
  const backwards =
    !range.collapsed &&
    selection?.anchorNode === range.endContainer &&
    selection.anchorOffset === range.endOffset
  const start: Point = [range.startContainer, range.startOffset],
    end: Point = [range.endContainer, range.endOffset]
  // Keep text offsets and directional selections. A DOM node selection may instead have its
  // endpoint on the *old list*, which is no longer the parent of the moved items on redo.
  const body = (item: HTMLElement): HTMLElement =>
    item.querySelector<HTMLElement>(':scope > p,:scope > div') ?? item
  const inside = (p: Point): boolean => items.some((li) => li.contains(p[0]))
  const movedStart: Point = inside(start) ? start : [body(first), 0]
  const movedEnd: Point = range.collapsed
    ? movedStart
    : inside(end)
      ? end
      : [body(last), body(last).childNodes.length]
  function restore(undo: boolean): void {
    select(host, undo ? start : movedStart, undo ? end : movedEnd, backwards)
  }
  if (direction === 'indent') {
    if (!previous) return false
    const trailing = previous.lastElementChild
    const existing =
      trailing instanceof HTMLElement && trailing.tagName === list.tagName ? trailing : null
    const nested = existing ?? host.ownerDocument.createElement(list.localName)
    return recordManuscriptEdit(host, {
      redo() {
        if (!existing) previous.append(nested)
        nested.append(...items)
        restore(false)
      },
      undo() {
        for (const item of items) list.insertBefore(item, next)
        if (!existing) nested.remove()
        restore(true)
      }
    })
  }
  if (!owner) return false
  const outer = owner.parentElement!,
    afterOwner = owner.nextSibling,
    listAnchor = list.nextSibling
  // Keep reading order. Following siblings become children of the last promoted item, just
  // as with a one-level outline promotion. Preceding siblings stay under the original owner.
  const tail: ChildNode[] = []
  for (let n = next; n; n = n.nextSibling) tail.push(n)
  const suffix = list.cloneNode(false) as HTMLElement
  if (list instanceof HTMLOListElement && tail.length)
    suffix.setAttribute(
      'start',
      String(list.start + Array.prototype.indexOf.call(list.children, last) + 1)
    )
  return recordManuscriptEdit(host, {
    redo() {
      if (tail.length) {
        suffix.append(...tail)
        last.append(suffix)
      }
      for (const item of items) outer.insertBefore(item, afterOwner)
      if (!list.childElementCount) list.remove()
      restore(false)
    },
    undo() {
      if (!list.parentNode) owner.insertBefore(list, listAnchor)
      list.append(...items, ...tail)
      suffix.remove()
      restore(true)
    }
  })
}

// Each operation replaces only affected roots and retains the original node objects for undo.
// This also preserves the codec's per-root WeakMap provenance on undo. Unchanged roots (tables
// in particular) stay mounted. Clones are inert DOM built from the editor, never parsed HTML.
type Patch = { before: Node[]; after: Node[]; anchor: ChildNode | null }
type Part = { node: Node; converted: boolean }
type Point = [Node, number]
function readPoint(node: Node, offset: number): Point {
  return [node, offset]
}
function select(host: HTMLElement, start: Point, end: Point, backwards: boolean): void {
  host.focus({ preventScroll: true })
  const sel = host.ownerDocument.getSelection()
  if (!sel || !host.contains(start[0]) || !host.contains(end[0])) return
  const a = backwards ? end : start,
    b = backwards ? start : end
  sel.setBaseAndExtent(a[0], a[1], b[0], b[1])
}

export function applyBlockStyle(
  host: HTMLElement,
  range: Range,
  style: ManuscriptBlockStyle,
  options: { removeTrigger?: boolean } = {}
): boolean {
  if (!host.contains(range.commonAncestorContainer)) return false
  if (
    options.removeTrigger &&
    (!/^\/[^/\r\n]{0,64}$/u.test(range.toString()) ||
      range.startContainer !== range.endContainer ||
      !(range.startContainer instanceof Text))
  )
    return false
  const selected = selectedUnits(host, range).filter(
    (unit) => unit.style !== style || options.removeTrigger
  )
  if (!selected.length) return false
  const doc = host.ownerDocument
  const create = (tag: string): HTMLElement => doc.createElement(tag)
  const sel = doc.getSelection()
  const collapsed = range.collapsed
  const backwards =
    !collapsed && sel?.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset
  const beforeStart = readPoint(range.startContainer, range.startOffset),
    beforeEnd = readPoint(range.endContainer, range.endOffset)
  const originalEndpoints = [beforeStart, beforeEnd]
  const afterEndpoints: (Point | undefined)[] = []
  const starts = new Map<Node, Unit>(),
    dirty = new Set<Node>()
  for (const unit of selected) {
    starts.set(unit.nodes[0], unit)
    for (const node of unit.nodes)
      for (let n: Node | null = node; n && n !== host && !dirty.has(n); n = n.parentNode)
        dirty.add(n)
  }
  function clone(node: Node): Node {
    const copy = node.cloneNode(true)
    if (node instanceof HTMLLIElement) originalItems.set(copy, node)
    originalEndpoints.forEach(([end, offset], i) => {
      if (!node.contains(end)) return
      const path: number[] = []
      for (let n = end; n !== node; n = n.parentNode!)
        path.push(Array.prototype.indexOf.call(n.parentNode!.childNodes, n))
      let leaf = copy
      for (const index of path.reverse()) leaf = leaf.childNodes[index]
      afterEndpoints[i] = [leaf, options.removeTrigger ? beforeStart[1] : offset]
      if (options.removeTrigger && i === 0 && leaf instanceof Text)
        leaf.deleteData(beforeStart[1], beforeEnd[1] - beforeStart[1])
    })
    return copy
  }
  let first: Node | undefined, last: Node | undefined
  function format(unit: Unit): HTMLElement {
    const [source] = unit.nodes
    const line = isBlock(source) ? Array.from(source.childNodes) : unit.nodes
    const content = create(style === 'pre' || isList(style) || style === 'blockquote' ? 'p' : style)
    content.append(...line.map(clone))
    if (
      source instanceof HTMLElement &&
      source.matches('pre') &&
      content.firstElementChild?.matches('code')
    )
      content.firstElementChild.replaceWith(...content.firstElementChild.childNodes)
    if (source instanceof HTMLElement && source.style.textAlign)
      content.style.textAlign = source.style.textAlign
    // Preserve marked text and inert links when converting to/from pre. The codec serializes
    // pre as plain text. Use white-space:pre-wrap instead of flattening embedded BRs to text.
    const body = style === 'pre' ? create('pre') : content
    if (style === 'pre') body.append(...content.childNodes)
    if (!body.textContent && !body.querySelector('br')) body.append(create('br'))
    if (isBlock(source))
      originalEndpoints.forEach(([node, offset], i) => {
        if (node === source) afterEndpoints[i] = [body, Math.min(offset, body.childNodes.length)]
      })
    first ??= body
    last = body
    if (!isList(style) && style !== 'blockquote') return body
    const wrapper = create(style === 'task' ? 'ul' : style)
    if (style === 'blockquote') wrapper.append(body)
    else {
      const li = create('li')
      li.append(body)
      if (style === 'task') addTaskCheckbox(li, false, host.dataset.taskLabel)
      wrapper.append(li)
    }
    return wrapper
  }
  function merge(out: Part[], item: Part): void {
    const prev = out.at(-1)
    if (
      prev?.converted &&
      item.converted &&
      (isList(style) || style === 'blockquote') &&
      prev.node instanceof HTMLElement &&
      item.node instanceof HTMLElement &&
      prev.node.tagName === item.node.tagName
    )
      prev.node.append(...item.node.childNodes)
    else out.push(item)
  }
  function transformChildren(parent: Node): Part[] {
    const out: Part[] = []
    for (let item = parent.firstChild; item;) {
      const unit = starts.get(item)
      if (unit) {
        merge(out, { node: format(unit), converted: true })
        item = unit.nodes.at(-1)!.nextSibling
      } else {
        const next = item.nextSibling
        for (const p of transform(item)) merge(out, p)
        item = next
      }
    }
    return out
  }
  function transform(node: Node): Part[] {
    if (!dirty.has(node) || !(node instanceof HTMLElement))
      return [{ node: clone(node), converted: false }]
    const unit = starts.get(node)
    if (unit) return [{ node: format(unit), converted: true }]
    const parts = transformChildren(node),
      out: Part[] = []
    let shell: HTMLElement | null = null
    const box = node.matches('li')
      ? node.querySelector<HTMLInputElement>(`:scope > ${checkbox}`)
      : null
    // Split a structural ancestor only around converted descendants. Numbered suffixes retain
    // their original ordinal; a nested list after a promoted parent item stays a list, not text.
    for (const part of parts) {
      if (isBox(part.node)) continue
      if (part.converted && !indented(node)) {
        shell = null
        merge(out, part)
        continue
      }
      if (node.matches('ol,ul') && !(part.node instanceof HTMLElement && part.node.matches('li'))) {
        shell = null
        out.push(part)
        continue
      }
      if (!shell) {
        shell = node.cloneNode(false) as HTMLElement
        if (node instanceof HTMLOListElement && part.node instanceof HTMLElement) {
          const textOwner = originalItems.get(part.node)
          const index = textOwner ? Array.prototype.indexOf.call(node.children, textOwner) : 0
          if (index > 0) shell.setAttribute('start', String(node.start + index))
        }
        out.push({ node: shell, converted: false })
        if (node.matches('li')) originalItems.set(shell, node)
      }
      shell.append(part.node)
      if (
        node.matches('li') &&
        box &&
        !shell.querySelector(`:scope > ${checkbox}`) &&
        !shell.firstElementChild?.matches('ol,ul,table')
      )
        shell.prepend(box.cloneNode(true))
    }
    // A selected parent item followed by an unselected sublist must not leave a phantom bullet.
    if (node.matches('li'))
      for (const p of out)
        if (
          !p.converted &&
          p.node instanceof HTMLElement &&
          p.node.matches('li') &&
          p.node.childNodes.length === 1 &&
          p.node.firstElementChild?.matches('ol,ul')
        )
          p.node = p.node.firstElementChild
    return out
  }
  const originalItems = new WeakMap<Node, HTMLElement>()
  const patches: Patch[] = []
  for (let node = host.firstChild; node;) {
    if (!dirty.has(node)) {
      node = node.nextSibling
      continue
    }
    const before: Node[] = [],
      parts: Part[] = []
    while (node && dirty.has(node)) {
      const unit = starts.get(node)
      if (unit) {
        before.push(...unit.nodes)
        merge(parts, { node: format(unit), converted: true })
        node = unit.nodes.at(-1)!.nextSibling
      } else {
        before.push(node)
        for (const p of transform(node)) merge(parts, p)
        node = node.nextSibling
      }
    }
    patches.push({ before, after: parts.map((p) => p.node), anchor: node })
  }
  function swap(undo: boolean): void {
    for (const patch of patches) {
      const [from, to] = undo ? [patch.after, patch.before] : [patch.before, patch.after]
      for (const n of from) if (n.parentNode === host) host.removeChild(n)
      for (const n of to)
        host.insertBefore(n, patch.anchor?.parentNode === host ? patch.anchor : null)
    }
    if (undo) select(host, beforeStart, beforeEnd, backwards)
    else {
      const resolve = (i: number): Point => {
        const mapped = afterEndpoints[i]
        if (mapped && host.contains(mapped[0])) return mapped
        const old = originalEndpoints[i]
        if (old[0] !== host && host.contains(old[0])) return old
        return i === 0 || collapsed ? [first!, 0] : [last!, last!.childNodes.length]
      }
      const start = resolve(0)
      select(host, start, options.removeTrigger ? start : resolve(1), backwards)
    }
  }
  return recordManuscriptEdit(host, { redo: () => swap(false), undo: () => swap(true) })
}

/** Native checkbox pre-activation has already flipped `.checked` when click bubbles. Mirror it
 * into the attribute for exact-source provenance and native-history replay; do not cancel the
 * click on success (Chromium would roll back the checked property at the end of dispatch). */
export function handleTaskCheckboxClick(host: HTMLElement, event: MouseEvent): boolean {
  const box = event.target
  if (
    event.defaultPrevented ||
    !(box instanceof HTMLInputElement) ||
    !isBox(box) ||
    !host.contains(box) ||
    box.parentElement?.localName !== 'li'
  )
    return false
  const previous = box.defaultChecked,
    next = box.checked
  if (previous === next) return false
  function set(checked: boolean): void {
    const input = box as HTMLInputElement
    input.defaultChecked = input.checked = checked
    input.focus({ preventScroll: true })
  }
  if (recordManuscriptEdit(host, { redo: () => set(next), undo: () => set(previous) })) return true
  event.preventDefault()
  return false
}
