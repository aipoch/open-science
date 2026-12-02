// All measurements are in renderer CSS pixels. The two adornments are siblings of the
// scrollport, never children of contenteditable (including while copying or saving).
export function editorRange(host: HTMLElement): Range | null {
  const selection = host.ownerDocument.getSelection()
  if (!selection?.rangeCount) return null
  const range = selection.getRangeAt(0)
  return host.contains(range.commonAncestorContainer) ? range : null
}

export function blockAt(host: HTMLElement, range: Range): Element {
  const node = range.startContainer
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  const block = element?.closest('p, div, h1, h2, h3, h4, h5, h6, li, blockquote, pre')
  return block && host.contains(block) ? block : host
}

// Empty editable paragraphs in Chromium may contain a placeholder BR inside retained marks.
// Stop at the first non-empty node; never read the entire editor's textContent on a caret move.
function blank(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return !node.nodeValue
  if (!(node instanceof HTMLElement) || !node.matches('br, b, strong, em, i, s, strike, del, span'))
    return false
  return Array.from(node.childNodes).every(blank)
}

export function positionPlaceholder(
  host: HTMLElement,
  range: Range,
  hint: HTMLElement,
  port: HTMLElement
): void {
  // Chromium can place the caret on the host rather than inside its only empty paragraph.
  let block = blockAt(host, range)
  if (block === host && host.childNodes.length === 1 && host.firstElementChild?.matches('p, div')) {
    block = host.firstElementChild
  }
  if (
    !block.matches('p, div') ||
    block.closest('li, blockquote, pre') ||
    block.childNodes.length > 2 ||
    !Array.from(block.childNodes).every(blank)
  ) {
    hint.hidden = true
    return
  }
  const viewport = port.getBoundingClientRect()
  const bounds = block.getBoundingClientRect()
  const style = getComputedStyle(block)
  const x = bounds.left + parseFloat(style.paddingLeft || '0')
  const y = bounds.top + parseFloat(style.paddingTop || '0')
  hint.hidden = y < viewport.top || y >= viewport.bottom
  hint.style.left = `${x - viewport.left}px`
  hint.style.top = `${y - viewport.top}px`
}

function endpoint(range: Range, start: boolean): DOMRect {
  const point = range.cloneRange()
  point.collapse(start)
  return point.getBoundingClientRect()
}

export function positionToolbar(range: Range, tools: HTMLElement, viewport: DOMRect): void {
  // Measuring every client rect of a multi-page selection scales with the document. Caret
  // endpoints suffice, except for node-boundary selections (e.g. selectNodeContents).
  let first = endpoint(range, true)
  let last = endpoint(range, false)
  if (!first.height || !last.height) first = last = range.getBoundingClientRect()
  const top = Math.max(first.top, viewport.top)
  const bottom = Math.min(last.bottom, viewport.bottom)
  if (bottom <= top || viewport.width <= 0) {
    tools.hidden = true
    return
  }
  tools.hidden = false
  const { width, height } = tools.getBoundingClientRect()
  const gap = 6
  const center =
    first.top === last.top
      ? (first.left + last.right) / 2
      : first.top >= viewport.top
        ? (first.left + first.right) / 2
        : viewport.left + viewport.width / 2
  const x = Math.max(
    gap,
    Math.min(center - viewport.left - width / 2, viewport.width - width - gap)
  )
  const above = top - viewport.top - height - gap
  const below = bottom - viewport.top + gap
  const y = above >= gap ? above : below + height <= viewport.height - gap ? below : gap
  tools.style.left = `${x}px`
  tools.style.top = `${y}px`
}
