// @vitest-environment jsdom
import { sourceDocument } from '@/components/source-editor/source-document'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { noteView } from '@/components/source-editor/test-helpers'
import { createInitialTagState, useTagStore } from '@/stores/tag-store'
import { act } from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  Annotation,
  AnnotationValidationError,
  PdfAnnotation,
  TextAnnotation
} from '../../../../../shared/annotations'
import { createArtifactVersionLocator } from '../../../../../shared/artifact-provenance'
import type { PreviewFileItem } from '@/stores/preview-workbench-store'
import type { Bookmark, CreateBookmarkRequest } from '../../../../../shared/bookmarks'

import {
  requestAnnotationReveal,
  requestBookmarkReveal,
  subscribeAnnotationReveal
} from '../annotations/annotation-reveal'
import { HighlightedCodeLines } from '../HighlightedCodeLines'
import { SourcePreviewContent } from './renderers/SourcePreview'
import {
  initialSelectionTargetLanguage,
  rememberSelectionTargetLanguage
} from './renderers/pdf-translation-model-options'
import { PdfSelectionTranslation } from './renderers/PdfSelectionTranslation'
import { PreviewTextAnnotationSurface } from './PreviewTextAnnotationSurface'
import { PdfAnnotationsProvider } from '../pdf-annotations/PdfAnnotationsProvider'
import { BookmarksProvider } from '../bookmarks/BookmarksProvider'
import { retargetTextAnnotationRange } from '../annotations/text-annotation-range'

beforeAll(async () => {
  await preloadSourceEditor()
})

const item = (overrides: Partial<PreviewFileItem> = {}): PreviewFileItem => ({
  id: 'preview-1',
  type: 'file',
  title: 'notes.md',
  name: 'notes.md',
  path: '/project/notes.md',
  format: 'markdown',
  source: 'artifact',
  projectId: 'project-1',
  sessionId: 'session-1',
  selectedVersionId: 'version-7',
  ...overrides
})

const annotation = (overrides: Partial<TextAnnotation> = {}): TextAnnotation => ({
  id: 'annotation-1',
  kind: 'text',
  target: 'agent',
  quote: 'confidence intervals overlap',
  source: {
    kind: 'project-file',
    projectId: 'project-1',
    path: '/project/notes.md',
    name: 'notes.md',
    versionId: 'version-7',
    sessionId: 'session-1'
  },
  ...overrides
})

const pdfSource = (): PdfAnnotation['source'] => ({
  kind: 'artifact-version',
  projectId: 'project-1',
  sessionId: 'session-1',
  versionId: 'version-7',
  name: 'paper.pdf',
  path: 'artifact-version:project-1/session-1/artifact-1/version-7',
  checksum: 'a'.repeat(64)
})

describe('PreviewTextAnnotationSurface', () => {
  let container: HTMLDivElement
  let root: Root
  let registeredRanges: Set<Range>

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    registeredRanges = new Set()
    class TestHighlight extends Set<Range> {}
    Object.defineProperty(globalThis, 'Highlight', {
      configurable: true,
      value: TestHighlight
    })
    // One stable Highlight instance per name, like the real registry: get
    // returns the same object that was set, so reveal and surface cleanups
    // operate on the same collection instead of stacked replacements.
    const singleton = {
      add: (range: Range) => {
        if (!(range instanceof Range)) {
          throw new TypeError(
            "Failed to execute 'add' on 'Highlight': parameter 1 is not of type 'Range'."
          )
        }
        return registeredRanges.add(range)
      },
      delete: (range: Range) => registeredRanges.delete(range)
    }
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      value: {
        highlights: {
          get: vi.fn(() => singleton),
          set: vi.fn(() => undefined),
          delete: vi.fn(() => registeredRanges.clear())
        }
      }
    })
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [
        {
          left: 10,
          right: 120,
          top: 20,
          bottom: 40,
          width: 110,
          height: 20,
          x: 10,
          y: 20,
          toJSON: () => ({})
        }
      ]
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    subscribeAnnotationReveal(() => true)()
    container.remove()
    window.getSelection()?.removeAllRanges()
    Reflect.deleteProperty(navigator, 'clipboard')
    vi.unstubAllGlobals()
  })

  it('retains observers for equivalent preview items during parent updates', async () => {
    let mutationCount = 0
    let resizeCount = 0
    const Original = globalThis.MutationObserver
    vi.stubGlobal(
      'MutationObserver',
      class extends Original {
        constructor(callback: MutationCallback) {
          super(callback)
          mutationCount++
        }
      }
    )
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor() {
          resizeCount++
        }
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
      }
    )
    for (let i = 0; i < 21; i++) {
      await act(async () =>
        root.render(
          <PreviewTextAnnotationSurface item={item()}>
            <p>{`Preview text ${i}`}</p>
          </PreviewTextAnnotationSurface>
        )
      )
    }
    expect(container.textContent).toContain('Preview text 20')
    expect({ mutationCount, resizeCount }).toEqual({ mutationCount: 1, resizeCount: 1 })
  })

  it('does not measure an unmarked preview on window resize', async () => {
    await act(async () =>
      root.render(
        <PreviewTextAnnotationSurface item={item()}>
          <p>No markers</p>
        </PreviewTextAnnotationSurface>
      )
    )
    const measure = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    try {
      await act(async () => window.dispatchEvent(new Event('resize')))
      expect(measure).not.toHaveBeenCalled()
    } finally {
      measure.mockRestore()
    }
  })

  it('does not reconcile preview ranges twice for one React content commit', async () => {
    const active = [annotation({ quote: 'confidence intervals overlap' })]
    await renderSurface({ activeAnnotations: active })

    const surface = container.querySelector('[data-preview-text-annotation-surface]')!
    const measure = vi.spyOn(surface, 'getBoundingClientRect')
    try {
      await renderSurface({
        activeAnnotations: active,
        content: 'Updated result: confidence intervals overlap.'
      })
      expect([...registeredRanges].map((range) => range.toString())).toContain(active[0].quote)
      expect(measure).toHaveBeenCalledTimes(1)
    } finally {
      measure.mockRestore()
    }
  })

  it('reanchors saved highlights after a same-turn asynchronous DOM replacement', async () => {
    const active = [annotation()]
    await renderSurface({ activeAnnotations: active })
    await act(async () => {
      // Child highlighters can replace text nodes after the parent's layout effect.
      const paragraph = container.querySelector('p')!
      paragraph.innerHTML = 'Experiment result: <strong>confidence intervals overlap</strong>.'
    })
    expect([...registeredRanges].map((range) => range.toString())).toContain(active[0].quote)
    expect(
      [...registeredRanges].some(
        (range) => range.startContainer.parentElement?.tagName === 'STRONG'
      )
    ).toBe(true)
  })

  const renderSurface = async ({
    activeAnnotations = [],
    onAddAnnotation = vi.fn(() => undefined),
    onUpdateAnnotationNote,
    onAnnotationError = vi.fn(),
    onAnnotationAdded,
    previewItem = item(),
    annotationVersionId,
    annotationVersionPending = false,
    sourcePageNumber,
    pdfEvidenceSource,
    annotationBlockedByHistoricalVersion = false,
    bookmarkApi,
    pdfAnnotationApi,
    quickTextMark,
    children,
    content = 'Experiment result: confidence intervals overlap.'
  }: {
    activeAnnotations?: readonly Annotation[]
    onAddAnnotation?: (annotation: Annotation) => undefined
    onUpdateAnnotationNote?: (id: string, note: string) => undefined
    onAnnotationError?: (error: AnnotationValidationError) => void
    onAnnotationAdded?: () => void
    previewItem?: PreviewFileItem
    annotationVersionId?: string
    annotationVersionPending?: boolean
    sourcePageNumber?: number
    pdfEvidenceSource?: PdfAnnotation['source']
    annotationBlockedByHistoricalVersion?: boolean
    bookmarkApi?: Pick<Window['api'], 'bookmarks'>['bookmarks']
    pdfAnnotationApi?: Window['api']['pdfAnnotations']
    quickTextMark?: {
      kind: 'highlight' | 'underline' | 'squiggly' | 'strikethrough'
      color: 'yellow' | 'blue' | 'green' | 'pink' | 'purple'
    }
    content?: string
    children?: React.ReactNode
  } = {}): Promise<void> => {
    if (bookmarkApi) window.api = { bookmarks: bookmarkApi } as unknown as Window['api']
    if (pdfAnnotationApi) window.api = { ...window.api, pdfAnnotations: pdfAnnotationApi }
    const surface = (
      <PreviewTextAnnotationSurface
        item={previewItem}
        SelectionTranslation={
          previewItem.source === 'literature' ? PdfSelectionTranslation : undefined
        }
        annotationVersionId={annotationVersionId}
        annotationVersionPending={annotationVersionPending}
        activeAnnotations={activeAnnotations}
        onAddAnnotation={onAddAnnotation}
        onUpdateAnnotationNote={onUpdateAnnotationNote}
        onAnnotationError={onAnnotationError}
        onAnnotationAdded={onAnnotationAdded}
        sourcePageNumber={sourcePageNumber}
        quickTextMark={quickTextMark}
        pdfEvidenceSource={pdfEvidenceSource}
        pdfBookmarkSource={
          pdfAnnotationApi ? { ...pdfSource(), sourceFileId: 'artifact-1' } : undefined
        }
        pdfPageRotation={pdfAnnotationApi ? 0 : undefined}
        pdfExtractorVersion={pdfEvidenceSource || pdfAnnotationApi ? 'pdfjs-5.4.624' : undefined}
        annotationBlockedByHistoricalVersion={annotationBlockedByHistoricalVersion}
      >
        {children ?? <p>{content}</p>}
      </PreviewTextAnnotationSurface>
    )
    await act(async () => {
      root.render(
        pdfAnnotationApi ? (
          <PdfAnnotationsProvider projectId="project-1" sessionId="session-1">
            {surface}
          </PdfAnnotationsProvider>
        ) : bookmarkApi ? (
          <BookmarksProvider projectId="project-1" sessionId="session-1">
            {surface}
          </BookmarksProvider>
        ) : (
          surface
        )
      )
    })
  }

  const selectRange = async (start: number, end: number, finish = true): Promise<void> => {
    const text = container.querySelector('p')?.firstChild
    if (!text) throw new Error('Preview text was not rendered')
    const surface = container.querySelector<HTMLElement>(
      '[data-preview-text-annotation-surface="true"]'
    )
    Object.defineProperty(surface, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 })
    })
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, end)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 10,
        right: 120,
        top: 20,
        bottom: 40,
        width: 110,
        height: 20,
        x: 10,
        y: 20,
        toJSON: () => ({})
      })
    })
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    if (!finish) return
    await act(async () => {
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
  }

  const selectQuote = (): Promise<void> => selectRange(19, 47)

  const confirmAnnotation = async (): Promise<void> => {
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())
    const actions = Array.from(document.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Annotate'
    )
    await act(async () => actions.at(-1)?.click())
  }

  it('restores the selected second occurrence after creation and a serialized remount', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({ onAddAnnotation, content: 'repeat then repeat' })
    await selectRange(12, 18)
    await confirmAnnotation()
    expect(onAddAnnotation).toHaveBeenCalledTimes(1)
    const saved: Annotation = JSON.parse(JSON.stringify(onAddAnnotation.mock.calls[0][0]))
    expect(saved.kind === 'text' && saved.quote).toBe('repeat')
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toContain(12)
    await act(async () => root.unmount())
    expect(registeredRanges.size).toBe(0)
    root = createRoot(container)
    await renderSurface({ activeAnnotations: [saved], content: 'repeat then repeat' })
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toEqual([12])
  })

  it('reveals a sent file quote after the requested preview mounts', async () => {
    const saved = annotation()
    await act(async () => requestAnnotationReveal(saved))
    Element.prototype.scrollIntoView = vi.fn()
    await renderSurface()
    expect(Array.from(registeredRanges).map((range) => range.toString())).toContain(saved.quote)
    expect(container.querySelector('[data-text-annotation-edit]')).toBeNull()
  })

  it.each([true, false])('reveals a file quote with draft present=%s', async (inDraft) => {
    const saved = annotation()
    await renderSurface({ activeAnnotations: inDraft ? [saved] : [] })
    await act(async () => requestAnnotationReveal(saved))
    expect(Array.from(registeredRanges).some((range) => range.toString() === saved.quote)).toBe(
      true
    )
  })

  it('creates a versioned project-file annotation only after confirmation', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({ onAddAnnotation })
    await selectQuote()

    expect(onAddAnnotation).not.toHaveBeenCalled()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())
    const actions = Array.from(document.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Annotate'
    )
    await act(async () => actions.at(-1)?.click())

    expect(onAddAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'text',
        quote: 'confidence intervals overlap',
        source: {
          kind: 'project-file',
          projectId: 'project-1',
          path: '/project/notes.md',
          name: 'notes.md',
          versionId: 'version-7',
          sessionId: 'session-1'
        }
      })
    )
    expect(registeredRanges.size).toBe(1)
  })

  it('saves selected preview text with its exact source version', async () => {
    const create = vi.fn(async (request) => ({
      ...request,
      version: 1 as const,
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z'
    }))
    await renderSurface({
      bookmarkApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['bookmarks']
    })
    await selectQuote()
    fireEvent.click(screen.getByRole('button', { name: 'Annotate' }))
    fireEvent.click(screen.getByRole('tab', { name: 'For me' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Bookmark' })))

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        sessionId: 'session-1',
        target: expect.objectContaining({
          kind: 'text',
          quote: annotation().quote,
          source: expect.objectContaining({ projectId: 'project-1', versionId: 'version-7' })
        })
      })
    )
    expect([...registeredRanges].map((range) => range.toString())).toContain(annotation().quote)
  })

  it('keeps managed preview markers scoped to the verified project and version', async () => {
    const saved: Bookmark = {
      id: 'bookmark-managed',
      projectId: 'project-1',
      sessionId: 'session-1',
      version: 1,
      note: '',
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z',
      target: {
        kind: 'text',
        quote: annotation().quote,
        source: {
          ...annotation().source,
          kind: 'project-file',
          projectId: 'project-1',
          path: '/project/notes.md',
          fileSource: 'artifact',
          sourceFileId: 'artifact-1',
          versionId: 'version-7'
        }
      }
    }
    const bookmarkApi = {
      list: vi.fn().mockResolvedValue({ items: [saved], total: 1 })
    } as unknown as Window['api']['bookmarks']
    const previewItem = item({ managedFileId: 'artifact-1' })
    await renderSurface({ bookmarkApi, previewItem })
    expect(screen.queryByRole('button', { name: 'Edit bookmark note' })).not.toBeNull()
    for (const overrides of [
      { previewItem, annotationVersionPending: true },
      { previewItem: { ...previewItem, selectedVersionId: 'other-version' } },
      { previewItem: { ...previewItem, projectId: 'other-project' } }
    ]) {
      await renderSurface({ bookmarkApi, ...overrides })
      expect(screen.queryByRole('button', { name: 'Edit bookmark note' })).toBeNull()
      expect(registeredRanges.size).toBe(0)
    }
    await renderSurface({ bookmarkApi, previewItem })
    expect(screen.queryByRole('button', { name: 'Edit bookmark note' })).not.toBeNull()
    await act(async () => root.render(null))
    expect(registeredRanges.size).toBe(0)
  })

  it.each([
    { quote: 'quote removed when the report was regenerated', content: annotation().quote },
    { quote: 'repeated quote', content: `${annotation().quote}. repeated quote; repeated quote` }
  ])(
    'skips an unresolvable bookmark ($quote) while retaining valid highlights',
    async ({ quote, content }) => {
      // The source identity matches, but its quote is absent or ambiguous. The browser
      // rejects an unresolved Range; a stale bookmark must not take down valid ones.
      const stale = {
        id: 'bookmark-stale-quote',
        projectId: 'project-1',
        sessionId: 'session-1',
        version: 1,
        note: 'v1 note',
        createdAt: '2026-09-14T00:00:00.000Z',
        updatedAt: '2026-09-14T00:00:00.000Z',
        target: {
          kind: 'text',
          quote,
          source: {
            kind: 'project-file',
            projectId: 'project-1',
            path: '/project/notes.md',
            name: 'notes.md',
            fileSource: 'artifact',
            sourceFileId: 'artifact-1',
            versionId: 'version-7',
            sessionId: 'session-1'
          }
        }
      } satisfies Bookmark
      const valid: Bookmark = {
        ...stale,
        id: 'bookmark-valid-quote',
        target: { ...stale.target, quote: annotation().quote }
      }
      const bookmarkApi = {
        list: vi.fn().mockResolvedValue({ items: [stale, valid], total: 2 })
      } as unknown as Window['api']['bookmarks']
      const previewItem = item({ managedFileId: 'artifact-1' })
      await expect(renderSurface({ bookmarkApi, previewItem, content })).resolves.toBeUndefined()
      expect([...registeredRanges].map((range) => range.toString())).toEqual([annotation().quote])
      expect(screen.getAllByRole('button', { name: 'Edit bookmark note' })).toHaveLength(1)

      await renderSurface({ bookmarkApi, previewItem, content: `${annotation().quote}. ${quote}` })
      expect([...registeredRanges].map((range) => range.toString()).sort()).toEqual(
        [annotation().quote, quote].sort()
      )
      expect(screen.getAllByRole('button', { name: 'Edit bookmark note' })).toHaveLength(2)
      await act(async () => root.render(null))
      expect(registeredRanges.size).toBe(0)
    }
  )

  it('opens a paginated source with a bookmark outside the first slice and restores it on navigation', async () => {
    const quote = 'bookmarked result on the second page'
    const saved: Bookmark = {
      id: 'bookmark-second-page',
      projectId: 'project-1',
      sessionId: 'session-1',
      version: 1,
      note: 'saved on page two',
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z',
      target: {
        kind: 'text',
        quote,
        source: {
          kind: 'project-file',
          projectId: 'project-1',
          path: '/project/notes.md',
          fileSource: 'artifact',
          sourceFileId: 'artifact-1',
          versionId: 'version-7'
        }
      }
    }
    const bookmarkApi = {
      list: vi.fn().mockResolvedValue({ items: [saved], total: 1 })
    } as unknown as Window['api']['bookmarks']
    const content = [
      ...Array.from({ length: 2000 }, (_, index) => `line ${index + 1}`),
      quote
    ].join('\n')
    const previewItem = item({ managedFileId: 'artifact-1' })
    const render = (): Promise<void> =>
      renderSurface({
        bookmarkApi,
        previewItem,
        children: <SourcePreviewContent item={previewItem} content={content} />
      })
    await expect(render()).resolves.toBeUndefined()
    expect(registeredRanges.size).toBe(0)
    await act(async () =>
      fireEvent.click(container.querySelector('[aria-label="Next preview page"]')!)
    )
    expect([...registeredRanges].map((range) => range.toString())).toEqual([quote])
  })

  it('clears bookmark ranges from their named highlight when text disappears and on unmount', async () => {
    // The browser registry has a distinct collection per name; the legacy draft
    // collection cannot stand in for the personal-bookmark collection.
    const highlights = new Map<string, Highlight>()
    vi.stubGlobal('CSS', { highlights })
    const ranges = (): AbstractRange[] =>
      [...highlights.values()].flatMap((highlight) => [...highlight])
    const saved: Bookmark = {
      id: 'bookmark-cleanup',
      projectId: 'project-1',
      sessionId: 'session-1',
      version: 1,
      note: '',
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z',
      target: { kind: 'text', quote: annotation().quote, source: annotation().source }
    }
    const bookmarkApi = {
      list: vi.fn().mockResolvedValue({ items: [saved], total: 1 })
    } as unknown as Window['api']['bookmarks']
    await renderSurface({ bookmarkApi })
    expect(ranges().map((range) => range.toString())).toEqual([annotation().quote])
    await renderSurface({ bookmarkApi, content: 'A different visible page.' })
    expect(ranges()).toHaveLength(0)
    await renderSurface({ bookmarkApi })
    expect(ranges().map((range) => range.toString())).toEqual([annotation().quote])
    await act(async () => root.render(null))
    expect(ranges()).toHaveLength(0)
  })

  it('saves a managed file bookmark from another session without changing its source', async () => {
    const create = vi.fn(async (request: CreateBookmarkRequest): Promise<Bookmark> => ({
      ...request,
      version: 1,
      createdAt: '2026-10-05T00:00:00.000Z',
      updatedAt: '2026-10-05T00:00:00.000Z'
    }))
    const previewItem = item({ managedFileId: 'artifact-1', sessionId: 'other-session' })
    await renderSurface({
      bookmarkApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['bookmarks'],
      previewItem
    })
    await selectQuote()
    fireEvent.click(screen.getByRole('button', { name: 'Annotate' }))
    fireEvent.click(screen.getByRole('tab', { name: 'For me' }))
    const button = screen.getByRole('button', { name: 'Bookmark' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    await act(async () => fireEvent.click(button))
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: 'session-1',
        target: expect.objectContaining({
          source: expect.objectContaining({
            sessionId: 'other-session',
            sourceFileId: 'artifact-1',
            versionId: 'version-7'
          })
        })
      })
    )
  })

  it('adds an agent annotation from another session without changing its source', async () => {
    const onAddAnnotation = vi.fn(() => undefined)
    const onAnnotationError = vi.fn()
    await renderSurface({
      onAddAnnotation,
      onAnnotationError,
      bookmarkApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 })
      } as unknown as Window['api']['bookmarks'],
      previewItem: item({ managedFileId: 'artifact-1', sessionId: 'other-session' })
    })
    await selectQuote()
    await confirmAnnotation()
    expect(onAnnotationError).not.toHaveBeenCalled()
    expect(onAddAnnotation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: expect.objectContaining({
          sessionId: 'other-session',
          sourceFileId: 'artifact-1',
          versionId: 'version-7'
        })
      })
    )
  })

  it('reveals an exact project-file bookmark and reports a missing quote', async () => {
    await renderSurface({
      bookmarkApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 })
      } as unknown as Pick<Window['api'], 'bookmarks'>['bookmarks']
    })
    const bookmark = {
      id: 'bookmark-preview-text',
      projectId: 'project-1',
      sessionId: 'session-1',
      version: 1 as const,
      note: '',
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z',
      target: {
        kind: 'text' as const,
        source: {
          kind: 'project-file' as const,
          projectId: 'project-1',
          path: '/project/notes.md',
          name: 'notes.md',
          versionId: 'version-7',
          sessionId: 'session-1'
        },
        quote: 'confidence intervals overlap'
      }
    } satisfies Bookmark

    let outcome: Awaited<ReturnType<typeof requestBookmarkReveal>> | undefined
    await act(async () => {
      outcome = await requestBookmarkReveal(bookmark)
    })
    expect(outcome).toBe('revealed')

    await act(async () => {
      outcome = await requestBookmarkReveal({
        ...bookmark,
        id: 'bookmark-missing-quote',
        target: {
          ...bookmark.target,
          quote: 'missing bookmark quote'
        }
      })
    })
    expect(outcome).toBe('locator-unsupported')
  })

  it('captures the exact artifact Version from the managed locator', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    const path = createArtifactVersionLocator({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-9',
      versionId: 'version-3'
    })
    await renderSurface({
      onAddAnnotation,
      previewItem: item({
        id: 'artifact-9',
        path,
        artifactId: 'artifact-9',
        managedFileId: 'artifact-9',
        selectedVersionId: undefined
      })
    })
    await selectQuote()
    await confirmAnnotation()

    expect(onAddAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ path, versionId: 'version-3' })
      })
    )
  })

  it('shows a managed annotation marker only while its exact Version remains known', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    const previewItem = item({
      id: 'artifact-9',
      path: '/stale/managed-file-projection.md',
      artifactId: 'artifact-9',
      managedFileId: 'artifact-9',
      selectedVersionId: undefined
    })
    await renderSurface({
      onAddAnnotation,
      annotationVersionId: 'version-3',
      previewItem
    })
    await selectQuote()
    await confirmAnnotation()

    expect(onAddAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          path: '/stale/managed-file-projection.md',
          fileSource: 'artifact',
          sourceFileId: 'artifact-9',
          versionId: 'version-3'
        })
      })
    )

    const created = onAddAnnotation.mock.calls[0]![0]
    await renderSurface({
      activeAnnotations: [created],
      onAddAnnotation,
      previewItem
    })
    expect(
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.getAttribute('data-annotation-active')
    ).toBeNull()
    expect(container.querySelector('[data-text-annotation-edit="true"]')).toBeNull()

    await renderSurface({
      activeAnnotations: [created],
      annotationVersionId: 'version-3',
      onAddAnnotation,
      previewItem
    })
    expect(
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.getAttribute('data-annotation-active')
    ).toBe('true')
    expect(container.querySelector('[data-text-annotation-edit="true"]')).not.toBeNull()
  })

  it('explains why an editable historical version cannot be annotated', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({
      onAddAnnotation,
      annotationBlockedByHistoricalVersion: true
    })
    await selectQuote()

    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())

    expect(document.querySelector('textarea')).toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Historical versions cannot be annotated. Switch to the latest version to annotate.'
    )
    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it('withdraws an open annotation editor when the selected Version becomes historical', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({ onAddAnnotation })
    await selectQuote()

    await act(async () => document.querySelector<HTMLElement>('[data-annotation-trigger]')?.click())
    expect(document.querySelector('textarea')).not.toBeNull()

    await renderSurface({ onAddAnnotation, annotationBlockedByHistoricalVersion: true })
    const annotateButtons = Array.from(document.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Annotate'
    )
    await act(async () => annotateButtons.at(-1)?.click())

    expect(document.querySelector('textarea')).toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Historical versions cannot be annotated. Switch to the latest version to annotate.'
    )
    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it('blocks PDF annotation shortcuts on historical Versions while keeping Copy available', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({
      onAddAnnotation,
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource(),
      annotationBlockedByHistoricalVersion: true
    })
    await selectQuote()

    expect(document.querySelector('[data-selection-action="copy"]')).not.toBeNull()
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-selection-action="citate"]')
        ?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Historical versions cannot be annotated. Switch to the latest version to annotate.'
    )
    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it.each(['surface', 'toolbar'] as const)(
    'dismisses a selected PDF quote with Escape from the %s without bubbling to its preview',
    async (origin) => {
      await renderSurface({
        onAddAnnotation: vi.fn(),
        sourcePageNumber: 3,
        pdfEvidenceSource: pdfSource()
      })
      await selectQuote()
      const surface = container.querySelector<HTMLElement>(
        '[data-preview-text-annotation-surface]'
      )!
      const toolbar = document.querySelector<HTMLElement>('[data-selection-action-menu]')!
      expect(toolbar).not.toBeNull()
      const target = origin === 'surface' ? surface : toolbar
      expect(target.hasAttribute('data-preview-escape-boundary')).toBe(true)
      const outerEscape = vi.fn()
      document.addEventListener('keydown', outerEscape)
      try {
        await act(async () => {
          fireEvent.keyDown(target, { key: 'Escape' })
        })
        expect(document.querySelector('[data-selection-action-menu]')).toBeNull()
        expect(window.getSelection()?.toString()).toBe('')
        expect(outerEscape).not.toHaveBeenCalled()
      } finally {
        document.removeEventListener('keydown', outerEscape)
      }
    }
  )

  it('stores a styled PDF selection through PdfAnnotation without creating a Bookmark', async () => {
    const create = vi.fn(async (request) => ({
      ...request,
      version: 1,
      createdAt: '2026-09-19T00:00:00.000Z',
      updatedAt: '2026-09-19T00:00:00.000Z'
    }))
    const createBookmark = vi.fn()
    const onAddAnnotation = vi.fn(() => undefined)
    await renderSurface({
      pdfEvidenceSource: pdfSource(),
      onAddAnnotation,
      sourcePageNumber: 3,
      bookmarkApi: {
        list: vi.fn(),
        create: createBookmark
      } as unknown as Window['api']['bookmarks'],
      pdfAnnotationApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['pdfAnnotations']
    })
    useTagStore.setState({
      ...createInitialTagState(),
      status: 'ready',
      tags: ['method', 'review'].map((id) => ({
        id,
        name: id,
        iconKey: 'tag',
        colorKey: 'blue',
        createdAt: 1,
        updatedAt: 1
      }))
    })
    await selectQuote()
    const button = document.querySelector<HTMLButtonElement>('[data-selection-action="bookmark"]')!
    expect(button).not.toBeNull()
    expect(button.textContent).toBe('Annotate')
    expect(button.querySelector('.sr-only')).toBeNull()
    expect(document.querySelectorAll('[data-selection-action="bookmark"]')).toHaveLength(1)
    await act(async () =>
      button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add or remove Tags' }))
    fireEvent.click(screen.getByRole('option', { name: 'method' }))
    fireEvent.click(screen.getByRole('option', { name: 'review' }))
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search Tags' }), { key: 'Escape' })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save annotation' })))
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'underline',
        tagIds: ['method', 'review'],
        target: {
          source: expect.objectContaining({ sourceFileId: 'artifact-1', versionId: 'version-7' }),
          selector: expect.objectContaining({
            kind: 'text',
            pageNumber: 3,
            exact: 'confidence intervals overlap',
            coordinateVersion: 1
          })
        }
      })
    )
    expect(create.mock.calls[0][0].target.selector).not.toHaveProperty('markKind')
    expect(createBookmark).not.toHaveBeenCalled()
    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it('creates consecutive PDF text marks immediately without duplicate key events or Agent drafts', async () => {
    const create = vi.fn(async (request) => ({
      ...request,
      version: 1,
      createdAt: '2026-09-19T00:00:00.000Z',
      updatedAt: '2026-09-19T00:00:00.000Z'
    }))
    const onAddAnnotation = vi.fn(() => undefined)
    const onAnnotationAdded = vi.fn()
    await renderSurface({
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource(),
      onAddAnnotation,
      onAnnotationAdded,
      quickTextMark: { kind: 'squiggly', color: 'purple' },
      pdfAnnotationApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['pdfAnnotations']
    })
    await selectQuote()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'squiggly',
        color: 'purple',
        note: '',
        tagIds: [],
        target: expect.objectContaining({
          selector: expect.objectContaining({
            exact: 'confidence intervals overlap',
            pageNumber: 3,
            coordinateVersion: 1
          })
        })
      })
    )
    expect(document.querySelector('[data-selection-action-menu]')).toBeNull()
    expect(window.getSelection()?.isCollapsed).toBe(true)
    await act(async () =>
      fireEvent.keyUp(container.querySelector('[data-preview-text-annotation-surface]')!, {
        key: 'Shift'
      })
    )
    expect(create).toHaveBeenCalledTimes(1)
    await selectRange(0, 10)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1][0].id).not.toBe(create.mock.calls[0][0].id)
    expect(onAddAnnotation).not.toHaveBeenCalled()
    expect(onAnnotationAdded).not.toHaveBeenCalled()
  })

  it('commits keyboard selection once after Shift is released, not after each extension', async () => {
    const create = vi.fn(async (request) => ({
      ...request,
      version: 1,
      createdAt: '2026-09-19T00:00:00.000Z',
      updatedAt: '2026-09-19T00:00:00.000Z'
    }))
    await renderSurface({
      sourcePageNumber: 3,
      quickTextMark: { kind: 'highlight', color: 'green' },
      pdfAnnotationApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['pdfAnnotations']
    })
    const surface = container.querySelector('[data-preview-text-annotation-surface]')!
    await selectRange(0, 10, false)
    await act(async () => fireEvent.keyUp(surface, { key: 'ArrowRight', shiftKey: true }))
    expect(create).not.toHaveBeenCalled()
    await selectRange(0, 17, false)
    await act(async () => fireEvent.keyUp(surface, { key: 'Shift', shiftKey: false }))
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0].target.selector.exact).toBe('Experiment result')
  })

  it('retries a failed quick mark with the original id and geometry after the native selection clears', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('Storage unavailable'))
      .mockImplementation(async (request) => ({
        ...request,
        version: 1,
        createdAt: '2026-09-19T00:00:00.000Z',
        updatedAt: '2026-09-19T00:00:00.000Z'
      }))
    await renderSurface({
      sourcePageNumber: 3,
      quickTextMark: { kind: 'underline', color: 'blue' },
      pdfAnnotationApi: {
        list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        create
      } as unknown as Window['api']['pdfAnnotations']
    })
    await selectQuote()
    expect(screen.getByRole('alert').textContent).toContain('Annotation could not be saved.')
    const original = create.mock.calls[0][0]
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1][0]).toEqual(original)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('uses a supported selection language and remembers the explicit choice across locales', () => {
    const saved = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value)
    })
    expect(initialSelectionTargetLanguage('zh-Hans')).toBe('Chinese')
    for (const locale of ['ko-KR', 'ar', 'hi-IN'])
      expect(initialSelectionTargetLanguage(locale)).toBe('English')
    rememberSelectionTargetLanguage('French')
    expect(initialSelectionTargetLanguage('ko-KR')).toBe('French')
  })

  it('translates just the selected passage with the Main Agent and closes the operation on dismissal', async () => {
    const begin = vi.fn().mockResolvedValue({ operationId: 'selected', targetKey: 'main' })
    const close = vi.fn().mockResolvedValue(undefined)
    let finish!: (value: string) => void
    const translate = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
    )
    window.api = {
      ...window.api,
      pdfTranslation: { begin, translate, close } as unknown as Window['api']['pdfTranslation']
    }
    await renderSurface({
      previewItem: item({ format: 'pdf', source: 'literature' }),
      sourcePageNumber: 1
    })
    await selectQuote()
    expect(begin).not.toHaveBeenCalled()
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-selection-action="translate"]')!.click()
    )
    expect(begin).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: 'agent', sources: ['confidence intervals overlap'] })
    )
    expect(screen.getByRole('heading', { name: 'Translation' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('Translating…')
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeTruthy()
    expect(begin.mock.calls[0][0]).not.toHaveProperty('agentModel')
    expect(begin.mock.calls[0][0]).not.toHaveProperty('documentSource')
    expect(translate).toHaveBeenCalledWith({
      operationId: 'selected',
      sourceIndex: 0,
      source: 'confidence intervals overlap'
    })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close' })))
    await act(async () => finish('Late result'))
    expect(close).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Late result')).toBeNull()
  })

  it('records the owning PDF page with a selected quote', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({
      onAddAnnotation,
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource()
    })
    await selectQuote()
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-selection-action="citate"]')
        ?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(onAddAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'pdf',
        source: expect.objectContaining({ checksum: 'a'.repeat(64) }),
        selector: expect.objectContaining({
          kind: 'text',
          pageNumber: 3,
          exact: 'confidence intervals overlap',
          extractorVersion: 'pdfjs-5.4.624'
        })
      })
    )
  })

  it('cites selected PDF text directly from the selection menu', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    const onAnnotationAdded = vi.fn()
    await renderSurface({
      onAddAnnotation,
      onAnnotationAdded,
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource()
    })
    await selectQuote()

    const citate = document.querySelector<HTMLButtonElement>('[data-selection-action="citate"]')
    expect(citate).not.toBeNull()
    expect(citate?.textContent).toContain('Citate')
    await act(async () =>
      citate?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    const cited = onAddAnnotation.mock.calls[0]?.[0]
    expect(cited).toEqual(
      expect.objectContaining({
        kind: 'pdf',
        selector: expect.objectContaining({
          kind: 'text',
          pageNumber: 3,
          exact: 'confidence intervals overlap'
        })
      })
    )
    expect(cited).not.toHaveProperty('note')
    expect(onAnnotationAdded).toHaveBeenCalledTimes(1)
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('keeps the PDF selection menu compact and avoids a competing Annotate action', async () => {
    await renderSurface({ sourcePageNumber: 3, pdfEvidenceSource: pdfSource() })
    await selectQuote()
    const menu = document.querySelector<HTMLElement>('[data-selection-action-menu="true"]')

    expect(menu).not.toBeNull()
    expect(menu?.className).toContain('p-1')
    expect(
      Array.from(menu?.querySelectorAll('button') ?? []).every((button) =>
        button.className.includes('h-8')
      )
    ).toBe(true)
    expect(document.querySelector('[data-selection-action="annotate"]')).toBeNull()
    expect(document.querySelectorAll('[data-selection-action]')).toHaveLength(4)
    expect(document.querySelector('textarea')).toBeNull()
  })

  it.each([
    ['explain', 'Explain this passage.'],
    ['summarize', 'Summarize this passage.']
  ])('adds PDF Evidence with the %s instruction', async (actionId, note) => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({
      onAddAnnotation,
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource()
    })
    await selectQuote()

    const action = document.querySelector<HTMLButtonElement>(
      `[data-selection-action="${actionId}"]`
    )
    expect(action).not.toBeNull()
    await act(async () =>
      action?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(onAddAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'pdf',
        note,
        selector: expect.objectContaining({
          kind: 'text',
          pageNumber: 3,
          exact: 'confidence intervals overlap'
        })
      })
    )
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('copies selected PDF text without creating Evidence', async () => {
    const writeText = vi.fn<(_: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({
      onAddAnnotation,
      sourcePageNumber: 3,
      pdfEvidenceSource: pdfSource()
    })
    await selectQuote()

    const copy = document.querySelector<HTMLButtonElement>('[data-selection-action="copy"]')
    expect(copy).not.toBeNull()
    await act(async () =>
      copy?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(writeText).toHaveBeenCalledWith('confidence intervals overlap')
    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it('copies detected PDF superscripts and subscripts as plain and rich text', async () => {
    class TestBlob {
      constructor(
        readonly parts: readonly unknown[],
        readonly options?: BlobPropertyBag
      ) {}
    }
    class TestClipboardItem {
      constructor(readonly data: Readonly<Record<string, TestBlob>>) {}
    }
    vi.stubGlobal('Blob', TestBlob)
    vi.stubGlobal('ClipboardItem', TestClipboardItem)
    const write = vi.fn().mockResolvedValue(undefined)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText }
    })
    await act(async () => {
      root.render(
        <PreviewTextAnnotationSurface
          item={item()}
          onAddAnnotation={vi.fn(() => undefined)}
          onAnnotationError={vi.fn()}
          sourcePageNumber={3}
          pdfEvidenceSource={pdfSource()}
          pdfExtractorVersion="pdfjs-5.4.624"
        >
          <div data-pdf-text-layer="true">
            <span style={{ fontSize: 16 }}>x</span>
            <span style={{ fontSize: 10 }}>2</span>
            <span style={{ fontSize: 16 }}> H</span>
            <span style={{ fontSize: 10 }}>2</span>
            <span style={{ fontSize: 16 }}>O</span>
          </div>
        </PreviewTextAnnotationSurface>
      )
    })
    const spans = Array.from(
      container.querySelectorAll<HTMLSpanElement>('[data-pdf-text-layer] span')
    )
    const rects = [
      { left: 0, right: 10, top: 0, bottom: 16, width: 10, height: 16 },
      { left: 10, right: 16, top: 0, bottom: 10, width: 6, height: 10 },
      { left: 16, right: 32, top: 0, bottom: 16, width: 16, height: 16 },
      { left: 32, right: 38, top: 8, bottom: 18, width: 6, height: 10 },
      { left: 38, right: 48, top: 0, bottom: 16, width: 10, height: 16 }
    ]
    spans.forEach((span, index) => {
      Object.defineProperty(span, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ ...rects[index], x: rects[index]?.left, y: rects[index]?.top })
      })
    })
    const range = document.createRange()
    range.setStart(spans[0]!.firstChild!, 0)
    range.setEnd(spans.at(-1)!.firstChild!, 1)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    await act(async () => {
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })

    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-selection-action="copy"]')
        ?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(write).toHaveBeenCalledOnce()
    const clipboardItem = write.mock.calls[0]?.[0]?.[0] as TestClipboardItem
    expect(clipboardItem.data['text/plain']?.parts).toEqual(['x² H₂O'])
    expect(clipboardItem.data['text/html']?.parts).toEqual([
      '<span style="white-space: pre-wrap">x<sup>2</sup> H<sub>2</sub>O</span>'
    ])
    expect(writeText).not.toHaveBeenCalled()
  })

  it('renders the annotation editor above full-screen preview chrome', async () => {
    await renderSurface()
    await selectQuote()

    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-annotation-trigger]')?.click()
    )

    const popover = document.querySelector<HTMLElement>(
      '[data-radix-popper-content-wrapper] > [data-state="open"]'
    )
    expect(popover).not.toBeNull()
    expect(popover?.className).toContain('z-[70]')
    expect(popover?.className).not.toContain('z-50')
  })

  it('does not create an annotation for cancellation or an empty selection', async () => {
    const onAddAnnotation = vi.fn(() => undefined)
    await renderSurface({ onAddAnnotation })

    await act(async () => {
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    expect(document.body.textContent).not.toContain('To Agent')

    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())
    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel'
    )
    await act(async () => cancel?.click())

    expect(onAddAnnotation).not.toHaveBeenCalled()
  })

  it('reprojects matching draft quotes after reopening and ignores other sources', async () => {
    await renderSurface({
      activeAnnotations: [
        annotation(),
        annotation({
          id: 'annotation-other',
          source: {
            kind: 'project-file',
            projectId: 'project-1',
            path: '/project/other.md',
            versionId: 'version-7'
          }
        }),
        annotation({
          id: 'annotation-other-version',
          source: {
            kind: 'project-file',
            projectId: 'project-1',
            path: '/project/notes.md',
            versionId: 'version-8'
          }
        })
      ]
    })

    expect(container.textContent).toContain('Annotated for Agent')
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
    expect(registeredRanges.size).toBe(1)

    await act(async () => root.render(<div>Preview closed</div>))
    expect(registeredRanges.size).toBe(0)

    await renderSurface({ activeAnnotations: [annotation()] })
    expect(registeredRanges.size).toBe(1)

    await renderSurface({ activeAnnotations: [] })
    expect(container.querySelector('[data-annotation-active="true"]')).toBeNull()
    expect(registeredRanges.size).toBe(0)
  })

  it('edits an existing annotation in a full-screen-safe local popover', async () => {
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [{ left: 10, right: 120, top: 20, bottom: 40, width: 110, height: 20 }]
    })
    const onUpdateAnnotationNote = vi.fn(() => undefined)
    await renderSurface({
      activeAnnotations: [annotation({ note: 'Original preview note' })],
      onUpdateAnnotationNote
    })

    const pencil = container.querySelector<HTMLButtonElement>('[data-text-annotation-edit]')
    await act(async () => pencil?.click())
    const editor = document.querySelector<HTMLTextAreaElement>('[data-source-annotation-note]')!
    expect(editor.value).toBe('Original preview note')
    expect(
      editor.closest('[data-radix-popper-content-wrapper]')?.firstElementChild?.className
    ).toContain('z-[70]')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(editor, 'Updated preview note')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () =>
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent === 'Save')
        ?.click()
    )
    expect(onUpdateAnnotationNote).toHaveBeenCalledWith('annotation-1', 'Updated preview note')
    Reflect.deleteProperty(Range.prototype, 'getClientRects')
  })

  it('preserves exact duplicate ranges after deletion and reopening', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    const content = 'repeat then repeat'
    await renderSurface({ onAddAnnotation, content })
    await selectRange(12, 18)
    await confirmAnnotation()
    const second = onAddAnnotation.mock.calls[0]?.[0] as TextAnnotation

    await renderSurface({ activeAnnotations: [second], onAddAnnotation, content })
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toEqual([12])

    await selectRange(0, 6)
    await confirmAnnotation()
    const first = onAddAnnotation.mock.calls[1]?.[0] as TextAnnotation
    await renderSurface({ activeAnnotations: [second, first], onAddAnnotation, content })
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toEqual([12, 0])

    await renderSurface({ activeAnnotations: [second], onAddAnnotation, content })
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toEqual([12])

    await act(async () => root.render(<div>Preview closed</div>))
    await renderSurface({ activeAnnotations: [second], onAddAnnotation, content })
    expect(Array.from(registeredRanges).map((range) => range.startOffset)).toEqual([12])
  })

  it('reprojects a Preview quote after content mutation and removes stale color when it disappears', async () => {
    const active = [
      annotation({
        id: 'content-update',
        quote: 'repeat',
        anchor: { position: { start: 0, end: 6 }, suffix: ' then repeat' }
      })
    ]
    await renderSurface({ activeAnnotations: active, content: 'repeat then repeat' })
    expect(Array.from(registeredRanges)[0]?.startOffset).toBe(0)

    await renderSurface({ activeAnnotations: active, content: 'prefix repeat then repeat' })
    const moved = Array.from(registeredRanges)[0]
    expect(moved?.toString()).toBe('repeat')
    expect(moved?.startOffset).toBe(7)

    await renderSurface({ activeAnnotations: active, content: 'quote disappeared' })
    expect(registeredRanges.size).toBe(0)
    expect(container.querySelector('[data-annotation-active="true"]')).not.toBeNull()
  })

  it('does not expose annotation controls without a project identity', async () => {
    await renderSurface({ previewItem: item({ projectId: undefined, source: 'local' }) })
    await selectQuote()

    expect(document.body.textContent).not.toContain('To Agent')
  })

  it('keeps the annotate entry alive when clicking it collapses the browser selection', async () => {
    await renderSurface()
    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    expect(entry).toBeDefined()

    // A real browser collapses the selection on mousedown before the click
    // lands, and the button's mouseup bubbles back into the surface.
    window.getSelection()?.removeAllRanges()
    await act(async () => entry!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))

    const surviving = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    expect(surviving).toBe(entry)

    await act(async () => surviving?.click())
    expect(document.querySelector('textarea')).not.toBeNull()
  })

  it('opens the editor on pointerdown before PDF.js can cancel the later click', async () => {
    await renderSurface()
    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    expect(entry).toBeDefined()

    // PDF.js updates its Text Layer from a document-level pointerup listener.
    // That update can remove a portalled trigger before mouseup produces click,
    // so primary-pointer activation must not wait for click.
    await act(async () =>
      entry!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    )

    expect(document.querySelector('textarea')).not.toBeNull()
  })

  it('clears the draft entry when clicking anywhere outside it', async () => {
    await renderSurface()
    await selectQuote()
    expect(document.querySelector<HTMLElement>('[data-annotation-trigger]')).toBeDefined()

    await act(async () => {
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      outside.remove()
    })

    expect(document.querySelector<HTMLElement>('[data-annotation-trigger]')).toBeNull()
  })

  it('keeps the selection highlighted while the note editor is open', async () => {
    await renderSurface()
    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())

    expect(Array.from(registeredRanges).map((range) => range.toString())).toContain(
      'confidence intervals overlap'
    )

    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel'
    )
    await act(async () => cancel?.click())
    expect(registeredRanges.size).toBe(0)
  })

  it('hands the pending highlight over to the confirmed annotation', async () => {
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({ onAddAnnotation })
    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())
    const pending = Array.from(registeredRanges)[0]
    expect(pending?.toString()).toBe('confidence intervals overlap')

    await confirmAnnotation()

    expect(onAddAnnotation).toHaveBeenCalledTimes(1)
    expect(registeredRanges.size).toBe(1)
    expect(Array.from(registeredRanges)[0]).toBe(pending)
  })

  it('restores the entry and clears transient selection state after escape', async () => {
    await renderSurface()
    await selectQuote()
    const entry = document.querySelector<HTMLElement>('[data-annotation-trigger]')
    await act(async () => entry?.click())
    expect(window.getSelection()?.rangeCount).toBeGreaterThan(0)

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    )
    expect(document.querySelector<HTMLElement>('[data-annotation-trigger]')).toBeDefined()
    expect(document.querySelector('textarea')).toBeNull()
    expect(window.getSelection()?.rangeCount).toBe(0)
    expect(registeredRanges.size).toBe(0)
  })

  it('reveals the quoted text when the composer card requests it', async () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const onAddAnnotation = vi.fn<(annotation: Annotation) => undefined>(() => undefined)
    await renderSurface({ onAddAnnotation })
    await selectQuote()
    await confirmAnnotation()
    const added = onAddAnnotation.mock.calls[0]?.[0] as TextAnnotation

    await act(async () => requestAnnotationReveal(added))

    // Only a surface that owns the annotation's range reaches the reveal
    // choreography; the scroll call proves the range was found and passed on.
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('keeps the trigger after preview code highlighting retargets the selected code', async () => {
    await act(async () => {
      root.render(
        <PreviewTextAnnotationSurface
          item={item({
            name: 'main.ts',
            title: 'main.ts',
            path: '/project/main.ts',
            format: 'code'
          })}
          onAddAnnotation={vi.fn(() => undefined)}
          onAnnotationError={vi.fn()}
        >
          <HighlightedCodeLines code="const answer = 42" language="typescript" />
        </PreviewTextAnnotationSurface>
      )
    })
    const contentSpan = container.querySelector(
      '[data-testid="source-line-number"]'
    )?.nextElementSibling
    const text = contentSpan?.firstChild
    if (!text) throw new Error('Preview code text was not rendered')
    const range = document.createRange()
    range.selectNodeContents(text)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 10,
        right: 120,
        top: 20,
        bottom: 40,
        width: 110,
        height: 20,
        x: 10,
        y: 20,
        toJSON: () => ({})
      })
    })
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    await act(async () => {
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    expect(document.querySelector('[data-annotation-trigger]')).not.toBeNull()

    // The runtime and its grammar load in two stages after the plain selection is made.
    await act(async () => vi.dynamicImportSettled())
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-testid="source-code-token"]').length
      ).toBeGreaterThan(0)
    })
    await act(async () => Promise.resolve())
    expect(document.querySelector('[data-annotation-trigger]')).not.toBeNull()
  })

  it('keeps a duplicate preview quote on the selected occurrence after highlight replacement', async () => {
    await renderSurface({ content: 'repeat then repeat' })
    await selectRange(12, 18)
    expect(document.querySelector('[data-annotation-trigger]')).not.toBeNull()

    const paragraph = container.querySelector('p')!
    await act(async () => {
      paragraph.replaceChildren()
      for (const part of ['repeat', ' then ', 'repeat']) {
        const token = document.createElement('span')
        token.textContent = part
        paragraph.appendChild(token)
      }
    })
    expect(document.querySelector('[data-annotation-trigger]')).not.toBeNull()

    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-annotation-trigger]')?.click()
    )
    const draftRange = Array.from(registeredRanges)[0]
    expect(draftRange?.toString()).toBe('repeat')
    expect(draftRange?.startContainer).toBe(paragraph.lastChild?.firstChild)
  })

  it('preserves an open annotation draft when CodeMirror virtualizes selected lines out of view and keeps multiline range identity', async () => {
    const onAddAnnotation = vi.fn(() => undefined)
    const previewItem = item({ name: 'long.py', format: 'code', path: '/project/long.py' })
    const content = 'first line\nsecond line\nthird line'
    await renderSurface({
      previewItem,
      onAddAnnotation,
      children: <SourcePreviewContent item={previewItem} content={content} />
    })
    const cmContent = container.querySelector<HTMLElement>('.cm-content')!
    const view = noteView(cmContent)
    const start = view.domAtPos(0)
    const end = view.domAtPos('first line\nsecond line'.length)
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)

    // Fast path keeps the exact Range for a multiline CodeMirror selection.
    const surfaceContent = container.querySelector<HTMLElement>(
      '[data-preview-text-annotation-surface="true"] > div'
    )!
    expect(retargetTextAnnotationRange(surfaceContent, 'first line\nsecond line', range, 0)).toBe(
      range
    )

    // Open the draft editor on the multiline selection.
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    await act(async () => {
      container
        .querySelector('[data-preview-text-annotation-surface="true"]')
        ?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-annotation-trigger]')?.click()
    })
    const noteInput = document.querySelector<HTMLTextAreaElement>(
      `#preview-note-${previewItem.id}`
    )!
    expect(noteInput).not.toBeNull()
    await act(async () => {
      fireEvent.change(noteInput, { target: { value: 'Draft note survives scroll' } })
    })

    // Simulate CodeMirror virtualizing the selected lines out of visibleRanges + DOM mutation.
    const model = sourceDocument(surfaceContent)!
    // The old DOM endpoints no longer map to text, even though the model still has the quote.
    const offsets = vi.spyOn(model, 'offsets').mockReturnValue(undefined)
    const rebuild = vi.spyOn(model, 'range')
    const visibleSpy = vi
      .spyOn(view, 'visibleRanges', 'get')
      .mockReturnValue([{ from: 25, to: 33 }])
    try {
      await act(async () => {
        const marker = document.createElement('span')
        cmContent.appendChild(marker)
        marker.remove()
        await Promise.resolve()
      })
      expect(rebuild).toHaveReturnedWith(undefined)
      // Draft editor and typed note must stay open instead of being cleared.
      expect(
        document.querySelector<HTMLTextAreaElement>(`#preview-note-${previewItem.id}`)?.value
      ).toBe('Draft note survives scroll')

      // Submitting while still virtualized falls back to the preserved anchor.
      await act(async () => {
        const submit = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
          (button) =>
            button.textContent === 'Annotate' &&
            button.closest('[role="dialog"], [data-radix-popper-content-wrapper]')
        )
        submit?.click()
      })
      expect(onAddAnnotation).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'text',
          quote: 'first line\nsecond line',
          note: 'Draft note survives scroll',
          anchor: expect.objectContaining({
            position: { start: 0, end: 'first line\nsecond line'.length }
          })
        })
      )
    } finally {
      offsets.mockRestore()
      rebuild.mockRestore()
      visibleSpy.mockRestore()
    }
  })
})
