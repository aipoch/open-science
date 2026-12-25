import type { EditorView } from '@codemirror/view'
import type {
  PdfTextSelector,
  TextAnnotationAnchor
} from '../../../../../shared/annotation-contract'

// CodeMirror only mounts the visible lines. Resolve quotes against the document,
// then materialize a DOM range only when its text is actually on screen.
const sourceViews = new WeakMap<HTMLElement, EditorView>()
export const registerSourceView = (view: EditorView): (() => void) => {
  sourceViews.set(view.contentDOM, view)
  return () => {
    sourceViews.delete(view.contentDOM)
  }
}
const sourceView = (surface: HTMLElement): EditorView | undefined => {
  const content = surface.querySelector<HTMLElement>('.cm-content')
  return content ? sourceViews.get(content) : undefined
}

// DOM Range.toString() drops the boundaries between CodeMirror lines.
export const sourceRangeText = (surface: HTMLElement, range: Range): string | undefined => {
  const view = sourceView(surface)
  if (!view) return undefined
  if (!view.contentDOM.contains(range.commonAncestorContainer)) return ''
  return view.state.sliceDoc(
    view.posAtDOM(range.startContainer, range.startOffset),
    view.posAtDOM(range.endContainer, range.endOffset)
  )
}

const collectSurfaceTextNodes = (surface: HTMLElement): Text[] => {
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text)
  }
  return nodes
}

const concatenatedText = (nodes: readonly Text[]): string => nodes.map((node) => node.data).join('')

const rangeStartInSurfaceText = (nodes: readonly Text[], range: Range): number | undefined => {
  let offset = 0
  for (const node of nodes) {
    if (range.startContainer === node) return offset + range.startOffset
    offset += node.data.length
  }

  const startContainer = range.startContainer
  if (startContainer.nodeType !== Node.ELEMENT_NODE) return undefined
  const child = startContainer.childNodes[range.startOffset] ?? startContainer.lastChild
  if (!child) return undefined
  offset = 0
  for (const node of nodes) {
    if (child === node || (child instanceof Element && child.contains(node))) return offset
    offset += node.data.length
  }
  return undefined
}

const rangeForTextOccurrence = (
  surface: HTMLElement,
  quote: string,
  occurrence = 0
): Range | undefined => {
  const view = sourceView(surface)
  const nodes = view ? [] : collectSurfaceTextNodes(surface)
  const text = view ? view.state.doc.toString() : concatenatedText(nodes)
  let start = -1
  let from = 0
  for (let index = 0; index <= occurrence; index += 1) {
    start = text.indexOf(quote, from)
    if (start < 0) return undefined
    from = start + quote.length
  }
  const end = start + quote.length
  if (view) {
    if (!view.visibleRanges.some((r) => r.from <= start && r.to >= end)) return undefined
    const a = view.domAtPos(start),
      b = view.domAtPos(end)
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    return range
  }
  let offset = 0
  let startNode: Text | undefined
  let endNode: Text | undefined
  let startOffset = 0
  let endOffset = 0
  for (const node of nodes) {
    const nextOffset = offset + node.data.length
    if (!startNode && start >= offset && start < nextOffset) {
      startNode = node
      startOffset = start - offset
    }
    if (!endNode && end >= offset && end <= nextOffset) {
      endNode = node
      endOffset = end - offset
      break
    }
    offset = nextOffset
  }
  if (!startNode || !endNode) return undefined
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  return range
}

const surfacePosition = (
  surface: HTMLElement,
  range: Range
): { text: string; start: number | undefined } => {
  const view = sourceView(surface)
  if (view)
    return {
      text: view.state.doc.toString(),
      start: view.contentDOM.contains(range.commonAncestorContainer)
        ? view.posAtDOM(range.startContainer, range.startOffset)
        : undefined
    }
  const nodes = collectSurfaceTextNodes(surface)
  return { text: concatenatedText(nodes), start: rangeStartInSurfaceText(nodes, range) }
}

const quoteOccurrenceForRange = (surface: HTMLElement, quote: string, range: Range): number => {
  const { text, start } = surfacePosition(surface, range)
  if (start === undefined) return 0
  let occurrence = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(quote, from)
    if (index < 0 || index >= start) return occurrence
    occurrence += 1
    from = index + quote.length
  }
}

type TextAnnotationRangeTarget = Readonly<{
  id: string
  quote: string
  anchor?: TextAnnotationAnchor
}>

const rangeBelongsToSurface = (range: Range, surface: HTMLElement): boolean => {
  const ancestor = range.commonAncestorContainer
  const contained = ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentNode : ancestor
  return contained !== null && surface.contains(contained)
}

const textAnnotationAnchorForRange = (
  surface: HTMLElement,
  range: Range
): TextAnnotationAnchor | undefined => {
  const { text, start: rawStart } = surfacePosition(surface, range)
  const rawQuote = sourceRangeText(surface, range) ?? range.toString()
  const quote = rawQuote.trim()
  if (rawStart === undefined || !quote) return undefined
  const start = rawStart + rawQuote.indexOf(quote)
  const end = start + quote.length
  if (text.slice(start, end) !== quote) return undefined
  const prefix = text.slice(Math.max(0, start - PDF_TEXT_CONTEXT_LENGTH), start)
  const suffix = text.slice(end, end + PDF_TEXT_CONTEXT_LENGTH)
  return { position: { start, end }, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) }
}

const resolveTextAnnotationRange = (
  surface: HTMLElement,
  annotation: TextAnnotationRangeTarget
): Range | undefined => {
  const text =
    sourceView(surface)?.state.doc.toString() ?? concatenatedText(collectSurfaceTextNodes(surface))
  const { quote, anchor } = annotation
  if (!quote) return undefined
  const matches: { start: number; occurrence: number }[] = []
  for (
    let start = text.indexOf(quote);
    start >= 0;
    start = text.indexOf(quote, start + quote.length)
  ) {
    matches.push({ start, occurrence: matches.length })
  }
  const contextual = anchor
    ? matches.filter(
        ({ start }) =>
          (anchor.prefix === undefined || text.slice(0, start).endsWith(anchor.prefix)) &&
          (anchor.suffix === undefined ||
            text.slice(start + quote.length).startsWith(anchor.suffix))
      )
    : []
  const match =
    (anchor && contextual.find(({ start }) => start === anchor.position.start)) ||
    (contextual.length === 1 ? contextual[0] : matches.length === 1 ? matches[0] : undefined)
  return match ? rangeForTextOccurrence(surface, quote, match.occurrence) : undefined
}

const reconcileTextAnnotationRanges = (
  surface: HTMLElement,
  annotations: readonly TextAnnotationRangeTarget[],
  existing: ReadonlyMap<string, Range>
): Map<string, Range> => {
  const next = new Map<string, Range>()
  for (const annotation of annotations) {
    const exact = existing.get(annotation.id)
    const range =
      exact &&
      rangeBelongsToSurface(exact, surface) &&
      (sourceRangeText(surface, exact) ?? exact.toString()) === annotation.quote
        ? exact
        : resolveTextAnnotationRange(surface, annotation)
    if (range) next.set(annotation.id, range)
  }
  return next
}

const retargetTextAnnotationRange = (
  surface: HTMLElement,
  quote: string,
  existing?: Range,
  occurrence = 0
): Range | undefined => {
  if (
    existing &&
    !existing.collapsed &&
    rangeBelongsToSurface(existing, surface) &&
    (sourceRangeText(surface, existing) ?? existing.toString()) === quote
  ) {
    return existing
  }
  return rangeForTextOccurrence(surface, quote, occurrence)
}

const PDF_TEXT_CONTEXT_LENGTH = 64

type ClippedPdfSelectionRect = Readonly<{
  left: number
  top: number
  right: number
  bottom: number
}>

const mergePdfSelectionRects = (
  rects: readonly DOMRect[],
  page: DOMRect
): readonly ClippedPdfSelectionRect[] => {
  const clipped = rects
    .flatMap((rect): ClippedPdfSelectionRect[] => {
      const left = Math.max(page.left, rect.left)
      const top = Math.max(page.top, rect.top)
      const right = Math.min(page.right || page.left + page.width, rect.right)
      const bottom = Math.min(page.bottom || page.top + page.height, rect.bottom)
      return right - left > 0.5 && bottom - top > 0.5 ? [{ left, top, right, bottom }] : []
    })
    .sort((left, right) => left.top - right.top || left.left - right.left)

  const merged: ClippedPdfSelectionRect[] = []
  for (const rect of clipped) {
    const previous = merged.at(-1)
    if (previous) {
      const overlap = Math.min(previous.bottom, rect.bottom) - Math.max(previous.top, rect.top)
      const minHeight = Math.min(previous.bottom - previous.top, rect.bottom - rect.top)
      const gap = rect.left - previous.right
      if (overlap >= minHeight * 0.6 && gap <= Math.max(minHeight, 2)) {
        merged[merged.length - 1] = {
          left: Math.min(previous.left, rect.left),
          top: Math.min(previous.top, rect.top),
          right: Math.max(previous.right, rect.right),
          bottom: Math.max(previous.bottom, rect.bottom)
        }
        continue
      }
    }
    merged.push(rect)
  }
  return merged
}

const pdfTextSelectorForRange = (
  surface: HTMLElement,
  range: Range,
  pageNumber: number,
  extractorVersion: string,
  pageSurface: HTMLElement = surface
): PdfTextSelector | undefined => {
  const nodes = collectSurfaceTextNodes(surface)
  const text = concatenatedText(nodes)
  const start = rangeStartInSurfaceText(nodes, range)
  const exact = range.toString()
  const page = pageSurface.getBoundingClientRect()
  if (
    start === undefined ||
    !exact ||
    text.slice(start, start + exact.length) !== exact ||
    page.width <= 0 ||
    page.height <= 0
  ) {
    return undefined
  }
  const quads = mergePdfSelectionRects(Array.from(range.getClientRects()), page).map((rect) => ({
    x: (rect.left - page.left) / page.width,
    y: (rect.top - page.top) / page.height,
    width: (rect.right - rect.left) / page.width,
    height: (rect.bottom - rect.top) / page.height
  }))
  if (quads.length === 0) return undefined
  const end = start + exact.length
  const prefix = text.slice(Math.max(0, start - PDF_TEXT_CONTEXT_LENGTH), start)
  const suffix = text.slice(end, end + PDF_TEXT_CONTEXT_LENGTH)
  return {
    kind: 'text',
    pageNumber,
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    position: { start, end },
    quads,
    extractorVersion
  }
}

export {
  pdfTextSelectorForRange,
  quoteOccurrenceForRange,
  rangeForTextOccurrence,
  reconcileTextAnnotationRanges,
  retargetTextAnnotationRange,
  textAnnotationAnchorForRange
}
