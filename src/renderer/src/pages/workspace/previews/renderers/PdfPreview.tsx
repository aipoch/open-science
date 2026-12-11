import {
  SplitButton,
  SplitButtonGroup,
  SplitButtonPrimary,
  SplitButtonTrigger,
  SplitButtonContent
} from '@/components/ui/split-button'
import { SinglePagePdfPreview } from './SinglePagePdfPreview'
import { desktopRuntimeWritable } from '@/stores/desktop-runtime-recovery-store'
import { isPdfTranslationLanguageSupported } from '@aipoch/pdf-translation/text'
import type {
  PdfAnnotationSource,
  PdfNativeAnnotationImportProgress
} from '../../../../../../shared/pdf-annotations'
import { PdfAnnotationsProvider } from '../../pdf-annotations/PdfAnnotationsProvider'
import { useNativePdfVisibility } from '../../pdf-annotations/use-native-pdf-visibility'
import { usePdfExport } from '../../pdf-annotations/use-pdf-export'
import { PdfTranslationExport } from './PdfTranslationExport'
import {
  renderIndexedFigureLinks,
  renderPdfNativeLinks,
  type FigureLinkAnchor,
  type PdfLinkDestination
} from './pdf-native-links'
import { PdfSearchTextCache, type PdfSearchText } from './pdf-search-text-cache'
import { usePdfTranslationCheckpoint } from './use-pdf-translation-checkpoint'
import {
  usePdfTranslationDocument,
  type PdfTranslationArtifact
} from './use-pdf-translation-document'
import { restorePdfTranslationJob } from './use-pdf-translation-job'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  FileText,
  Hand,
  Highlighter,
  Images,
  Languages,
  ListOrdered,
  LoaderCircle,
  MousePointer2,
  NotebookPen,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Scan,
  Search,
  Shrink,
  SlidersHorizontal,
  SquareDashedMousePointer,
  Strikethrough,
  Underline,
  Waves,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { TextLayerBuilder as PdfTextLayerBuilder } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { Collapsible, Tabs } from 'radix-ui'
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'
import { PdfTranslationEditions } from './PdfTranslationEditions'
import { DiagnosticDetails } from '@/components/diagnostic-details'

import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverPanel,
  PopoverTrigger
} from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  pendingPdfContextSelections,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import type { PreviewFileSource } from '@/stores/preview-workbench-contract'
import { useSessionStore } from '@/stores/session-store'
import type { Annotation, PdfAnnotation } from '../../../../../../shared/annotation-contract'
import { ANNOTATION_LIMITS, pdfAnnotationSourceIsFixed } from '../../../../../../shared/annotations'
import { parseLiteratureAttachmentVersionReference } from '../../../../../../shared/literature-attachment-reference'
import {
  sanitizePdfDocumentSource,
  type PdfDocumentSource
} from '../../../../../../shared/pdf-document-source'
import { joinPdfTextItems, type PdfTextItem } from '../../../../../../shared/pdf-text'
import { TagSelection } from '../../../settings/ResourceTagControls'
import { createPreviewFileItemForManagedVersion } from '../../preview-file-item'

import {
  pdfBookmarkSelectorMatchesPage,
  type PdfBookmarkSelector,
  type PdfMarkColor,
  type PdfMarkKind
} from '../../../../../../shared/pdf-bookmarks'
import type { PdfStructureSource } from '../../../../../../shared/pdf-structure'
import {
  WEB_EVENT_CONNECTION_STATE_EVENT,
  type WebEventConnectionState
} from '../../../../../../shared/web-event-connection'
import {
  PdfMarkColorControls,
  PdfTextMarkControls,
  type PdfTextMarkStyle
} from '../../annotations/TextAnnotationEditors'
import { createAnnotationId } from '../../annotations/annotation-id'
import {
  annotationRevealScrollBehavior,
  retryPendingAnnotationReveal,
  subscribeAnnotationReveal,
  subscribeAnnotationRevealPreparation,
  subscribeBookmarkReveal,
  subscribeBookmarkRevealPreparation,
  type BookmarkRevealTarget
} from '../../annotations/annotation-reveal'
import { PdfAnnotationHistoryControls } from '../../pdf-annotations/PdfAnnotationHistoryControls'
import { PdfAnnotationMarker } from '../../pdf-annotations/PdfAnnotationMarker'
import { handlePdfAnnotationHistoryKey } from '../../pdf-annotations/pdf-annotation-history-keyboard'
import { usePdfAnnotations } from '../../pdf-annotations/pdf-annotations-context'
import { subscribePdfReadingReveal } from '../../pdf-reading-reveal'
import { PreviewPdfOwnerContext, resolvePdfContextTarget } from '../../use-pdf-context-action'
import { pdfDraftScope } from '@/stores/workspace-tabs-store'
import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import { PdfSelectionTranslation } from './PdfSelectionTranslation'
import { PreviewTextAnnotationSurface } from '../PreviewTextAnnotationSurface'
import { createManagedPdfLoadingTask } from '../managed-pdf-document'
import {
  cropPdfCanvasRegion,
  normalizedPdfRect,
  pointInPage,
  textInPdfRect
} from '../pdf-region-evidence'
import { pdfjsLib } from '../pdfjs'
import { isUnavailableFileError } from '../preview-errors'
import { createManagedPreviewRequest } from '../preview-file-reader'
import { createPreviewResourceKey } from '../preview-resource-key'
import type { PreviewFileRendererProps } from '../preview-types'
import { useNearViewport } from '../useNearViewport'
import { usePreviewResourceGeneration } from '../usePreviewResourceGeneration'
import { PdfFigurePreviewPanel } from './PdfFigurePreviewPanel'
import { PdfFiguresView } from './PdfFiguresView'
import { buildPdfFigureIndex } from './pdf-figure-index'
import { createPdfPagePreviewCache, loadPdfFigurePreview } from './pdf-figure-selections'
import { PdfNotebookView } from './PdfNotebookView'
import { PdfOutlineSidebar, type PdfOutlineItem } from './PdfOutlineSidebar'
import {
  countPdfSearchOccurrences,
  resolvePdfSearchMatch,
  type PdfSearchMatch,
  type PdfSearchPageMatches
} from './pdf-search-matches'

import {
  createPdfTranslationBinder,
  applyPdfContentFirstPolicy,
  rememberPdfTranslationExtraction,
  isCurrentTranslation,
  isPdfTranslationResultExtension,
  type PdfRendition,
  type PdfTranslation,
  type PdfTranslationResults,
  type PdfTranslationSource,
  type PdfTranslationUnit
} from '@aipoch/pdf-translation/reader'
import { PdfTranslationActionHint } from './PdfTranslationActionHint'
import { PdfTranslationControls } from './PdfTranslationControls'
import { PdfTranslationPreparation } from './PdfTranslationPreparation'
import {
  PdfTranslationHighlight,
  PdfTranslationMarkers,
  PdfTranslationSidebar
} from './PdfTranslationView'
import { usePdfTranslationAgent } from './use-pdf-translation-agent'
import {
  usePdfTranslationJob,
  type PdfTranslationExecutor,
  type PdfTranslationOptions
} from './use-pdf-translation-job'
import { usePdfTranslationPreparation } from './use-pdf-translation-preparation'

type PdfDocument = Awaited<ReturnType<typeof createManagedPdfLoadingTask>['promise']>
export type PdfTranslationDocumentContext = Readonly<{
  document: Pick<PdfDocument, 'numPages' | 'fingerprints' | 'getPage'>
  resourceRequestKey: string
  sourceIdentity?: Readonly<{ sourceChecksum: string; sourceSizeBytes: number }>
  signal: AbortSignal
}>
type PdfOutlineNode = Awaited<ReturnType<PdfDocument['getOutline']>>[number]
type DocumentState =
  | {
      requestKey: string
      status: 'ready'
      document: PdfDocument
      size: number
      sourceIdentity?: PdfTranslationDocumentContext['sourceIdentity']
    }
  | { requestKey: string; status: 'error'; error: unknown }
type PdfCursorMode = 'select' | 'hand' | 'area' | 'area-annotation' | 'text-annotation'
type PdfRegionIntent = 'agent' | 'annotation'
type PdfPanGesture = Readonly<{
  pointerId: number
  clientX: number
  clientY: number
  scrollLeft: number
  scrollTop: number
}>
type PdfViewportAnchor = Readonly<{
  pageNumber: number
  x: number
  y: number
  viewportX: number
  viewportY: number
}>
type PdfReadingLocation = Readonly<{
  anchor: PdfViewportAnchor
  zoom: number
  rendition: PdfRendition
}>
type HighlightConstructor = new (...ranges: Range[]) => unknown
type HighlightRegistry = Readonly<{
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => void
}>

// Comfortable reading width a page fills at 100%; zoom scales the displayed page beyond it.
const FIT_PAGE_WIDTH = 768
const MIN_ZOOM = 0.5
const MAX_ZOOM = 3
const ZOOM_BUTTON_STEP = 0.25
const READING_POSITION_UPDATE_MS = 100
const OUTLINE_DEFAULT_WIDTH = 240
const SIDEBAR_MIN_READER_WIDTH = 1120
const RIGHT_SIDEBAR_MIN_WIDTH = 300
const RIGHT_SIDEBAR_MAX_WIDTH = 420
// Wheel zoom is proportional to accumulated deltaY so one trackpad/pinch gesture (many small
// events) maps to a controlled amount rather than a full step per event. ~100px notch ≈ 0.25.
const ZOOM_WHEEL_SENSITIVITY = 0.0025

const pdfMarkColorValue = (color: PdfMarkColor): string =>
  ({
    yellow: 'var(--color-amber-300)',
    blue: 'var(--color-sky-300)',
    green: 'var(--color-emerald-300)',
    pink: 'var(--color-rose-300)',
    purple: 'var(--color-violet-300)'
  })[color]

const PDF_SQUIGGLY_MASK = `url("data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='8' height='4'><path d='M0 2 Q2 0 4 2 T8 2' fill='none' stroke='white' stroke-width='1.5'/></svg>")}")`

const pdfBookmarkMark = (
  selector: Extract<PdfBookmarkSelector, { kind: 'text' | 'region' }>
): Readonly<{ markKind: PdfMarkKind; color: PdfMarkColor }> => ({
  markKind: selector.markKind ?? (selector.kind === 'region' ? 'area' : 'highlight'),
  color: selector.color ?? 'yellow'
})

const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))

const pageAtViewportTop = (scroll: HTMLElement, viewport: DOMRect): HTMLElement | undefined => {
  const pages = Array.from(scroll.querySelectorAll<HTMLElement>('[data-page-number]'))
  return pages.find((page) => page.getBoundingClientRect().bottom > viewport.top)
}

const readViewportAnchor = (scroll: HTMLElement | null): PdfViewportAnchor | undefined => {
  if (!scroll) return undefined
  const viewport = scroll.getBoundingClientRect()
  const page = pageAtViewportTop(scroll, viewport)
  const bounds = page?.getBoundingClientRect()
  if (!page || !bounds || bounds.width <= 0 || bounds.height <= 0) return undefined
  const anchorLeft = Math.max(viewport.left, bounds.left)
  const anchorTop = Math.max(viewport.top, bounds.top)
  return {
    pageNumber: Number(page.dataset.pageNumber) || 1,
    x: (anchorLeft - bounds.left) / bounds.width,
    y: (anchorTop - bounds.top) / bounds.height,
    viewportX: anchorLeft - viewport.left,
    viewportY: anchorTop - viewport.top
  }
}

const pageAtViewportMidpoint = (
  pages: readonly HTMLElement[],
  viewport: DOMRect
): HTMLElement | undefined => {
  const midpoint = viewport.top + viewport.height / 2
  // Page placeholders keep document order and geometry even when their canvases
  // are unmounted. Binary search avoids reading every preceding page on scroll.
  let low = 0
  let high = pages.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const bounds = pages[middle].getBoundingClientRect()
    if (bounds.height <= 0) {
      // A hidden/unlaid-out preview has no monotonic visible geometry yet.
      let current: HTMLElement | undefined
      for (const page of pages) {
        const rect = page.getBoundingClientRect()
        if (rect.height <= 0) continue
        if (rect.top > midpoint) return current ?? page
        current = page
      }
      return current
    }
    if (bounds.top <= midpoint) low = middle + 1
    else high = middle
  }
  return pages[Math.max(0, low - 1)]
}

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLElement && target.isContentEditable)

type PdfFindSelection = { layer: HTMLElement; page: number; start: number; end: number }
type PdfFindTerm = {
  text?: string
  selection?: PdfFindSelection
  scope: 'original' | 'translated-pdf' | 'translated-paragraph'
}

type SearchRunBox = Pick<DOMRect, 'left' | 'top' | 'height'>

// Accept ordinary downward line advances returning to the same column margin.
// Larger vertical gaps and a jump to another column remain search boundaries.
const lineSeparator = (lineLeft: number, previous: SearchRunBox, next: SearchRunBox): string => {
  const height = Math.min(previous.height, next.height)
  const advance = next.top - previous.top
  return height > 0 &&
    advance > height * 0.5 &&
    advance <= height * 1.65 &&
    Math.abs(next.left - lineLeft) <= height * 0.5
    ? ' '
    : '\n'
}

const pdfSearchText = (items: PdfTextItem[]): string => {
  const chunks: string[] = []
  let start = 0
  let previous: SearchRunBox | undefined
  let lineLeft = 0
  let endings = 0
  for (const [index, item] of items.entries()) {
    if (item.str?.trim()) {
      const t = item.transform
      const box =
        t &&
        t[0] > 0 &&
        t[3] > 0 &&
        !t[1] &&
        !t[2] &&
        (item.dir === undefined || item.dir === 'ltr')
          ? { left: t[4], top: -t[5], height: item.height || t[3] }
          : undefined
      if (
        previous &&
        box &&
        (endings || Math.abs(box.top - previous.top) > Math.max(previous.height, box.height) / 2)
      ) {
        chunks.push(
          joinPdfTextItems(items.slice(start, index)),
          endings > 1 ? '\n' : lineSeparator(lineLeft, previous, box)
        )
        start = index
        lineLeft = box.left
      } else if (!previous && box) lineLeft = box.left
      previous = box
      endings = 0
    }
    if (item.hasEOL) endings++
  }
  chunks.push(joinPdfTextItems(start ? items.slice(start) : items))
  return chunks.join('')
}

const selectedFindTerm = (reader: HTMLElement): PdfFindTerm | undefined => {
  const selection = reader.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const ancestor = range.commonAncestorContainer
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement
  const body = element?.closest<HTMLElement>('[data-pdf-text-layer], [data-translation-text]')
  if (!body || !reader.contains(body) || body.closest('[inert]')) return
  const scope = body.closest('[data-pdf-translated-page]') ? 'translated-pdf' : 'original'
  if (
    body.matches('[data-pdf-text-layer]') &&
    !(element?.matches('span') && !element.childElementCount)
  ) {
    const page = Number(body.closest<HTMLElement>('[data-pdf-page-number]')?.dataset.pdfPageNumber)
    if (!page) return
    // Snapshot offsets before focusing the find bar changes the browser selection.
    const prefix = range.cloneRange()
    prefix.selectNodeContents(body)
    prefix.setEnd(range.startContainer, range.startOffset)
    const start = prefix.toString().length
    return { scope, selection: { layer: body, page, start, end: start + range.toString().length } }
  }
  const text = selection.toString().trim()
  if (!text || /[\r\n]/u.test(text)) return
  if (body.matches('[data-translation-text]')) return { text, scope: 'translated-paragraph' }
  return { text, scope }
}

const projectPdfText = (
  root: HTMLElement,
  text: string
):
  | {
      nodes: Text[]
      starts: number[]
      domOffsets: number[]
      cursor: number
    }
  | undefined => {
  // Project source characters onto the mounted layer. PDF.js omits empty runs,
  // and the index can insert or trim whitespace at either end of a DOM span.
  const nodes: Text[] = []
  const starts: number[] = []
  const domOffsets: number[] = []
  let domLength = 0
  let cursor = 0
  for (const span of root.querySelectorAll('span')) {
    const node = span.firstChild
    if (!(node instanceof Text)) continue
    nodes.push(node)
    starts.push(domLength)
    for (let i = 0; i < node.length; i++) {
      if (/\s/u.test(node.data[i])) {
        if (node.data[i] === text[cursor]) domOffsets[cursor++] = domLength + i
        continue
      }
      while (cursor < text.length && /\s/u.test(text[cursor])) cursor++
      if (text[cursor] !== node.data[i]) return
      domOffsets[cursor++] = domLength + i
    }
    domLength += node.length
  }
  return { nodes, starts, domOffsets, cursor }
}

const textRangesForQuery = (root: HTMLElement, query: string, source: PdfSearchText): Range[] => {
  const { text, normalized: normalizedText } = source
  const projection = projectPdfText(root, text)
  if (!projection) return []
  const { nodes, starts, domOffsets, cursor } = projection
  const normalizedQuery = query.toLocaleLowerCase()
  if (!normalizedQuery) return []
  // Keep whole-string casing (for example, Greek final sigma). Length-changing lowercase
  // mappings need a base character and its combining marks together (Turkish/Lithuanian I).
  // Unicode mark runs suffice here; full grapheme segmentation would require Intl.Segmenter
  // in older Web browsers without improving these UTF-16 mappings.
  const originalStarts: number[] = []
  const originalEnds: number[] = []
  for (const { 0: segment, index } of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const length = segment.toLocaleLowerCase().length
    for (let offset = 0; offset < length; offset += 1) {
      originalStarts.push(index + (length === segment.length ? offset : 0))
      originalEnds.push(index + (length === segment.length ? offset + 1 : segment.length))
    }
  }
  const ranges: Range[] = []
  let index = 0
  while ((index = normalizedText.indexOf(normalizedQuery, index)) >= 0) {
    const end = index + normalizedQuery.length
    // PDF.js can cap the text layer before the page ends. Later occurrences
    // still count, but only complete matches in the rendered prefix have ranges.
    if (originalEnds[end - 1] > cursor) break
    let startChar = originalStarts[index]
    let endChar = originalEnds[end - 1] - 1
    while (startChar <= endChar && domOffsets[startChar] === undefined) startChar++
    while (endChar >= startChar && domOffsets[endChar] === undefined) endChar--
    const originalStart = domOffsets[startChar]
    const originalEnd = domOffsets[endChar] + 1
    // Inserted word/line gaps have no DOM node: anchor their endpoints to adjacent text.
    const startNodeIndex = starts.findIndex((start, i) => start + nodes[i].length > originalStart)
    const endNodeIndex = starts.findLastIndex((start) => start < originalEnd)
    const startNode = nodes[startNodeIndex]
    const endNode = nodes[endNodeIndex]
    if (startNode && endNode) {
      const range = new Range()
      range.setStart(startNode, Math.max(0, originalStart - starts[startNodeIndex]))
      range.setEnd(endNode, Math.min(endNode.length, originalEnd - starts[endNodeIndex]))
      ranges.push(range)
    }
    index = Math.max(end, index + 1)
  }
  return ranges
}

const updatePdfSearchHighlights = (
  scroll: HTMLElement | null,
  query: string,
  selected?: PdfSearchMatch,
  translated = false,
  sources?: WeakMap<HTMLElement, PdfSearchText>
): Range | undefined => {
  const registry = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS
    ?.highlights
  const HighlightClass = (globalThis as unknown as { Highlight?: HighlightConstructor }).Highlight
  registry?.delete('pdf-search-results')
  registry?.delete('pdf-search-current')
  if (!scroll || !query) return
  const allRanges: Range[] = []
  let selectedRange: Range | undefined
  for (const layer of scroll.querySelectorAll<HTMLElement>('[data-pdf-text-layer]')) {
    if (Boolean(layer.closest('[data-pdf-translated-page]')) !== translated) continue
    const page = layer.closest<HTMLElement>('[data-pdf-page-number]')
    const source = sources?.get(layer)
    if (!source) continue
    const pageRanges = textRangesForQuery(layer, query, source)
    allRanges.push(...pageRanges)
    if (Number(page?.dataset.pdfPageNumber) === selected?.pageNumber) {
      selectedRange = pageRanges[selected.occurrence]
    }
  }
  if (registry && HighlightClass) {
    if (allRanges.length > 0) registry.set('pdf-search-results', new HighlightClass(...allRanges))
    if (selectedRange) registry.set('pdf-search-current', new HighlightClass(selectedRange))
  }
  return selectedRange
}

const revealPdfSearchRange = (scroll: HTMLElement, range: Range | undefined): boolean => {
  const bounds = range?.getBoundingClientRect()
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return false
  const viewport = scroll.getBoundingClientRect()
  const left = viewport.left + scroll.clientLeft
  const top = viewport.top + scroll.clientTop
  const right = left + scroll.clientWidth
  const bottom = top + scroll.clientHeight
  // Center offscreen matches away from the floating controls; leave visible matches still.
  // An oversized match reveals its beginning.
  if (bounds.top < top || bounds.bottom > bottom) {
    scroll.scrollTop += bounds.top - top - Math.max(0, (scroll.clientHeight - bounds.height) / 2)
  }
  if (bounds.left < left || bounds.right > right) {
    scroll.scrollLeft +=
      bounds.left < left || bounds.width > scroll.clientWidth
        ? bounds.left - left
        : bounds.right - right
  }
  return true
}

const isPdfPageRef = (value: unknown): value is { num: number; gen: number } =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { num?: unknown }).num === 'number' &&
  typeof (value as { gen?: unknown }).gen === 'number'

// Keep destination headings below the floating reader controls.
const OUTLINE_TOP_INSET = 64
const EMPTY_OUTLINE_ITEMS: readonly PdfOutlineItem[] = []

// PDF destinations use bottom-left PDF coordinates. Let PDF.js handle crop boxes and rotation,
// then retain fractions so outline navigation remains valid at any reader width/zoom.
const resolvePdfOutlineTarget = async (
  document: PdfDocument,
  destination: PdfOutlineNode['dest']
): Promise<Pick<PdfOutlineItem, 'pageNumber' | 'position'>> => {
  const resolved =
    typeof destination === 'string' ? await document.getDestination(destination) : destination
  const ref = resolved?.[0]
  const pageNumber =
    typeof ref === 'number'
      ? ref + 1
      : isPdfPageRef(ref)
        ? (await document.getPageIndex(ref)) + 1
        : undefined
  if (
    pageNumber === undefined ||
    !Number.isInteger(pageNumber) ||
    pageNumber < 1 ||
    pageNumber > document.numPages
  )
    return {}
  const type = resolved?.[1]?.name
  if (!resolved || !['XYZ', 'FitH', 'FitBH', 'FitV', 'FitBV', 'FitR'].includes(type))
    return { pageNumber }
  try {
    const page = await document.getPage(pageNumber)
    const viewport = page.getViewport({ scale: 1 })
    const [xMin, yMin, xMax, yMax] = page.view
    const coordinate = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallback
    let x = xMin,
      y = yMax,
      right = xMin,
      bottom = yMax
    if (type === 'XYZ') {
      x = right = coordinate(resolved[2], xMin)
      y = bottom = coordinate(resolved[3], yMax)
    } else if (type === 'FitH' || type === 'FitBH') {
      y = bottom = coordinate(resolved[2], yMax)
    } else if (type === 'FitV' || type === 'FitBV') {
      x = right = coordinate(resolved[2], xMin)
      bottom = yMin
    } else {
      x = coordinate(resolved[2], xMin)
      y = coordinate(resolved[3], yMin)
      right = coordinate(resolved[4], xMax)
      bottom = coordinate(resolved[5], yMax)
    }
    const first = viewport.convertToViewportPoint(x, y)
    const last = viewport.convertToViewportPoint(right, bottom)
    return {
      pageNumber,
      position: {
        left: Math.max(0, Math.min(1, Math.min(first[0], last[0]) / viewport.width)),
        top: Math.max(0, Math.min(1, Math.min(first[1], last[1]) / viewport.height)),
        aspectRatio: viewport.width / viewport.height
      }
    }
  } catch {
    // An unreadable page/destination must not remove the rest of its outline branch.
    return { pageNumber }
  }
}

const resolvePdfOutline = async (
  document: PdfDocument,
  nodes: readonly PdfOutlineNode[],
  parentPath = ''
): Promise<PdfOutlineItem[]> => {
  const items = await Promise.all(
    nodes.map(async (node, index): Promise<PdfOutlineItem | undefined> => {
      const id = parentPath ? `${parentPath}.${index}` : String(index)
      const title = node.title.replaceAll('\0', '').trim()
      const [target, children] = await Promise.all([
        node.dest
          ? resolvePdfOutlineTarget(document, node.dest).catch(() => ({}))
          : Promise.resolve({}),
        resolvePdfOutline(document, node.items ?? [], id)
      ])
      if (!title || (!('pageNumber' in target) && children.length === 0)) return undefined
      return { id, title, ...target, children }
    })
  )
  return items.filter((item): item is PdfOutlineItem => item !== undefined)
}

const PdfToolbarTooltip = ({
  label,
  description,
  plain = false,
  side
}: {
  label: string
  description?: string
  plain?: boolean
  side?: 'top' | 'right' | 'bottom' | 'left'
}): React.JSX.Element => (
  <TooltipContent
    side={side}
    sideOffset={8}
    className="pdf-toolbar-tooltip z-[120] max-w-64 rounded-md border border-border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-menu"
  >
    {plain ? (
      (description ?? label)
    ) : (
      <>
        <div className="font-medium leading-4">{label}</div>
        {description ? (
          <div className="mt-1 text-[11px] leading-4 text-muted-foreground">{description}</div>
        ) : null}
      </>
    )}
  </TooltipContent>
)

const PdfInteractionControls = ({
  mode,
  canSelectArea,
  areaAgentUnavailableReason,
  annotationUnavailableReason,
  canAnnotateArea,
  canAnnotateText,
  textMarkStyle,
  onTextMarkStyleChange,
  navigationAvailable,
  navigationOpen,
  searchOpen,
  onNavigationToggle,
  onSearchToggle,
  onModeChange,
  children
}: {
  children?: React.ReactNode
  mode: PdfCursorMode
  canSelectArea: boolean
  areaAgentUnavailableReason: string
  annotationUnavailableReason: string
  canAnnotateArea: boolean
  canAnnotateText: boolean
  textMarkStyle: PdfTextMarkStyle
  onTextMarkStyleChange: (style: PdfTextMarkStyle) => void
  navigationAvailable: boolean
  navigationOpen: boolean
  searchOpen: boolean
  onNavigationToggle: () => void
  onSearchToggle: () => void
  onModeChange: (mode: PdfCursorMode) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [openOptions, setOpenOptions] = useState<'style' | 'area'>()
  const styleOpen = openOptions === 'style'
  const areaOpen = openOptions === 'area'
  const setStyleOpen = (open: boolean): void => setOpenOptions(open ? 'style' : undefined)
  const optionsHoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const optionsOpenedByHover = useRef(false)
  const cancelOptionsHover = (): void => clearTimeout(optionsHoverTimer.current)
  const closeHoveredOptions = (): void => {
    cancelOptionsHover()
    if (optionsOpenedByHover.current)
      optionsHoverTimer.current = setTimeout(() => setOpenOptions(undefined), 180)
  }
  useEffect(() => () => clearTimeout(optionsHoverTimer.current), [])
  if (!canAnnotateText && styleOpen) setStyleOpen(false)
  useEffect(() => {
    if (!canAnnotateText) clearTimeout(optionsHoverTimer.current)
  }, [canAnnotateText])
  const usesAreaAnnotation = mode === 'area-annotation' || !canSelectArea
  const MarkIcon =
    textMarkStyle.kind === 'highlight'
      ? Highlighter
      : textMarkStyle.kind === 'underline'
        ? Underline
        : textMarkStyle.kind === 'squiggly'
          ? Waves
          : Strikethrough
  const actions = [
    { mode: 'select' as const, label: t('Select'), icon: MousePointer2 },
    { mode: 'hand' as const, label: t('Hand'), icon: Hand }
  ]

  return (
    <TooltipProvider delayDuration={200} skipDelayDuration={300}>
      <div
        data-pdf-controls="interaction"
        role="group"
        aria-label={t('PDF interaction tools')}
        className="pdf-annotation-toolbar min-w-0 p-0.5 text-popover-foreground"
      >
        <div className="flex flex-wrap items-center justify-center">
          {navigationAvailable ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  asChild
                  onFocus={(event) => {
                    if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                  }}
                >
                  <Button
                    type="button"
                    variant={navigationOpen ? 'secondary' : 'ghost'}
                    size="icon-sm"
                    className="size-7 text-text-100 hover:text-text-000 [@media(pointer:coarse)]:size-11"
                    aria-label={navigationOpen ? t('Hide navigation') : t('Show navigation')}
                    aria-controls="pdf-navigation-sidebar"
                    aria-expanded={navigationOpen}
                    onClick={onNavigationToggle}
                  >
                    <PanelLeft aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <PdfToolbarTooltip
                  side="top"
                  label={navigationOpen ? t('Hide navigation') : t('Show navigation')}
                />
              </Tooltip>
              <span className="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />
            </>
          ) : null}
          {actions.map(({ mode: actionMode, label, icon: Icon }) => (
            <Tooltip key={actionMode}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={mode === actionMode ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  className="size-7 text-text-100 hover:text-text-000 [@media(pointer:coarse)]:size-11"
                  aria-label={label}
                  aria-pressed={mode === actionMode}
                  onClick={() => onModeChange(actionMode)}
                >
                  <Icon aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <PdfToolbarTooltip side="top" label={label} />
            </Tooltip>
          ))}
          <span className="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />
          <SplitButton
            kind="popover"
            open={styleOpen}
            onOpenChange={(open) => {
              cancelOptionsHover()
              setStyleOpen(open)
            }}
          >
            <SplitButtonGroup className="annotation-style-split">
              <Tooltip disableHoverableContent>
                <TooltipTrigger asChild>
                  <SplitButtonPrimary
                    type="button"
                    variant={mode === 'text-annotation' ? 'secondary' : 'ghost'}
                    size="icon-sm"
                    className={cn(
                      'annotation-style-apply size-7 p-0',
                      !canAnnotateText && 'opacity-50 cursor-not-allowed'
                    )}
                    aria-disabled={!canAnnotateText}
                    aria-label={t('Annotate selected text')}
                    aria-pressed={mode === 'text-annotation'}
                    onClick={() => {
                      if (!canAnnotateText) return
                      cancelOptionsHover()
                      setStyleOpen(false)
                      onModeChange(mode === 'text-annotation' ? 'select' : 'text-annotation')
                    }}
                  >
                    <span
                      className="inline-flex size-6 items-center justify-center rounded-sm text-neutral-900"
                      style={{
                        backgroundColor: `var(--color-${textMarkStyle.color === 'yellow' ? 'amber' : textMarkStyle.color === 'pink' ? 'rose' : textMarkStyle.color}-300)`
                      }}
                    >
                      <MarkIcon className="size-4" aria-hidden="true" />
                    </span>
                  </SplitButtonPrimary>
                </TooltipTrigger>
                {!openOptions && (
                  <PdfToolbarTooltip
                    side="top"
                    label={t('Annotate')}
                    plain={!canAnnotateText}
                    description={
                      canAnnotateText
                        ? t('Select text to annotate. Press Esc to exit.')
                        : annotationUnavailableReason
                    }
                  />
                )}
              </Tooltip>
              <Tooltip disableHoverableContent>
                <TooltipTrigger
                  asChild
                  onFocus={(event) => {
                    if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                  }}
                >
                  <SplitButtonTrigger
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className={cn(
                      'annotation-style-trigger h-7 w-6 text-muted-foreground',
                      !canAnnotateText && 'opacity-50 cursor-not-allowed'
                    )}
                    aria-disabled={!canAnnotateText}
                    aria-label={t('Mark style')}
                    onPointerEnter={(event) => {
                      cancelOptionsHover()
                      if (event.pointerType === 'touch' || !canAnnotateText || styleOpen) return
                      optionsHoverTimer.current = setTimeout(() => {
                        optionsOpenedByHover.current = true
                        setStyleOpen(true)
                      }, 120)
                    }}
                    onPointerLeave={closeHoveredOptions}
                    onClick={(event) => {
                      if (!canAnnotateText) {
                        event.preventDefault()
                        return
                      }
                      cancelOptionsHover()
                      // Clicking an already hover-open panel pins it for keyboard/touch use.
                      if (styleOpen && optionsOpenedByHover.current) event.preventDefault()
                      optionsOpenedByHover.current = false
                    }}
                  >
                    <ChevronDown className="size-3" aria-hidden="true" />
                  </SplitButtonTrigger>
                </TooltipTrigger>
                {!openOptions && (
                  <PdfToolbarTooltip
                    side="top"
                    label={t('Mark style')}
                    plain={!canAnnotateText}
                    description={canAnnotateText ? undefined : annotationUnavailableReason}
                  />
                )}
              </Tooltip>
            </SplitButtonGroup>
            <SplitButtonContent
              side="top"
              align="start"
              onPointerEnter={cancelOptionsHover}
              onPointerLeave={closeHoveredOptions}
              onKeyDownCapture={() => {
                optionsOpenedByHover.current = false
              }}
              onEscapeKeyDown={(event) => event.stopPropagation()}
              onOpenAutoFocus={(event) => {
                if (optionsOpenedByHover.current) event.preventDefault()
              }}
              onCloseAutoFocus={(event) => {
                if (optionsOpenedByHover.current) event.preventDefault()
              }}
              sideOffset={8}
              collisionPadding={8}
              className="pdf-tool-options annotation-popover z-[110] w-fit max-w-[calc(100vw-1rem)] space-y-3 p-2.5"
            >
              <PdfTextMarkControls
                value={textMarkStyle}
                onChange={(style) => {
                  onTextMarkStyleChange(style)
                  onModeChange('text-annotation')
                }}
              />
            </SplitButtonContent>
          </SplitButton>
          {canSelectArea || canAnnotateArea ? (
            <SplitButton
              open={areaOpen}
              onOpenChange={(open) => {
                cancelOptionsHover()
                setOpenOptions(open ? 'area' : undefined)
              }}
            >
              <SplitButtonGroup className="pdf-area-split annotation-style-split">
                <Tooltip disableHoverableContent>
                  <TooltipTrigger asChild>
                    <SplitButtonPrimary
                      type="button"
                      variant={
                        mode === 'area' || mode === 'area-annotation' ? 'secondary' : 'ghost'
                      }
                      size="icon-sm"
                      className="pdf-area-action annotation-style-apply size-7 p-0"
                      disabled={!canAnnotateArea && !canSelectArea}
                      aria-pressed={mode === 'area' || mode === 'area-annotation'}
                      aria-label={
                        mode === 'area-annotation' || !canSelectArea
                          ? t('Select area to annotate')
                          : t('Select area for Agent')
                      }
                      onClick={() => {
                        cancelOptionsHover()
                        setOpenOptions(undefined)
                        onModeChange(
                          mode === 'area-annotation' || !canSelectArea ? 'area-annotation' : 'area'
                        )
                      }}
                    >
                      {mode === 'area-annotation' || !canSelectArea ? (
                        <SquareDashedMousePointer className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Scan className="size-3.5" aria-hidden="true" />
                      )}
                    </SplitButtonPrimary>
                  </TooltipTrigger>
                  {!openOptions && (
                    <PdfToolbarTooltip
                      side="top"
                      label={
                        mode === 'area-annotation' || !canSelectArea
                          ? t('Select area to annotate')
                          : t('Select area for Agent')
                      }
                      plain={usesAreaAnnotation ? !canAnnotateArea : !canSelectArea}
                      description={
                        mode === 'area-annotation' || !canSelectArea
                          ? t('Drag to annotate an area · Esc to cancel')
                          : t('Drag to send an area to Agent · Esc to cancel')
                      }
                    />
                  )}
                </Tooltip>
                <Tooltip disableHoverableContent>
                  <TooltipTrigger
                    asChild
                    onFocus={(event) => {
                      if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                    }}
                  >
                    <SplitButtonTrigger
                      onPointerDown={(event) => {
                        cancelOptionsHover()
                        if (areaOpen && optionsOpenedByHover.current) event.preventDefault()
                        optionsOpenedByHover.current = false
                      }}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="pdf-area-menu-trigger annotation-style-trigger h-7 w-6 text-muted-foreground"
                      aria-label={t('Area selection actions')}
                      onPointerEnter={(event) => {
                        cancelOptionsHover()
                        if (event.pointerType === 'touch' || areaOpen) return
                        optionsHoverTimer.current = setTimeout(() => {
                          optionsOpenedByHover.current = true
                          setOpenOptions('area')
                        }, 120)
                      }}
                      onPointerLeave={closeHoveredOptions}
                    >
                      <ChevronDown className="size-3" aria-hidden="true" />
                    </SplitButtonTrigger>
                  </TooltipTrigger>
                  {!openOptions && (
                    <PdfToolbarTooltip side="top" label={t('Area selection actions')} />
                  )}
                </Tooltip>
              </SplitButtonGroup>
              <SplitButtonContent
                side="top"
                align="start"
                sideOffset={8}
                collisionPadding={8}
                className="pdf-tool-options annotation-popover z-[110]"
                onPointerEnter={cancelOptionsHover}
                onPointerLeave={closeHoveredOptions}
                onKeyDownCapture={() => {
                  optionsOpenedByHover.current = false
                }}
                onEscapeKeyDown={(event) => event.stopPropagation()}
                onInteractOutside={(event) => {
                  if (
                    event.target instanceof Element &&
                    event.target.closest('.pdf-area-menu-trigger')
                  )
                    event.preventDefault()
                }}
                onCloseAutoFocus={(event) => {
                  if (optionsOpenedByHover.current) event.preventDefault()
                }}
              >
                {[
                  {
                    mode: 'area' as const,
                    available: canSelectArea,
                    label: t('Select area for Agent'),
                    icon: Scan,
                    reason: areaAgentUnavailableReason
                  },
                  {
                    mode: 'area-annotation' as const,
                    available: canAnnotateArea,
                    label: t('Select area to annotate'),
                    icon: SquareDashedMousePointer,
                    reason: annotationUnavailableReason
                  }
                ].map(({ mode: actionMode, available, label, icon: Icon, reason }) => (
                  <Tooltip key={actionMode}>
                    <TooltipTrigger asChild>
                      <DropdownMenuItem
                        aria-disabled={!available}
                        className={!available ? 'cursor-not-allowed opacity-50' : undefined}
                        onSelect={(event) => {
                          if (!available) event.preventDefault()
                          else onModeChange(actionMode)
                        }}
                      >
                        <Icon className="mr-2 size-4" aria-hidden="true" />
                        {label}
                      </DropdownMenuItem>
                    </TooltipTrigger>
                    {!available ? (
                      <PdfToolbarTooltip
                        side="top"
                        label={label}
                        plain={!available}
                        description={reason}
                      />
                    ) : null}
                  </Tooltip>
                ))}
              </SplitButtonContent>
            </SplitButton>
          ) : null}
          <span className="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden="true" />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={searchOpen ? 'secondary' : 'ghost'}
                size="icon-sm"
                className="size-7 text-text-100 hover:text-text-000"
                aria-label={t('Search')}
                aria-pressed={searchOpen}
                onClick={onSearchToggle}
              >
                <Search aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <PdfToolbarTooltip side="top" label={t('Search')} />
          </Tooltip>
          {children}
        </div>
      </div>
      {mode === 'area' || mode === 'area-annotation' || mode === 'text-annotation' ? (
        <div
          role="status"
          className="pointer-events-none absolute bottom-full left-0 z-40 mb-2 max-w-full rounded-md border border-border bg-popover px-3 py-2 text-xs text-muted-foreground shadow-sm"
        >
          {mode === 'text-annotation'
            ? t('Select text to annotate. Press Esc to exit.')
            : mode === 'area-annotation' || !canSelectArea
              ? t('Drag to annotate an area · Esc to cancel')
              : t('Drag to send an area to Agent · Esc to cancel')}
        </div>
      ) : null}
    </TooltipProvider>
  )
}

const PdfSearchControls = ({
  query,
  current,
  total,
  incomplete,
  onQueryChange,
  onFindAgain,
  onClose,
  translated,
  onScopeChange
}: {
  query: string
  current: number
  total: number
  incomplete: boolean
  onQueryChange: (query: string) => void
  onFindAgain: (previous: boolean) => void
  onClose: () => void
  translated?: boolean
  onScopeChange?: (translated: boolean) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const coverageNoticeId = useId()
  return (
    <TooltipProvider delayDuration={250} skipDelayDuration={300}>
      <div className="absolute top-3 left-3 z-40 flex h-8 max-w-[calc(100%-1.5rem)] items-center gap-0.5 rounded-md border border-border-300/50 bg-bg-000/95 p-0.5 shadow-sm backdrop-blur">
        {onScopeChange ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('Search in {{scope}}', {
              scope: translated ? t('Translation') : t('Original')
            })}
            onClick={() => onScopeChange(!translated)}
          >
            {translated ? t('Translation') : t('Original')}
          </Button>
        ) : null}
        <Search className="ml-1 size-3.5 shrink-0 text-text-300" aria-hidden="true" />
        <Input
          autoFocus
          data-pdf-document-search
          type="search"
          data-preview-escape-boundary
          value={query}
          aria-label={t('Search document')}
          aria-describedby={incomplete ? coverageNoticeId : undefined}
          placeholder={t('Search document')}
          className="h-7 w-44 min-w-0 bg-transparent px-1 text-xs text-text-000 outline-none placeholder:text-text-400"
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onFindAgain(event.shiftKey)
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }
          }}
        />
        <span className="min-w-10 px-1 text-center text-[11px] tabular-nums text-text-300">
          {query ? `${current}/${total}` : ''}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-text-100 hover:text-text-000"
              aria-label={t('Previous match')}
              disabled={total === 0}
              onClick={() => onFindAgain(true)}
            >
              <ChevronUp aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent className="z-[120]">{t('Previous match')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-text-100 hover:text-text-000"
              aria-label={t('Next match')}
              disabled={total === 0}
              onClick={() => onFindAgain(false)}
            >
              <ChevronDown aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent className="z-[120]">{t('Next match')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-text-100 hover:text-text-000"
              aria-label={t('Close search')}
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent className="z-[120]">{t('Close search')}</TooltipContent>
        </Tooltip>
        {incomplete ? (
          <Alert
            level="warning"
            id={coverageNoticeId}
            role="status"
            className="absolute top-full left-0 mt-2"
            description={t('Search incomplete. Some pages could not be read.')}
          />
        ) : null}
      </div>
    </TooltipProvider>
  )
}

const PdfZoomControls = ({
  children,
  zoom,
  currentPage,
  pageCount,
  onNavigate,
  onZoomIn,
  onZoomOut,
  onReset,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward
}: {
  children?: React.ReactNode
  zoom: number
  currentPage: number
  pageCount: number
  onNavigate: (pageNumber: number) => void
  onZoomIn: () => void
  onZoomOut: () => void
  onReset: () => void
  canGoBack: boolean
  canGoForward: boolean
  onGoBack: () => void
  onGoForward: () => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [editingPage, setEditingPage] = useState(false)
  const [pageDraft, setPageDraft] = useState(String(currentPage))
  const pageLabel = t('Page {{current}} of {{total}}', { current: currentPage, total: pageCount })
  const actions = [
    ...(canGoBack || canGoForward
      ? [
          {
            label: t('Previous reading position'),
            icon: ChevronLeft,
            onClick: onGoBack,
            disabled: !canGoBack
          },
          {
            label: t('Next reading position'),
            icon: ChevronRight,
            onClick: onGoForward,
            disabled: !canGoForward
          }
        ]
      : []),
    { label: t('Zoom in'), icon: ZoomIn, onClick: onZoomIn, disabled: zoom >= MAX_ZOOM },
    { label: t('Zoom out'), icon: ZoomOut, onClick: onZoomOut, disabled: zoom <= MIN_ZOOM },
    { label: t('Reset zoom'), icon: Shrink, onClick: onReset, disabled: zoom === 1 }
  ]
  const finishPageEdit = (navigate: boolean): void => {
    const requestedPage = Number(pageDraft)
    if (navigate && pageDraft.trim() !== '' && Number.isFinite(requestedPage)) {
      onNavigate(Math.min(pageCount, Math.max(1, Math.trunc(requestedPage))))
    }
    setEditingPage(false)
  }

  return (
    <TooltipProvider delayDuration={200} skipDelayDuration={300}>
      <div
        data-pdf-controls="view"
        role="group"
        aria-label={t('PDF view controls')}
        className="flex min-h-9 min-w-0 flex-wrap items-center justify-center gap-0.5 rounded-lg bg-muted/60 p-0.5"
      >
        <div
          data-pdf-page-control
          className="inline-flex h-7 items-center gap-0.5 border-r border-border-300/60 pr-1 text-[11px] tabular-nums text-text-200"
        >
          {editingPage ? (
            <Input
              autoFocus
              type="number"
              inputMode="numeric"
              data-preview-escape-boundary
              min={1}
              max={pageCount}
              value={pageDraft}
              aria-label={pageLabel}
              className="h-6 w-10 rounded-sm bg-bg-100 px-1 text-center text-text-000 outline-none [appearance:textfield] focus:ring-1 focus:ring-ring/60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setPageDraft(event.currentTarget.value)}
              onBlur={() => finishPageEdit(true)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') finishPageEdit(true)
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.stopPropagation()
                  finishPageEdit(false)
                }
              }}
            />
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="w-auto min-w-7 cursor-text px-1 text-[11px] text-text-200 hover:text-text-000"
                  aria-label={pageLabel}
                  onClick={() => {
                    setPageDraft(String(currentPage))
                    setEditingPage(true)
                  }}
                >
                  {currentPage}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="z-[120]">
                {t('Click to enter a page number')}
              </TooltipContent>
            </Tooltip>
          )}
          <span aria-hidden="true">/</span>
          <span className="min-w-4 px-0.5 text-center" aria-hidden="true">
            {pageCount}
          </span>
        </div>
        <span className="inline-flex h-7 min-w-[3ch] items-center justify-center px-1 text-center text-[11px] tabular-nums text-text-200">
          {Math.round(zoom * 100)}%
        </span>
        {children}
        {actions.map(({ label, icon: Icon, onClick, disabled }) => (
          <Tooltip key={label}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 text-text-100 hover:text-text-000 [@media(pointer:coarse)]:size-11"
                aria-label={label}
                disabled={disabled}
                onClick={onClick}
              >
                <Icon aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className="z-[120]">{label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  )
}
// Keep the backing store within browser canvas limits so a tall/narrow or heavily zoomed page
// cannot render blank: clamp each side and the total area (Chromium caps a dimension at 16384 and
// area near 2^28).
const MAX_CANVAS_DIMENSION = 8192
const MAX_CANVAS_AREA = 16 * 1024 * 1024
// Per-page backing-scale ceiling. Set above the ~4.5 that a full-width page needs at 175% zoom on
// a 2x display, so normal zoom stays crisp, while capping the deepest zoom so a few near-viewport
// pages cannot each allocate the full canvas-area budget and spike renderer memory.
const MAX_RENDER_SCALE = 5

function pdfPageRasterScale(
  { width, height }: { width: number; height: number },
  cssWidth: number,
  pixelRatio: number
): number {
  const physicalWidth = (cssWidth > 0 ? cssWidth : width) * Math.max(1, pixelRatio || 1)
  // The canvas limits take precedence over the intrinsic floor for oversized pages.
  return Math.min(
    Math.max(1, physicalWidth / width),
    MAX_RENDER_SCALE,
    MAX_CANVAS_DIMENSION / width,
    MAX_CANVAS_DIMENSION / height,
    Math.sqrt(MAX_CANVAS_AREA / (width * height))
  )
}

// PDF.js rejects an in-flight render with this when cancel() is called; it is an expected teardown,
// not a page failure, so scroll-out, preview switches, and resize rerenders must not surface it.
const isRenderCancel = (error: unknown): boolean =>
  error instanceof Error && error.name === 'RenderingCancelledException'

const pdfBookmarkSourceMatches = (
  candidate: PdfAnnotationSource,
  expected: PdfAnnotationSource
): boolean =>
  candidate.kind === expected.kind &&
  candidate.projectId === expected.projectId &&
  candidate.sourceFileId === expected.sourceFileId &&
  candidate.versionId === expected.versionId &&
  candidate.checksum === expected.checksum

const PdfEvidenceLayer = ({
  pageNumber,
  pageRotation,
  source,
  bookmarkSource,
  canvas,
  textLayer,
  intent,
  activeAnnotations,
  selectedAnnotationId,
  selectedBookmarkId,
  onAddAnnotation,
  onRemoveAnnotation,
  onSelectAnnotation,
  onSelectBookmark,
  onAnnotationError,
  onSelected
}: {
  pageNumber: number
  pageRotation: number
  source?: PdfAnnotation['source']
  bookmarkSource?: PdfAnnotationSource
  canvas: React.RefObject<HTMLCanvasElement | null>
  textLayer: React.RefObject<HTMLDivElement | null>
  intent?: PdfRegionIntent
  activeAnnotations: readonly Annotation[]
  selectedAnnotationId?: string
  selectedBookmarkId?: string
  onAddAnnotation?: PreviewFileRendererProps['onAddAnnotation']
  onRemoveAnnotation?: PreviewFileRendererProps['onRemoveAnnotation']
  onSelectAnnotation?: (id: string) => void
  onSelectBookmark?: (id?: string) => void
  onAnnotationError?: PreviewFileRendererProps['onAnnotationError']
  onSelected: () => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const pdfAnnotations = usePdfAnnotations()
  const [start, setStart] = useState<Readonly<{ x: number; y: number }>>()
  const [end, setEnd] = useState<Readonly<{ x: number; y: number }>>()
  const [reveal, setReveal] = useState<Readonly<{ id: string; sequence: number }>>()
  const [preparedAnnotation, setPreparedAnnotation] = useState<PdfAnnotation>()
  const [preparedBookmark, setPreparedBookmark] = useState<BookmarkRevealTarget>()
  const [regionDraft, setRegionDraft] = useState<
    Readonly<{
      id: string
      rect: ReturnType<typeof normalizedPdfRect> & {}
      text?: string
      note: string
      color: PdfMarkColor
      tagIds: string[]
      saving: boolean
      error?: string
    }>
  >()
  const revealSequence = useRef(0)
  const highlightLayer = useRef<HTMLDivElement | null>(null)
  const matching = useMemo(() => {
    const annotations =
      preparedAnnotation &&
      !activeAnnotations.some((annotation) => annotation.id === preparedAnnotation.id)
        ? [...activeAnnotations, preparedAnnotation]
        : activeAnnotations
    if (!source) return []
    return annotations.filter(
      (annotation): annotation is PdfAnnotation =>
        annotation.kind === 'pdf' &&
        annotation.source.projectId === source.projectId &&
        annotation.source.versionId === source.versionId &&
        annotation.source.checksum === source.checksum &&
        annotation.selector.pageNumber === pageNumber
    )
  }, [activeAnnotations, pageNumber, preparedAnnotation, source])
  const pageAnnotations = pdfAnnotations.forPage(bookmarkSource, pageNumber)
  const matchingBookmarks = useMemo(() => {
    if (!bookmarkSource) return []
    const saved = pageAnnotations.flatMap((bookmark) =>
      pdfBookmarkSelectorMatchesPage(bookmark.target.selector, pageNumber, pageRotation)
        ? [
            {
              id: bookmark.id,
              kind: 'pdf',
              source: bookmark.target.source,
              selector:
                bookmark.target.selector.kind === 'text' ||
                bookmark.target.selector.kind === 'region'
                  ? {
                      ...bookmark.target.selector,
                      markKind: bookmark.kind as PdfMarkKind,
                      color: bookmark.color
                    }
                  : bookmark.target.selector
            } satisfies BookmarkRevealTarget
          ]
        : []
    )
    return preparedBookmark &&
      preparedBookmark.kind === 'pdf' &&
      pdfBookmarkSourceMatches(preparedBookmark.source, bookmarkSource) &&
      pdfBookmarkSelectorMatchesPage(preparedBookmark.selector, pageNumber, pageRotation) &&
      !saved.some((bookmark) => bookmark.id === preparedBookmark.id)
      ? [...saved, preparedBookmark]
      : saved
  }, [bookmarkSource, pageAnnotations, pageNumber, pageRotation, preparedBookmark])

  useEffect(
    () =>
      subscribeAnnotationRevealPreparation((annotation) => {
        if (
          !source ||
          annotation.kind !== 'pdf' ||
          annotation.source.projectId !== source.projectId ||
          annotation.source.versionId !== source.versionId ||
          annotation.source.checksum !== source.checksum ||
          annotation.selector.pageNumber !== pageNumber
        ) {
          return
        }
        setPreparedAnnotation(annotation)
      }),
    [pageNumber, source]
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = subscribeAnnotationReveal((annotationId) => {
      if (!matching.some((annotation) => annotation.id === annotationId)) return false
      const sequence = ++revealSequence.current
      setReveal({ id: annotationId, sequence })
      clearTimeout(timer)
      timer = setTimeout(() => {
        setReveal((current) => (current?.sequence === sequence ? undefined : current))
        setPreparedAnnotation((current) => (current?.id === annotationId ? undefined : current))
      }, 1_600)
      return true
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [matching])

  useEffect(
    () =>
      subscribeBookmarkRevealPreparation((target) => {
        if (
          highlightLayer.current
            ?.closest('[data-pdf-preview-root]')
            ?.closest('[inert], [aria-hidden="true"]')
        )
          return
        const selector = target.kind === 'pdf' ? target.selector : undefined
        const targetPage =
          selector &&
          (selector.kind === 'text' || selector.kind === 'region' || selector.kind === 'page-note')
            ? selector.pageNumber
            : undefined
        if (
          !bookmarkSource ||
          target.kind !== 'pdf' ||
          !pdfBookmarkSourceMatches(target.source, bookmarkSource) ||
          targetPage !== pageNumber
        ) {
          return
        }
        setPreparedBookmark(target)
      }),
    [bookmarkSource, pageNumber]
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = subscribeBookmarkReveal((target) => {
      if (
        highlightLayer.current
          ?.closest('[data-pdf-preview-root]')
          ?.closest('[inert], [aria-hidden="true"]')
      )
        return
      const selector = target.kind === 'pdf' ? target.selector : undefined
      const targetPage =
        selector &&
        (selector.kind === 'text' || selector.kind === 'region' || selector.kind === 'page-note')
          ? selector.pageNumber
          : undefined
      if (
        !bookmarkSource ||
        target.kind !== 'pdf' ||
        !pdfBookmarkSourceMatches(target.source, bookmarkSource)
      ) {
        return
      }
      if (targetPage !== pageNumber) return
      if (!selector || !pdfBookmarkSelectorMatchesPage(selector, pageNumber, pageRotation)) {
        return 'locator-unsupported'
      }
      const sequence = ++revealSequence.current
      onSelectBookmark?.(target.id)
      setPreparedBookmark(target)
      setReveal({ id: target.id, sequence })
      clearTimeout(timer)
      timer = setTimeout(() => {
        setReveal((current) => (current?.sequence === sequence ? undefined : current))
        setPreparedBookmark((current) => (current?.id === target.id ? undefined : current))
      }, 1_600)
      return true
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [bookmarkSource, onSelectBookmark, pageNumber, pageRotation])

  useEffect(() => {
    if (!reveal) return
    const target = Array.from(
      highlightLayer.current?.querySelectorAll<HTMLElement>(
        '[data-pdf-evidence-highlight], [data-pdf-bookmark-highlight]'
      ) ?? []
    ).find(
      (element) =>
        element.dataset.pdfEvidenceHighlight === reveal.id ||
        element.dataset.pdfBookmarkHighlight === reveal.id
    )
    target?.scrollIntoView({
      block: 'center',
      inline: 'center',
      behavior: annotationRevealScrollBehavior()
    })
  }, [reveal])

  const draft = start && end ? normalizedPdfRect(start, end) : regionDraft?.rect
  const addRegion = (element: HTMLDivElement, rect: NonNullable<typeof draft>): void => {
    const page = element.getBoundingClientRect()
    setStart(undefined)
    setEnd(undefined)
    const text = textInPdfRect(textLayer.current, page, rect, ANNOTATION_LIMITS.quote)
    if (intent === 'annotation' && bookmarkSource) {
      setRegionDraft({
        id: createAnnotationId().replace(/^annotation-/u, 'bookmark-'),
        rect,
        ...(text ? { text } : {}),
        note: '',
        color: 'yellow',
        tagIds: [],
        saving: false
      })
      return
    }
    if (intent !== 'agent' || !canvas.current || !onAddAnnotation || !source) return
    const image = cropPdfCanvasRegion(canvas.current, rect)
    if (!image) {
      onAnnotationError?.('payload-too-large')
      return
    }
    const error = onAddAnnotation({
      id: createAnnotationId(),
      kind: 'pdf',
      target: 'agent',
      source,
      selector: {
        kind: 'region',
        pageNumber,
        rect,
        pageRotation,
        ...(text ? { text } : {}),
        image
      }
    })
    if (error) {
      onAnnotationError?.(error)
      return
    }
    onSelected()
  }

  const saveRegionDraft = async (): Promise<void> => {
    if (!regionDraft) return
    if (!bookmarkSource || !pdfAnnotations.available) return
    setRegionDraft({ ...regionDraft, saving: true, error: undefined })
    try {
      await pdfAnnotations.create(
        regionDraft.id,
        {
          source: bookmarkSource,
          selector: {
            kind: 'region',
            pageNumber,
            rect: regionDraft.rect,
            pageRotation,
            ...(regionDraft.text ? { text: regionDraft.text } : {}),
            coordinateVersion: 1
          }
        },
        'area',
        regionDraft.color,
        regionDraft.tagIds,
        regionDraft.note.trim()
      )
      setRegionDraft(undefined)
      onSelected()
    } catch (error) {
      setRegionDraft((current) =>
        current
          ? {
              ...current,
              saving: false,
              error:
                error instanceof Error
                  ? error.message
                  : t('Annotation could not be saved. Try again.')
            }
          : current
      )
    }
  }

  return (
    <>
      <div ref={highlightLayer} className="pointer-events-none absolute inset-0 z-40">
        {matching.flatMap((annotation) => {
          const boxes =
            annotation.selector.kind === 'text'
              ? annotation.selector.quads
              : [annotation.selector.rect]
          const isRevealed = reveal?.id === annotation.id
          const isDraft = activeAnnotations.some((candidate) => candidate.id === annotation.id)
          const isSelected = selectedAnnotationId === annotation.id
          return boxes.map((rect, index) => {
            const highlightProps = {
              key: `${annotation.id}-${index}-${isRevealed ? reveal.sequence : 0}`,
              'data-pdf-evidence-highlight': annotation.id,
              'data-pdf-evidence-revealed': isRevealed ? ('true' as const) : undefined,
              className: cn(
                'absolute rounded-[2px] bg-primary/20 ring-1 ring-inset ring-primary/35',
                isRevealed && 'pdf-evidence-reveal',
                isSelected && 'bg-primary/25 ring-2 ring-primary/70'
              ),
              style: {
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.width * 100}%`,
                height: `${rect.height * 100}%`
              }
            }
            return isDraft && onSelectAnnotation ? (
              <button
                {...highlightProps}
                type="button"
                className={cn(highlightProps.className, 'pointer-events-auto')}
                aria-label={t('Select evidence')}
                aria-pressed={isSelected}
                onClick={(event) => {
                  event.stopPropagation()
                  onSelectAnnotation(annotation.id)
                }}
              />
            ) : (
              <span {...highlightProps} />
            )
          })
        })}
        {matching.map((annotation) => {
          if (
            annotation.selector.kind !== 'region' ||
            !activeAnnotations.some((candidate) => candidate.id === annotation.id) ||
            !onRemoveAnnotation
          ) {
            return null
          }
          const rect = annotation.selector.rect
          return (
            <button
              key={`${annotation.id}-remove`}
              type="button"
              data-pdf-area-remove={annotation.id}
              className="pointer-events-auto absolute z-10 flex size-[21px] items-center justify-center rounded-full border border-border-300/60 bg-bg-000/95 text-text-200 shadow-sm hover:bg-bg-100 hover:text-text-000 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              style={{
                left: `${(rect.x + rect.width) * 100}%`,
                top: `${rect.y * 100}%`,
                transform: 'translate(-50%, -50%)'
              }}
              aria-label={t('Remove PDF area')}
              title={t('Remove')}
              onClick={(event) => {
                event.stopPropagation()
                onRemoveAnnotation(annotation.id)
                onSelected()
              }}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          )
        })}
        {matchingBookmarks.map((bookmark) => {
          const selector = bookmark.selector
          if (selector.kind !== 'text' && selector.kind !== 'region') return []
          const boxes = selector.kind === 'text' ? selector.quads : [selector.rect]
          const { markKind, color } = pdfBookmarkMark(selector)
          const colorValue = pdfMarkColorValue(color)
          const isRevealed = reveal?.id === bookmark.id
          const isSelected = selectedBookmarkId === bookmark.id
          const annotation = pageAnnotations.find((item) => item.id === bookmark.id)
          const anchor = boxes.at(-1)
          return (
            <div key={bookmark.id} className="group/pdf-annotation">
              {boxes.map((rect, index) => (
                <button
                  key={`${bookmark.id}-${index}-${isRevealed ? reveal.sequence : 0}`}
                  type="button"
                  data-pdf-bookmark-highlight={bookmark.id}
                  data-pdf-bookmark-revealed={isRevealed ? 'true' : undefined}
                  aria-label={t('Select annotation')}
                  aria-pressed={isSelected}
                  className={cn(
                    'pointer-events-auto absolute appearance-none rounded-[2px] border-0 p-0 text-left transition-[box-shadow,filter] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    markKind === 'area' && 'ring-1 ring-inset',
                    isRevealed && 'pdf-evidence-reveal',
                    isSelected && 'z-10 brightness-95 ring-2 ring-primary/80'
                  )}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    onSelectBookmark?.(bookmark.id)
                  }}
                  style={{
                    left: `${rect.x * 100}%`,
                    top: `${rect.y * 100}%`,
                    width: `${rect.width * 100}%`,
                    height: `${rect.height * 100}%`,
                    backgroundColor:
                      markKind === 'highlight' || markKind === 'area'
                        ? `color-mix(in oklab, ${colorValue} 42%, transparent)`
                        : 'transparent',
                    borderColor: `color-mix(in oklab, ${colorValue} 70%, transparent)`,
                    ...(markKind === 'strikethrough'
                      ? {
                          backgroundImage: `linear-gradient(to bottom, transparent 45%, ${colorValue} 45%, ${colorValue} 57%, transparent 57%)`
                        }
                      : markKind === 'squiggly'
                        ? {
                            backgroundColor: colorValue,
                            maskImage: PDF_SQUIGGLY_MASK,
                            maskRepeat: 'repeat-x',
                            maskPosition: 'left bottom',
                            maskSize: '8px 4px'
                          }
                        : markKind === 'underline'
                          ? { borderBottom: `0.12rem solid ${colorValue}` }
                          : {})
                  }}
                />
              ))}
              {annotation && anchor ? (
                <PdfAnnotationMarker
                  id={annotation.id}
                  note={annotation.note}
                  selected={isSelected}
                  left={`${Math.min(0.97, anchor.x + anchor.width) * 100}%`}
                  top={`${anchor.y * 100}%`}
                />
              ) : null}
            </div>
          )
        })}
        {draft ? (
          <span
            data-pdf-region-draft="true"
            className="absolute border-2 border-primary bg-primary/10"
            style={{
              left: `${draft.x * 100}%`,
              top: `${draft.y * 100}%`,
              width: `${draft.width * 100}%`,
              height: `${draft.height * 100}%`
            }}
          />
        ) : null}
        {regionDraft ? (
          <Popover
            open
            onOpenChange={(open) => {
              if (!open && !regionDraft.saving) onSelected()
            }}
          >
            <PopoverAnchor asChild>
              <span
                className="absolute size-px"
                style={{
                  left: `${(regionDraft.rect.x + regionDraft.rect.width) * 100}%`,
                  top: `${(regionDraft.rect.y + regionDraft.rect.height) * 100}%`
                }}
              />
            </PopoverAnchor>
            <PopoverPanel
              data-pdf-region-bookmark-editor="true"
              aria-label={t('Area annotation')}
              align="end"
              side="bottom"
              collisionPadding={12}
              onEscapeKeyDown={(event) => {
                if (regionDraft.saving) {
                  event.preventDefault()
                  event.stopPropagation()
                }
              }}
              className="annotation-popover z-[110] w-80 max-w-[calc(100vw-1.5rem)] max-h-[var(--radix-popover-content-available-height)]"
              bodyClassName="space-y-2 p-3"
              footer={
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={regionDraft.saving}
                    onClick={() => {
                      setRegionDraft(undefined)
                      onSelected()
                    }}
                  >
                    {t('Cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={regionDraft.saving || !bookmarkSource || !pdfAnnotations.available}
                    onClick={() => void saveRegionDraft()}
                  >
                    {t('Save annotation')}
                  </Button>
                </>
              }
            >
              <div className="flex items-center gap-2 text-sm font-medium">
                <SquareDashedMousePointer className="size-4" aria-hidden="true" />
                {t('Area annotation')}
              </div>
              {regionDraft.text ? (
                <blockquote className="line-clamp-2 rounded-md bg-muted/70 px-2 py-1.5 text-xs leading-5 text-muted-foreground">
                  {regionDraft.text}
                </blockquote>
              ) : null}
              <label
                className="block text-xs font-medium"
                htmlFor={`pdf-bookmark-note-${regionDraft.id}`}
              >
                {t('Note (optional)')}
              </label>
              <Textarea
                id={`pdf-bookmark-note-${regionDraft.id}`}
                data-pdf-bookmark-note="true"
                autoFocus
                value={regionDraft.note}
                maxLength={20_000}
                placeholder={t('Annotation note')}
                disabled={regionDraft.saving}
                onChange={(event) =>
                  setRegionDraft({ ...regionDraft, note: event.target.value, error: undefined })
                }
              />
              <PdfMarkColorControls
                value={regionDraft.color}
                onChange={(color) => setRegionDraft({ ...regionDraft, color })}
                disabled={regionDraft.saving}
              />
              <div className="text-xs font-medium">{t('Tags')}</div>
              <TagSelection
                value={regionDraft.tagIds}
                onChange={(tagIds) => setRegionDraft({ ...regionDraft, tagIds })}
                disabled={regionDraft.saving || !pdfAnnotations.available}
              />
              {!bookmarkSource || !pdfAnnotations.available ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {!pdfAnnotations.available
                    ? t('Annotations are available after this conversation is saved.')
                    : t('PDF annotations are unavailable for this source.')}
                </p>
              ) : null}
              {regionDraft.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {regionDraft.error}
                </p>
              ) : null}
            </PopoverPanel>
          </Popover>
        ) : null}
      </div>
      {intent ? (
        <div
          data-pdf-region-selection="true"
          className="absolute inset-0 z-30 cursor-crosshair touch-none"
          onPointerDown={(event) => {
            if (regionDraft || event.button !== 0 || !event.isPrimary) return
            event.currentTarget.setPointerCapture(event.pointerId)
            const point = pointInPage(
              event.clientX,
              event.clientY,
              event.currentTarget.getBoundingClientRect()
            )
            setStart(point)
            setEnd(point)
          }}
          onPointerMove={(event) => {
            if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return
            setEnd(
              pointInPage(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
            )
          }}
          onPointerUp={(event) => {
            if (
              !start ||
              !event.isPrimary ||
              !event.currentTarget.hasPointerCapture(event.pointerId)
            )
              return
            const finished = normalizedPdfRect(
              start,
              pointInPage(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
            )
            event.currentTarget.releasePointerCapture(event.pointerId)
            if (finished) addRegion(event.currentTarget, finished)
            else {
              setStart(undefined)
              setEnd(undefined)
            }
          }}
        />
      ) : null}
    </>
  )
}

// Owns one lazy page canvas and releases its decoded bitmap outside the overscan window.
const ignoreTranslatedEvidence = (): void => {}

const PdfPageCanvas = memo(function PdfPageCanvas({
  document,
  nativeAnnotationRevision,
  pageNumber,
  pageWidth,
  outlineAspectRatio,
  registerDisposer,
  preservePaintOnRefresh = false,
  annotationProps,
  pdfEvidenceSource,
  pdfBookmarkSource,
  pdfRevealSource,
  selectedEvidenceId,
  selectedBookmarkId,
  onSelectEvidence,
  onSelectBookmark,
  onTextLayerRendered,
  onPageReady,
  onNavigate,
  linksEnabled,
  figureIndex,
  regionSelectionIntent,
  quickTextMark,
  onRegionSelected,
  geometry,
  pageMarker = true
}: {
  document: PdfDocument
  nativeAnnotationRevision: number
  pageNumber: number
  pageWidth: number
  outlineAspectRatio?: number
  registerDisposer: (dispose: () => void) => () => void
  preservePaintOnRefresh?: boolean
  annotationProps?: PreviewFileRendererProps
  pdfEvidenceSource?: PdfAnnotation['source']
  pdfBookmarkSource?: PdfAnnotationSource
  pdfRevealSource?: PdfAnnotation['source']
  selectedEvidenceId?: string
  selectedBookmarkId?: string
  onSelectEvidence: (id: string) => void
  onSelectBookmark?: (id?: string) => void
  onTextLayerRendered?: () => void
  onPageReady: () => void
  onNavigate: (
    destination: PdfLinkDestination,
    reference?: string,
    anchor?: FigureLinkAnchor
  ) => void
  linksEnabled: boolean
  figureIndex?: ReadonlyMap<string, PdfLinkDestination>
  regionSelectionIntent?: PdfRegionIntent
  pdfProseRegionIdentityKey?: string
  quickTextMark?: PdfTextMarkStyle
  onRegionSelected: () => void
  geometry?: Readonly<{ width: number; height: number }>
  pageMarker?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [setNearViewportRef, isNearViewport] = useNearViewport<HTMLDivElement>()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [hasPaint, setHasPaint] = useState(false)
  const textLayerHostRef = useRef<HTMLDivElement | null>(null)
  const textLayerRef = useRef<PdfTextLayerBuilder | undefined>(undefined)
  const linkLayerHostRef = useRef<HTMLDivElement | null>(null)
  const indexedLinksRef = useRef<HTMLDivElement>(null)
  const [linkEpoch, setLinkEpoch] = useState(0)
  const linkLayerId = useId()
  const pageRef = useRef<Awaited<ReturnType<PdfDocument['getPage']>> | undefined>(undefined)
  const renderTaskRef = useRef<
    ReturnType<Awaited<ReturnType<PdfDocument['getPage']>>['render']> | undefined
  >(undefined)
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  // A fresh viewport also invalidates paint when a translated page has the same dimensions.
  const [baseViewport, setBaseViewport] = useState<{
    width: number
    height: number
    rotation: number
  }>()
  const pageRotation = baseViewport?.rotation ?? 0

  // Acquire the page once while it is near the viewport and keep it alive; width changes then
  // re-rasterize this same page rather than reloading it through the range transport.
  useEffect(() => {
    if (!isNearViewport) return

    let canceled = false
    queueMicrotask(() => {
      if (!canceled) setStatus('loading')
    })
    // React clears the ref when removing an offscreen canvas, before passive cleanup runs.
    const ownedCanvas = canvasRef.current
    let disposed = false
    // Clear canvas backing storage on exit; removing the DOM node alone may retain its bitmap.
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      canceled = true
      renderTaskRef.current?.cancel()
      renderTaskRef.current = undefined
      textLayerRef.current?.cancel()
      textLayerRef.current = undefined
      pageRef.current?.cleanup()
      pageRef.current = undefined
      if (ownedCanvas && !preservePaintOnRefresh) {
        setHasPaint(false)
        ownedCanvas.width = 0
        ownedCanvas.height = 0
      }
    }
    const unregisterDisposer = registerDisposer(dispose)

    void document
      .getPage(pageNumber)
      .then((acquiredPage) => {
        if (canceled) {
          acquiredPage.cleanup()
          return
        }
        pageRef.current = acquiredPage
        const { width, height, rotation } = acquiredPage.getViewport({ scale: 1 })
        setBaseViewport({ width, height, rotation })
      })
      .catch((error: unknown) => {
        if (!canceled) {
          console.error(`Failed to load PDF page ${pageNumber}`, error)
          setStatus('error')
        }
      })

    return () => {
      unregisterDisposer()
      dispose()
    }
  }, [document, isNearViewport, pageNumber, registerDisposer, preservePaintOnRefresh])

  // A translated PDF refresh may release its old page proxies before replacement
  // rasterization finishes. Retain only the bitmap, and release it on viewport exit/unmount.
  useEffect(() => {
    const canvas = canvasRef.current
    return () => {
      setHasPaint(false)
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [isNearViewport])

  useLayoutEffect(() => {
    if (status === 'ready') onPageReady()
  }, [status, onPageReady])

  const rasterScale =
    baseViewport && pdfPageRasterScale(baseViewport, pageWidth, window.devicePixelRatio)
  // CSS can resize the existing bitmap while the intrinsic floor or canvas cap holds.
  useEffect(() => {
    const page = pageRef.current
    const canvas = canvasRef.current
    if (!isNearViewport || !page || !canvas || rasterScale === undefined) return

    let canceled = false
    const draw = async (): Promise<void> => {
      // Serialize against the previous render: PDF.js forbids two renders on one canvas, and its
      // cancel() settles asynchronously, so a resize-driven rerun must await the prior task first.
      const previous = renderTaskRef.current
      if (previous) {
        previous.cancel()
        await previous.promise.catch(() => undefined)
      }
      // The await above yields, during which the page can scroll out and dispose() can clear it;
      // bail before touching a disposed page or detached canvas.
      if (canceled || pageRef.current !== page) return

      const viewport = page.getViewport({ scale: rasterScale })
      const paintCanvas = preservePaintOnRefresh
        ? canvas.ownerDocument.createElement('canvas')
        : canvas
      const context = paintCanvas.getContext('2d')
      if (!context) throw new Error('Canvas 2D context unavailable.')

      paintCanvas.width = viewport.width
      paintCanvas.height = viewport.height
      const renderTask = page.render({
        canvas: paintCanvas,
        canvasContext: context,
        viewport,
        annotationMode: pdfjsLib.AnnotationMode.ENABLE_STORAGE
      })
      renderTaskRef.current = renderTask
      try {
        await renderTask.promise
        if (renderTaskRef.current === renderTask) renderTaskRef.current = undefined
        if (!canceled && pageRef.current === page) {
          if (paintCanvas !== canvas) {
            canvas.width = paintCanvas.width
            canvas.height = paintCanvas.height
            canvas.getContext('2d')!.drawImage(paintCanvas, 0, 0)
          }
          setHasPaint(true)
          setStatus('ready')
        }
      } finally {
        if (paintCanvas !== canvas) {
          paintCanvas.width = 0
          paintCanvas.height = 0
        }
      }
    }

    void draw().catch((error: unknown) => {
      // A canceled render (scroll-out, preview switch, or superseding resize) is expected teardown.
      if (canceled || isRenderCancel(error)) return
      console.error(`Failed to render PDF page ${pageNumber}`, error)
      setStatus('error')
    })

    return () => {
      canceled = true
      renderTaskRef.current?.cancel()
    }
  }, [
    isNearViewport,
    baseViewport,
    pageNumber,
    rasterScale,
    nativeAnnotationRevision,
    preservePaintOnRefresh
  ])

  useEffect(() => {
    const page = pageRef.current
    const host = textLayerHostRef.current
    if (!isNearViewport || !page || !host) {
      return
    }

    let canceled = false
    const renderText = async (): Promise<void> => {
      const { TextLayerBuilder } = await import('pdfjs-dist/web/pdf_viewer.mjs')
      if (canceled || pageRef.current !== page) return
      textLayerRef.current?.cancel()
      textLayerRef.current = undefined
      host.replaceChildren()
      const baseViewport = page.getViewport({ scale: 1 })
      const targetWidth = pageWidth > 0 ? pageWidth : baseViewport.width
      const viewport = page.getViewport({ scale: targetWidth / baseViewport.width })
      const textLayer = new TextLayerBuilder({
        pdfPage: page,
        onAppend: (layer: HTMLDivElement) => {
          if (canceled || pageRef.current !== page || textLayerRef.current !== textLayer) return
          layer.style.setProperty('--total-scale-factor', String(viewport.scale))
          layer.style.setProperty('--scale-round-x', '1px')
          layer.style.setProperty('--scale-round-y', '1px')
          layer.classList.add('pdf-text-layer')
          layer.dataset.pdfTextLayer = 'true'
          host.replaceChildren(layer)
        }
      })
      textLayerRef.current = textLayer
      await textLayer.render({ viewport, textContentParams: { includeMarkedContent: true } })
      // PDF.js registers even completed layers for global selection. Keep the
      // builder until disposal; a superseded late render must unregister itself.
      if (canceled || pageRef.current !== page || textLayerRef.current !== textLayer) {
        textLayer.cancel()
        return
      }
      for (const span of textLayer.div.querySelectorAll('span')) {
        if (!span.textContent?.trim()) span.classList.add('pdf-text-layer-whitespace')
      }
      setLinkEpoch((epoch) => epoch + 1)
      retryPendingAnnotationReveal()
      onTextLayerRendered?.()
    }

    void renderText().catch((error: unknown) => {
      if (!canceled && !isRenderCancel(error)) {
        console.error(`Failed to render PDF text layer for page ${pageNumber}`, error)
      }
    })
    return () => {
      canceled = true
      textLayerRef.current?.cancel()
      textLayerRef.current = undefined
      host.replaceChildren()
    }
  }, [isNearViewport, onTextLayerRendered, baseViewport, pageNumber, pageWidth])

  useEffect(() => {
    const page = pageRef.current
    const host = linkLayerHostRef.current
    if (!isNearViewport || !page || !host) return
    const controller = new AbortController()
    const dispose = (): void => {
      controller.abort()
      host.replaceChildren()
    }
    const unregister = registerDisposer(dispose)
    const base = page.getViewport({ scale: 1 })
    void renderPdfNativeLinks({
      host,
      page,
      document,
      viewport: page.getViewport({ scale: pageWidth > 0 ? pageWidth / base.width : 1 }),
      signal: controller.signal,
      onNavigate,
      label: t('Open link')
    })
      .then(() => {
        if (!controller.signal.aborted) setLinkEpoch((epoch) => epoch + 1)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) console.error('Failed to render PDF links', error)
      })
    return () => {
      unregister()
      dispose()
    }
  }, [
    document,
    isNearViewport,
    baseViewport,
    pageWidth,
    nativeAnnotationRevision,
    onNavigate,
    registerDisposer,
    t
  ])

  useLayoutEffect(() => {
    const host = indexedLinksRef.current
    const textLayer = textLayerHostRef.current?.querySelector<HTMLElement>('.pdf-text-layer')
    if (!host || !textLayer || !figureIndex?.size || !linksEnabled) return
    return renderIndexedFigureLinks({ host, textLayer, index: figureIndex, pageNumber, onNavigate })
  }, [figureIndex, linkEpoch, linksEnabled, pageNumber, onNavigate, isNearViewport, pageWidth])

  const pageSize = geometry ?? baseViewport
  const displayedAspectRatio = pageSize ? pageSize.width / pageSize.height : 3 / 4
  const displayedStatus = isNearViewport ? status : 'idle'

  const pageContent = (
    <>
      {!hasPaint &&
      (displayedStatus === 'loading' || (displayedStatus === 'idle' && isNearViewport)) ? (
        <div className="absolute inset-0">
          <PreviewLoadingContent compact />
        </div>
      ) : null}
      {displayedStatus === 'error' ? (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-text-300">
          {t('Page {{page}} could not be rendered', { page: pageNumber })}
        </div>
      ) : null}
      {isNearViewport ? (
        <>
          <canvas
            ref={canvasRef}
            width={0}
            height={0}
            className="pointer-events-none block size-full object-contain"
          />
          {<div ref={textLayerHostRef} className="absolute inset-0" />}
          {figureIndex?.size ? (
            <div
              ref={indexedLinksRef}
              className="pointer-events-none absolute inset-0 z-[1]"
              data-pdf-indexed-links
              inert={!linksEnabled}
            />
          ) : null}
          <div
            ref={linkLayerHostRef}
            id={linkLayerId}
            className="pointer-events-none absolute inset-0 z-[2]"
            data-pdf-native-links
            inert={!linksEnabled}
          />
        </>
      ) : null}
    </>
  )

  return (
    <div
      ref={setNearViewportRef}
      className={cn(
        'relative bg-bg-000 shadow-sm',
        // Alignment is owned by the parent column; fall back to a responsive width until it has
        // measured the fit width.
        pageWidth > 0 ? 'max-w-none' : 'w-full max-w-3xl'
      )}
      style={
        pageWidth > 0
          ? { aspectRatio: outlineAspectRatio ?? displayedAspectRatio, width: pageWidth }
          : { aspectRatio: outlineAspectRatio ?? displayedAspectRatio }
      }
      data-page-number={pageMarker ? pageNumber : undefined}
      data-pdf-page-number={pageNumber}
      data-pdf-page-rotation={pageRotation}
      data-pdf-page-ready={status === 'ready'}
    >
      {annotationProps && isNearViewport ? (
        <PreviewTextAnnotationSurface
          {...annotationProps}
          SelectionTranslation={
            annotationProps.item.source === 'literature' ? PdfSelectionTranslation : undefined
          }
          sourcePageNumber={pageNumber}
          pdfEvidenceSource={pdfEvidenceSource}
          pdfBookmarkSource={pdfBookmarkSource}
          pdfPageRotation={pageRotation}
          pdfExtractorVersion={`pdfjs-${pdfjsLib.version}`}
          quickTextMark={quickTextMark}
          onAnnotationAdded={onRegionSelected}
        >
          {pageContent}
        </PreviewTextAnnotationSurface>
      ) : (
        pageContent
      )}
      {isNearViewport &&
      status === 'ready' &&
      (pdfEvidenceSource || pdfBookmarkSource || pdfRevealSource) ? (
        <PdfEvidenceLayer
          key={regionSelectionIntent ?? 'viewing'}
          pageNumber={pageNumber}
          pageRotation={pageRotation}
          source={pdfEvidenceSource ?? pdfRevealSource}
          bookmarkSource={pdfBookmarkSource}
          canvas={canvasRef}
          textLayer={textLayerHostRef}
          intent={regionSelectionIntent}
          activeAnnotations={annotationProps?.activeAnnotations ?? []}
          selectedAnnotationId={selectedEvidenceId}
          selectedBookmarkId={selectedBookmarkId}
          onAddAnnotation={pdfEvidenceSource ? annotationProps?.onAddAnnotation : undefined}
          onRemoveAnnotation={annotationProps?.onRemoveAnnotation}
          onSelectAnnotation={onSelectEvidence}
          onSelectBookmark={onSelectBookmark}
          onAnnotationError={annotationProps?.onAnnotationError}

          onSelected={onRegionSelected}
        />
      ) : null}
    </div>
  )
})

type PdfPreviewContentProps = {
  path: string
  name: string
  source?: PreviewFileSource
  projectId?: string
  sessionId?: string
  managedFileId?: string
  selectedVersionId?: string
  mimeType?: string
  size?: number
  mtimeMs?: number
  onPdfTranslationChange?: PreviewFileRendererProps['onPdfTranslationChange']
  pdfProseRegions?: PreviewFileRendererProps['pdfProseRegions']
  pdfProseRegionIdentityKey?: string
  onPdfProseRegionsChange?: PreviewFileRendererProps['onPdfProseRegionsChange']
  onReadingPositionChange?: PreviewFileRendererProps['onPdfReadingPositionChange']
  annotationProps?: PreviewFileRendererProps
  pdfEvidenceSource?: PdfAnnotation['source']
  structureSource?: PdfStructureSource
  pdfBookmarkSource?: PdfAnnotationSource
  pdfBookmarkSourceUnavailable?: boolean
  pdfRevealSource?: PdfAnnotation['source']
  nativeImportProgress?: PdfNativeAnnotationImportProgress
  onCancelNativeImport?: () => void
  presentation?: PreviewFileRendererProps['presentation']
  translationSource?: PdfTranslationSource
  translation?: PdfTranslationResults
  /** Layout for embedded translations without saved translation settings. */
  translationLayout?: 'reflow'
  translationArtifact?: PdfTranslationArtifact
  translationExecutor?: PdfTranslationExecutor
  translationDocumentSource?: PdfDocumentSource
  onTranslationDocument?: (context: PdfTranslationDocumentContext) => void | Promise<void>
}

// One resource owner determines presentation before mounting either preview surface.
export const PdfPreviewContent = (props: PdfPreviewContentProps): React.JSX.Element => {
  const { t } = useTranslation()
  const {
    source = 'local',
    path,
    projectId,
    sessionId,
    managedFileId,
    selectedVersionId,
    mimeType
  } = props
  const requestKey = createPreviewResourceKey({ ...props, source })
  const generation = usePreviewResourceGeneration()
  const resourceRequestKey = `${requestKey}:${generation}`
  const [documentState, setDocumentState] = useState<DocumentState | null>(null)
  const pageDisposersRef = useMemo(
    () => ({ requestKey: resourceRequestKey, current: new Set<() => void>() }),
    [resourceRequestKey]
  )
  useEffect(() => {
    if (!desktopRuntimeWritable()) return
    let canceled = false
    let document: PdfDocument | undefined
    let loadingTask: ReturnType<typeof createManagedPdfLoadingTask> | undefined
    let resourceId: string | undefined
    let disposePromise: Promise<void> | undefined
    const dispose = (): Promise<void> => {
      disposePromise ??= (async () => {
        // Cancel page renders before destroying their shared PDF.js document and resource.
        for (const disposePage of pageDisposersRef.current) disposePage()
        pageDisposersRef.current.clear()

        try {
          if (document) await document.destroy()
          else if (loadingTask) await loadingTask.destroy()
        } catch (error) {
          console.error('Failed to destroy PDF preview', error)
        }

        if (resourceId) {
          try {
            await window.api.previewResources.release({ resourceId })
          } catch (error) {
            // A disconnected backend has already revoked its preview resources.
            if (desktopRuntimeWritable()) {
              console.error('Failed to release PDF preview resource', error)
            }
          }
        }
      })()
      return disposePromise
    }

    void (async () => {
      try {
        const resource = await window.api.previewResources.acquire(
          createManagedPreviewRequest({
            source,
            path,
            projectId,
            sessionId,
            managedFileId,
            selectedVersionId,
            mimeType
          })
        )
        resourceId = resource.id
        const sourceIdentity =
          typeof resource.sourceChecksum === 'string' &&
          /^[a-f0-9]{64}$/.test(resource.sourceChecksum) &&
          Number.isSafeInteger(resource.size) &&
          resource.size > 0
            ? Object.freeze({
                sourceChecksum: resource.sourceChecksum,
                sourceSizeBytes: resource.size
              })
            : undefined
        if (canceled) {
          await dispose()
          return
        }

        loadingTask = createManagedPdfLoadingTask(resource)
        document = await loadingTask.promise
        if (canceled) {
          await dispose()
          return
        }

        setDocumentState({
          requestKey: resourceRequestKey,
          status: 'ready',
          document,
          size: resource.size,
          sourceIdentity
        })
      } catch (error: unknown) {
        // Closing or switching a preview can reject the PDF.js task while cleanup destroys it.
        if (!canceled) {
          if (!isUnavailableFileError(error)) console.error('Failed to load PDF preview', error)
          setDocumentState({ requestKey: resourceRequestKey, status: 'error', error })
        }
        await dispose()
      }
    })()

    return () => {
      canceled = true
      if (resourceId) void dispose()
    }
  }, [
    managedFileId,
    mimeType,
    path,
    projectId,
    resourceRequestKey,
    selectedVersionId,
    sessionId,
    source,
    pageDisposersRef
  ])

  const currentState = documentState?.requestKey === resourceRequestKey ? documentState : null
  const usesLiteratureReader = source === 'literature' && Boolean(props.annotationProps)
  const singlePage =
    !usesLiteratureReader &&
    currentState?.status === 'ready' &&
    currentState.document.numPages === 1
  const onReadingPositionChange = props.onReadingPositionChange
  useEffect(() => {
    if (singlePage) onReadingPositionChange?.({ pageNumber: 1, pageCount: 1 })
  }, [singlePage, resourceRequestKey, onReadingPositionChange])
  // Keep a multi-page reader mounted during backend recovery so it retains its viewport anchor.
  const [multiPageKey, setMultiPageKey] = useState<string>()
  if (
    currentState?.status === 'ready' &&
    (currentState.document.numPages > 1 || usesLiteratureReader) &&
    multiPageKey !== requestKey
  )
    setMultiPageKey(requestKey)
  if (currentState?.status === 'error' && multiPageKey !== requestKey) {
    return (
      <PreviewErrorCard
        name={props.name}
        error={currentState.error}
        fallbackMessage={t("This PDF couldn't be rendered for preview")}
      />
    )
  }
  if (singlePage) {
    return (
      <SinglePagePdfPreview
        key={resourceRequestKey}
        document={currentState.document}
        name={props.name}
        pageDisposersRef={pageDisposersRef}
      />
    )
  }
  if (!currentState && multiPageKey !== requestKey) return <PreviewLoadingContent />
  return (
    <PdfReaderContent {...props} documentState={currentState} pageDisposersRef={pageDisposersRef} />
  )
}

const PdfReaderContent = ({
  path,
  name,
  source = 'local',
  projectId,
  sessionId,
  managedFileId,
  selectedVersionId,
  mimeType,
  size,
  mtimeMs,
  onReadingPositionChange,
  onPdfTranslationChange,
  annotationProps,
  pdfEvidenceSource,
  pdfBookmarkSource,
  structureSource,
  pdfBookmarkSourceUnavailable = false,
  pdfRevealSource,
  nativeImportProgress,
  onCancelNativeImport,
  presentation = 'reader',
  translationSource: suppliedTranslationSource,
  translation: suppliedTranslation,
  translationLayout,
  translationExecutor,
  translationDocumentSource,
  translationArtifact,
  onTranslationDocument,
  documentState,
  pageDisposersRef
}: PdfPreviewContentProps & {
  documentState: DocumentState | null
  pageDisposersRef: React.RefObject<Set<() => void>>
}): React.JSX.Element => {
  const { t } = useTranslation()
  const pdfAnnotations = usePdfAnnotations()
  const [historyError, setHistoryError] = useState(false)
  const attachmentVersionId =
    source === 'literature'
      ? (parseLiteratureAttachmentVersionReference(path) ?? undefined)
      : undefined
  const figuresSource = useMemo<PdfStructureSource | undefined>(
    () => structureSource ?? (attachmentVersionId ? { attachmentVersionId } : undefined),
    [structureSource, attachmentVersionId]
  )
  const requestKey = createPreviewResourceKey({
    projectId,
    sessionId,
    source,
    path,
    managedFileId,
    selectedVersionId,
    mimeType,
    size,
    mtimeMs
  })
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const panGestureRef = useRef<PdfPanGesture | undefined>(undefined)
  const viewportAnchorRef = useRef<PdfViewportAnchor | undefined>(undefined)
  const retainRecoveryViewport = useCallback(() => {
    const anchor = readViewportAnchor(scrollRef.current)
    if (anchor) viewportAnchorRef.current = anchor
  }, [])
  const generation = usePreviewResourceGeneration(retainRecoveryViewport)
  const resourceRequestKey = `${requestKey}:${generation}`
  const pendingLinkRef = useRef<
    | {
        destination: PdfLinkDestination
        translated: boolean
        sourcePageNumber?: number
        centerAnchor?: boolean
      }
    | undefined
  >(undefined)
  const pendingAnnotationPageRef = useRef<number | undefined>(undefined)
  const [readingHistory, setReadingHistory] = useState<{
    key: string
    back: PdfReadingLocation[]
    forward: PdfReadingLocation[]
  }>({ key: resourceRequestKey, back: [], forward: [] })
  if (readingHistory.key !== resourceRequestKey)
    setReadingHistory({ key: resourceRequestKey, back: [], forward: [] })
  useLayoutEffect(() => {
    pendingLinkRef.current = undefined
    pendingAnnotationPageRef.current = undefined
  }, [resourceRequestKey])
  const [zoom, setZoom] = useState(1)
  const [cursorMode, setCursorMode] = useState<PdfCursorMode>('select')
  const [textMarkStyle, setTextMarkStyle] = useState<PdfTextMarkStyle>({
    kind: 'highlight',
    color: 'yellow'
  })
  const [panning, setPanning] = useState(false)
  const [rendition, setRendition] = useState<PdfRendition>('original')
  const [draftContentFirst, setDraftContentFirst] = useState(false)
  const [translationSetupKey, setTranslationSetupKey] = useState<string>()
  const translationSetupOpen = translationSetupKey === resourceRequestKey
  const [translationOpen, setTranslationOpen] = useState(false)
  const [suppressedRecoveryKey, setSuppressedRecoveryKey] = useState<string>()
  const pendingNewTranslation = useRef<
    | {
        key: string
        document: PdfDocument
        options: PdfTranslationOptions
      }
    | undefined
  >(undefined)
  const translationToggleRef = useRef<HTMLButtonElement>(null)
  const translationCloseRef = useRef<HTMLButtonElement>(null)
  const translationPanelId = useId()
  const readerActionRef = useRef<number | undefined>(undefined)
  const [translationQuery, setTranslationQuery] = useState('')
  const [translationSearchOpen, setTranslationSearchOpen] = useState(false)
  const [selectedTranslation, setSelectedTranslation] = useState<string>()
  const [translationReviewOpen, setTranslationReviewOpen] = useState(false)
  const [showParagraphMarkers, setShowParagraphMarkers] = useState(false)
  const [focusedTranslation, setFocusedTranslation] = useState(false)
  const [verifiedTranslation, setVerifiedTranslation] = useState<{
    input: PdfTranslationResults
    source: PdfTranslationSource
    value: PdfTranslation
    document: PdfDocument
    status: ReturnType<typeof usePdfTranslationJob>['state']['status']
    language?: string
    contentFirst?: boolean
  }>()
  const [readingMode, setReadingMode] = useState<'original' | 'figures' | 'notes'>('original')
  const [figurePreviewState, setFigurePreview] = useState<{
    key: string
    source?: PdfStructureSource
    image: string
    caption?: string
    reference: string
    destination: PdfLinkDestination
    figureDestination?: PdfLinkDestination
    anchor: FigureLinkAnchor | undefined
    session: number
  }>()
  const figurePreviewSession = useRef(0)
  const figurePreviewRequest = useRef<AbortController | null>(null)
  const figurePreviewTrigger = useRef<HTMLElement | null>(null)
  const dismissFigurePreview = useCallback(() => {
    figurePreviewRequest.current?.abort()
    setFigurePreview(undefined)
    if (figurePreviewTrigger.current?.isConnected)
      figurePreviewTrigger.current.focus({ preventScroll: true })
    else scrollRef.current?.focus({ preventScroll: true })
    figurePreviewTrigger.current = null
  }, [])
  const [figuresVisited, setFiguresVisited] = useState(false)
  const [figuresBusy, setFiguresBusy] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [outlineWidth, setOutlineWidth] = useState(OUTLINE_DEFAULT_WIDTH)
  const [notesOpen, setNotesOpen] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(320)
  const [readerWidth, setReaderWidth] = useState(0)
  const readerRef = useRef<HTMLDivElement>(null)
  const notebookPanelId = useId()
  const notesToggleRef = useRef<HTMLButtonElement>(null)
  const notesTabRef = useRef<HTMLButtonElement>(null)
  const notesResizeRef = useRef<
    { pointerId: number; startX: number; startWidth: number } | undefined
  >(undefined)
  const hasNotes = Boolean(attachmentVersionId || pdfBookmarkSource)
  const hasReadingTabs = Boolean(figuresSource || pdfBookmarkSource) && presentation !== 'search'
  const showNotesSidebar =
    presentation !== 'search' && notesOpen && !translationOpen && readingMode === 'original'
  const showTranslationSidebar = translationOpen && readingMode === 'original'
  const translationDocked = readerWidth >= 1000
  const showNavigationSidebar = outlineOpen && (!showTranslationSidebar || translationDocked)
  const maxSidebarWidth = Math.min(
    RIGHT_SIDEBAR_MAX_WIDTH,
    Math.max(RIGHT_SIDEBAR_MIN_WIDTH, readerWidth - 752)
  )
  const effectiveSidebarWidth = Math.min(sidebarWidth, maxSidebarWidth)
  const resizeSidebar = (width: number): void =>
    setSidebarWidth(Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.min(maxSidebarWidth, width)))
  const floatingNotes = showNotesSidebar && readerWidth < SIDEBAR_MIN_READER_WIDTH
  const effectiveNotesWidth = floatingNotes
    ? Math.max(0, Math.min(320, readerWidth - 16))
    : effectiveSidebarWidth
  const [currentPage, setCurrentPage] = useState(1)
  const currentPageRef = useRef(1)
  const [outlinePosition, setOutlinePosition] = useState({ pageNumber: 1, top: 0 })
  const [selectedOutline, setSelectedOutline] = useState<
    Readonly<{ requestKey: string; id: string }> | undefined
  >()
  const outlineClickRef = useRef<{ top: number; left: number } | undefined>(undefined)
  const [pageLabels, setPageLabels] = useState<
    Readonly<{ requestKey: string; labels: readonly string[] | null }> | undefined
  >()
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string>()
  const [selectedBookmarkId, setSelectedBookmarkId] = useState<string>()
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTranslated, setSearchTranslated] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<readonly PdfSearchPageMatches[]>([])
  const [searchResultCount, setSearchResultCount] = useState(0)
  const [searchIncomplete, setSearchIncomplete] = useState(false)
  const [selectedSearchIndex, setSelectedSearchIndex] = useState(0)
  const [textLayerEpoch, setTextLayerEpoch] = useState(0)
  const searchTextCacheRef = useRef(new PdfSearchTextCache())
  const pendingSearchRevealRef = useRef<
    | {
        document: PdfDocument
        requestKey: string
        query: string
        match: PdfSearchMatch
      }
    | undefined
  >(undefined)
  const [outlineState, setOutlineState] = useState<
    Readonly<{ requestKey: string; items: readonly PdfOutlineItem[] }> | undefined
  >()
  // The PreviewPanel path remounts on a file switch, but the Files-tab dialog updates item in place
  // with no contentKey, so reset view and interaction state whenever the previewed file changes.
  const [zoomedKey, setZoomedKey] = useState(requestKey)
  if (zoomedKey !== requestKey) {
    setZoomedKey(requestKey)
    setRendition('original')
    setDraftContentFirst(false)
    setTranslationOpen(false)
    setTranslationQuery('')
    setTranslationSearchOpen(false)
    setTranslationReviewOpen(false)
    setSelectedTranslation(undefined)
    setShowParagraphMarkers(false)
    setFocusedTranslation(false)
    setZoom(1)
    setCursorMode('select')

    setPanning(false)
    setReadingMode('original')
    setHistoryError(false)
    setFiguresVisited(false)
    setOutlineOpen(false)
    setOutlineWidth(OUTLINE_DEFAULT_WIDTH)
    setNotesOpen(false)
    setSidebarWidth(320)
    setCurrentPage(1)
    setOutlinePosition({ pageNumber: 1, top: 0 })
    setSelectedOutline(undefined)
    setSelectedEvidenceId(undefined)
    setSelectedBookmarkId(undefined)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchResults([])
    setSearchResultCount(0)
    setSearchIncomplete(false)
    setSelectedSearchIndex(0)
  }
  useLayoutEffect(
    () => () => {
      if (readerActionRef.current !== undefined) cancelAnimationFrame(readerActionRef.current)
    },
    [resourceRequestKey]
  )
  useLayoutEffect(() => {
    viewportAnchorRef.current = undefined
    currentPageRef.current = 1
    outlineClickRef.current = undefined
    searchTextCacheRef.current.clear()
  }, [requestKey])
  // The width one page fills at 100%: the content box, capped to a comfortable reading width. Owned
  // here so one ResizeObserver serves the whole document instead of one per page.
  const [fitWidth, setFitWidth] = useState(0)
  // The real (uncapped) content-box width, used only to decide when a zoomed page actually
  // overflows the viewport — distinct from the capped fitWidth that sizes a 100% page.
  const [viewportWidth, setViewportWidth] = useState(0)
  const measureRef = useRef<HTMLDivElement | null>(null)
  const registerPageDisposer = useCallback(
    (dispose: () => void): (() => void) => {
      pageDisposersRef.current.add(dispose)
      return () => pageDisposersRef.current.delete(dispose)
    },
    [pageDisposersRef]
  )
  const handleTextLayerRendered = useCallback(() => {
    setTextLayerEpoch((epoch) => epoch + 1)
  }, [])
  const canSelectArea = Boolean(annotationProps?.onAddAnnotation && pdfEvidenceSource)
  const canAnnotateArea = Boolean(pdfBookmarkSource && pdfAnnotations.available)
  const canAnnotateText =
    canAnnotateArea && Boolean(annotationProps) && !annotationProps?.annotationVersionPending
  if (
    (!canSelectArea && cursorMode === 'area') ||
    (!canAnnotateArea && cursorMode === 'area-annotation') ||
    (!canAnnotateText && cursorMode === 'text-annotation')
  )
    setCursorMode('select')

  const captureViewportAnchor = useCallback((): void => {
    const anchor = readViewportAnchor(scrollRef.current)
    if (anchor) viewportAnchorRef.current = anchor
  }, [])

  useEffect(() => {
    const onConnectionState = (event: Event): void => {
      if ((event as CustomEvent<WebEventConnectionState>).detail.phase === 'reconnecting') {
        captureViewportAnchor()
      }
    }
    window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, onConnectionState)
    return () => window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, onConnectionState)
  }, [captureViewportAnchor])
  useLayoutEffect(() => {
    searchTextCacheRef.current.clear()
  }, [generation])

  const updateZoom = useCallback(
    (resolve: (current: number) => number): void => {
      pendingLinkRef.current = undefined
      captureViewportAnchor()
      setZoom((current) => {
        const next = resolve(current)
        if (next === current) viewportAnchorRef.current = undefined
        return next
      })
    },
    [captureViewportAnchor]
  )

  // Ctrl/Cmd+wheel zooms the document instead of scrolling, matching the image preview gesture.
  // A trackpad/pinch emits many small wheel events per gesture, so accumulate deltaY and apply it
  // proportionally once per frame — one gesture yields a controlled zoom and few rerasterizations.
  // Keyed to requestKey and run as a layout effect so a file switch cancels any queued frame during
  // commit — before the browser's rAF phase — so a stale flush cannot re-apply zoom on top of the
  // new document's reset (a passive-effect cleanup would run after paint, too late to cancel it).
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element) return

    let pendingDelta = 0
    let frame: number | undefined
    const flush = (): void => {
      frame = undefined
      const delta = pendingDelta
      pendingDelta = 0
      if (delta !== 0) {
        updateZoom((current) => clampZoom(current - delta * ZOOM_WHEEL_SENSITIVITY))
      }
    }
    const handleWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      pendingDelta += event.deltaY
      frame ??= requestAnimationFrame(flush)
    }

    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', handleWheel)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [requestKey, updateZoom])

  // Measure the content-box width before paint (zero-height probe, unaffected by page overflow) so
  // pages rasterize once at the right width on open. Tracks the current width so pages stay
  // responsive: narrowing the panel (or returning from full screen) shrinks them back to fit.
  useLayoutEffect(() => {
    const element = measureRef.current
    if (!element) return
    let measuredRawWidth = 0

    const measure = (): void => {
      const measuredReaderWidth = readerRef.current?.clientWidth ?? 0
      setReaderWidth((current) => (current === measuredReaderWidth ? current : measuredReaderWidth))
      const raw = element.clientWidth
      if (raw <= 0) return
      const width = Math.min(raw, FIT_PAGE_WIDTH)
      if (measuredRawWidth > 0 && raw !== measuredRawWidth && !viewportAnchorRef.current) {
        captureViewportAnchor()
      }
      measuredRawWidth = raw
      setFitWidth((current) => (width === current ? current : width))
      setViewportWidth((current) => (raw === current ? current : raw))
    }
    measure()

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (readerRef.current) observer.observe(readerRef.current)
    return () => observer.disconnect()
  }, [captureViewportAnchor])

  const currentDocumentState =
    documentState?.requestKey === resourceRequestKey ? documentState : null
  const hasError = currentDocumentState?.status === 'error'
  const document = currentDocumentState?.status === 'ready' ? currentDocumentState.document : null
  const [paintedDocument, setPaintedDocument] = useState<PdfDocument | null>(null)
  const handleOriginalPageReady = useCallback(() => {
    setPaintedDocument(document)
    handleTextLayerRendered()
  }, [document, handleTextLayerRendered])
  const [indexedDocument, setIndexedDocument] = useState<{
    document: PdfDocument
    index: ReadonlyMap<string, PdfLinkDestination>
  }>()
  useEffect(() => {
    if (!document || document !== paintedDocument || presentation === 'search') return
    const controller = new AbortController()
    void buildPdfFigureIndex(document, controller.signal)
      .then((index) => {
        if (!controller.signal.aborted) setIndexedDocument({ document, index })
      })
      .catch(() => {
        /* Native links remain available when text cannot be read. */
      })
    return () => controller.abort()
  }, [document, paintedDocument, presentation])
  const pagePreviewCache = useMemo(
    () => document && createPdfPagePreviewCache(document),
    [document]
  )
  useEffect(() => () => pagePreviewCache?.clear(), [pagePreviewCache])

  const sourceIdentity =
    currentDocumentState?.status === 'ready' ? currentDocumentState.sourceIdentity : undefined
  const nativeAnnotationRevision = useNativePdfVisibility(
    document,
    pdfBookmarkSource,
    pdfAnnotations.sessionId,
    nativeImportProgress?.phase === 'completed' ? nativeImportProgress.operationId : undefined,
    pdfAnnotations.available
  )
  const pdfExport = usePdfExport({
    document,
    source: pdfBookmarkSource,
    path,
    name,
    versionId: selectedVersionId,
    size: currentDocumentState?.status === 'ready' ? currentDocumentState.size : undefined
  })
  const pageCount = document?.numPages ?? 0
  const effectiveTranslationExecutor =
    translationDocumentSource &&
    translationDocumentSource.checksum !== sourceIdentity?.sourceChecksum
      ? undefined
      : translationExecutor
  const preparationAvailable =
    Boolean(attachmentVersionId || effectiveTranslationExecutor) &&
    presentation !== 'search' &&
    !suppliedTranslationSource &&
    !suppliedTranslation &&
    !onTranslationDocument
  const recovery = usePdfTranslationCheckpoint(
    attachmentVersionId ?? translationDocumentSource,
    presentation !== 'search' &&
      !suppliedTranslationSource &&
      !suppliedTranslation &&
      !onTranslationDocument
  )
  const recoverySuppressed = suppressedRecoveryKey === resourceRequestKey
  const recoveryCheckpoint = recoverySuppressed ? undefined : recovery.checkpoint
  const recoveryLoading = recovery.selecting || (!recoverySuppressed && recovery.loading)
  const recoveryError = recoverySuppressed ? false : recovery.error
  const translationStructureContext = useMemo(
    () =>
      figuresSource && sourceIdentity
        ? { source: figuresSource, identity: sourceIdentity }
        : undefined,
    [figuresSource, sourceIdentity]
  )
  const preparation = usePdfTranslationPreparation(
    preparationAvailable ? document : null,
    resourceRequestKey,
    attachmentVersionId,
    sourceIdentity,
    recoveryCheckpoint,
    translationStructureContext
  )
  const preparedJobSource = useMemo(() => {
    if (preparation.state.status !== 'ready') return undefined
    const extraction = preparation.state.extraction
    if (recoveryCheckpoint || !draftContentFirst) return extraction.source
    const source = applyPdfContentFirstPolicy(extraction.source)
    rememberPdfTranslationExtraction({ ...extraction, source })
    return source
  }, [preparation.state, recoveryCheckpoint, draftContentFirst])
  const jobSource =
    document && presentation !== 'search'
      ? preparation.state.status === 'ready'
        ? preparedJobSource
        : suppliedTranslationSource?.resourceRequestKey === resourceRequestKey &&
            suppliedTranslationSource.fingerprint === document.fingerprints[0]
          ? suppliedTranslationSource
          : undefined
      : undefined
  const translationWorkflowAvailable =
    preparationAvailable || Boolean(jobSource && effectiveTranslationExecutor)
  const prepareFullText = preparation.start
  useEffect(() => {
    if (recoveryCheckpoint && preparation.state.status === 'idle') prepareFullText()
  }, [prepareFullText, preparation.state.status, recoveryCheckpoint])
  const translationJob = usePdfTranslationJob(
    jobSource,
    effectiveTranslationExecutor,
    recoveryCheckpoint
  )
  useEffect(() => {
    const pending = pendingNewTranslation.current
    if (!pending) return
    if (
      pending.key !== resourceRequestKey ||
      pending.document !== document ||
      preparation.state.status === 'error' ||
      preparation.state.status === 'cancelled'
    ) {
      pendingNewTranslation.current = undefined
      return
    }
    if (preparation.state.status === 'idle') prepareFullText()
    else if (preparation.state.status === 'ready') {
      // Start only after React has installed the freshly extracted source in the job owner.
      pendingNewTranslation.current = undefined
      translationJob.restart(pending.options)
    }
  }, [resourceRequestKey, document, preparation.state.status, prepareFullText, translationJob])
  const {
    status: translationStatus,
    done: translatedCount,
    total: translationTotal
  } = translationJob.state
  const cancelTranslation = translationJob.cancel
  const savedTranslationKey = translationJob.state.results?.checkpoint?.key
  const refreshEditions = recovery.refreshEditions
  useEffect(() => {
    if (translationStatus !== 'idle') refreshEditions()
  }, [translationStatus, savedTranslationKey, refreshEditions])
  useLayoutEffect(() => {
    onPdfTranslationChange?.(
      translationStatus === 'running'
        ? { done: translatedCount, total: translationTotal, cancel: cancelTranslation }
        : undefined
    )
  }, [
    onPdfTranslationChange,
    translationStatus,
    translatedCount,
    translationTotal,
    cancelTranslation
  ])
  useLayoutEffect(
    () => () => onPdfTranslationChange?.(undefined),
    [onPdfTranslationChange, resourceRequestKey]
  )
  const recoveryMismatch = useMemo(
    () =>
      Boolean(
        recoveryCheckpoint && jobSource && !restorePdfTranslationJob(jobSource, recoveryCheckpoint)
      ),
    [recoveryCheckpoint, jobSource]
  )

  const translationSource = translationJob.state.results?.source ?? suppliedTranslationSource
  const translation = translationJob.state.results ?? suppliedTranslation
  useLayoutEffect(() => {
    if (!document || !onTranslationDocument || presentation === 'search') return
    const controller = new AbortController()
    void Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted)
          return onTranslationDocument({
            document,
            resourceRequestKey,
            sourceIdentity,
            signal: controller.signal
          })
      })
      .catch((error) => {
        if (!controller.signal.aborted) console.error('PDF translation extraction failed', error)
      })
    return () => controller.abort()
  }, [document, resourceRequestKey, sourceIdentity, presentation, onTranslationDocument])
  const bindTranslation = useMemo(() => createPdfTranslationBinder(), [])
  // Edition snapshots may have different blocks. Keep the last verified edition
  // intact while the replacement is checked, only within this exact reader/PDF.
  const switchingEdition = Boolean(
    recoveryCheckpoint &&
    translation?.checkpoint?.key === recoveryCheckpoint.key &&
    verifiedTranslation?.input.checkpoint &&
    verifiedTranslation.input.checkpoint.key !== recoveryCheckpoint.key &&
    verifiedTranslation.document === document &&
    verifiedTranslation.source.resourceRequestKey === resourceRequestKey
  )
  const currentTranslation = useMemo(() => {
    if (
      presentation === 'search' ||
      !translation ||
      translationSource?.resourceRequestKey !== resourceRequestKey ||
      verifiedTranslation?.document !== document
    )
      return undefined
    if (switchingEdition) return verifiedTranslation.value
    if (verifiedTranslation.source !== translationSource) return undefined
    if (verifiedTranslation.input === translation) return verifiedTranslation.value
    return isPdfTranslationResultExtension(verifiedTranslation.input, translation, true)
      ? verifiedTranslation.value
      : undefined
  }, [
    document,
    presentation,
    resourceRequestKey,
    translation,
    translationSource,
    verifiedTranslation,
    switchingEdition
  ])
  const setupTranslationStatus = switchingEdition ? verifiedTranslation!.status : translationStatus
  const restoringTranslation = Boolean(
    recoveryCheckpoint &&
    // An empty recovered job has no rendition to verify; expose its explicit retry controls.
    (preparation.state.status !== 'ready' || translationStatus === 'idle' || translation) &&
    !currentTranslation &&
    !recoveryError &&
    !recoveryMismatch &&
    preparation.state.status !== 'error' &&
    preparation.state.status !== 'cancelled'
  )
  const translationLanguage = translationJob.state.options?.language ?? recoveryCheckpoint?.language
  const contentFirst =
    translationJob.state.options?.contentFirst ?? recoveryCheckpoint?.contentFirst
  const savedTranslationLanguage = switchingEdition
    ? verifiedTranslation?.language
    : translationLanguage
  const supportsTranslatedPdf =
    savedTranslationLanguage === undefined ||
    isPdfTranslationLanguageSupported(savedTranslationLanguage)
  const languagePdfReason = supportsTranslatedPdf
    ? undefined
    : t(
        'PDF generation is unavailable for this language. Saved text translations remain available.'
      )
  const outputLayout = (switchingEdition ? verifiedTranslation?.contentFirst : contentFirst)
    ? 'reflow'
    : !translationJob.state.options && !recoveryCheckpoint
      ? translationLayout
      : undefined
  const translatedDocument = usePdfTranslationDocument(
    document,
    // Keep the last verified snapshot readable while newly completed paragraphs are checked.
    currentTranslation && (supportsTranslatedPdf || translationArtifact)
      ? verifiedTranslation?.input
      : undefined,
    translationArtifact,
    resourceRequestKey,
    captureViewportAnchor,
    outputLayout,
    translationStatus === 'running',
    translationStructureContext
  )
  const pairedDocument = translatedDocument.ready
  const preparingFirstTranslationPdf =
    !pairedDocument && (restoringTranslation || translatedDocument.state.status === 'loading')
  const pdfRenditionUnavailableReason =
    languagePdfReason ??
    (translatedDocument.state.status === 'error'
      ? t('The translated PDF could not be prepared. Read the translated text in the sidebar.')
      : preparingFirstTranslationPdf
        ? t('Preparing translated PDF…')
        : t('Available when the translated PDF is ready.'))
  const translationPanelLoading =
    preparingFirstTranslationPdf &&
    translationJob.state.status !== 'running' &&
    !currentTranslation?.units.length
  const translationComplete = useMemo(
    () =>
      Boolean(
        currentTranslation &&
        translationSource &&
        currentTranslation.units.length ===
          translationSource.units.filter((unit) => !unit.sourceOnly).length
      ),
    [currentTranslation, translationSource]
  )
  const searchDocument = searchTranslated && pairedDocument ? pairedDocument.document : document
  const [findSelection, setFindSelection] = useState<PdfFindSelection>()
  const layerSearchTexts = useRef(new WeakMap<HTMLElement, PdfSearchText>())
  const readSearchPage = useCallback(
    (pageNumber: number) =>
      searchTextCacheRef.current.get(pageNumber, async () => {
        const page = await searchDocument!.getPage(pageNumber)
        try {
          const content = await page.getTextContent()
          return pdfSearchText(content.items.map((item) => ('str' in item ? item : {})))
        } finally {
          page.cleanup()
        }
      }),
    [searchDocument]
  )
  const [searchedDocument, setSearchedDocument] = useState(searchDocument)
  if (searchedDocument !== searchDocument) {
    setSearchedDocument(searchDocument)
    setSearchResults([])
    setSearchResultCount(0)
    setSearchIncomplete(false)
    setSelectedSearchIndex(0)
  }
  useEffect(() => {
    searchTextCacheRef.current.clear()
    layerSearchTexts.current = new WeakMap()
    pendingSearchRevealRef.current = undefined
  }, [searchDocument])
  const canRetryPdfGeneration =
    supportsTranslatedPdf &&
    translatedDocument.state.status === 'error' &&
    !translatedDocument.state.retryUnchanged &&
    ['busy', 'timeout', 'worker-failed', 'validation-failed', 'source-mismatch'].includes(
      translatedDocument.state.failure.code
    )
  const effectiveRendition = currentTranslation && pairedDocument ? rendition : 'original'
  const figurePreviewKey = `${resourceRequestKey}:${readingMode}:${effectiveRendition}:${cursorMode}`
  const figurePreview =
    figurePreviewState?.key === figurePreviewKey && figurePreviewState.source === figuresSource
      ? figurePreviewState
      : undefined
  if (figurePreviewState && !figurePreview) setFigurePreview(undefined)
  useLayoutEffect(() => {
    const request = figurePreviewRequest
    request.current?.abort()
    figurePreviewTrigger.current = null
    return () => {
      request.current?.abort()
    }
  }, [resourceRequestKey, figuresSource, readingMode, effectiveRendition, cursorMode])
  const reflowPageNumbers = pairedDocument?.sourcePageNumbers
  const reflowSourcePages = pairedDocument?.sourcePages
  const reflowPageForSource = useCallback(
    (pageNumber: number): number => {
      const index = reflowSourcePages
        ? reflowSourcePages.findIndex((pages) => pages.includes(pageNumber))
        : (reflowPageNumbers?.indexOf(pageNumber) ?? -1)
      return index < 0 ? pageNumber : index + 1
    },
    [reflowSourcePages, reflowPageNumbers]
  )
  const comparisonSourcePages = useMemo(() => {
    const seen = new Set<number>()
    return (reflowSourcePages ?? reflowPageNumbers?.map((number) => [number]) ?? []).map((pages) =>
      pages.filter((number) => {
        if (seen.has(number)) return false
        seen.add(number)
        return true
      })
    )
  }, [reflowSourcePages, reflowPageNumbers])
  const viewPageCount =
    effectiveRendition !== 'original' && pairedDocument
      ? pairedDocument.document.numPages
      : pageCount
  const viewPageForSource = useCallback(
    (pageNumber: number): number => {
      if (effectiveRendition === 'original' || !reflowPageNumbers) return pageNumber
      return reflowPageForSource(pageNumber)
    },
    [effectiveRendition, reflowPageNumbers, reflowPageForSource]
  )
  const sourceCurrentPage =
    effectiveRendition !== 'original'
      ? (reflowPageNumbers?.[currentPage - 1] ?? currentPage)
      : currentPage
  const reflowUnits = useMemo(
    () =>
      currentTranslation?.units.map((unit) => ({
        ...unit,
        fragments: pairedDocument?.unitFragments?.[unit.id] ?? unit.fragments
      })) ?? [],
    [currentTranslation, pairedDocument]
  )
  const selectedTranslationUnit = showTranslationSidebar
    ? currentTranslation?.units.find((unit) => unit.id === selectedTranslation)
    : undefined
  const selectedReflowUnit = selectedTranslationUnit
    ? reflowUnits.find((unit) => unit.id === selectedTranslationUnit.id)
    : undefined
  const comparing = effectiveRendition === 'compare'
  const fittedWidth =
    pairedDocument && comparing
      ? Math.min(FIT_PAGE_WIDTH, Math.max(240, (viewportWidth - 16) / 2))
      : fitWidth
  const pageWidth = fittedWidth > 0 ? Math.round(fittedWidth * zoom) : 0
  const rowWidth = pairedDocument && comparing ? pageWidth * 2 + 16 : pageWidth
  useEffect(() => {
    if (!translationSource || !translation || !document || presentation === 'search') return
    const controller = new AbortController()
    void bindTranslation(
      translationSource,
      translation,
      document,
      resourceRequestKey,
      controller.signal
    )
      .then((value) => {
        if (!controller.signal.aborted)
          setVerifiedTranslation(
            value
              ? {
                  input: translation,
                  source: translationSource,
                  value,
                  document,
                  status: translationStatus,
                  language: translationLanguage,
                  contentFirst
                }
              : undefined
          )
      })
      .catch(() => {
        if (!controller.signal.aborted) setVerifiedTranslation(undefined)
      })
    return () => controller.abort()
  }, [
    translationSource,
    translation,
    document,
    resourceRequestKey,
    presentation,
    bindTranslation,
    translationStatus,
    translationLanguage,
    contentFirst
  ])
  const outlineItems =
    outlineState?.requestKey === requestKey ? outlineState.items : EMPTY_OUTLINE_ITEMS
  const showNavigation = Boolean(
    document &&
    showNavigationSidebar &&
    (pageCount > 1 || outlineItems.length > 0 || attachmentVersionId)
  )
  const floatingNavigation =
    showNavigation &&
    readingMode === 'original' &&
    readerWidth > 0 &&
    readerWidth < SIDEBAR_MIN_READER_WIDTH
  const outlineAspectRatios = useMemo(() => {
    const ratios = new Map<number, number>()
    const visit = (items: readonly PdfOutlineItem[]): void => {
      for (const item of items) {
        if (item.pageNumber && item.position) ratios.set(item.pageNumber, item.position.aspectRatio)
        visit(item.children)
      }
    }
    visit(outlineItems)
    return ratios
  }, [outlineItems])
  const resolvedPageLabels = pageLabels?.requestKey === requestKey ? pageLabels.labels : null
  const scrollToPage = useCallback((pageNumber: number): void => {
    figurePreviewRequest.current?.abort()
    setFigurePreview(undefined)
    outlineClickRef.current = undefined
    setSelectedOutline(undefined)
    pendingLinkRef.current = undefined
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`)
      ?.scrollIntoView({ block: 'start', behavior: 'auto' })
    currentPageRef.current = pageNumber
    setCurrentPage(pageNumber)
  }, [])
  const revealSearchMatch = useCallback(
    (match: PdfSearchMatch): void => {
      const scroll = scrollRef.current
      if (!scroll || !searchDocument) return
      const range = updatePdfSearchHighlights(
        scroll,
        searchQuery,
        match,
        searchTranslated,
        layerSearchTexts.current
      )
      pendingSearchRevealRef.current = undefined
      if (revealPdfSearchRange(scroll, range)) return
      pendingSearchRevealRef.current = {
        document: searchDocument,
        requestKey: resourceRequestKey,
        query: searchQuery,
        match
      }
      scrollToPage(searchTranslated ? match.pageNumber : viewPageForSource(match.pageNumber))
    },
    [
      searchDocument,
      searchTranslated,
      resourceRequestKey,
      searchQuery,
      scrollToPage,
      viewPageForSource
    ]
  )
  const navigateToPage = (pageNumber: number, item?: PdfOutlineItem): void => {
    if (item && reflowPageNumbers && effectiveRendition !== 'original') {
      pageNumber = viewPageForSource(pageNumber)
      item = { ...item, position: undefined }
    }
    scrollToPage(pageNumber)
    const scroll = scrollRef.current
    const page = scroll?.querySelector<HTMLElement>(`[data-page-number="${pageNumber}"]`)
    if (!scroll || !page || !item) return
    if (item.position) {
      const bounds = page.getBoundingClientRect()
      const viewport = scroll.getBoundingClientRect()
      scroll.scrollTop = Math.max(
        0,
        scroll.scrollTop +
          bounds.top -
          viewport.top +
          item.position.top * bounds.height -
          OUTLINE_TOP_INSET
      )
      // Leave fitting pages centered; horizontal panning is needed only for overflowing pages.
      if (bounds.width > scroll.clientWidth) {
        scroll.scrollLeft += bounds.left - viewport.left + item.position.left * bounds.width
      }
    }
    outlineClickRef.current = { top: scroll.scrollTop, left: scroll.scrollLeft }
    setSelectedOutline({ requestKey: resourceRequestKey, id: item.id })
  }
  const navigateToLink = useCallback(
    (
      destination: PdfLinkDestination,
      translated: boolean,
      sourcePageNumber?: number,
      centerAnchor = false
    ): void => {
      const anchor = readViewportAnchor(scrollRef.current)
      if (anchor)
        setReadingHistory((history) => ({
          key: resourceRequestKey,
          back: [...history.back, { anchor, zoom, rendition }].slice(-50),
          forward: []
        }))
      scrollToPage(destination.pageNumber)
      pendingLinkRef.current = { destination, translated, sourcePageNumber, centerAnchor }
      scrollRef.current?.focus({ preventScroll: true })
    },
    [resourceRequestKey, zoom, rendition, scrollToPage]
  )
  const navigateOriginalLink = useCallback(
    (destination: PdfLinkDestination, centerAnchor = false): void => {
      navigateToLink(
        { ...destination, pageNumber: viewPageForSource(destination.pageNumber) },
        false,
        destination.pageNumber,
        centerAnchor
      )
    },
    [navigateToLink, viewPageForSource]
  )
  const previewOriginalLink = useCallback(
    (destination: PdfLinkDestination, reference?: string, anchor?: FigureLinkAnchor): void => {
      figurePreviewRequest.current?.abort()
      setFigurePreview(undefined)
      if (!reference || !pagePreviewCache || presentation === 'search') {
        navigateOriginalLink(destination)
        return
      }
      const controller = new AbortController()
      figurePreviewRequest.current = controller
      const { signal } = controller
      const session = ++figurePreviewSession.current
      const trigger = anchor?.trigger ?? window.document.activeElement
      const show = (
        image: string,
        caption?: string,
        figureDestination?: PdfLinkDestination
      ): void => {
        if (signal.aborted) return
        figurePreviewTrigger.current = trigger instanceof HTMLElement ? trigger : null
        setFigurePreview({
          anchor,
          session,
          image,
          caption,
          figureDestination,
          reference,
          destination,
          key: figurePreviewKey,
          source: figuresSource
        })
      }
      let exact = false
      let pagePreview: Promise<string | undefined> | undefined
      const showPage = (): Promise<string | undefined> => {
        pagePreview ??= pagePreviewCache
          .load(destination.pageNumber, signal)
          .then((image) => {
            if (image && !exact) show(image)
            return image
          })
          .catch(() => undefined)
        return pagePreview
      }
      void (async () => {
        const preview = figuresSource
          ? await loadPdfFigurePreview(
              figuresSource,
              destination,
              reference,
              signal,
              showPage
            ).catch(() => undefined)
          : undefined
        if (signal.aborted) return
        if (preview) {
          exact = true
          show(preview.image, preview.caption, preview.destination)
        } else if (!(await showPage()) && !signal.aborted) {
          navigateOriginalLink(destination)
        }
      })()
    },
    [figuresSource, figurePreviewKey, navigateOriginalLink, pagePreviewCache, presentation]
  )
  const navigateTranslatedLink = useCallback(
    (destination: PdfLinkDestination): void => {
      navigateToLink(destination, true)
    },
    [navigateToLink]
  )
  const travelReadingHistory = (direction: 'back' | 'forward'): void => {
    const target = readingHistory[direction].at(-1)
    const anchor = readViewportAnchor(scrollRef.current)
    if (!target || !anchor) return
    figurePreviewRequest.current?.abort()
    setFigurePreview(undefined)
    const opposite = direction === 'back' ? 'forward' : 'back'
    pendingLinkRef.current = undefined
    viewportAnchorRef.current = target.anchor
    setZoom(target.zoom)
    setRendition(target.rendition)
    setFocusedTranslation(target.rendition === 'translated')
    currentPageRef.current = target.anchor.pageNumber
    setCurrentPage(target.anchor.pageNumber)
    setReadingHistory({
      ...readingHistory,
      [direction]: readingHistory[direction].slice(0, -1),
      [opposite]: [...readingHistory[opposite], { anchor, zoom, rendition }].slice(-50)
    })
    scrollRef.current?.focus({ preventScroll: true })
  }
  useEffect(
    () =>
      subscribeBookmarkRevealPreparation((target) => {
        if (
          scrollRef.current
            ?.closest('[data-pdf-preview-root]')
            ?.closest('[inert], [aria-hidden="true"]')
        )
          return
        const selector = target.kind === 'pdf' ? target.selector : undefined
        const targetPage =
          selector &&
          (selector.kind === 'text' || selector.kind === 'region' || selector.kind === 'page-note')
            ? selector.pageNumber
            : undefined
        if (
          !pdfBookmarkSource ||
          target.kind !== 'pdf' ||
          !pdfBookmarkSourceMatches(target.source, pdfBookmarkSource)
        ) {
          return
        }
        if (selector?.kind === 'document-note') {
          setReadingMode('notes')
          return
        }
        if (
          !document ||
          targetPage === undefined ||
          targetPage < 1 ||
          targetPage > document.numPages
        )
          return
        setReadingMode('original')
        setRendition('original')
        scrollToPage(targetPage)
      }),
    [document, pdfBookmarkSource, scrollToPage]
  )
  useEffect(
    () =>
      subscribePdfReadingReveal((target) => {
        if (target.projectId !== projectId || target.path !== path || !document) return false
        setReadingMode('original')
        setRendition('original')
        scrollToPage(Math.min(document.numPages, Math.max(1, target.pageNumber)))
        return true
      }),
    [document, path, projectId, scrollToPage]
  )
  useEffect(() => {
    if (!searchDocument || !searchQuery.trim()) {
      updatePdfSearchHighlights(scrollRef.current, '', undefined)
      return
    }
    let canceled = false
    const debounceMs = searchTextCacheRef.current.canScanQuickly(searchDocument.numPages) ? 40 : 180
    const timer = setTimeout(() => {
      void (async () => {
        setSearchIncomplete(false)
        const normalizedQuery = searchQuery.toLocaleLowerCase()
        const matches: PdfSearchPageMatches[] = []
        let matchCount = 0
        let publishedMatchCount = 0
        let revealedFirstMatch = false
        for (let pageNumber = 1; pageNumber <= searchDocument.numPages; pageNumber += 1) {
          if (canceled) return
          let source: PdfSearchText
          try {
            source = await readSearchPage(pageNumber)
          } catch {
            if (canceled) return
            setSearchIncomplete(true)
            continue
          }
          if (canceled) return
          const pageMatchCount = countPdfSearchOccurrences(source.normalized, normalizedQuery)
          if (pageMatchCount > 0) {
            if (!revealedFirstMatch) {
              for (const layer of scrollRef.current?.querySelectorAll<HTMLElement>(
                `[data-pdf-page-number="${pageNumber}"] [data-pdf-text-layer]`
              ) ?? []) {
                if (Boolean(layer.closest('[data-pdf-translated-page]')) === searchTranslated)
                  layerSearchTexts.current.set(layer, source)
              }
            }
            matches.push({ pageNumber, count: pageMatchCount })
            matchCount += pageMatchCount
          }
          if (matchCount > publishedMatchCount && (!revealedFirstMatch || pageNumber % 16 === 0)) {
            setSearchResults([...matches])
            setSearchResultCount(matchCount)
            publishedMatchCount = matchCount
            if (!revealedFirstMatch && matches[0]) {
              revealedFirstMatch = true
              setSelectedSearchIndex(0)
              revealSearchMatch({ pageNumber: matches[0].pageNumber, occurrence: 0 })
            }
          }
        }
        if (canceled) return
        setSearchResults(matches)
        setSearchResultCount(matchCount)
        if (!revealedFirstMatch && matches[0]) {
          setSelectedSearchIndex(0)
          revealSearchMatch({ pageNumber: matches[0].pageNumber, occurrence: 0 })
        }
      })()
    }, debounceMs)
    return () => {
      canceled = true
      clearTimeout(timer)
      pendingSearchRevealRef.current = undefined
    }
  }, [searchDocument, searchQuery, revealSearchMatch, readSearchPage, searchTranslated])

  useEffect(() => {
    const scroll = scrollRef.current
    // Virtualized pages may mount after their index was scanned.
    let canceled = false
    const pages = new Set(searchResults.map((result) => result.pageNumber))
    const missing = [
      ...(scroll?.querySelectorAll<HTMLElement>('[data-pdf-text-layer]') ?? [])
    ].filter(
      (layer) =>
        !layerSearchTexts.current.has(layer) &&
        Boolean(layer.closest('[data-pdf-translated-page]')) === searchTranslated &&
        pages.has(
          Number(layer.closest<HTMLElement>('[data-pdf-page-number]')?.dataset.pdfPageNumber)
        )
    )
    if (missing.length) {
      void Promise.all(
        missing.map(async (layer) => {
          const pageNumber = Number(
            layer.closest<HTMLElement>('[data-pdf-page-number]')!.dataset.pdfPageNumber
          )
          try {
            const source = await readSearchPage(pageNumber)
            if (!canceled) layerSearchTexts.current.set(layer, source)
          } catch {
            if (!canceled) setSearchIncomplete(true)
          }
        })
      ).then(() => {
        if (!canceled) paint()
      })
    }
    function paint(): void {
      const selected = resolvePdfSearchMatch(searchResults, selectedSearchIndex)
      const range = updatePdfSearchHighlights(
        scroll,
        searchQuery,
        selected,
        searchTranslated,
        layerSearchTexts.current
      )
      const pending = pendingSearchRevealRef.current
      if (!pending) return
      if (
        pending.document !== searchDocument ||
        pending.requestKey !== resourceRequestKey ||
        pending.query !== searchQuery ||
        pending.match.pageNumber !== selected?.pageNumber ||
        pending.match.occurrence !== selected.occurrence
      ) {
        pendingSearchRevealRef.current = undefined
        return
      }
      if (scroll && revealPdfSearchRange(scroll, range)) pendingSearchRevealRef.current = undefined
    }
    if (!missing.length) paint()
    return () => {
      canceled = true
    }
  }, [
    searchDocument,
    searchTranslated,
    resourceRequestKey,
    searchQuery,
    searchResults,
    selectedSearchIndex,
    textLayerEpoch,
    readSearchPage
  ])

  useLayoutEffect(() => {
    const anchor = viewportAnchorRef.current
    const scroll = scrollRef.current
    if (!anchor || !scroll || !document) return
    viewportAnchorRef.current = undefined
    const page = scroll.querySelector<HTMLElement>(`[data-page-number="${anchor.pageNumber}"]`)
    if (!page) return
    const viewport = scroll.getBoundingClientRect()
    const bounds = page.getBoundingClientRect()
    scroll.scrollLeft += bounds.left + anchor.x * bounds.width - viewport.left - anchor.viewportX
    scroll.scrollTop += bounds.top + anchor.y * bounds.height - viewport.top - anchor.viewportY
  }, [document, fitWidth, zoom, effectiveRendition, pairedDocument, rowWidth, readingHistory])

  useLayoutEffect(() => {
    const pending = pendingLinkRef.current
    const scroll = scrollRef.current
    if (!pending || !scroll) return
    const row = scroll.querySelector<HTMLElement>(
      `[data-page-number="${pending.destination.pageNumber}"]`
    )
    const page = row?.matches('[data-pdf-page-rotation]')
      ? row
      : row?.querySelector<HTMLElement>(
          pending.translated
            ? '[data-pdf-translated-page] [data-pdf-page-rotation]'
            : `[data-pdf-page-number="${pending.sourcePageNumber ?? pending.destination.pageNumber}"][data-pdf-page-rotation]`
        )
    if (!page || page.dataset.pdfPageReady !== 'true') return
    const bounds = page.getBoundingClientRect()
    const viewport = scroll.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return
    pendingLinkRef.current = undefined
    scroll.scrollLeft += bounds.left + pending.destination.x * bounds.width - viewport.left
    scroll.scrollTop +=
      bounds.top +
      pending.destination.y * bounds.height -
      viewport.top -
      (pending.centerAnchor ? viewport.height / 2 : Math.min(72, viewport.height / 4))
  }, [readingHistory, textLayerEpoch, currentPage, zoom, effectiveRendition])

  useEffect(() => {
    if (!document) return
    if (typeof document.getOutline !== 'function') return
    let canceled = false
    void document
      .getOutline()
      .then((outline) => resolvePdfOutline(document, outline ?? []))
      .then((items) => {
        if (!canceled) setOutlineState({ requestKey, items })
      })
      .catch(() => {
        if (!canceled) setOutlineState({ requestKey, items: [] })
      })
    return () => {
      canceled = true
    }
  }, [document, requestKey])

  useEffect(() => {
    if (!document || typeof document.getPageLabels !== 'function') return
    let canceled = false
    void document
      .getPageLabels()
      .then((labels) => {
        if (!canceled) setPageLabels({ requestKey, labels })
      })
      .catch(() => {
        if (!canceled) setPageLabels({ requestKey, labels: null })
      })
    return () => {
      canceled = true
    }
  }, [document, requestKey])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || pageCount === 0) return
    // Page placeholders are stable for the lifetime of this effect. Cache the collection so a
    // scroll burst only measures the binary-search candidates instead of querying the whole PDF
    // subtree every 100ms.
    const pages = Array.from(scroll.querySelectorAll<HTMLElement>('[data-page-number]'))

    let updateTimer: ReturnType<typeof setTimeout> | undefined
    let lastReportedPage: number | undefined
    const nearestPage = (): number => {
      const viewport = scroll.getBoundingClientRect()
      return (
        Number(pageAtViewportMidpoint(pages, viewport)?.dataset.pageNumber) ||
        currentPageRef.current
      )
    }
    const updateReadingPosition = (): void => {
      updateTimer = undefined
      const pageNumber = nearestPage()
      currentPageRef.current = pageNumber
      setCurrentPage((current) => (current === pageNumber ? current : pageNumber))
      if (outlineItems.length > 0) {
        const viewport = scroll.getBoundingClientRect()
        const topPage = pageAtViewportMidpoint(pages, {
          ...viewport,
          top: viewport.top + OUTLINE_TOP_INSET + 2,
          height: 0
        } as DOMRect)
        const bounds = topPage?.getBoundingClientRect()
        if (topPage && bounds && bounds.height > 0) {
          const next = {
            pageNumber:
              effectiveRendition !== 'original'
                ? (reflowPageNumbers?.[Number(topPage.dataset.pageNumber) - 1] ??
                  Number(topPage.dataset.pageNumber))
                : Number(topPage.dataset.pageNumber),
            top: Math.max(0, (viewport.top + OUTLINE_TOP_INSET + 2 - bounds.top) / bounds.height)
          }
          setOutlinePosition((current) =>
            current.pageNumber === next.pageNumber && current.top === next.top ? current : next
          )
        }
      }
      const click = outlineClickRef.current
      if (
        click &&
        (Math.abs(click.top - scroll.scrollTop) > 1 || Math.abs(click.left - scroll.scrollLeft) > 1)
      ) {
        outlineClickRef.current = undefined
        setSelectedOutline(undefined)
      }
      if (lastReportedPage === pageNumber) return
      lastReportedPage = pageNumber
      onReadingPositionChange?.({
        pageNumber:
          effectiveRendition !== 'original'
            ? (reflowPageNumbers?.[pageNumber - 1] ?? pageNumber)
            : pageNumber,
        pageCount
      })
    }
    const schedule = (): void => {
      updateTimer ??= setTimeout(updateReadingPosition, READING_POSITION_UPDATE_MS)
    }

    scroll.addEventListener('scroll', schedule, { passive: true })
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    resizeObserver?.observe(scroll)
    schedule()
    return () => {
      scroll.removeEventListener('scroll', schedule)
      resizeObserver?.disconnect()
      if (updateTimer !== undefined) clearTimeout(updateTimer)
    }
  }, [
    onReadingPositionChange,
    outlineItems.length,
    pageCount,
    viewPageCount,
    pageWidth,
    effectiveRendition,
    reflowPageNumbers
  ])

  useLayoutEffect(() => {
    const pageNumber = pendingAnnotationPageRef.current
    if (pageNumber === undefined || effectiveRendition !== 'original') return
    pendingAnnotationPageRef.current = undefined
    scrollToPage(pageNumber)
  }, [effectiveRendition, scrollToPage])

  useEffect(() => {
    const item = annotationProps?.item
    const scroll = scrollRef.current
    if (!item || !scroll) return
    return subscribeAnnotationRevealPreparation((annotation) => {
      if (
        annotation.kind !== 'pdf' ||
        annotation.source.projectId !== item.projectId ||
        annotation.source.path !== item.path
      ) {
        return
      }
      const pageNumber = annotation.selector.pageNumber
      if (!document || pageNumber < 1 || pageNumber > document.numPages) return
      setReadingMode('original')
      setRendition('original')
      // Source page identities become row identities again after the rendition commits.
      pendingAnnotationPageRef.current = effectiveRendition === 'original' ? undefined : pageNumber
      scrollToPage(pageNumber)
    })
  }, [annotationProps?.item, document, effectiveRendition, scrollToPage])

  const zoomBy = (delta: number): void => updateZoom((current) => clampZoom(current + delta))
  const changeCursorMode = useCallback((mode: PdfCursorMode): void => {
    panGestureRef.current = undefined
    setPanning(false)
    window.getSelection()?.removeAllRanges()
    setCursorMode(mode)
  }, [])
  const findAgain = (previous: boolean): void => {
    if (searchResultCount === 0) return
    const nextIndex = previous
      ? (selectedSearchIndex - 1 + searchResultCount) % searchResultCount
      : (selectedSearchIndex + 1) % searchResultCount
    const nextMatch = resolvePdfSearchMatch(searchResults, nextIndex)
    if (!nextMatch) return
    setSelectedSearchIndex(nextIndex)
    revealSearchMatch(nextMatch)
  }
  const changeSearchQuery = useCallback((query: string): void => {
    setFindSelection(undefined)
    setSearchQuery(query)
    setSearchResults([])
    setSearchResultCount(0)
    setSearchIncomplete(false)
    setSelectedSearchIndex(0)
  }, [])
  useEffect(() => {
    if (!findSelection || !searchOpen || !searchDocument) return
    const { layer, page, start, end } = findSelection
    let canceled = false
    void readSearchPage(page).then(
      ({ text }) => {
        if (canceled) return
        setFindSelection(undefined)
        if (!readerRef.current?.contains(layer)) return
        const projection = projectPdfText(layer, text)
        if (!projection) return
        const first = projection.domOffsets.findIndex((offset) => offset >= start)
        const last = projection.domOffsets.findLastIndex((offset) => offset < end)
        if (first < 0 || last < first) return
        const term = text.slice(first, last + 1).trim()
        if (term && !/[\r\n]/u.test(term) && term !== searchQuery) changeSearchQuery(term)
      },
      () => {
        if (!canceled) setFindSelection(undefined)
      }
    )
    return () => {
      canceled = true
    }
  }, [findSelection, searchOpen, searchDocument, readSearchPage, searchQuery, changeSearchQuery])
  const closeSearch = (): void => {
    setSearchOpen(false)
    changeSearchQuery('')
    searchTextCacheRef.current.clear()
    updatePdfSearchHighlights(scrollRef.current, '', undefined)
    scrollRef.current?.focus()
  }
  const scheduleReaderAction = useCallback((action: () => void): void => {
    if (readerActionRef.current !== undefined) cancelAnimationFrame(readerActionRef.current)
    readerActionRef.current = requestAnimationFrame(() => {
      readerActionRef.current = undefined
      action()
    })
  }, [])
  const changeRendition = (next: PdfRendition): void => {
    pendingLinkRef.current = undefined
    captureViewportAnchor()
    if (next !== 'original' && !pairedDocument) return
    if (reflowPageNumbers && (next === 'original') !== (effectiveRendition === 'original')) {
      const target = next === 'original' ? sourceCurrentPage : reflowPageForSource(currentPage)
      if (target > 0 && viewportAnchorRef.current)
        viewportAnchorRef.current = { ...viewportAnchorRef.current, pageNumber: target }
    }
    setRendition(next)
    setFocusedTranslation(next === 'translated')
    if (next === 'translated') changeCursorMode('select')
    closeSearch()
  }
  const refreshTranslationPdf = (unitId?: string): void => {
    if (!supportsTranslatedPdf || translatedDocument.state.status === 'loading') return
    if (effectiveRendition === 'original') changeRendition('translated')
    scrollRef.current?.focus({ preventScroll: true })
    translatedDocument.refresh(unitId)
  }
  const toggleNavigation = (): void => {
    captureViewportAnchor()
    setOutlineOpen(!showNavigationSidebar)
    if (!translationDocked) setTranslationOpen(false)
  }
  const closeTranslationSidebar = (): void => {
    if (readerActionRef.current !== undefined) {
      cancelAnimationFrame(readerActionRef.current)
      readerActionRef.current = undefined
    }
    captureViewportAnchor()
    setTranslationOpen(false)
    setTranslationSearchOpen(false)
    setFocusedTranslation(false)
    translationToggleRef.current?.focus({ preventScroll: true })
  }
  const changeRenditionFromSidebar = (next: PdfRendition): void => {
    if (next !== 'compare') {
      setTranslationOpen(true)
      setNotesOpen(false)
    }
    changeRendition(next)
  }
  const openTranslationSidebar = (): void => {
    captureViewportAnchor()
    setTranslationOpen(true)
    setTranslationSearchOpen(false)
    setNotesOpen(false)
  }
  const openTranslationSearch = (): void => {
    if (searchOpen) closeSearch()
    captureViewportAnchor()
    setTranslationOpen(true)
    setTranslationSearchOpen(true)
    setNotesOpen(false)
    scheduleReaderAction(() => {
      const panel = globalThis.document.getElementById(translationPanelId)
      if (panel?.getAttribute('aria-hidden') === 'false') {
        const target =
          panel.querySelector<HTMLElement>('[data-translation-search]') ??
          Array.from(
            panel.querySelectorAll<HTMLInputElement>(
              '[data-pdf-translation-controls] input:not(:disabled)'
            )
          ).find((input) => !input.closest('[data-state="closed"]')) ??
          panel.querySelector<HTMLElement>('[data-pdf-translation-controls] button') ??
          panel.querySelector<HTMLElement>('button')
        target?.focus({ preventScroll: true })
      }
    })
  }
  const openDocumentSearch = (term?: PdfFindTerm): void => {
    const translated = term
      ? term.scope !== 'original'
      : effectiveRendition === 'translated' || focusedTranslation
    if (
      currentTranslation &&
      translated &&
      (!pairedDocument || term?.scope === 'translated-paragraph')
    ) {
      if (term?.text) setTranslationQuery(term.text)
      openTranslationSearch()
      return
    }
    if (term?.text && term.text !== searchQuery) changeSearchQuery(term.text)
    setFindSelection(term?.selection)
    setSearchTranslated(Boolean(pairedDocument && translated))
    setSearchOpen(true)
    if (searchOpen) {
      readerRef.current?.querySelector<HTMLInputElement>('[data-pdf-document-search]')?.focus()
    }
  }
  const selectTranslation = useCallback(
    (unit: PdfTranslationUnit, fragmentIndex: number): void => {
      setSelectedTranslation(unit.id)
      if (
        !isCurrentTranslation(unit) ||
        !unit.translation.toLocaleLowerCase().includes(translationQuery.trim().toLocaleLowerCase())
      )
        setTranslationQuery('')
      captureViewportAnchor()
      setNotesOpen(false)
      setTranslationOpen(true)
      scheduleReaderAction(() => {
        const sourcePage = unit.fragments[fragmentIndex].pageNumber
        const target = reflowUnits.find((value) => value.id === unit.id)
        const outputPage =
          effectiveRendition === 'translated' ||
          (effectiveRendition === 'compare' && focusedTranslation)
            ? target?.fragments[Math.min(fragmentIndex, target.fragments.length - 1)]?.pageNumber
            : undefined
        const mapped =
          effectiveRendition !== 'original' && reflowPageNumbers
            ? reflowPageForSource(sourcePage)
            : sourcePage
        scrollToPage(outputPage ?? (mapped > 0 ? mapped : sourcePage))
        const anchor = Array.from(
          scrollRef.current?.querySelectorAll<HTMLElement>('[data-translation-highlight]') ?? []
        ).find(
          (element) =>
            element.dataset.translationSource === unit.id &&
            element.dataset.translationFragment === String(fragmentIndex) &&
            Boolean(element.closest('[data-pdf-translated-page]')) ===
              (effectiveRendition === 'translated' ||
                (effectiveRendition === 'compare' && focusedTranslation))
        )
        anchor?.scrollIntoView({ block: 'center' })
        const sidebar = scrollRef.current
          ?.closest('[data-pdf-preview-root]')
          ?.querySelector('[data-pdf-translation-sidebar]')
        if (!sidebar?.contains(globalThis.document.activeElement))
          scrollRef.current?.focus({ preventScroll: true })
      })
    },
    [
      captureViewportAnchor,
      scheduleReaderAction,
      scrollToPage,
      translationQuery,
      effectiveRendition,
      focusedTranslation,
      reflowUnits,
      reflowPageNumbers,
      reflowPageForSource
    ]
  )
  const collapseTranslation = useCallback(() => setSelectedTranslation(undefined), [])
  const focusPdfView = useCallback((): void => {
    const view = scrollRef.current
    view?.focus({ preventScroll: true })
    requestAnimationFrame(() => {
      // A newly opened panel owns focus; a deferred restore must not dismiss it.
      const focused = window.document.activeElement
      if (!focused?.closest('[role="dialog"], [role="menu"], [aria-expanded="true"]'))
        view?.focus({ preventScroll: true })
    })
  }, [])
  const selectEvidence = useCallback(
    (id: string): void => {
      setSelectedBookmarkId(undefined)
      setSelectedEvidenceId(id)
      focusPdfView()
    },
    [focusPdfView]
  )
  const selectBookmark = useCallback(
    (id?: string): void => {
      setSelectedEvidenceId(undefined)
      setSelectedBookmarkId(id)
      if (id) focusPdfView()
    },
    [focusPdfView]
  )
  const finishRegionSelection = useCallback((): void => {
    changeCursorMode('select')
    focusPdfView()
  }, [changeCursorMode, focusPdfView])
  if (hasError) {
    return (
      <PreviewErrorCard
        name={name}
        error={currentDocumentState.error}
        fallbackMessage={t("This PDF couldn't be rendered for preview")}
      />
    )
  }

  const translationControls = (
    <PdfTranslationControls
      key={resourceRequestKey}
      executor={effectiveTranslationExecutor}
      state={translationJob.state}
      ready={Boolean(jobSource) && !recoveryLoading && !recoveryError && !switchingEdition}
      hasTranslatableText={Boolean(jobSource?.units.some((unit) => !unit.sourceOnly))}
      onStart={(options) =>
        translationJob.start({
          ...options,
          ...(attachmentVersionId ? { attachmentVersionId } : {}),
          ...(translationDocumentSource ? { documentSource: translationDocumentSource } : {})
        })
      }
      onCancel={translationJob.cancel}
      onContentFirstChange={setDraftContentFirst}
      onSkip={effectiveTranslationExecutor?.skip ? translationJob.skipUnit : undefined}
      onNewTranslation={(options) => {
        if (!document) return
        setDraftContentFirst(options.contentFirst ?? false)
        setSuppressedRecoveryKey(resourceRequestKey)
        const requestedOptions = {
          ...options,
          ...(attachmentVersionId ? { attachmentVersionId } : {}),
          ...(translationDocumentSource ? { documentSource: translationDocumentSource } : {})
        }
        pendingNewTranslation.current = undefined
        if (preparationAvailable) {
          translationJob.reset()
          preparation.reset()
          pendingNewTranslation.current = {
            key: resourceRequestKey,
            document,
            options: requestedOptions
          }
        } else {
          translationJob.restart(requestedOptions)
        }
        setTranslationQuery('')
        setSelectedTranslation(undefined)
        setShowParagraphMarkers(false)
        changeRendition('original')
        openTranslationSidebar()
      }}
    />
  )
  const canRetryFixedPdfLayout =
    !switchingEdition &&
    translationStatus !== 'running' &&
    translatedDocument.state.status === 'ready' &&
    translatedDocument.unfilledUnitIds.length > 0
  const pdfRefreshControl =
    supportsTranslatedPdf &&
    (outputLayout === 'reflow'
      ? !switchingEdition &&
        Boolean(currentTranslation?.units.length || translation?.failedUnitIds?.length) &&
        (translatedDocument.state.status !== 'error' || canRetryPdfGeneration)
      : pairedDocument &&
        (translatedDocument.updateAvailable ||
          translatedDocument.state.status === 'loading' ||
          canRetryFixedPdfLayout)) ? (
      <TooltipProvider delayDuration={100}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="relative size-8 shrink-0"
              aria-label={t('Update PDF preview')}
              aria-busy={translatedDocument.state.status === 'loading'}
              aria-disabled={translatedDocument.state.status === 'loading'}
              onClick={() => refreshTranslationPdf()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn(
                  'size-4',
                  translatedDocument.state.status === 'loading' &&
                    'animate-spin motion-reduce:animate-none'
                )}
              />
              {translatedDocument.updateAvailable &&
              translatedDocument.state.status !== 'loading' ? (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </Button>
          </TooltipTrigger>
          <TooltipContent className="z-[120] max-w-64">
            {translatedDocument.state.status === 'loading'
              ? translatedDocument.state.phase === 'validating'
                ? t('Checking translated PDF…')
                : t('Preparing translated PDF…')
              : translatedDocument.updateAvailable
                ? t('New translations are available. Update the PDF when you are ready.')
                : t('Update PDF preview')}
          </TooltipContent>
        </Tooltip>
        <span role="status" className="sr-only">
          {translatedDocument.state.status === 'loading'
            ? t('Preparing translated PDF…')
            : translatedDocument.updateAvailable
              ? t('New translations are available. Update the PDF when you are ready.')
              : t('Update PDF preview')}
        </span>
      </TooltipProvider>
    ) : null
  const pdfGenerationNotice = languagePdfReason ? (
    <p role="status" className="px-5 py-3 text-xs text-muted-foreground">
      {languagePdfReason}
    </p>
  ) : translatedDocument.state.status === 'error' ? (
    <Alert
      level="warning"
      variant="inline"
      role="alert"
      className="m-4"
      title={t('Could not prepare translated PDF')}
      actions={{
        primary: canRetryPdfGeneration
          ? {
              label: t('Retry PDF generation'),
              onClick: () => {
                translationCloseRef.current?.focus({ preventScroll: true })
                translatedDocument.retry()
              }
            }
          : undefined,
        secondary: translatedDocument.state.failure.pageNumber
          ? {
              label: t('Locate issue'),
              onClick: () => {
                if (translatedDocument.state.status !== 'error') return
                const { failure, unitId } = translatedDocument.state
                const unit = currentTranslation?.units.find((item) => item.id === unitId)
                changeRendition('original')
                setTranslationOpen(true)
                setNotesOpen(false)
                setSelectedTranslation(unit?.id)
                setTranslationQuery('')
                scheduleReaderAction(() => {
                  scrollToPage(failure.pageNumber!)
                  const anchor = Array.from(
                    scrollRef.current?.querySelectorAll<HTMLElement>(
                      '[data-translation-highlight]'
                    ) ?? []
                  ).find(
                    (element) =>
                      element.dataset.translationSource === unit?.id &&
                      !element.closest('[data-pdf-translated-page]') &&
                      unit?.fragments[Number(element.dataset.translationFragment)]?.pageNumber ===
                        failure.pageNumber
                  )
                  anchor?.scrollIntoView({ block: 'center' })
                  scrollRef.current?.focus({ preventScroll: true })
                })
              }
            }
          : undefined
      }}
      description={
        <>
          <div>
            {
              {
                'unsupported-layout': t(
                  'This layout could not be preserved safely. The text translation is still available.'
                ),
                annotations: t(
                  'This PDF contains links or annotations that cannot yet be preserved safely.'
                ),
                'multi-region': t(
                  'A paragraph spans multiple regions. PDF placement is not yet supported.'
                ),
                font: t('The translated text needs unsupported glyphs or text shaping.'),
                overflow: t('The translated text does not fit its original region.'),
                'source-mismatch': t('The source text could not be matched safely to PDF objects.'),
                busy: t('PDF generation is busy. Retry after another document finishes.'),
                timeout: t(
                  'PDF generation timed out. You can retry using the existing translations.'
                ),
                'invalid-input': t(
                  'This document exceeds PDF generation limits or has invalid source data.'
                ),
                'worker-failed': t(
                  'PDF generation stopped unexpectedly. You can retry using the existing translations.'
                ),
                'validation-failed': t(
                  'The generated PDF did not pass verification. The text translation is still available.'
                )
              }[translatedDocument.state.failure.code]
            }
          </div>
          {
            <div className="space-y-2 text-xs text-muted-foreground">
              {translatedDocument.state.failure.pageNumber ? (
                <p>
                  {t('Page {{page}}', {
                    page: translatedDocument.state.failure.pageNumber
                  })}
                </p>
              ) : null}
              <p>
                {translatedDocument.state.retryUnchanged
                  ? t(
                      'Rebuilding encountered the same issue. Your translations are still available.'
                    )
                  : canRetryPdfGeneration
                    ? t(
                        'Text translations are kept. Retrying PDF generation does not call the model.'
                      )
                    : t('Text translations remain available.')}
              </p>
              <DiagnosticDetails
                copyable
                displayCode={`pdf-generation:${translatedDocument.state.failure.code}`}
                detail={[
                  `pdf-generation:${translatedDocument.state.failure.code}`,
                  translatedDocument.state.details,
                  translatedDocument.state.unitId
                    ? `unit=${translatedDocument.state.unitId}`
                    : undefined
                ]
                  .filter(Boolean)
                  .join('\n')}
              />
            </div>
          }
        </>
      }
    />
  ) : null
  const translationEntryLabel =
    translationJob.state.status === 'running'
      ? `${t('Translating…')} ${translationJob.state.done}/${translationJob.state.total}`
      : currentTranslation
        ? t('View translation')
        : t('Full-text translation')
  const translationEntry = (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          asChild
          onFocus={(event) => {
            if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
          }}
        >
          <Button
            ref={translationToggleRef}
            size="icon-sm"
            variant={showTranslationSidebar ? 'secondary' : 'ghost'}
            className="relative size-7 shrink-0"
            aria-label={translationEntryLabel}
            aria-busy={translatedDocument.state.status === 'loading'}
            aria-expanded={showTranslationSidebar}
            aria-controls={translationPanelId}
            onClick={() => {
              if (showTranslationSidebar) closeTranslationSidebar()
              else openTranslationSidebar()
            }}
          >
            {translationJob.state.status === 'running' ||
            translatedDocument.state.status === 'loading' ? (
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Languages className="size-4" aria-hidden="true" />
            )}
            {translatedDocument.state.status === 'error' ? (
              <span
                aria-hidden="true"
                className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-status-warning-foreground"
              />
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {translatedDocument.state.status === 'loading'
            ? translatedDocument.state.phase === 'validating'
              ? t('Checking translated PDF…')
              : t('Preparing translated PDF…')
            : translatedDocument.state.status === 'error'
              ? t('Could not prepare translated PDF')
              : translationEntryLabel}
        </TooltipContent>
      </Tooltip>
      {translatedDocument.state.status === 'loading' && !showTranslationSidebar ? (
        <span role="status" className="sr-only">
          {t('Preparing translated PDF…')}
        </span>
      ) : null}
    </TooltipProvider>
  )
  const RenditionIcon =
    effectiveRendition === 'compare'
      ? Columns2
      : effectiveRendition === 'translated'
        ? Languages
        : FileText
  const translationRenditionControl =
    currentTranslation && readingMode === 'original' ? (
      <Popover>
        <PdfTranslationActionHint
          reason={preparingFirstTranslationPdf ? pdfRenditionUnavailableReason : undefined}
        >
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger
                asChild
                onFocus={(event) => {
                  if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t('Reading view')}
                    aria-busy={preparingFirstTranslationPdf}
                    disabled={preparingFirstTranslationPdf}
                  >
                    {preparingFirstTranslationPdf ? (
                      <LoaderCircle
                        className="size-4 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : (
                      <RenditionIcon className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent className="z-[120]">
                {preparingFirstTranslationPdf ? t('Preparing translated PDF…') : t('Reading view')}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </PdfTranslationActionHint>
        <PopoverPanel
          layout="custom"
          aria-label={t('Reading view')}
          side="top"
          align="end"
          className="z-[120] grid w-max min-w-44 max-w-[calc(100vw-1rem)] p-2"
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
            {t('Reading view')}
          </p>
          <div role="group" aria-label={t('PDF rendition')} className="grid gap-1">
            {(['original', 'translated', 'compare'] as const).map((value) => {
              const Icon =
                value === 'original' ? FileText : value === 'translated' ? Languages : Columns2
              return (
                <PdfTranslationActionHint
                  key={value}
                  reason={
                    value !== 'original' && !pairedDocument
                      ? pdfRenditionUnavailableReason
                      : undefined
                  }
                  className="[&>button]:w-full"
                >
                  <PopoverClose asChild>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="justify-start gap-2 whitespace-nowrap text-left"
                      aria-pressed={effectiveRendition === value}
                      disabled={value !== 'original' && !pairedDocument}
                      onClick={() => changeRendition(value)}
                    >
                      <Icon className="size-4" aria-hidden="true" />
                      {value === 'original'
                        ? t('Original')
                        : value === 'translated'
                          ? t('Translation')
                          : t('Compare')}
                      <Check
                        className={cn(
                          'ml-auto size-4',
                          effectiveRendition !== value && 'invisible'
                        )}
                        aria-hidden="true"
                      />
                    </Button>
                  </PopoverClose>
                </PdfTranslationActionHint>
              )
            })}
          </div>
          {comparing ? (
            <div className="mt-2 grid border-t border-border pt-2">
              <Button
                size="sm"
                variant="ghost"
                className="justify-start gap-2 whitespace-nowrap text-left"
                aria-pressed={showParagraphMarkers}
                onClick={() => setShowParagraphMarkers((shown) => !shown)}
              >
                <ListOrdered className="size-4" aria-hidden="true" />
                {t('Paragraph markers')}
                <Check
                  className={cn('ml-auto size-4', !showParagraphMarkers && 'invisible')}
                  aria-hidden="true"
                />
              </Button>
            </div>
          ) : null}
        </PopoverPanel>
      </Popover>
    ) : null

  const effectiveSelectedEvidenceId = annotationProps?.activeAnnotations?.some(
    (annotation) => annotation.id === selectedEvidenceId
  )
    ? selectedEvidenceId
    : undefined

  return (
    <Tabs.Root
      value={readingMode}
      onValueChange={(value) => {
        setReadingMode(value === 'figures' ? 'figures' : value === 'notes' ? 'notes' : 'original')
        if (value !== 'original') setRendition('original')
        if (value === 'figures') setFiguresVisited(true)
      }}
      asChild
    >
      <div
        className={
          presentation === 'search'
            ? 'flex min-h-64 w-full flex-col'
            : 'flex size-full flex-col overflow-hidden bg-bg-20'
        }
        data-pdf-preview-root
        data-pdf-tool-active={
          readingMode === 'original' &&
          ['area', 'area-annotation', 'text-annotation'].includes(cursorMode)
        }
        data-preview-escape-boundary={
          figurePreview ||
          floatingNavigation ||
          floatingNotes ||
          (source === 'literature' && selectedBookmarkId)
            ? ''
            : undefined
        }
        onKeyDown={(event) => {
          // Portalled panels remain mounted during exit motion. Let their own
          // dismissal consume Escape before the surrounding PDF tool handles it.
          if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return
          const target = event.target instanceof Element ? event.target : null
          const layer = target?.closest('[role="dialog"], [role="menu"]')
          if (layer && !layer.contains(event.currentTarget)) return
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && figurePreview) {
            event.preventDefault()
            event.stopPropagation()
            dismissFigurePreview()
            return
          }
          if (
            event.key === 'Escape' &&
            !event.nativeEvent.isComposing &&
            source === 'literature' &&
            selectedBookmarkId
          ) {
            event.preventDefault()
            event.stopPropagation()
            setSelectedBookmarkId(undefined)
            return
          }
          if (
            event.key === 'Escape' &&
            !event.nativeEvent.isComposing &&
            floatingNavigation &&
            (!floatingNotes ||
              (!target?.closest('[data-pdf-notes-sidebar]') &&
                !notesToggleRef.current?.contains(target)))
          ) {
            event.preventDefault()
            event.stopPropagation()
            setOutlineOpen(false)
            focusPdfView()
            return
          }
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && floatingNotes) {
            event.preventDefault()
            event.stopPropagation()
            setNotesOpen(false)
            notesToggleRef.current?.focus()
            return
          }
          if (
            event.key === 'Escape' &&
            !event.nativeEvent.isComposing &&
            (cursorMode === 'area' ||
              cursorMode === 'area-annotation' ||
              cursorMode === 'text-annotation')
          ) {
            event.preventDefault()
            event.stopPropagation()
            changeCursorMode('select')
            focusPdfView()
          }
        }}
        onKeyDownCapture={(event) => {
          if (presentation === 'search' || readingMode !== 'original') return
          const primaryModifier = event.metaKey || event.ctrlKey
          if (primaryModifier && event.key.toLowerCase() === 'f') {
            event.preventDefault()
            event.stopPropagation()
            if (
              event.target instanceof HTMLInputElement &&
              event.target.matches('[data-pdf-document-search], [data-translation-search]')
            )
              return
            openDocumentSearch(
              isEditableTarget(event.target) ? undefined : selectedFindTerm(event.currentTarget)
            )
            return
          }
          if (currentTranslation && (effectiveRendition === 'translated' || focusedTranslation))
            return
          if (
            !primaryModifier &&
            !event.altKey &&
            (event.key === 'Delete' || event.key === 'Backspace') &&
            (effectiveSelectedEvidenceId || (selectedBookmarkId && pdfBookmarkSource)) &&
            !isEditableTarget(event.target)
          ) {
            if (effectiveSelectedEvidenceId) {
              annotationProps?.onRemoveAnnotation?.(effectiveSelectedEvidenceId)
              setSelectedEvidenceId(undefined)
            } else if (selectedBookmarkId && pdfBookmarkSource) {
              void pdfAnnotations
                .remove(selectedBookmarkId)
                .then(() => setSelectedBookmarkId(undefined))
                .catch(() => setHistoryError(true))
            }
            event.preventDefault()
            event.stopPropagation()
            return
          }
          const key = event.key.toLowerCase()
          const isUndo = primaryModifier && key === 'z' && !event.shiftKey
          const isRedo = primaryModifier && ((key === 'z' && event.shiftKey) || key === 'y')
          if ((!isUndo && !isRedo) || event.altKey || isEditableTarget(event.target)) {
            return
          }
          if (
            pdfBookmarkSource &&
            !effectiveSelectedEvidenceId &&
            handlePdfAnnotationHistoryKey(event, pdfAnnotations, pdfBookmarkSource, () =>
              setHistoryError(true)
            )
          )
            return
          const handled = isRedo
            ? annotationProps?.onRedoAnnotation?.()
            : annotationProps?.onUndoAnnotation?.()
          if (handled) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        {pdfExport.busy || pdfExport.message ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
          >
            <span>
              {pdfExport.saving
                ? t('Saving...')
                : pdfExport.busy
                  ? t('Preparing annotated PDF…')
                  : pdfExport.message}
            </span>
            {pdfExport.busy && !pdfExport.saving ? (
              <Button size="sm" variant="ghost" onClick={pdfExport.cancel}>
                {t('Cancel')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {historyError ? (
          <p role="alert" className="shrink-0 px-3 py-1 text-xs text-destructive">
            {t('Annotation history could not be applied. Reload annotations and try again.')}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                pdfAnnotations.retryLoad()
                setHistoryError(false)
              }}
            >
              {t('Reload')}
            </Button>
          </p>
        ) : null}
        {pdfBookmarkSourceUnavailable ? (
          <p
            role="status"
            className="shrink-0 px-3 py-1 text-xs text-status-warning-foreground dark:text-status-warning-dark-foreground"
          >
            {t('PDF annotations are unavailable for this source.')}
          </p>
        ) : null}
        {nativeImportProgress &&
        (nativeImportProgress.phase !== 'completed' ||
          nativeImportProgress.truncated ||
          nativeImportProgress.unsupportedCount > 0) ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
          >
            <div className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                {nativeImportProgress.phase === 'parsing' ||
                nativeImportProgress.phase === 'saving' ? (
                  <LoaderCircle
                    className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                <span>
                  {nativeImportProgress.phase === 'saving'
                    ? t('Saving imported annotations…')
                    : nativeImportProgress.phase === 'completed'
                      ? t('Imported {{count}} native annotations.', {
                          count: nativeImportProgress.importedCount
                        })
                      : nativeImportProgress.phase === 'cancelled'
                        ? t('Native annotation import cancelled.')
                        : nativeImportProgress.phase === 'failed'
                          ? t('Native annotation import failed.')
                          : t('Importing native annotations…')}{' '}
                  {nativeImportProgress.pageCount > 0 &&
                  ['parsing', 'saving'].includes(nativeImportProgress.phase)
                    ? t('{{processed}} / {{total}} pages', {
                        processed: nativeImportProgress.pagesProcessed,
                        total: nativeImportProgress.pageCount
                      })
                    : null}
                  {nativeImportProgress.truncated
                    ? ` · ${t('Native annotation import limit reached. Some annotations were not imported.')}`
                    : null}
                  {nativeImportProgress.unsupportedCount > 0
                    ? ` · ${t('Unsupported native annotations: {{count}}', {
                        count: nativeImportProgress.unsupportedCount
                      })}`
                    : null}
                </span>
              </span>
              {nativeImportProgress.pageCount > 0 &&
              ['parsing', 'saving'].includes(nativeImportProgress.phase) ? (
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
                    style={{
                      width: `${Math.min(100, Math.max(0, (nativeImportProgress.pagesProcessed / nativeImportProgress.pageCount) * 100))}%`
                    }}
                  />
                </div>
              ) : null}
            </div>
            {nativeImportProgress.phase === 'parsing' && onCancelNativeImport ? (
              <Button size="sm" variant="ghost" onClick={onCancelNativeImport}>
                {t('Cancel')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {hasReadingTabs ? (
          <TooltipProvider>
            <div className="flex min-w-0 shrink-0 items-center border-b border-border bg-bg-000">
              <Tabs.List
                aria-label={t('PDF reading mode')}
                className={cn(
                  'relative flex h-8 min-w-0 flex-1 justify-center gap-2 px-10',
                  (currentTranslation || translationWorkflowAvailable) && 'pr-18'
                )}
              >
                {document &&
                readingMode === 'original' &&
                (pageCount > 1 || outlineItems.length > 0 || attachmentVersionId) ? (
                  <Tooltip>
                    <TooltipTrigger
                      asChild
                      onFocus={(event) => {
                        if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                      }}
                    >
                      <Button
                        type="button"
                        variant={showNavigationSidebar ? 'secondary' : 'ghost'}
                        size="icon-sm"
                        className="absolute left-2 top-0.5 size-7"
                        aria-label={
                          showNavigationSidebar ? t('Hide navigation') : t('Show navigation')
                        }
                        aria-controls="pdf-navigation-sidebar"
                        aria-expanded={showNavigationSidebar}
                        onClick={toggleNavigation}
                      >
                        <PanelLeft className="size-4" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {showNavigationSidebar ? t('Hide navigation') : t('Show navigation')}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
                <Tooltip>
                  <Tabs.Trigger
                    value="original"
                    className="flex h-full min-w-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-1 text-xs text-muted-foreground data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-primary focus-visible:outline-ring"
                    asChild
                  >
                    <TooltipTrigger>
                      <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{t('Original PDF')}</span>
                    </TooltipTrigger>
                  </Tabs.Trigger>
                  <PdfToolbarTooltip plain side="bottom" label={t('Original PDF')} />
                </Tooltip>
                {figuresSource ? (
                  <Tooltip>
                    <Tabs.Trigger
                      value="figures"
                      className="flex h-full min-w-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-1 text-xs text-muted-foreground data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-primary focus-visible:outline-ring"
                      asChild
                    >
                      <TooltipTrigger>
                        <Images className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{t('Figures & Tables')}</span>
                        {figuresBusy ? (
                          <span
                            className="shrink-0"
                            role="status"
                            aria-label={t('Analyzing PDF…')}
                            title={t('Analyzing PDF…')}
                          >
                            <LoaderCircle
                              className="size-3.5 animate-spin text-primary motion-reduce:animate-none"
                              aria-hidden="true"
                            />
                          </span>
                        ) : null}
                      </TooltipTrigger>
                    </Tabs.Trigger>
                    <PdfToolbarTooltip plain side="bottom" label={t('Figures & Tables')} />
                  </Tooltip>
                ) : null}
                {hasNotes ? (
                  <Tooltip>
                    <Tabs.Trigger
                      value="notes"
                      ref={notesTabRef}
                      aria-controls={notebookPanelId}
                      className="flex h-full min-w-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-1 text-xs text-muted-foreground data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-primary focus-visible:outline-ring"
                      asChild
                    >
                      <TooltipTrigger>
                        <NotebookPen className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{t('Notes & Annotations')}</span>
                      </TooltipTrigger>
                    </Tabs.Trigger>
                    <PdfToolbarTooltip plain side="bottom" label={t('Notes & Annotations')} />
                  </Tooltip>
                ) : null}
                {(currentTranslation || translationWorkflowAvailable) &&
                readingMode === 'original' ? (
                  <div className="absolute right-10 top-0.5">{translationEntry}</div>
                ) : null}
                {hasNotes && readingMode === 'original' ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant={showNotesSidebar ? 'secondary' : 'ghost'}
                        size="icon-sm"
                        className="absolute right-2 top-0.5 size-7 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        aria-label={
                          showNotesSidebar ? t('Hide notes sidebar') : t('Show notes sidebar')
                        }
                        ref={notesToggleRef}
                        aria-expanded={showNotesSidebar}
                        aria-controls={notebookPanelId}
                        onClick={() => {
                          captureViewportAnchor()
                          setTranslationOpen(false)
                          setNotesOpen((open) => !open)
                        }}
                      >
                        <PanelRight className="size-4" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {showNotesSidebar ? t('Hide notes sidebar') : t('Show notes sidebar')}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
              </Tabs.List>
            </div>
          </TooltipProvider>
        ) : null}
        {!hasReadingTabs &&
        (currentTranslation || translationWorkflowAvailable) &&
        readingMode === 'original' ? (
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-2">
            {translationEntry}
            {presentation === 'search' ? translationRenditionControl : null}
          </div>
        ) : null}
        <div ref={readerRef} className="@container/pdf-reader relative min-h-0 flex-1">
          <Tabs.Content value="original" forceMount asChild>
            <div
              className={cn(
                presentation === 'search' ? 'flex' : 'absolute inset-0 flex',
                readingMode !== 'original' && 'invisible pointer-events-none'
              )}
              inert={readingMode !== 'original'}
              aria-hidden={readingMode !== 'original'}
              data-pdf-original-view
              tabIndex={-1}
              style={
                (showTranslationSidebar && translationDocked) ||
                (showNotesSidebar && !floatingNotes)
                  ? { right: effectiveSidebarWidth }
                  : undefined
              }
            >
              {document && showNavigation ? (
                <PdfOutlineSidebar
                  key={requestKey}
                  overlay
                  document={document}
                  items={outlineItems}
                  pageCount={pageCount}
                  pageLabels={resolvedPageLabels}
                  currentPage={sourceCurrentPage}
                  position={outlinePosition}
                  selectedId={
                    selectedOutline?.requestKey === resourceRequestKey
                      ? selectedOutline.id
                      : undefined
                  }
                  floating={floatingNavigation}
                  width={
                    floatingNavigation
                      ? Math.max(0, Math.min(outlineWidth, readerWidth - 16))
                      : outlineWidth
                  }
                  onWidthChange={setOutlineWidth}
                  onClose={() => {
                    setOutlineOpen(false)
                    if (floatingNavigation) focusPdfView()
                  }}
                  onNavigate={(page, item) =>
                    navigateToPage(item ? page : viewPageForSource(page), item)
                  }
                />
              ) : null}
              <div
                className={cn(
                  'relative min-w-0 flex-1',
                  presentation !== 'search' && 'overflow-hidden'
                )}
              >
                {/* The inner element is the real scroller (the outer div holds fixed controls), so it must
            be keyboard-focusable or PageUp/Down, Space, and arrows never reach the PDF. */}
                <div
                  ref={scrollRef}
                  data-pdf-cursor-mode={cursorMode}
                  onWheelCapture={() => {
                    if (!figurePreview) figurePreviewRequest.current?.abort()
                    pendingLinkRef.current = undefined
                  }}
                  onPointerDownCapture={() => {
                    if (!figurePreview) figurePreviewRequest.current?.abort()
                    pendingLinkRef.current = undefined
                  }}
                  onKeyDownCapture={(event) => {
                    if (
                      [
                        'ArrowUp',
                        'ArrowDown',
                        'ArrowLeft',
                        'ArrowRight',
                        'PageUp',
                        'PageDown',
                        'Home',
                        'End',
                        ' '
                      ].includes(event.key)
                    ) {
                      if (!figurePreview) figurePreviewRequest.current?.abort()
                      pendingLinkRef.current = undefined
                    }
                  }}
                  className={cn(
                    'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50',
                    presentation === 'search'
                      ? 'w-full'
                      : 'size-full min-h-0 min-w-0 overflow-auto p-4',
                    cursorMode === 'hand' &&
                      `touch-none select-none [&_*]:cursor-inherit [&_*]:select-none ${panning ? 'cursor-grabbing' : 'cursor-grab'}`
                  )}
                  tabIndex={0}
                  role="region"
                  aria-label={t('{{name}} scrollable preview', { name })}
                  onPointerDown={(event) => {
                    if (cursorMode !== 'hand' || event.button !== 0 || !event.isPrimary) return
                    event.preventDefault()
                    event.currentTarget.setPointerCapture(event.pointerId)
                    panGestureRef.current = {
                      pointerId: event.pointerId,
                      clientX: event.clientX,
                      clientY: event.clientY,
                      scrollLeft: event.currentTarget.scrollLeft,
                      scrollTop: event.currentTarget.scrollTop
                    }
                    setPanning(true)
                  }}
                  onPointerMove={(event) => {
                    const gesture = panGestureRef.current
                    if (cursorMode !== 'hand' || gesture?.pointerId !== event.pointerId) return
                    event.currentTarget.scrollLeft =
                      gesture.scrollLeft - (event.clientX - gesture.clientX)
                    event.currentTarget.scrollTop =
                      gesture.scrollTop - (event.clientY - gesture.clientY)
                  }}
                  onPointerUp={(event) => {
                    if (panGestureRef.current?.pointerId !== event.pointerId) return
                    panGestureRef.current = undefined
                    setPanning(false)
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      event.currentTarget.releasePointerCapture(event.pointerId)
                    }
                  }}
                  onPointerCancel={() => {
                    panGestureRef.current = undefined
                    setPanning(false)
                  }}
                  onLostPointerCapture={() => {
                    panGestureRef.current = undefined
                    setPanning(false)
                  }}
                >
                  {/* Zero-height probe: reports the content-box width even when pages overflow horizontally. */}
                  <div ref={measureRef} className="h-0 w-full" aria-hidden="true" />
                  {!document ? (
                    <div className="absolute inset-0">
                      <PreviewLoadingContent />
                    </div>
                  ) : null}
                  {document ? (
                    // Center pages while they fit the real viewport, but left-align once a zoomed page
                    // overflows it: a centered overflow puts the left margin before scrollLeft=0, making it
                    // unreachable. Compared against the uncapped viewport width, not the reading-width cap,
                    // so a page still fitting a wide/full-screen pane stays centered.
                    <div
                      className={cn(
                        'flex min-w-full flex-col',
                        presentation === 'search' ? 'gap-[17px]' : 'gap-3',
                        viewportWidth > 0 && rowWidth > viewportWidth
                          ? 'items-start'
                          : 'items-center'
                      )}
                    >
                      {Array.from({ length: viewPageCount }, (_, index) => (
                        <div
                          key={index + 1}
                          data-page-number={index + 1}
                          className="grid shrink-0 items-start gap-4"
                          style={{
                            gridTemplateColumns:
                              pairedDocument && comparing
                                ? 'repeat(2, minmax(0, 1fr))'
                                : 'minmax(0, 1fr)',
                            width: rowWidth > 0 ? rowWidth : '100%'
                          }}
                        >
                          {effectiveRendition !== 'translated' ? (
                            <div
                              onFocusCapture={() => setFocusedTranslation(false)}
                              onPointerDownCapture={() => setFocusedTranslation(false)}
                            >
                              {(!comparing || !reflowPageNumbers
                                ? [index + 1]
                                : (comparisonSourcePages[index] ?? [])
                              ).map((sourcePage) => (
                                <div key={sourcePage} className="relative mb-3 last:mb-0">
                                  <PdfPageCanvas
                                    onPageReady={handleOriginalPageReady}
                                    figureIndex={
                                      indexedDocument?.document === document
                                        ? indexedDocument?.index
                                        : undefined
                                    }
                                    onNavigate={previewOriginalLink}
                                    linksEnabled={cursorMode === 'select'}
                                    nativeAnnotationRevision={nativeAnnotationRevision}
                                    document={document}
                                    outlineAspectRatio={outlineAspectRatios.get(sourcePage)}
                                    pageNumber={sourcePage}
                                    pageWidth={pageWidth}
                                    geometry={
                                      reflowPageNumbers ? undefined : pairedDocument?.pages[index]
                                    }
                                    pageMarker={false}
                                    registerDisposer={registerPageDisposer}
                                    annotationProps={annotationProps}
                                    pdfEvidenceSource={pdfEvidenceSource}
                                    pdfBookmarkSource={pdfBookmarkSource}
                                    pdfRevealSource={pdfRevealSource}
                                    selectedEvidenceId={effectiveSelectedEvidenceId}
                                    selectedBookmarkId={selectedBookmarkId}
                                    onSelectEvidence={selectEvidence}
                                    onSelectBookmark={selectBookmark}
                                    onTextLayerRendered={handleTextLayerRendered}
                                    quickTextMark={
                                      cursorMode === 'text-annotation' ? textMarkStyle : undefined
                                    }
                                    regionSelectionIntent={
                                      cursorMode === 'area'
                                        ? 'agent'
                                        : cursorMode === 'area-annotation'
                                          ? 'annotation'
                                          : undefined
                                    }

                                    onRegionSelected={finishRegionSelection}
                                  />
                                  {currentTranslation && comparing && showParagraphMarkers ? (
                                    <PdfTranslationMarkers
                                      units={currentTranslation.units}
                                      pageNumber={sourcePage}
                                      selectedId={selectedTranslation}
                                      onSelect={selectTranslation}
                                    />
                                  ) : null}
                                  <PdfTranslationHighlight
                                    unit={selectedTranslationUnit}
                                    pageNumber={sourcePage}
                                  />
                                </div>
                              ))}
                            </div>
                          ) : null}
                          {effectiveRendition === 'translated' || (comparing && pairedDocument) ? (
                            <div
                              data-pdf-translated-page
                              data-preview-context-menu-passthrough={
                                pairedDocument ? true : undefined
                              }
                              onFocusCapture={() => setFocusedTranslation(true)}
                              onPointerDownCapture={() => setFocusedTranslation(true)}
                            >
                              {pairedDocument ? (
                                <div className="relative">
                                  <PdfPageCanvas
                                    onPageReady={handleTextLayerRendered}
                                    onNavigate={navigateTranslatedLink}
                                    onTextLayerRendered={handleTextLayerRendered}
                                    linksEnabled={cursorMode === 'select'}
                                    document={pairedDocument.document}
                                    preservePaintOnRefresh
                                    nativeAnnotationRevision={0}
                                    pageNumber={index + 1}
                                    pageWidth={pageWidth}
                                    pageMarker={false}
                                    geometry={pairedDocument.pages[index]}
                                    registerDisposer={translatedDocument.registerDisposer}
                                    onSelectEvidence={ignoreTranslatedEvidence}
                                    onRegionSelected={ignoreTranslatedEvidence}
                                  />
                                  {pairedDocument.originalPageNumbers?.includes(index + 1) ? (
                                    <span className="pointer-events-none absolute right-2 top-2 rounded bg-background/90 px-2 py-1 text-xs text-muted-foreground shadow-sm">
                                      {t('Original')}
                                    </span>
                                  ) : null}
                                  <PdfTranslationHighlight
                                    unit={selectedReflowUnit ?? selectedTranslationUnit}
                                    pageNumber={index + 1}
                                  />
                                  {showTranslationSidebar && translationReviewOpen ? (
                                    <PdfTranslationMarkers
                                      firstFragmentPerPage
                                      units={reflowUnits}
                                      visibleUnitIds={pairedDocument.retainedUnitIds}
                                      pageNumber={index + 1}
                                      selectedId={selectedTranslation}
                                      onSelect={selectTranslation}
                                    />
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
                {figurePreview ? (
                  <PdfFigurePreviewPanel
                    key={figurePreview.session}
                    anchor={figurePreview.anchor}
                    reference={figurePreview.reference}
                    page={figurePreview.destination.pageNumber}
                    image={figurePreview.image}
                    caption={figurePreview.caption}
                    pageCache={pagePreviewCache}
                    onClose={dismissFigurePreview}
                    onNavigate={() =>
                      navigateOriginalLink(
                        figurePreview.figureDestination ?? figurePreview.destination,
                        !figurePreview.figureDestination
                      )
                    }
                    onImageError={() => navigateOriginalLink(figurePreview.destination)}
                  />
                ) : null}
                {document && presentation !== 'search' ? (
                  <div
                    className={cn(
                      'pointer-events-none absolute inset-0 [&>*]:pointer-events-auto',
                      comparing &&
                        !pairedDocument &&
                        'bottom-1/2 @min-[720px]/pdf-reader:bottom-0 @min-[720px]/pdf-reader:right-1/2'
                    )}
                  >
                    {searchOpen ? (
                      <PdfSearchControls
                        translated={searchTranslated}
                        onScopeChange={
                          pairedDocument
                            ? (translated) => {
                                changeSearchQuery('')
                                setSearchIncomplete(false)
                                setSearchTranslated(translated)
                                if (effectiveRendition !== 'compare')
                                  setRendition(translated ? 'translated' : 'original')
                              }
                            : undefined
                        }
                        query={searchQuery}
                        current={searchResultCount > 0 ? selectedSearchIndex + 1 : 0}
                        total={searchResultCount}
                        incomplete={searchIncomplete}
                        onQueryChange={changeSearchQuery}
                        onFindAgain={findAgain}
                        onClose={closeSearch}
                      />
                    ) : null}
                    <div
                      data-pdf-toolbar-dock
                      className="absolute bottom-3 left-1/2 z-40 flex w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-menu"
                    >
                      <PdfInteractionControls
                        mode={cursorMode}
                        canSelectArea={canSelectArea && effectiveRendition !== 'translated'}
                        areaAgentUnavailableReason={
                          annotationProps?.onAddAnnotation
                            ? t(
                                'PDF source is unavailable for Agent. Reopen the preview and try again.'
                              )
                            : t('Open this PDF in a conversation to send an area to Agent.')
                        }
                        annotationUnavailableReason={
                          pdfAnnotations.scoped && !pdfAnnotations.available
                            ? t('This session is read-only.')
                            : pdfAnnotations.loading || annotationProps?.annotationVersionPending
                              ? t('Loading annotations…')
                              : t('PDF annotations are unavailable for this source.')
                        }
                        canAnnotateArea={canAnnotateArea && effectiveRendition !== 'translated'}
                        canAnnotateText={canAnnotateText && effectiveRendition !== 'translated'}
                        textMarkStyle={textMarkStyle}
                        onTextMarkStyleChange={setTextMarkStyle}
                        navigationAvailable={
                          !hasReadingTabs &&
                          (pageCount > 1 || outlineItems.length > 0 || Boolean(attachmentVersionId))
                        }
                        navigationOpen={showNavigationSidebar}
                        searchOpen={searchOpen}
                        onNavigationToggle={toggleNavigation}
                        onSearchToggle={() => {
                          if (searchOpen) closeSearch()
                          else openDocumentSearch()
                        }}
                        onModeChange={changeCursorMode}
                      >
                        {pdfBookmarkSource ? (
                          <PdfAnnotationHistoryControls
                            source={pdfBookmarkSource}
                            onError={() => setHistoryError(true)}
                          />
                        ) : null}
                      </PdfInteractionControls>
                      <PdfZoomControls
                        canGoBack={readingHistory.back.length > 0}
                        canGoForward={readingHistory.forward.length > 0}
                        onGoBack={() => travelReadingHistory('back')}
                        onGoForward={() => travelReadingHistory('forward')}
                        zoom={zoom}
                        currentPage={currentPage}
                        pageCount={viewPageCount}
                        onNavigate={navigateToPage}
                        onZoomIn={() => zoomBy(ZOOM_BUTTON_STEP)}
                        onZoomOut={() => zoomBy(-ZOOM_BUTTON_STEP)}
                        onReset={() => updateZoom(() => 1)}
                      >
                        {translationRenditionControl}
                        {!showTranslationSidebar ? pdfRefreshControl : null}
                      </PdfZoomControls>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </Tabs.Content>
          {figuresSource && figuresVisited && document && presentation !== 'search' ? (
            <Tabs.Content value="figures" tabIndex={-1} forceMount asChild>
              <div
                className={cn(
                  'absolute inset-0',
                  readingMode !== 'figures' && 'invisible pointer-events-none'
                )}
                inert={readingMode !== 'figures'}
                aria-hidden={readingMode !== 'figures'}
                data-pdf-figures-view
                tabIndex={-1}
              >
                <PdfFiguresView
                  key={requestKey}
                  active={readingMode === 'figures'}
                  source={figuresSource}
                  pageCount={pageCount}
                  onBusyChange={setFiguresBusy}
                  onNavigate={(page) => {
                    setReadingMode('original')
                    requestAnimationFrame(() => navigateToPage(viewPageForSource(page)))
                  }}
                />
              </div>
            </Tabs.Content>
          ) : null}
          {currentTranslation || translationWorkflowAvailable ? (
            <aside
              key={resourceRequestKey}
              id={translationPanelId}
              aria-label={t('Translation sidebar')}
              aria-busy={translationPanelLoading}
              aria-hidden={!showTranslationSidebar}
              inert={!showTranslationSidebar}
              data-state={showTranslationSidebar ? 'open' : 'closed'}
              data-pdf-translation-sidebar
              style={{ width: effectiveSidebarWidth }}
              data-preview-escape-boundary={showTranslationSidebar ? '' : undefined}
              className={cn(
                'absolute inset-y-0 right-0 z-50 flex max-w-full flex-col border-l border-border bg-background transition-[opacity,transform] duration-180 ease-out motion-reduce:transition-none',
                !translationDocked && 'shadow-lg',
                !showTranslationSidebar && 'invisible pointer-events-none translate-x-2 opacity-0'
              )}
              onFocusCapture={() => setFocusedTranslation(true)}
              onPointerDownCapture={() => setFocusedTranslation(true)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.stopPropagation()
                  closeTranslationSidebar()
                }
              }}
            >
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
                <h2 className="min-w-0 truncate text-sm font-medium">
                  {t('Full-text translation')}
                </h2>
                <Button
                  ref={translationCloseRef}
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('Close translation')}
                  onClick={closeTranslationSidebar}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </div>
              {translationPanelLoading ? (
                <div
                  role="status"
                  className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-sm text-muted-foreground"
                >
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-5 animate-spin motion-reduce:animate-none"
                  />
                  <span>
                    {translatedDocument.state.status === 'loading' &&
                    translatedDocument.state.phase === 'validating'
                      ? t('Checking translated PDF…')
                      : t('Preparing translated PDF…')}
                  </span>
                </div>
              ) : null}
              <div
                className={cn(
                  'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain',
                  translationPanelLoading && 'hidden'
                )}
                aria-hidden={translationPanelLoading}
                inert={translationPanelLoading}
                aria-busy={recovery.selecting || switchingEdition}
              >
                {recoveryError || recoveryMismatch ? (
                  <Alert
                    level="warning"
                    variant="inline"
                    role="alert"
                    className="m-4"
                    title={t('Could not restore saved translation')}
                    description={t(
                      'Reopen this PDF to retry. Saved text must match the current source before it can be restored.'
                    )}
                    actions={{
                      primary: recoveryError
                        ? {
                            label: t('Retry'),
                            onClick: recovery.retry
                          }
                        : undefined
                    }}
                  />
                ) : null}
                <Collapsible.Root
                  open={
                    !currentTranslation ||
                    setupTranslationStatus === 'running' ||
                    setupTranslationStatus === 'cancelled' ||
                    setupTranslationStatus === 'error' ||
                    preparation.state.status === 'running' ||
                    translationSetupOpen
                  }
                  onOpenChange={(open) =>
                    setTranslationSetupKey(open ? resourceRequestKey : undefined)
                  }
                >
                  {currentTranslation &&
                  setupTranslationStatus !== 'running' &&
                  setupTranslationStatus !== 'cancelled' &&
                  setupTranslationStatus !== 'error' &&
                  preparation.state.status !== 'running' ? (
                    <div className="px-4 py-2">
                      <Collapsible.Trigger asChild>
                        <Button
                          variant="outline"
                          size="sm"
                          className="group h-8 w-full justify-between rounded-lg px-3 text-xs font-medium shadow-none"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
                            <span className="truncate">{t('Translation settings')}</span>
                          </span>
                          <ChevronDown
                            className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180"
                            aria-hidden="true"
                          />
                        </Button>
                      </Collapsible.Trigger>
                    </div>
                  ) : null}
                  <Collapsible.Content className="space-y-3" inert={switchingEdition}>
                    {preparationAvailable ? (
                      <PdfTranslationPreparation
                        state={preparation.state}
                        showReadyStatus={!currentTranslation}
                        pageCount={pageCount}
                        onStart={preparation.start}
                        onCancel={preparation.cancel}
                        compact={restoringTranslation}
                        onNavigate={(page) => {
                          navigateToPage(viewPageForSource(page))
                          scrollRef.current?.focus({ preventScroll: true })
                        }}
                      />
                    ) : null}
                    {!restoringTranslation && (translationExecutor || !currentTranslation)
                      ? translationControls
                      : null}
                  </Collapsible.Content>
                </Collapsible.Root>
                {!restoringTranslation &&
                (recovery.editions.length > 0 || recovery.editionError) ? (
                  <div className="px-4 pt-2">
                    <PdfTranslationEditions
                      editions={recovery.editions}
                      selectedKey={savedTranslationKey ?? recoveryCheckpoint?.key}
                      error={recovery.editionError}
                      loading={recovery.selecting || switchingEdition}
                      disabledReason={
                        translationStatus === 'running'
                          ? t('Wait for the current translation to finish or cancel it.')
                          : preparation.state.status === 'running'
                            ? t('Wait for text preparation to finish or cancel it.')
                            : recovery.selecting || recovery.loading || switchingEdition
                              ? t('Loading…')
                              : undefined
                      }
                      onRetry={recovery.refreshEditions}
                      onSelect={(id) => {
                        if (
                          translationStatus === 'running' ||
                          preparation.state.status === 'running' ||
                          recovery.selecting
                        )
                          return
                        void recovery.selectEdition(id).then((selected) => {
                          if (!selected) return
                          setSuppressedRecoveryKey(undefined)
                          setTranslationQuery('')
                          setSelectedTranslation(undefined)
                          setShowParagraphMarkers(false)
                          changeRendition('original')
                        })
                      }}
                      onDelete={async (id) => {
                        const removed = recovery.editions.find((edition) => edition.id === id)
                        const active =
                          removed?.key === (savedTranslationKey ?? recoveryCheckpoint?.key)
                        const deleted = await recovery.deleteEdition(id)
                        if (deleted && active) {
                          translationJob.reset()
                          setSuppressedRecoveryKey(undefined)
                          setTranslationQuery('')
                          setSelectedTranslation(undefined)
                          setShowParagraphMarkers(false)
                          changeRendition('original')
                        }
                        return deleted
                      }}
                    />
                  </div>
                ) : null}
                {!restoringTranslation && currentTranslation ? (
                  <TooltipProvider delayDuration={100} skipDelayDuration={300}>
                    <div
                      className="flex items-center gap-1 px-4 py-3"
                      data-pdf-translation-view-actions
                    >
                      <div
                        role="group"
                        aria-label={t('PDF rendition')}
                        className="grid min-w-0 flex-1 grid-cols-3 gap-1 rounded-lg bg-muted/50 p-1"
                      >
                        {(
                          [
                            {
                              value: 'original',
                              label: t('Original'),
                              icon: FileText,
                              name: t('Original PDF')
                            },
                            {
                              value: 'translated',
                              label: t('Translation'),
                              icon: Languages,
                              name: t('View translated PDF')
                            },
                            {
                              value: 'compare',
                              label: t('Compare'),
                              icon: Columns2,
                              name: t('Compare PDFs')
                            }
                          ] as const
                        ).map(({ value, label, icon: Icon, name }) => {
                          const unavailable = value !== 'original' && !pairedDocument
                          const button = (
                            <Button
                              type="button"
                              size="sm"
                              variant={effectiveRendition === value ? 'default' : 'ghost'}
                              className="h-8 w-full min-w-0 gap-0.5 rounded-md px-1 text-[11px]"
                              aria-label={name}
                              aria-pressed={effectiveRendition === value}
                              disabled={unavailable}
                              onClick={() => changeRenditionFromSidebar(value)}
                            >
                              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">{label}</span>
                            </Button>
                          )
                          return (
                            <PdfTranslationActionHint
                              key={value}
                              reason={unavailable ? pdfRenditionUnavailableReason : undefined}
                              className="w-full"
                            >
                              {button}
                            </PdfTranslationActionHint>
                          )
                        })}
                      </div>
                      {pdfRefreshControl}
                    </div>
                  </TooltipProvider>
                ) : null}
                {!restoringTranslation &&
                pairedDocument &&
                translationComplete &&
                translatedDocument.isCurrent ? (
                  <PdfTranslationExport
                    key={resourceRequestKey}
                    document={pairedDocument.document}
                    navigationOmitted={pairedDocument.navigationOmitted}
                    path={path}
                    versionId={selectedVersionId}
                    name={name}
                    hasRetainedOriginalText={
                      pairedDocument.originalUnitCount > 0 ||
                      Boolean(translation?.failedUnitIds?.length)
                    }
                    showExportButton={false}
                  />
                ) : null}
                {!restoringTranslation && showTranslationSidebar ? pdfGenerationNotice : null}
                {!restoringTranslation && currentTranslation ? (
                  <PdfTranslationSidebar
                    translation={currentTranslation}
                    retainedUnitIds={pairedDocument?.retainedUnitIds}
                    unfilledUnitIds={
                      !supportsTranslatedPdf && !pairedDocument
                        ? currentTranslation.units.map((unit) => unit.id)
                        : translatedDocument.unfilledUnitIds
                    }
                    layoutFailures={translatedDocument.layoutFailures}
                    unchangedLayoutUnitIds={translatedDocument.unchangedLayoutUnitIds}
                    onRetryLayout={
                      supportsTranslatedPdf && outputLayout !== 'reflow'
                        ? refreshTranslationPdf
                        : undefined
                    }
                    layoutBusy={translatedDocument.state.status === 'loading' || switchingEdition}
                    layoutPending={
                      preparingFirstTranslationPdf ||
                      (supportsTranslatedPdf &&
                        !pairedDocument &&
                        translatedDocument.state.status === 'idle')
                    }
                    onRetryUnit={
                      supportsTranslatedPdf && translationExecutor && translationJob.state.options
                        ? translationJob.retryUnit
                        : undefined
                    }
                    retryingUnitId={
                      translationJob.state.status === 'running'
                        ? translationJob.state.retryUnitId
                        : undefined
                    }
                    retryDisabled={translationJob.state.status === 'running' || switchingEdition}
                    query={translationQuery}
                    onQueryChange={setTranslationQuery}
                    selectedId={selectedTranslation}
                    collapsed={
                      translatedDocument.state.status !== 'error' || Boolean(pairedDocument)
                    }
                    onReviewOpenChange={setTranslationReviewOpen}
                    onSelect={selectTranslation}
                    onCollapse={collapseTranslation}
                    searchOpen={translationSearchOpen}
                    onSearchOpenChange={setTranslationSearchOpen}
                  />
                ) : null}
              </div>
            </aside>
          ) : null}
          {(attachmentVersionId || pdfBookmarkSource) && presentation !== 'search' ? (
            <Tabs.Content
              value="notes"
              forceMount
              asChild
              role={showNotesSidebar ? 'complementary' : 'tabpanel'}
            >
              <div
                className={cn(
                  'absolute inset-y-0 right-0',
                  showNotesSidebar ? 'border-l border-border bg-bg-000' : 'left-0',
                  floatingNotes && 'z-50 shadow-lg',
                  readingMode !== 'notes' && !showNotesSidebar && 'invisible pointer-events-none'
                )}
                id={notebookPanelId}
                style={showNotesSidebar ? { width: effectiveNotesWidth } : undefined}
                inert={readingMode !== 'notes' && !showNotesSidebar}
                aria-hidden={readingMode !== 'notes' && !showNotesSidebar}
                aria-label={showNotesSidebar ? t('Notes & Annotations') : undefined}
                data-pdf-notebook-view
                tabIndex={-1}
                data-pdf-notes-sidebar={showNotesSidebar || undefined}
              >
                <PdfNotebookView
                  key={
                    attachmentVersionId
                      ? `literature:${attachmentVersionId}`
                      : `${pdfBookmarkSource?.projectId}:${pdfBookmarkSource?.versionId}:${pdfBookmarkSource?.checksum}`
                  }
                  source={pdfBookmarkSource}
                  active={readingMode === 'notes' || showNotesSidebar}
                  sidebar={showNotesSidebar}
                  currentPage={currentPage}
                  selectedId={selectedBookmarkId}
                  onCloseSidebar={() => {
                    setNotesOpen(false)
                    notesToggleRef.current?.focus()
                  }}
                  onExpandNotes={() => {
                    setReadingMode('notes')
                    notesTabRef.current?.focus()
                  }}
                  sourceLoading={pdfAnnotations.loading}
                  onOpenPdf={() => setReadingMode('original')}
                  pageCount={pageCount}
                />
                {showNotesSidebar && !floatingNotes ? (
                  <button
                    type="button"
                    role="separator"
                    aria-label={t('Resize notes sidebar')}
                    aria-orientation="vertical"
                    aria-valuemin={RIGHT_SIDEBAR_MIN_WIDTH}
                    aria-valuemax={maxSidebarWidth}
                    aria-valuenow={effectiveSidebarWidth}
                    className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                      event.preventDefault()
                      event.stopPropagation()
                      resizeSidebar(effectiveSidebarWidth + (event.key === 'ArrowLeft' ? 16 : -16))
                    }}
                    onPointerDown={(event) => {
                      if (event.button !== 0 || !event.isPrimary) return
                      event.currentTarget.setPointerCapture(event.pointerId)
                      notesResizeRef.current = {
                        pointerId: event.pointerId,
                        startX: event.clientX,
                        startWidth: effectiveSidebarWidth
                      }
                    }}
                    onPointerMove={(event) => {
                      const gesture = notesResizeRef.current
                      if (gesture?.pointerId === event.pointerId)
                        resizeSidebar(gesture.startWidth + gesture.startX - event.clientX)
                    }}
                    onPointerUp={(event) => {
                      if (notesResizeRef.current?.pointerId !== event.pointerId) return
                      notesResizeRef.current = undefined
                      if (event.currentTarget.hasPointerCapture(event.pointerId))
                        event.currentTarget.releasePointerCapture(event.pointerId)
                    }}
                    onPointerCancel={() => {
                      notesResizeRef.current = undefined
                    }}
                  >
                    <span className="mx-auto block h-full w-px bg-transparent group-hover:bg-primary/50 group-focus-visible:bg-primary/60" />
                  </button>
                ) : null}
              </div>
            </Tabs.Content>
          ) : null}
        </div>
      </div>
    </Tabs.Root>
  )
}

const PdfPreviewRendererContent = (
  props: PreviewFileRendererProps & {
    structureSource?: PdfStructureSource
    packageSessionId?: string
  }
): React.JSX.Element => {
  const target = resolvePdfContextTarget(props.item)
  const libraryAnnotations = usePdfAnnotations()
  const isLibrary = target?.sourceKind === 'literature-attachment-version'
  const agentTranslationExecutor = usePdfTranslationAgent()
  const owner = useContext(PreviewPdfOwnerContext)
  const composerKey = usePreviewWorkbenchStore((state) => state.previewComposerKey)
  const ownerSession = useSessionStore((state) => {
    const session = state.sessions.find(
      (candidate) =>
        candidate.id ===
          (owner === undefined ? (composerKey ?? state.selectedSessionId) : owner?.sessionId) &&
        candidate.projectId === props.item.projectId &&
        candidate.archivedAt === undefined
    )
    return session
  })
  const ownerSessionId = ownerSession?.id
  const isDraftReadingSource = usePreviewWorkbenchStore((state) =>
    Boolean(
      !ownerSessionId &&
      props.onAddAnnotation &&
      props.item.projectId &&
      props.item.projectId === state.activeProjectId &&
      target &&
      pendingPdfContextSelections(
        state.pendingPdfContextByProject[
          owner
            ? pdfDraftScope(owner.projectId, owner.draftKey)
            : (state.previewDraftScope ?? props.item.projectId)
        ]
      ).some(
        (selection) =>
          selection.kind === 'version' &&
          selection.sourceKind === target.sourceKind &&
          selection.sourceVersionId === target.sourceVersionId
      )
    )
  )
  // Drafts have no Session binding yet. Resolve only their selected immutable Version; the
  // first-send owner still creates the Session and links its PDF context.
  const draftSourceKey =
    isDraftReadingSource && target && props.item.projectId
      ? JSON.stringify([props.item.projectId, target.sourceKind, target.sourceVersionId])
      : undefined
  const [draftSource, setDraftSource] = useState<{
    key: string
    source: PdfDocumentSource & Readonly<{ projectId: string }>
  }>()
  const sourceKind = target?.sourceKind
  const sourceFileId = target?.sourceFileId
  const sourceVersionId = target?.sourceVersionId
  const managedSourceKey =
    !isLibrary &&
    (isDraftReadingSource || agentTranslationExecutor) &&
    sourceKind &&
    sourceFileId &&
    sourceVersionId &&
    props.item.projectId
      ? JSON.stringify([props.item.projectId, sourceKind, sourceFileId, sourceVersionId])
      : undefined
  const {
    id: draftItemId,
    projectId: draftItemProjectId,
    sessionId: draftItemSessionId,
    title: draftItemTitle,
    source: draftItemSource,
    path: draftItemPath,
    format: draftItemFormat,
    name: draftItemName,
    mimeType: draftItemMimeType,
    size: draftItemSize,
    mtimeMs: draftItemMtimeMs,
    artifactId: draftItemArtifactId,
    managedFileId: draftItemManagedFileId,
    selectedVersionId: draftItemSelectedVersionId,
    versionNumber: draftItemVersionNumber,
    originSession: draftItemOriginSession
  } = props.item
  const draftSourceItem = useMemo(
    () => ({
      id: draftItemId,
      projectId: draftItemProjectId,
      sessionId: draftItemSessionId,
      title: draftItemTitle,
      type: 'file' as const,
      source: draftItemSource,
      path: draftItemPath,
      format: draftItemFormat,
      name: draftItemName,
      mimeType: draftItemMimeType,
      size: draftItemSize,
      mtimeMs: draftItemMtimeMs,
      artifactId: draftItemArtifactId,
      managedFileId: draftItemManagedFileId,
      selectedVersionId: draftItemSelectedVersionId,
      versionNumber: draftItemVersionNumber,
      originSession: draftItemOriginSession
    }),
    [
      draftItemId,
      draftItemProjectId,
      draftItemSessionId,
      draftItemTitle,
      draftItemSource,
      draftItemPath,
      draftItemFormat,
      draftItemName,
      draftItemMimeType,
      draftItemSize,
      draftItemMtimeMs,
      draftItemArtifactId,
      draftItemManagedFileId,
      draftItemSelectedVersionId,
      draftItemVersionNumber,
      draftItemOriginSession
    ]
  )
  useEffect(() => {
    if (
      !managedSourceKey ||
      !sourceFileId ||
      !sourceVersionId ||
      !window.api.managedFileVersions?.inspect
    )
      return
    let active = true
    const item = draftSourceItem
    void window.api.managedFileVersions
      .inspect({
        projectId: item.projectId!,
        source: sourceKind === 'artifact-version' ? 'artifact' : 'upload',
        fileId: sourceFileId,
        versionId: sourceVersionId
      })
      .then((result) => {
        if (!active) return
        if (!result.ok) {
          setDraftSource(undefined)
          return
        }
        const version = result.value.selectedVersion
        if (
          result.value.projectId !== item.projectId ||
          result.value.fileId !== sourceFileId ||
          result.value.source !== (sourceKind === 'artifact-version' ? 'artifact' : 'upload') ||
          !version ||
          version.id !== sourceVersionId ||
          version.fileId !== sourceFileId ||
          version.source !== (sourceKind === 'artifact-version' ? 'artifact' : 'upload')
        )
          return
        const resolved = createPreviewFileItemForManagedVersion({
          item,
          version,
          projectId: item.projectId!,
          sessionId: result.value.sessionId
        })
        setDraftSource({
          key: managedSourceKey,
          source: {
            kind: version.source === 'artifact' ? 'artifact-version' : 'upload-version',
            projectId: item.projectId!,
            sourceFileId: version.fileId,
            sessionId: result.value.sessionId,
            versionId: version.id,
            name: resolved.name,
            path: resolved.path,
            checksum: version.checksum
          }
        })
      })
      .catch(() => {
        // Unavailable versions keep the existing disabled action and reason tooltip.
        if (active) setDraftSource(undefined)
      })
    return () => {
      active = false
    }
  }, [managedSourceKey, draftSourceItem, sourceFileId, sourceVersionId, sourceKind])
  const binding = target
    ? ownerSession?.runtimeContext?.pdfContext?.bindings.find(
        (candidate) =>
          candidate.sourceKind === target.sourceKind &&
          candidate.sourceVersionId === target.sourceVersionId
      )
    : undefined
  const draftEvidenceSource =
    draftSourceKey &&
    isLibrary &&
    libraryAnnotations.source &&
    libraryAnnotations.source.kind === sourceKind &&
    libraryAnnotations.source.versionId === sourceVersionId
      ? { ...libraryAnnotations.source, projectId: props.item.projectId! }
      : draftSourceKey && draftSource && draftSource.key === managedSourceKey
        ? draftSource.source
        : undefined
  const candidateSource: PdfAnnotation['source'] | undefined =
    binding && props.item.projectId
      ? {
          kind: binding.sourceKind,
          projectId: props.item.projectId,
          ...(binding.sourceSessionId ? { sessionId: binding.sourceSessionId } : {}),
          versionId: binding.sourceVersionId,
          name: binding.name,
          path: props.item.path,
          checksum: binding.checksum
        }
      : draftEvidenceSource
  const pdfEvidenceSource =
    candidateSource &&
    /^[a-f0-9]{64}$/u.test(candidateSource.checksum) &&
    pdfAnnotationSourceIsFixed(candidateSource)
      ? candidateSource
      : undefined
  const bookmarkSourceKind = target?.sourceKind
  const bookmarkSourceFileId = target?.sourceFileId
  const bookmarkSourceVersionId = target?.sourceVersionId
  const pdfBookmarkResolutionKey =
    !isLibrary &&
    !props.packageSessionId &&
    bookmarkSourceKind &&
    bookmarkSourceFileId &&
    bookmarkSourceVersionId &&
    props.item.projectId &&
    ownerSessionId
      ? JSON.stringify({
          projectId: props.item.projectId,
          sessionId: ownerSessionId,
          sourceKind: bookmarkSourceKind,
          sourceFileId: bookmarkSourceFileId,
          versionId: bookmarkSourceVersionId
        })
      : undefined
  const [pdfBookmarkResolution, setPdfBookmarkResolution] = useState<
    Readonly<{
      key: string
      source?: PdfAnnotationSource
      unavailable: boolean
    }>
  >()
  useEffect(() => {
    let active = true
    if (
      !pdfBookmarkResolutionKey ||
      !props.item.projectId ||
      !ownerSessionId ||
      !bookmarkSourceKind ||
      !bookmarkSourceFileId ||
      !bookmarkSourceVersionId
    ) {
      return () => undefined
    }
    void window.api.bookmarks
      .resolvePdfSource({
        projectId: props.item.projectId,
        sessionId: ownerSessionId,
        sourceKind: bookmarkSourceKind,
        sourceFileId: bookmarkSourceFileId,
        versionId: bookmarkSourceVersionId
      })
      .then((result) => {
        if (!active) return
        setPdfBookmarkResolution({
          key: pdfBookmarkResolutionKey,
          ...(result.ok ? { source: result.source } : {}),
          unavailable: !result.ok
        })
      })
      .catch(() => {
        if (active) {
          setPdfBookmarkResolution({ key: pdfBookmarkResolutionKey, unavailable: true })
        }
      })
    return () => {
      active = false
    }
  }, [
    bookmarkSourceFileId,
    bookmarkSourceKind,
    bookmarkSourceVersionId,
    ownerSessionId,
    pdfBookmarkResolutionKey,
    props.item.projectId
  ])
  const currentPdfBookmarkResolution =
    pdfBookmarkResolution?.key === pdfBookmarkResolutionKey ? pdfBookmarkResolution : undefined
  const packageSource =
    props.packageSessionId &&
    libraryAnnotations.source?.projectId === props.item.projectId &&
    libraryAnnotations.source?.kind === bookmarkSourceKind &&
    libraryAnnotations.source?.sourceFileId === bookmarkSourceFileId &&
    libraryAnnotations.source?.versionId === bookmarkSourceVersionId
      ? libraryAnnotations.source
      : undefined
  const pdfBookmarkSource = props.packageSessionId
    ? packageSource
    : isLibrary
      ? libraryAnnotations.source
      : (currentPdfBookmarkResolution?.source ?? libraryAnnotations.source)
  const pdfBookmarkSourceUnavailable =
    isLibrary || props.packageSessionId
      ? Boolean(libraryAnnotations.loadError)
      : (currentPdfBookmarkResolution?.unavailable ??
        Boolean(target && props.item.projectId && ownerSessionId && !pdfBookmarkResolutionKey))
  const resolvedTranslationSource =
    draftSource && draftSource.key === managedSourceKey ? draftSource.source : undefined
  const translationDocumentSource =
    !isLibrary &&
    resolvedTranslationSource &&
    sanitizePdfDocumentSource(resolvedTranslationSource) &&
    resolvedTranslationSource.projectId === props.item.projectId &&
    resolvedTranslationSource.kind === target?.sourceKind &&
    resolvedTranslationSource.sourceFileId === target?.sourceFileId &&
    resolvedTranslationSource.versionId === target?.sourceVersionId
      ? resolvedTranslationSource
      : undefined
  const [nativeImportProgress, setNativeImportProgress] =
    useState<PdfNativeAnnotationImportProgress>()
  const nativeSourceKind = pdfBookmarkSource?.kind
  const nativeSourceFileId = pdfBookmarkSource?.sourceFileId
  const nativeSourceVersionId = pdfBookmarkSource?.versionId
  useEffect(() => {
    if (
      isLibrary ||
      !nativeSourceFileId ||
      !nativeSourceVersionId ||
      !props.item.projectId ||
      !ownerSessionId ||
      (nativeSourceKind !== 'artifact-version' && nativeSourceKind !== 'upload-version')
    ) {
      return () => undefined
    }
    return window.api.pdfAnnotations?.onImportProgress?.((progress) => {
      const source = progress.source
      if (
        source &&
        source.projectId === props.item.projectId &&
        source.sessionId === ownerSessionId &&
        source.sourceKind === nativeSourceKind &&
        source.sourceFileId === nativeSourceFileId &&
        source.versionId === nativeSourceVersionId
      )
        setNativeImportProgress(progress)
    })
  }, [
    isLibrary,
    ownerSessionId,
    nativeSourceKind,
    nativeSourceFileId,
    nativeSourceVersionId,
    props.item.projectId
  ])
  useEffect(
    () =>
      subscribeBookmarkReveal((revealTarget) => {
        if (
          !pdfBookmarkSourceUnavailable ||
          revealTarget.kind !== 'pdf' ||
          revealTarget.source.projectId !== props.item.projectId ||
          revealTarget.source.kind !== bookmarkSourceKind ||
          revealTarget.source.sourceFileId !== bookmarkSourceFileId ||
          revealTarget.source.versionId !== bookmarkSourceVersionId
        ) {
          return
        }
        return 'source-unavailable'
      }),
    [
      bookmarkSourceFileId,
      bookmarkSourceKind,
      bookmarkSourceVersionId,
      pdfBookmarkSourceUnavailable,
      props.item.projectId
    ]
  )
  const [preparedReveal, setPreparedReveal] =
    useState<Readonly<{ path: string; source: PdfAnnotation['source'] }>>()
  const pdfRevealSource =
    preparedReveal?.path === props.item.path ? preparedReveal.source : undefined

  useEffect(() => {
    return subscribeAnnotationRevealPreparation((annotation) => {
      if (
        annotation.kind !== 'pdf' ||
        annotation.source.projectId !== props.item.projectId ||
        annotation.source.path !== props.item.path ||
        !pdfAnnotationSourceIsFixed(annotation.source)
      ) {
        return
      }
      setPreparedReveal({ path: props.item.path, source: annotation.source })
    })
  }, [props.item.path, props.item.projectId])

  return (
    <PdfPreviewContent
      presentation={props.presentation}
      path={props.item.path}
      name={props.item.name}
      source={props.item.source ?? 'artifact'}
      projectId={props.item.projectId}
      sessionId={props.item.sessionId}
      managedFileId={props.item.managedFileId}
      selectedVersionId={props.item.selectedVersionId}
      mimeType={props.item.mimeType}
      size={props.item.size}
      mtimeMs={props.item.mtimeMs}
      onReadingPositionChange={props.onPdfReadingPositionChange}
      onPdfTranslationChange={props.onPdfTranslationChange}
      pdfProseRegions={props.pdfProseRegions}

      onPdfProseRegionsChange={props.onPdfProseRegionsChange}
      annotationProps={props}
      pdfEvidenceSource={pdfEvidenceSource}
      structureSource={props.structureSource}
      pdfBookmarkSource={pdfBookmarkSource}
      pdfBookmarkSourceUnavailable={!ownerSession?.packageOrigin && pdfBookmarkSourceUnavailable}
      pdfRevealSource={pdfRevealSource}
      nativeImportProgress={
        !isLibrary &&
        nativeImportProgress?.source?.versionId === nativeSourceVersionId &&
        nativeImportProgress?.source?.sessionId === ownerSessionId
          ? nativeImportProgress
          : undefined
      }
      translationExecutor={
        isLibrary || translationDocumentSource ? agentTranslationExecutor : undefined
      }
      translationDocumentSource={translationDocumentSource}
      onCancelNativeImport={
        nativeImportProgress && ['parsing', 'saving'].includes(nativeImportProgress.phase)
          ? () => {
              void window.api.pdfAnnotations.cancelImport({
                operationId: nativeImportProgress.operationId
              })
            }
          : undefined
      }
    />
  )
}

export const PdfPreviewRenderer = (props: PreviewFileRendererProps): React.JSX.Element => {
  const parentAnnotations = usePdfAnnotations()
  const owner = useContext(PreviewPdfOwnerContext)
  const target = resolvePdfContextTarget(props.item)
  const { projectId } = props.item
  const packageSessionId = useSessionStore(
    (state) =>
      state.sessions.find(
        (session) =>
          session.id === props.item.sessionId &&
          session.projectId === projectId &&
          session.packageOrigin
      )?.id
  )
  const sourceKind = target?.sourceKind
  const sourceFileId = target?.sourceFileId
  const sourceVersionId = target?.sourceVersionId
  const structureSource = useMemo<PdfStructureSource | undefined>(() => {
    if (!sourceKind || !sourceVersionId) return undefined
    if (sourceKind === 'literature-attachment-version')
      return { attachmentVersionId: sourceVersionId }
    if (!projectId || !sourceFileId) return undefined
    return { source: { kind: 'managed', projectId, sourceKind, sourceFileId, sourceVersionId } }
  }, [projectId, sourceKind, sourceFileId, sourceVersionId])
  if (props.readOnly) {
    return (
      <PdfAnnotationsProvider writable={false} loadAnnotations={false}>
        <PdfPreviewContent
          {...props.item}
          source={props.item.source ?? 'artifact'}
          structureSource={structureSource}
          presentation={props.presentation}
        />
      </PdfAnnotationsProvider>
    )
  }
  if (
    !target ||
    (!packageSessionId && parentAnnotations.document?.versionId === target.sourceVersionId)
  )
    return <PdfPreviewRendererContent {...props} structureSource={structureSource} />
  const library = !packageSessionId && target.sourceKind === 'literature-attachment-version'
  return (
    <PdfAnnotationsProvider
      literatureVersionId={library ? target.sourceVersionId : undefined}
      projectId={library ? undefined : props.item.projectId}
      sessionId={
        library
          ? undefined
          : (packageSessionId ??
            (owner === undefined ? parentAnnotations.sessionId : owner?.annotationsSessionId))
      }
      sourceFileId={target.sourceFileId}
      versionId={target.sourceVersionId}
      writable={
        !packageSessionId &&
        (owner === undefined
          ? !parentAnnotations.scoped || parentAnnotations.available
          : owner?.annotationsWritable === true)
      }
    >
      <PdfPreviewRendererContent
        {...props}
        structureSource={structureSource}
        packageSessionId={packageSessionId}
      />
    </PdfAnnotationsProvider>
  )
}
