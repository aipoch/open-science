import { recordManuscriptEdit } from './block-move-history'

const linkSelector = 'span[data-markdown-link]'
const elementAt = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement

function selectedTexts(range: Range): Text[] {
  const root = range.commonAncestorContainer
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
  })
  const result: Text[] = []
  for (let node = root instanceof Text ? root : walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) continue
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : node.length
    if (start < end) result.push(node)
  }
  return result
}

export function linkAt(range: Range): HTMLElement | null {
  const ancestor = elementAt(range.commonAncestorContainer)?.closest<HTMLElement>(linkSelector)
  if (ancestor) return ancestor
  // Formatting may split a single logical link across multiple differently styled text runs.
  const first = elementAt(range.startContainer)?.closest<HTMLElement>(linkSelector)
  if (
    !first ||
    elementAt(range.endContainer)?.closest<HTMLElement>(linkSelector)?.dataset.markdownLink !==
      first.dataset.markdownLink
  )
    return null
  return selectedTexts(range).every(
    (text) =>
      text.parentElement?.closest<HTMLElement>(linkSelector)?.dataset.markdownLink ===
      first.dataset.markdownLink
  )
    ? first
    : null
}

// Each toolbar insertion can span several inline marks. Give its pieces one identity so a
// hover action edits that link, not every unrelated occurrence of the same destination.
export function manuscriptLinkRange(host: HTMLElement, link: HTMLElement): Range | null {
  if (!host.contains(link) || !link.matches(linkSelector)) return null
  const range = host.ownerDocument.createRange()
  range.selectNodeContents(link)
  const group = link.dataset.manuscriptLinkGroup
  if (!group) return range
  const peers = Array.from(
    host.querySelectorAll<HTMLElement>('[data-manuscript-link-group]')
  ).filter(
    (node) =>
      node.dataset.manuscriptLinkGroup === group &&
      node.dataset.markdownLink === link.dataset.markdownLink
  )
  if (peers.length > 1) {
    const expanded = range.cloneRange()
    expanded.setStart(peers[0], 0)
    expanded.setEnd(peers[peers.length - 1], peers[peers.length - 1].childNodes.length)
    if (
      selectedTexts(expanded).every(
        (text) =>
          text.parentElement?.closest<HTMLElement>(linkSelector)?.dataset.manuscriptLinkGroup ===
          group
      )
    )
      return expanded
  }
  return range
}

export function validLink(value: string): boolean {
  try {
    if (/[\s\\<>]/u.test(value)) return false
    const url = new URL(value)
    if (url.protocol === 'mailto:') return /^[^@/?#]+@[^@/?#]+$/u.test(url.pathname)
    return /^https?:\/\/[^/?#]/i.test(value) && Boolean(url.hostname)
  } catch {
    return false
  }
}

// Keep links inert, including while editing. Wrap selected text runs rather than flattening
// formatted text or pulling sibling blocks into one inline element. Undo restores original nodes.
export function editManuscriptLink(host: HTMLElement, range: Range, url: string | null): boolean {
  if (
    range.collapsed ||
    !host.contains(range.commonAncestorContainer) ||
    (url !== null && !validLink(url))
  )
    return false
  const doc = host.ownerDocument
  function select(first: Node, start: number, last: Node, end: number): void {
    host.focus({ preventScroll: true })
    doc.getSelection()?.setBaseAndExtent(first, start, last, end)
  }
  const original = [
    range.startContainer,
    range.startOffset,
    range.endContainer,
    range.endOffset
  ] as const
  const link = linkAt(range)
  if (link) {
    const links = Array.from(
      new Set(
        selectedTexts(range).map((text) => text.parentElement!.closest<HTMLElement>(linkSelector)!)
      )
    )
    const previous = links.map((node) => ({
      node,
      url: node.dataset.markdownLink!,
      title: node.dataset.markdownTitle
    }))
    if (url === link.dataset.markdownLink) {
      select(...original)
      return true
    }
    return recordManuscriptEdit(host, {
      redo() {
        for (const node of links) {
          if (url === null) delete node.dataset.markdownLink
          else node.dataset.markdownLink = url
          delete node.dataset.markdownTitle
        }
        select(...original)
      },
      undo() {
        for (const { node, url, title } of previous) {
          node.dataset.markdownLink = url
          if (title !== undefined) node.dataset.markdownTitle = title
        }
        select(...original)
      }
    })
  }
  if (url === null) return false
  const group = crypto.randomUUID()
  const parts: { source: Text; nodes: Node[]; label: Text }[] = []
  for (const node of selectedTexts(range)) {
    const from = node === range.startContainer ? range.startOffset : 0
    const to = node === range.endContainer ? range.endOffset : node.length
    if (from >= to) continue
    // A selection crossing an existing link is ambiguous: never nest links or silently retarget it.
    if (node.parentElement?.closest(`${linkSelector},[contenteditable="false"]`)) return false
    const span = doc.createElement('span')
    span.dataset.manuscriptLinkGroup = group
    span.dataset.markdownLink = url
    const label = doc.createTextNode(node.substringData(from, to - from))
    span.append(label)
    const nodes: Node[] = [span]
    if (from) nodes.unshift(doc.createTextNode(node.substringData(0, from)))
    if (to < node.length) nodes.push(doc.createTextNode(node.data.slice(to)))
    parts.push({ source: node, nodes, label })
  }
  if (!parts.length) return false
  return recordManuscriptEdit(host, {
    redo() {
      for (const { source, nodes } of parts) source.replaceWith(...nodes)
      const last = parts[parts.length - 1].label
      select(parts[0].label, 0, last, last.length)
    },
    undo() {
      for (const { source, nodes } of parts) {
        nodes[0].parentNode!.insertBefore(source, nodes[0])
        for (const node of nodes) node.parentNode!.removeChild(node)
      }
      select(...original)
    }
  })
}
