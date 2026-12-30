import { sourceDocument } from '@/components/source-editor/source-document'
import {
  Check,
  Copy,
  Highlighter,
  Languages,
  ListCollapse,
  MessageCircleQuestionMark,
  Quote
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  PdfAnnotationSource,
  PdfAnnotationTarget
} from '../../../../../shared/pdf-annotations'

import type { PdfSelectionTranslation } from './renderers/PdfSelectionTranslation'
import { Alert } from '@/components/ui/alert'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type {
  Annotation,
  PdfAnnotation,
  TextAnnotation,
  TextAnnotationAnchor
} from '../../../../../shared/annotation-contract'
import { resolveManagedProjectFileAnnotationIdentity } from '../../../../../shared/annotations'
import { parseArtifactVersionLocator } from '../../../../../shared/artifact-version-locator'
import type { TextBookmarkTarget } from '../../../../../shared/bookmarks'
import { type PdfMarkColor, type PdfMarkKind } from '../../../../../shared/pdf-bookmarks'
import { parseUploadVersionReference } from '../../../../../shared/uploads'
import { createAnnotationId } from '../annotations/annotation-id'
import {
  retryPendingAnnotationReveal,
  revealTextAnnotationRange,
  subscribeAnnotationReveal,
  subscribeAnnotationRevealPreparation,
  subscribeBookmarkReveal,
  subscribeBookmarkRevealPreparation,
  type BookmarkRevealTarget
} from '../annotations/annotation-reveal'
import { isBackwardSelection } from '../annotations/annotation-trigger-anchor'
import type { AnnotationTriggerAction } from '../annotations/AnnotationTrigger'
import {
  revealSourceTarget,
  pdfTextSelectorForRange,
  quoteOccurrenceForRange,
  reconcileTextAnnotationRanges,
  retargetTextAnnotationRange,
  textAnnotationAnchorForRange
} from '../annotations/text-annotation-range'
import {
  AnnotationDraftEditor,
  AnnotationMarkers,
  type AnnotationControl,
  type PdfTextMarkStyle
} from '../annotations/TextAnnotationEditors'
import { useBookmarks } from '../bookmarks/bookmark-context'
import { BookmarkMarker } from '../bookmarks/BookmarkMarker'
import { usePdfAnnotations } from '../pdf-annotations/pdf-annotations-context'
import type { PreviewFileRendererProps } from './preview-types'

type RangeAnnotation = TextAnnotation

type SelectionDraft = Readonly<{
  bookmarkId: string
  quote: string
  backward: boolean
  range: Range
  occurrence: number
  anchor?: TextAnnotationAnchor
}>

const createBookmarkId = (): string =>
  globalThis.crypto?.randomUUID
    ? `bookmark-${globalThis.crypto.randomUUID()}`
    : `bookmark-${Date.now()}-${Math.random().toString(36).slice(2)}`

type PdfSelectionSegment = Readonly<{
  text: string
  rect: DOMRect
  fontSize: number
  position: 'normal' | 'superscript' | 'subscript'
}>

const DRAFT_HIGHLIGHT_NAME = 'preview-annotation-draft'
const DRAFT_HIGHLIGHT_STYLE_ID = 'preview-annotation-draft-style'
const NO_ANNOTATIONS: readonly never[] = []

// Pointer interactions owned by the annotate UI itself; a pointerdown inside
// these must not clear the draft (the browser collapses the selection on any
// mousedown, so the draft can only survive through an exemption).
const ANNOTATE_UI_SELECTOR =
  '[data-annotation-trigger], [data-selection-action-menu], [data-radix-popper-content-wrapper]'

const characterMap = (source: string, formatted: string): ReadonlyMap<string, string> =>
  new Map([...source].map((character, index) => [character, [...formatted][index]!]))
const SUPERSCRIPT = characterMap('0123456789+-=()n', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ')
const SUBSCRIPT = characterMap(
  '0123456789+-=()aehijklmnoprstuvx',
  '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'
)

const selectedTextFromNode = (range: Range, node: Text): string => {
  if (!range.intersectsNode(node)) return ''
  const start = range.startContainer === node ? range.startOffset : 0
  const end = range.endContainer === node ? range.endOffset : node.data.length
  return node.data.slice(start, end)
}

const horizontalGap = (left: DOMRect, right: DOMRect): number =>
  Math.max(0, left.left - right.right, right.left - left.right)

const pdfSelectionSegments = (surface: HTMLElement, range: Range): PdfSelectionSegment[] => {
  const segments: Omit<PdfSelectionSegment, 'position'>[] = []
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text
    const text = selectedTextFromNode(range, textNode)
    const span = textNode.parentElement?.closest<HTMLSpanElement>('[data-pdf-text-layer] span')
    if (!text || !span || !surface.contains(span)) continue
    const rect = span.getBoundingClientRect()
    const computedFontSize = Number.parseFloat(getComputedStyle(span).fontSize)
    segments.push({
      text,
      rect,
      fontSize:
        Number.isFinite(computedFontSize) && computedFontSize > 0 ? computedFontSize : rect.height
    })
  }

  return segments.map((segment) => {
    const reference = segments
      .filter((candidate) => {
        if (candidate === segment || candidate.fontSize < segment.fontSize * 1.12) return false
        const overlap =
          Math.min(segment.rect.bottom, candidate.rect.bottom) -
          Math.max(segment.rect.top, candidate.rect.top)
        return (
          overlap > 0 && horizontalGap(segment.rect, candidate.rect) <= candidate.rect.height * 4
        )
      })
      .sort(
        (left, right) =>
          horizontalGap(segment.rect, left.rect) - horizontalGap(segment.rect, right.rect)
      )[0]
    if (!reference) return { ...segment, position: 'normal' as const }
    const baselineDelta = segment.rect.bottom - reference.rect.bottom
    const threshold = Math.max(1, reference.rect.height * 0.1)
    return {
      ...segment,
      position:
        baselineDelta < -threshold
          ? ('superscript' as const)
          : baselineDelta > threshold
            ? ('subscript' as const)
            : ('normal' as const)
    }
  })
}

const escapeHtml = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const formattedPlainText = (value: string, position: PdfSelectionSegment['position']): string => {
  if (position === 'normal') return value
  const characters = [...value]
  const mapping = position === 'superscript' ? SUPERSCRIPT : SUBSCRIPT
  const mapped = characters.map((character) => mapping.get(character))
  if (mapped.every((character) => character !== undefined)) return mapped.join('')
  return `${position === 'superscript' ? '^' : '_'}(${value})`
}

const pdfClipboardContent = (
  surface: HTMLElement,
  range: Range,
  fallbackText: string
): Readonly<{ plainText: string; html: string }> => {
  const segments = pdfSelectionSegments(surface, range)
  if (
    segments.length === 0 ||
    segments
      .map(({ text }) => text)
      .join('')
      .trim() !== fallbackText
  ) {
    return { plainText: fallbackText, html: `<span>${escapeHtml(fallbackText)}</span>` }
  }
  return {
    plainText: segments
      .map(({ text, position }) => formattedPlainText(text, position))
      .join('')
      .trim(),
    html: `<span style="white-space: pre-wrap">${segments
      .map(({ text, position }) => {
        const escaped = escapeHtml(text)
        if (position === 'superscript') return `<sup>${escaped}</sup>`
        if (position === 'subscript') return `<sub>${escaped}</sub>`
        return escaped
      })
      .join('')}</span>`
  }
}

// These values, rather than the surrounding preview projection's object identity, own
// annotation matching, reveal subscriptions and observer callbacks.
type AnnotationPreviewItem = Pick<
  PreviewFileItem,
  | 'id'
  | 'projectId'
  | 'path'
  | 'name'
  | 'source'
  | 'managedFileId'
  | 'selectedVersionId'
  | 'sessionId'
>

const projectFileVersionId = (
  item: AnnotationPreviewItem,
  annotationVersionId?: string
): string | undefined =>
  annotationVersionId ??
  item.selectedVersionId ??
  (item.source === 'upload'
    ? parseUploadVersionReference(item.path)?.versionId
    : parseArtifactVersionLocator(item.path)?.versionId)

const projectFileSource = (
  item: AnnotationPreviewItem,
  pageNumber?: number,
  annotationVersionId?: string,
  annotationVersionPending = false
): TextAnnotation['source'] | undefined => {
  if (!item.projectId || pageNumber !== undefined) return undefined
  const versionId = projectFileVersionId(item, annotationVersionId)
  // Managed annotations stay unavailable until inspection confirms the exact visible Version.
  if (item.managedFileId && (annotationVersionPending || !versionId)) return undefined
  return {
    kind: 'project-file',
    projectId: item.projectId,
    path: item.path,
    name: item.name,
    ...(item.managedFileId
      ? {
          fileSource: item.source === 'upload' ? ('upload' as const) : ('artifact' as const),
          sourceFileId: item.managedFileId
        }
      : {}),
    ...(versionId ? { versionId } : {}),
    ...(item.sessionId ? { sessionId: item.sessionId } : {})
  }
}

const belongsToPreview = (
  annotation: RangeAnnotation,
  item: AnnotationPreviewItem,
  pageNumber?: number,
  annotationVersionId?: string
): boolean => {
  const source = annotation.source
  if (source.kind !== 'project-file' || !item.projectId) return false
  const versionId = projectFileVersionId(item, annotationVersionId)
  const managedIdentity = resolveManagedProjectFileAnnotationIdentity(source)
  if (managedIdentity === null) return false
  const itemSource = item.source === 'upload' ? 'upload' : 'artifact'
  const matchesLogicalIdentity =
    managedIdentity !== undefined &&
    managedIdentity.fileId === item.managedFileId &&
    managedIdentity.fileSource === itemSource
  if (source.projectId !== item.projectId || (!matchesLogicalIdentity && source.path !== item.path))
    return false
  const sourceVersionId = managedIdentity?.versionId ?? source.versionId
  if (sourceVersionId && sourceVersionId !== versionId) return false
  return pageNumber === undefined
}

const textBookmarkBelongsToPreview = (
  target: Extract<BookmarkRevealTarget, { kind: 'text' }>,
  item: AnnotationPreviewItem,
  pageNumber?: number,
  annotationVersionId?: string
): boolean => {
  const source = target.source
  if (
    source.kind !== 'project-file' ||
    !item.projectId ||
    source.projectId !== item.projectId ||
    pageNumber !== undefined
  )
    return false
  const versionId = projectFileVersionId(item, annotationVersionId)
  const managedIdentity = resolveManagedProjectFileAnnotationIdentity(source)
  if (managedIdentity === null) return false
  if (item.managedFileId) {
    const itemSource = item.source === 'upload' ? 'upload' : 'artifact'
    return (
      managedIdentity !== undefined &&
      managedIdentity.fileId === item.managedFileId &&
      managedIdentity.fileSource === itemSource &&
      managedIdentity.versionId === versionId
    )
  }
  return (
    source.projectId === item.projectId &&
    source.path === item.path &&
    source.versionId === versionId
  )
}

const BOOKMARK_HIGHLIGHT_PREFIX = 'preview-personal-bookmark'
const bookmarkHighlightKey = (markKind: PdfMarkKind, color: PdfMarkColor): string =>
  `${BOOKMARK_HIGHLIGHT_PREFIX}-${markKind}-${color}`

const bookmarkColorValue = (color: PdfMarkColor): string =>
  ({
    yellow: 'var(--color-amber-300)',
    blue: 'var(--color-sky-300)',
    green: 'var(--color-emerald-300)',
    pink: 'var(--color-rose-300)',
    purple: 'var(--color-violet-300)'
  })[color]

const ensureBookmarkHighlightStyle = (markKind: PdfMarkKind, color: PdfMarkColor): void => {
  const styleId = `${bookmarkHighlightKey(markKind, color)}-style`
  if (document.getElementById(styleId)) return
  const style = document.createElement('style')
  style.id = styleId
  const selector = `[data-preview-text-annotation-surface]::highlight(${bookmarkHighlightKey(markKind, color)})`
  const value = bookmarkColorValue(color)
  style.textContent =
    markKind === 'highlight'
      ? `${selector} { background-color: color-mix(in oklab, ${value} 62%, transparent); }`
      : `${selector} { color: inherit; text-decoration-line: ${
          markKind === 'strikethrough' ? 'line-through' : 'underline'
        }; text-decoration-style: ${markKind === 'squiggly' ? 'wavy' : 'solid'}; text-decoration-color: ${value}; text-decoration-thickness: 0.11rem; }`
  document.head.appendChild(style)
}

const getBookmarkHighlight = (
  markKind: PdfMarkKind,
  color: PdfMarkColor
): Highlight | undefined => {
  if (typeof Highlight === 'undefined' || !globalThis.CSS?.highlights) return undefined
  ensureBookmarkHighlightStyle(markKind, color)
  const key = bookmarkHighlightKey(markKind, color)
  const existing = CSS.highlights.get(key)
  if (existing) return existing
  const highlight = new Highlight()
  CSS.highlights.set(key, highlight)
  return highlight
}

const clearBookmarkHighlights = (ranges: Iterable<Range>): void => {
  if (!globalThis.CSS?.highlights) return
  const ownedRanges = Array.from(ranges)
  const legacy = CSS.highlights.get(BOOKMARK_HIGHLIGHT_PREFIX)
  for (const range of ownedRanges) legacy?.delete(range)
  for (const markKind of ['highlight', 'underline', 'squiggly', 'strikethrough', 'area'] as const) {
    for (const color of ['yellow', 'blue', 'green', 'pink', 'purple'] as const) {
      const highlight = CSS.highlights.get(bookmarkHighlightKey(markKind, color))
      for (const range of ownedRanges) highlight?.delete(range)
    }
  }
}

const getDraftHighlight = (): Highlight | undefined => {
  if (typeof Highlight === 'undefined' || !globalThis.CSS?.highlights) return undefined
  if (!document.getElementById(DRAFT_HIGHLIGHT_STYLE_ID)) {
    const style = document.createElement('style')
    style.id = DRAFT_HIGHLIGHT_STYLE_ID
    style.textContent = `[data-preview-text-annotation-surface]::highlight(${DRAFT_HIGHLIGHT_NAME}) {
      background-color: color-mix(in oklab, var(--primary) 22%, transparent);
      text-decoration: underline 0.125rem var(--primary);
    }`
    document.head.appendChild(style)
  }
  const current = CSS.highlights.get(DRAFT_HIGHLIGHT_NAME)
  if (current) return current
  const created = new Highlight()
  CSS.highlights.set(DRAFT_HIGHLIGHT_NAME, created)
  return created
}

export const PreviewTextAnnotationSurface = ({
  item,
  activeAnnotations = NO_ANNOTATIONS,
  annotationVersionId,
  annotationBlockedByHistoricalVersion = false,
  annotationVersionPending = false,
  onAddAnnotation,
  onUpdateAnnotationNote,
  onRemoveAnnotation,
  onAnnotationError,
  sourcePageNumber,
  SelectionTranslation,
  pdfEvidenceSource,
  pdfBookmarkSource,
  pdfPageRotation,
  pdfExtractorVersion,
  quickTextMark,
  onAnnotationAdded,
  active = true,
  children
}: PreviewFileRendererProps & {
  sourcePageNumber?: number
  SelectionTranslation?: typeof PdfSelectionTranslation
  pdfEvidenceSource?: PdfAnnotation['source']
  pdfBookmarkSource?: PdfAnnotationSource
  pdfPageRotation?: number
  pdfExtractorVersion?: string
  quickTextMark?: PdfTextMarkStyle
  onAnnotationAdded?: () => void
  active?: boolean
  children: React.ReactNode
}): React.JSX.Element => {
  const { t } = useTranslation()
  const bookmarks = useBookmarks()
  const pdfAnnotations = usePdfAnnotations()
  const canTranslate = Boolean(SelectionTranslation && window.api?.pdfTranslation)
  const [translationText, setTranslationText] = useState<string>()
  const canSavePrivate = pdfBookmarkSource ? pdfAnnotations.available : bookmarks.available
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const contentObserverRef = useRef<MutationObserver | null>(null)
  const ownedRanges = useRef(new Map<string, Range>())
  const ownedBookmarkRanges = useRef(new Map<string, Range>())
  const [bookmarkMarkers, setBookmarkMarkers] = useState<
    readonly { id: string; left: number; top: number; note: string }[]
  >([])
  const pendingRangeRef = useRef<Range | null>(null)
  const copiedResetRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [selection, setSelection] = useState<SelectionDraft>()
  const selectionRef = useRef(selection)
  const [failedQuickMarks, setFailedQuickMarks] = useState<
    readonly {
      id: string
      target: PdfAnnotationTarget & { kind: 'pdf' }
      style: PdfTextMarkStyle
    }[]
  >([])
  const [open, setOpen] = useState(false)
  const openRef = useRef(open)
  const [editorDestination, setEditorDestination] = useState<'agent' | 'bookmark'>('agent')
  const [note, setNote] = useState('')
  const [revealUnavailable, setRevealUnavailable] = useState(false)
  const [copied, setCopied] = useState(false)
  const [annotationControls, setAnnotationControls] = useState<readonly AnnotationControl[]>([])
  const [hoveredAnnotationId, setHoveredAnnotationId] = useState<string>()
  const {
    id,
    projectId,
    path,
    name,
    source: fileSource,
    managedFileId,
    selectedVersionId,
    sessionId
  } = item
  const annotationItem = useMemo<AnnotationPreviewItem>(
    () => ({
      id,
      projectId,
      path,
      name,
      source: fileSource,
      managedFileId,
      selectedVersionId,
      sessionId
    }),
    [id, projectId, path, name, fileSource, managedFileId, selectedVersionId, sessionId]
  )
  const source = projectFileSource(
    annotationItem,
    sourcePageNumber,
    annotationVersionId,
    annotationVersionPending
  )
  const matchingAnnotations = useMemo(
    () =>
      activeAnnotations.filter(
        (annotation): annotation is RangeAnnotation =>
          annotation.kind === 'text' &&
          belongsToPreview(annotation, annotationItem, sourcePageNumber, annotationVersionId)
      ),
    [activeAnnotations, annotationVersionId, annotationItem, sourcePageNumber]
  )

  const matchingBookmarks = useMemo(
    () =>
      annotationVersionPending
        ? []
        : bookmarks.bookmarks.filter(
            (bookmark) =>
              bookmark.target.kind === 'text' &&
              textBookmarkBelongsToPreview(
                { id: bookmark.id, ...bookmark.target },
                annotationItem,
                sourcePageNumber,
                annotationVersionId
              )
          ),
    [
      annotationVersionPending,
      bookmarks.bookmarks,
      annotationItem,
      sourcePageNumber,
      annotationVersionId
    ]
  )

  const measureAnnotationControls = useCallback((): void => {
    if (matchingAnnotations.length === 0 && matchingBookmarks.length === 0) {
      setAnnotationControls((current) => (current.length === 0 ? current : []))
      setBookmarkMarkers((current) => (current.length === 0 ? current : []))
      return
    }
    const surface = surfaceRef.current
    if (!surface) return
    const surfaceRect = surface.getBoundingClientRect()
    setAnnotationControls(
      matchingAnnotations.flatMap((annotation) => {
        const range = ownedRanges.current.get(annotation.id)
        if (!range) return []
        const rects = Array.from(range.getClientRects?.() ?? [])
        const rect =
          rects.at(-1) ??
          (typeof range.getBoundingClientRect === 'function'
            ? range.getBoundingClientRect()
            : undefined)
        if (!rect || (rect.width === 0 && rect.height === 0)) return []
        return [
          {
            annotation,
            left: rect.right - surfaceRect.left,
            top: rect.top - surfaceRect.top
          }
        ]
      })
    )
    setBookmarkMarkers(
      matchingBookmarks.flatMap((bookmark) => {
        const range = ownedBookmarkRanges.current.get(bookmark.id)
        const rect = Array.from(range?.getClientRects?.() ?? []).at(-1)
        if (!rect || (rect.width === 0 && rect.height === 0)) return []
        return [
          {
            id: bookmark.id,
            note: bookmark.note,
            left: rect.right - surfaceRect.left + 1,
            top: rect.top - surfaceRect.top - 3
          }
        ]
      })
    )
  }, [matchingAnnotations, matchingBookmarks])

  const trackAnnotatedTextHover = (event: React.PointerEvent<HTMLDivElement>): void => {
    const hovered = matchingAnnotations.find((annotation) => {
      const range = ownedRanges.current.get(annotation.id)
      return Array.from(range?.getClientRects?.() ?? []).some(
        (rect) =>
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
      )
    })
    setHoveredAnnotationId((current) => (current === hovered?.id ? current : hovered?.id))
  }

  useLayoutEffect(() => {
    selectionRef.current = selection
  }, [selection])

  useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  const retargetDraftSelection = useCallback((): void => {
    const content = contentRef.current
    const draft = selectionRef.current
    if (!active || !content || !draft) return
    const nextRange = retargetTextAnnotationRange(
      content,
      draft.quote,
      draft.range,
      draft.occurrence,
      openRef.current
    )
    if (nextRange === draft.range) return
    if (nextRange) {
      setSelection({ ...draft, range: nextRange })
      return
    }
    setSelection(undefined)
    setOpen(false)
    setTranslationText(undefined)
    setNote('')
  }, [active])

  const reconcilePreviewHighlights = useCallback((): void => {
    const highlight = getDraftHighlight()
    if (!highlight) return
    for (const range of ownedRanges.current.values()) highlight.delete(range)
    const content = contentRef.current
    if (!active || !content) {
      ownedRanges.current.clear()
      clearBookmarkHighlights(ownedBookmarkRanges.current.values())
      ownedBookmarkRanges.current.clear()
      return
    }
    ownedRanges.current = reconcileTextAnnotationRanges(
      content,
      matchingAnnotations,
      ownedRanges.current
    )
    for (const range of ownedRanges.current.values()) highlight.add(range)
    clearBookmarkHighlights(ownedBookmarkRanges.current.values())
    ownedBookmarkRanges.current = reconcileTextAnnotationRanges(
      content,
      matchingBookmarks.flatMap((bookmark) =>
        bookmark.target.kind === 'text' ? [{ id: bookmark.id, ...bookmark.target }] : []
      ),
      ownedBookmarkRanges.current
    )
    for (const bookmark of matchingBookmarks) {
      if (bookmark.target.kind !== 'text') continue
      // The quote may be gone from regenerated content (e.g. a report the agent
      // rewrote after the bookmark was saved): reconcileTextAnnotationRanges then
      // omits the id and there is nothing to highlight. Skip it instead of throwing
      // Highlight.add(undefined), which crashed the whole surface on every mount.
      const range = ownedBookmarkRanges.current.get(bookmark.id)
      if (!range) continue
      getBookmarkHighlight('highlight', 'yellow')?.add(range)
    }
    measureAnnotationControls()
    retryPendingAnnotationReveal()
  }, [active, matchingAnnotations, matchingBookmarks, measureAnnotationControls])

  useLayoutEffect(() => {
    reconcilePreviewHighlights()
    retargetDraftSelection()
    // This commit's DOM changes are already reconciled. Keep observing later async highlighting,
    // but do not deliver the same changes again after the layout effect.
    contentObserverRef.current?.takeRecords()
  }, [children, reconcilePreviewHighlights, retargetDraftSelection])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content || typeof MutationObserver === 'undefined') return
    let scheduled = false
    let disconnected = false
    const observer = new MutationObserver(() => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (disconnected) return
        reconcilePreviewHighlights()
        retargetDraftSelection()
      })
    })
    contentObserverRef.current = observer
    observer.observe(content, { childList: true, characterData: true, subtree: true })
    return () => {
      disconnected = true
      observer.disconnect()
      contentObserverRef.current = null
    }
  }, [reconcilePreviewHighlights, retargetDraftSelection])

  useEffect(() => {
    window.addEventListener('resize', measureAnnotationControls)
    return () => window.removeEventListener('resize', measureAnnotationControls)
  }, [measureAnnotationControls])

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureAnnotationControls)
    observer.observe(surface)
    if (surface.firstElementChild) observer.observe(surface.firstElementChild)
    return () => observer.disconnect()
  }, [measureAnnotationControls])

  useLayoutEffect(
    () => () => {
      if (copiedResetRef.current) clearTimeout(copiedResetRef.current)
      clearBookmarkHighlights(ownedBookmarkRanges.current.values())
      ownedBookmarkRanges.current.clear()
      const highlight = getDraftHighlight()
      if (!highlight) return
      for (const range of ownedRanges.current.values()) highlight.delete(range)
      ownedRanges.current.clear()
      if (pendingRangeRef.current) {
        highlight.delete(pendingRangeRef.current)
        pendingRangeRef.current = null
      }
    },
    []
  )

  // Opening the note editor collapses the native selection; the quoted text
  // must stay visible through the draft highlight until the draft resolves,
  // so the editor itself never needs to repeat the quote.
  useLayoutEffect(() => {
    const highlight = getDraftHighlight()
    if (!highlight) return
    if (open && selection) {
      if (pendingRangeRef.current && pendingRangeRef.current !== selection.range) {
        highlight.delete(pendingRangeRef.current)
      }
      highlight.add(selection.range)
      pendingRangeRef.current = selection.range
    } else if (pendingRangeRef.current) {
      highlight.delete(pendingRangeRef.current)
      pendingRangeRef.current = null
    }
  }, [open, selection])

  const clearDraft = useCallback((): void => {
    // Only the surface whose editor is open owns a stale native selection
    // (a keyboard-opened editor never let the browser collapse it); clearing
    // it unconditionally would destroy a selection another surface is
    // building with this very pointerdown.
    if (open) window.getSelection()?.removeAllRanges()
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current)
    setSelection(undefined)
    setOpen(false)
    setTranslationText(undefined)
    setNote('')
    setCopied(false)
  }, [open])

  useEffect(() => {
    if (!annotationVersionPending) return
    let active = true
    queueMicrotask(() => {
      if (active) clearDraft()
    })
    return () => {
      active = false
    }
  }, [annotationVersionPending, clearDraft])

  const pdfTargetForRange = (range: Range): (PdfAnnotationTarget & { kind: 'pdf' }) | undefined => {
    if (
      !pdfBookmarkSource ||
      sourcePageNumber === undefined ||
      !pdfExtractorVersion ||
      pdfPageRotation === undefined ||
      !contentRef.current ||
      !surfaceRef.current
    )
      return
    const selector = pdfTextSelectorForRange(
      contentRef.current,
      range,
      sourcePageNumber,
      pdfExtractorVersion,
      surfaceRef.current
    )
    if (!selector) return
    return {
      kind: 'pdf',
      source: pdfBookmarkSource,
      selector: { ...selector, pageRotation: pdfPageRotation, coordinateVersion: 1 }
    }
  }

  const saveQuickMark = (request: (typeof failedQuickMarks)[number]): void => {
    setFailedQuickMarks((current) => current.filter(({ id }) => id !== request.id))
    void pdfAnnotations
      .create(
        request.id,
        { source: request.target.source, selector: request.target.selector },
        request.style.kind,
        request.style.color,
        [],
        ''
      )
      .catch((error: unknown) => {
        console.error('Failed to save text annotation', error)
        setFailedQuickMarks((current) => [
          ...current.filter(({ id }) => id !== request.id),
          request
        ])
      })
  }

  const captureSelection = (): void => {
    // While the note editor is open the draft is frozen; stray mouseup/keyup
    // events from the surface must neither replace nor drop it.
    if (open) return
    if (
      annotationVersionPending ||
      (!canTranslate &&
        ((!source && !pdfEvidenceSource && !pdfBookmarkSource) ||
          (!onAddAnnotation && !canSavePrivate)))
    ) {
      clearDraft()
      return
    }
    const selected = window.getSelection()
    const range = selected?.rangeCount ? selected.getRangeAt(0) : undefined
    const surface = surfaceRef.current
    if (!selected || !range || !surface || selected.isCollapsed) {
      clearDraft()
      return
    }
    const ancestor = range.commonAncestorContainer
    if (!surface.contains(ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentNode : ancestor)) {
      clearDraft()
      return
    }
    // PDF.js visually separates lines with layout/BRs. Selection.toString() inserts
    // line breaks that Range.toString() and the DOM text index do not contain.
    const model = sourceDocument(surface)
    const offsets = model?.offsets(range)
    if (model && !offsets) {
      clearDraft()
      return
    }
    const quote = (
      model && offsets
        ? model.text.slice(offsets.from, offsets.to)
        : pdfEvidenceSource || pdfBookmarkSource
          ? range.toString()
          : selected.toString()
    ).trim()
    if (!quote) {
      clearDraft()
      return
    }
    const cloned = range.cloneRange()
    const content = contentRef.current
    const occurrence = content ? quoteOccurrenceForRange(content, quote, cloned) : 0
    const exactRange = content
      ? (retargetTextAnnotationRange(content, quote, cloned, occurrence) ?? cloned)
      : cloned
    const draft = {
      bookmarkId: createBookmarkId(),
      quote,
      backward: isBackwardSelection(selected),
      range: exactRange,
      occurrence,
      anchor: content ? textAnnotationAnchorForRange(content, exactRange) : undefined
    }
    if (quickTextMark && pdfBookmarkSource && canSavePrivate) {
      const target = pdfTargetForRange(exactRange)
      if (target) {
        // Freeze geometry before clearing selection. Later completions must not touch a newer range.
        clearDraft()
        selected.removeAllRanges()
        saveQuickMark({ id: draft.bookmarkId, target, style: quickTextMark })
        return
      }
    }
    setSelection(draft)
  }

  useEffect(() => {
    // Clicking anywhere else collapses the selection without any event
    // reaching this surface; the draft must follow the real selection
    // instead of lingering over the text as a stale trigger.
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest(ANNOTATE_UI_SELECTOR)) return
      clearDraft()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [clearDraft])

  useLayoutEffect(() => {
    if (!active) return
    let prepared: TextAnnotation | undefined
    const stopPreparation = subscribeAnnotationRevealPreparation((annotation) => {
      prepared =
        annotation.kind === 'text' &&
        belongsToPreview(annotation, annotationItem, sourcePageNumber, annotationVersionId)
          ? annotation
          : undefined
      setRevealUnavailable(false)
    })
    const stopReveal = subscribeAnnotationReveal((id) => {
      if (annotationVersionPending) return false
      const annotation =
        matchingAnnotations.find((entry) => entry.id === id) ??
        (prepared?.id === id ? prepared : undefined)
      const content = contentRef.current
      if (!annotation || !content) return false
      if (revealSourceTarget(content, annotation)) {
        setRevealUnavailable(false)
        return true
      }
      const range = reconcileTextAnnotationRanges(content, [annotation], ownedRanges.current).get(
        id
      )
      setRevealUnavailable(!range)
      if (!range) return false
      revealTextAnnotationRange(range)
      return true
    })
    return () => {
      stopPreparation()
      stopReveal()
    }
  }, [
    active,
    matchingAnnotations,
    annotationItem,
    sourcePageNumber,
    annotationVersionId,
    annotationVersionPending
  ])

  useLayoutEffect(() => {
    if (!active) return
    let prepared: Extract<BookmarkRevealTarget, { kind: 'text' }> | undefined
    const stopPreparation = subscribeBookmarkRevealPreparation((target) => {
      prepared =
        target.kind === 'text' &&
        textBookmarkBelongsToPreview(target, annotationItem, sourcePageNumber, annotationVersionId)
          ? target
          : undefined
      setRevealUnavailable(false)
    })
    const stopReveal = subscribeBookmarkReveal((target) => {
      if (
        annotationVersionPending ||
        target.kind !== 'text' ||
        !textBookmarkBelongsToPreview(target, annotationItem, sourcePageNumber, annotationVersionId)
      ) {
        return
      }
      const bookmark = prepared?.id === target.id ? prepared : target
      const content = contentRef.current
      if (!content) return
      if (revealSourceTarget(content, bookmark)) {
        setRevealUnavailable(false)
        return true
      }
      const range = reconcileTextAnnotationRanges(content, [bookmark], new Map()).get(target.id)
      setRevealUnavailable(!range)
      if (!range) return 'locator-unsupported'
      revealTextAnnotationRange(range)
      return true
    })
    return () => {
      stopPreparation()
      stopReveal()
    }
  }, [active, annotationVersionId, annotationVersionPending, annotationItem, sourcePageNumber])

  const add = (noteValue = note): void => {
    if (
      annotationVersionPending ||
      annotationBlockedByHistoricalVersion ||
      !selection ||
      (!source && !pdfEvidenceSource) ||
      !onAddAnnotation
    ) {
      return
    }
    const pdfSelector =
      pdfEvidenceSource && sourcePageNumber !== undefined && pdfExtractorVersion
        ? pdfTextSelectorForRange(
            contentRef.current!,
            selection.range,
            sourcePageNumber,
            pdfExtractorVersion,
            surfaceRef.current!
          )
        : undefined
    const annotation: Annotation = pdfSelector
      ? {
          id: createAnnotationId(),
          kind: 'pdf',
          target: 'agent',
          ...(noteValue.trim() ? { note: noteValue.trim() } : {}),
          source: pdfEvidenceSource!,
          selector: pdfSelector
        }
      : {
          id: createAnnotationId(),
          kind: 'text',
          target: 'agent',
          quote: selection.quote,
          anchor:
            textAnnotationAnchorForRange(contentRef.current!, selection.range) ?? selection.anchor,
          ...(noteValue.trim() ? { note: noteValue.trim() } : {}),
          source: source!
        }
    const error = onAddAnnotation(annotation)
    if (error) {
      onAnnotationError?.(error)
      return
    }
    const highlight = getDraftHighlight()
    if (annotation.kind === 'text') {
      highlight?.add(selection.range)
      ownedRanges.current.set(annotation.id, selection.range)
    }
    // The range now belongs to the confirmed annotation; clearing the draft
    // below must not withdraw the highlight it just adopted.
    pendingRangeRef.current = null
    clearDraft()
    window.getSelection()?.removeAllRanges()
    onAnnotationAdded?.()
  }

  const saveBookmark = async (input: {
    note: string
    markKind: PdfMarkKind
    color: PdfMarkColor
    tagIds: readonly string[]
  }): Promise<void> => {
    if (!selection || !canSavePrivate) return
    let target: TextBookmarkTarget | (PdfAnnotationTarget & { kind: 'pdf' }) | undefined
    if (pdfBookmarkSource) {
      target = pdfTargetForRange(selection.range)
    } else if (source) {
      target = {
        kind: 'text',
        quote: selection.quote,
        anchor:
          textAnnotationAnchorForRange(contentRef.current!, selection.range) ?? selection.anchor,
        source
      }
    }
    if (!target) throw new Error('The selected source cannot be bookmarked.')
    if (target.kind === 'pdf') {
      const selector = target.selector
      if (selector.kind !== 'text') throw new Error('Expected a text annotation selector.')
      await pdfAnnotations.create(
        selection.bookmarkId,
        { source: target.source, selector },
        input.markKind,
        input.color,
        input.tagIds,
        input.note
      )
    } else {
      await bookmarks.create(selection.bookmarkId, target, input.note)
    }
    clearDraft()
    window.getSelection()?.removeAllRanges()
    onAnnotationAdded?.()
  }

  const copySelection = useCallback(async (): Promise<void> => {
    const clipboard = navigator.clipboard
    if (!selection || !clipboard) return
    const contentSurface = contentRef.current
    const content =
      (pdfEvidenceSource || pdfBookmarkSource) && contentSurface
        ? pdfClipboardContent(contentSurface, selection.range, selection.quote)
        : { plainText: selection.quote, html: undefined }
    try {
      if (clipboard.write && typeof ClipboardItem !== 'undefined') {
        try {
          await clipboard.write([
            new ClipboardItem({
              'text/plain': new Blob([content.plainText], { type: 'text/plain' }),
              ...(content.html
                ? { 'text/html': new Blob([content.html], { type: 'text/html' }) }
                : {})
            })
          ])
        } catch {
          if (!clipboard.writeText) throw new Error('Clipboard write failed')
          await clipboard.writeText(content.plainText)
        }
      } else {
        if (!clipboard.writeText) return
        await clipboard.writeText(content.plainText)
      }
      setCopied(true)
      if (copiedResetRef.current) clearTimeout(copiedResetRef.current)
      copiedResetRef.current = setTimeout(() => setCopied(false), 1_500)
    } catch {
      setCopied(false)
    }
  }, [pdfBookmarkSource, pdfEvidenceSource, selection])

  const canCopy = Boolean(navigator.clipboard)

  const triggerActions: readonly AnnotationTriggerAction[] | undefined =
    pdfEvidenceSource || pdfBookmarkSource || canTranslate
      ? [
          ...(pdfEvidenceSource
            ? [
                {
                  id: 'citate',
                  label: t('Citate'),
                  icon: Quote,
                  showLabel: true,
                  primary: true,
                  onActivate: () => add('')
                },
                {
                  id: 'explain',
                  label: t('Explain'),
                  icon: MessageCircleQuestionMark,
                  onActivate: () => add(t('Explain this passage.'))
                },
                {
                  id: 'summarize',
                  label: t('Summarize'),
                  icon: ListCollapse,
                  onActivate: () => add(t('Summarize this passage.'))
                }
              ]
            : []),
          ...(pdfBookmarkSource
            ? [
                {
                  id: 'bookmark',
                  availableWhenAnnotationBlocked: true,
                  label: t('Annotate'),
                  icon: Highlighter,
                  showLabel: true,
                  separatorBefore: Boolean(pdfEvidenceSource),
                  primary: !pdfEvidenceSource,
                  onActivate: () => {
                    setEditorDestination('bookmark')
                    setOpen(true)
                  }
                }
              ]
            : []),
          ...(canTranslate
            ? [
                {
                  id: 'translate',
                  label: t('Translate selection'),
                  icon: Languages,
                  separatorBefore: Boolean(pdfEvidenceSource || pdfBookmarkSource),
                  availableWhenAnnotationBlocked: true,
                  onActivate: () => {
                    if (!selection) return
                    const native = window.getSelection()
                    const text =
                      native?.rangeCount &&
                      !native.isCollapsed &&
                      native.getRangeAt(0).toString().trim() === selection.quote
                        ? native.toString().trim()
                        : selection.quote
                    setTranslationText(text || selection.quote)
                    setOpen(true)
                  }
                }
              ]
            : []),
          {
            id: 'copy',
            separatorBefore: !canTranslate,
            label: copied ? t('Copied') : t('Copy'),
            icon: copied ? Check : Copy,
            disabled: !canCopy,
            availableWhenAnnotationBlocked: true,
            onActivate: () => void copySelection()
          }
        ]
      : undefined

  return (
    <div
      ref={surfaceRef}
      data-preview-text-annotation-surface="true"
      data-preview-escape-boundary={selection && !open ? true : undefined}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.nativeEvent.isComposing &&
          selection &&
          !open &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.preventDefault()
          event.stopPropagation()
          window.getSelection()?.removeAllRanges()
          clearDraft()
        }
      }}
      data-annotation-active={matchingAnnotations.length > 0 ? 'true' : undefined}
      className="relative size-full rounded-md"
      onMouseUp={(event) => {
        if (!quickTextMark || event.button === 0) captureSelection()
      }}
      onKeyUp={(event) => {
        // Let Shift+Arrow extend the whole range before committing on Shift release.
        if (quickTextMark && (event.shiftKey || event.nativeEvent.isComposing)) return
        captureSelection()
      }}
      onScrollCapture={measureAnnotationControls}
      onPointerMove={trackAnnotatedTextHover}
      onPointerLeave={() => setHoveredAnnotationId(undefined)}
    >
      <div ref={contentRef} className="contents">
        {children}
      </div>
      {failedQuickMarks.length > 0 ? (
        <div
          className="absolute top-3 left-3 z-50 max-h-48 w-80 max-w-[calc(100%-1.5rem)] space-y-2 overflow-auto rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-sm"
          data-annotation-trigger="true"
        >
          {failedQuickMarks.map((request) => (
            <Alert
              level="warning"
              variant="inline"
              key={request.id}
              role="alert"
              title={t('Annotation could not be saved. Try again.')}
              description={
                <p className="line-clamp-2 break-words">
                  {request.target.selector.kind === 'text' ? request.target.selector.exact : ''}
                </p>
              }
              actions={{
                primary: { label: t('Retry'), onClick: () => saveQuickMark(request) },
                secondary: {
                  label: t('Dismiss'),
                  onClick: () =>
                    setFailedQuickMarks((current) => current.filter(({ id }) => id !== request.id))
                }
              }}
            />
          ))}
        </div>
      ) : null}
      {revealUnavailable ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('The exact annotation location could not be found.')}
        </p>
      ) : null}
      <AnnotationMarkers
        controls={annotationControls}
        hoveredAnnotationId={hoveredAnnotationId}
        variant="preview"
        onUpdateNote={onUpdateAnnotationNote}
        onRemove={onRemoveAnnotation}
        onError={onAnnotationError}
      />
      {bookmarkMarkers.map((marker) => (
        <BookmarkMarker key={marker.id} {...marker} />
      ))}
      {matchingAnnotations.length > 0 ? (
        <span className="sr-only">{t('Annotated for Agent')}</span>
      ) : null}
      {selection ? (
        <AnnotationDraftEditor
          range={selection.range}
          backward={selection.backward}
          open={open}
          note={note}
          alternateContent={
            open && translationText && SelectionTranslation ? (
              <SelectionTranslation
                text={translationText}
                selectionId={selection.bookmarkId}
                onClose={clearDraft}
              />
            ) : undefined
          }
          noteInputId={`preview-note-${annotationItem.id}`}
          variant="preview"
          onOpenChange={(next) => {
            if (!next && translationText) {
              clearDraft()
              return
            }
            setOpen(next)
            if (!next) {
              setNote('')
              // Escape keeps the draft (the trigger returns) but must still
              // withdraw a keyboard-triggered native selection.
              window.getSelection()?.removeAllRanges()
            }
          }}
          onCancel={() => setOpen(false)}
          onDismissSelection={clearDraft}
          onNoteChange={setNote}
          onAdd={() => add()}
          annotationBlockedByHistoricalVersion={annotationBlockedByHistoricalVersion}
          triggerActions={triggerActions}
          initialDestination={pdfBookmarkSource ? 'bookmark' : editorDestination}
          bookmarkOnly={Boolean(pdfBookmarkSource)}
          bookmark={{ available: canSavePrivate, onSave: saveBookmark }}
        />
      ) : null}
    </div>
  )
}
