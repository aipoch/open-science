import type { ComparisonRow } from '@/components/source-editor/comparison'
import { sourceDocument, type SourceDocument } from '@/components/source-editor/source-document'
import type {
  PdfTextSelector,
  TextAnnotationAnchor
} from '../../../../../shared/annotation-contract'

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
  occurrence = 0,
  offscreenRange?: Range
): Range | undefined => {
  const model = sourceDocument(surface)
  const nodes = model ? [] : collectSurfaceTextNodes(surface)
  const text = model?.text ?? concatenatedText(nodes)
  let start = -1
  let from = 0
  for (let index = 0; index <= occurrence; index += 1) {
    start = text.indexOf(quote, from)
    if (start < 0) return undefined
    from = start + 1
  }
  const end = start + quote.length
  // A missing occurrence invalidates the draft. A missing DOM line only means that
  // CodeMirror virtualized it. Retain an open draft until its range can be rebuilt.
  if (model) return model.range(start, end) ?? offscreenRange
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

const quoteOccurrenceForRange = (surface: HTMLElement, quote: string, range: Range): number => {
  const model = sourceDocument(surface)
  const nodes = model ? [] : collectSurfaceTextNodes(surface)
  const start = model ? model.offsets(range)?.from : rangeStartInSurfaceText(nodes, range)
  if (start === undefined || !quote) return 0
  const text = model?.text ?? concatenatedText(nodes)
  let occurrence = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(quote, from)
    if (index < 0 || index >= start) return occurrence
    occurrence += 1
    from = index + 1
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
  const model = sourceDocument(surface)
  const offsets = model?.offsets(range)
  if (model && !offsets) return
  const nodes = model ? [] : collectSurfaceTextNodes(surface)
  const text = model?.text ?? concatenatedText(nodes)
  const rawStart = offsets?.from ?? rangeStartInSurfaceText(nodes, range)
  const rawQuote = offsets ? text.slice(offsets.from, offsets.to) : range.toString()
  const quote = rawQuote.trim()
  if (rawStart === undefined || !quote) return undefined
  const start = rawStart + rawQuote.indexOf(quote)
  const end = start + quote.length
  if (text.slice(start, end) !== quote) return undefined
  const prefix = text.slice(Math.max(0, start - PDF_TEXT_CONTEXT_LENGTH), start)
  const suffix = text.slice(end, end + PDF_TEXT_CONTEXT_LENGTH)
  return {
    position: { start, end },
    ...(model?.sourcePage ? { sourcePage: model.sourcePage } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {})
  }
}

// Legacy tool annotations counted the signs, CRs and blank placeholders in DOM text.
// Match that original anchor exactly before mapping both endpoints to the LF document.
function legacyDiffRange(
  model: SourceDocument,
  quote: string,
  anchor: TextAnnotationAnchor
): { start: number; end: number } | undefined {
  if (!model.comparisonRows) return
  const { start, end } = anchor.position
  let text = ''
  let from: number | undefined
  let to: number | undefined
  let offset = 0
  let previous: ComparisonRow | undefined
  for (const row of model.comparisonRows) {
    // The old DOM split only at LF. A standalone CR stayed inside the same text node.
    const continuation = previous?.ending === '\r' && previous.kind === row.kind
    if (!continuation) text += row.kind === 'added' ? '+' : '−'
    const base = text.length
    if (start >= base && start < base + row.text.length) from = offset + start - base
    if (end > base && end <= base + row.text.length) to = offset + end - base
    text += row.text + (row.ending.startsWith('\r') ? '\r' : '') || (continuation ? '' : ' ')
    previous = row
    offset += row.text.length + 1
  }
  if (
    from === undefined ||
    to === undefined ||
    text.slice(start, end) !== quote ||
    (!anchor.prefix && !anchor.suffix) ||
    (anchor.prefix && !text.slice(0, start).endsWith(anchor.prefix)) ||
    (anchor.suffix && !text.slice(end).startsWith(anchor.suffix))
  )
    return
  return { start: from, end: to }
}
// Previous readers indexed line number text and used a nonbreaking space for blank rows.
// Only recover an old coordinate when the original context identifies one source row.
function legacyPosition(
  model: SourceDocument,
  quote: string,
  anchor: TextAnnotationAnchor
): number | undefined {
  if (model.comparisonRows) return
  const doc = model.text.split('\n')
  let from = 0
  const rows = []
  let text = ''
  for (let n = 1; n <= doc.length; n++) {
    const line = { from, text: doc[n - 1] }
    from += line.text.length + 1
    text += String(model.firstLine + n - 1)
    rows.push({ offset: text.length, line })
    text += line.text || '\u00a0'
  }
  const result: number[] = []
  for (const { offset, line } of rows) {
    for (let pos = line.text.indexOf(quote); pos >= 0; pos = line.text.indexOf(quote, pos + 1)) {
      const start = offset + pos
      const end = start + quote.length
      if (anchor.prefix && !text.slice(0, start).endsWith(anchor.prefix)) continue
      if (anchor.suffix && !text.slice(end).startsWith(anchor.suffix)) continue
      if (!anchor.prefix && !anchor.suffix) continue
      result.push(line.from + pos)
    }
  }
  return result.length === 1 ? result[0] : undefined
}

const resolveTextPosition = (
  surface: HTMLElement,
  annotation: TextAnnotationRangeTarget
): { start: number; end?: number; occurrence: number } | undefined => {
  const model = sourceDocument(surface)
  const text = model?.text ?? concatenatedText(collectSurfaceTextNodes(surface))
  const { quote, anchor } = annotation
  if (!quote) return undefined
  const page = anchor?.sourcePage
  if (
    page &&
    (page.firstLine !== model?.sourcePage?.firstLine ||
      page.byteStart !== model?.sourcePage?.byteStart)
  )
    return
  const matches: { start: number; occurrence: number }[] = []
  for (let start = text.indexOf(quote); start >= 0; start = text.indexOf(quote, start + 1)) {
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
  // A unique match on a displayed slice is not evidence of uniqueness across the file.
  const requireContext = model && (anchor?.prefix || anchor?.suffix)
  const match =
    (anchor && contextual.find(({ start }) => start === anchor.position.start)) ||
    (contextual.length === 1
      ? contextual[0]
      : !requireContext && matches.length === 1
        ? matches[0]
        : undefined)
  if (match || !anchor || !model) return match
  const diff = legacyDiffRange(model, quote, anchor)
  if (diff) return { ...diff, occurrence: 0 }
  const legacy = legacyPosition(model, quote, anchor)
  return matches.find((entry) => entry.start === legacy)
}

export function revealSourceTarget(
  surface: HTMLElement,
  target: TextAnnotationRangeTarget
): boolean {
  const model = sourceDocument(surface)
  if (!model) return false
  const match = resolveTextPosition(surface, target)
  if (!match) return false
  model.reveal(match.start)
  return true
}

function resolveTextAnnotationRange(
  surface: HTMLElement,
  annotation: TextAnnotationRangeTarget
): Range | undefined {
  const match = resolveTextPosition(surface, annotation)
  if (!match) return
  const model = sourceDocument(surface)
  return model
    ? model.range(match.start, match.end ?? match.start + annotation.quote.length)
    : rangeForTextOccurrence(surface, annotation.quote, match.occurrence)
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
      !sourceDocument(surface) &&
      exact &&
      rangeBelongsToSurface(exact, surface) &&
      exact.toString() === annotation.quote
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
  occurrence = 0,
  keepOffscreen = false
): Range | undefined => {
  if (existing && !existing.collapsed && rangeBelongsToSurface(existing, surface)) {
    const model = sourceDocument(surface)
    if (model) {
      const offsets = model.offsets(existing)
      if (
        offsets &&
        offsets.from < offsets.to &&
        model.text.slice(offsets.from, offsets.to).trim() === quote
      ) {
        return existing
      }
    } else if (existing.toString() === quote) {
      return existing
    }
  }
  return rangeForTextOccurrence(surface, quote, occurrence, keepOffscreen ? existing : undefined)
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
