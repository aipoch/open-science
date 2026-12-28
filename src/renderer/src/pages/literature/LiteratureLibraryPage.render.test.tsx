// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../test/renderer/literature'
import { literatureRendererHost } from '@/lib/literature-renderer-host'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { configureTestRuntimeMetadata } from '../../../../../test/runtime-metadata'
import { literatureDeletionError } from '../../../../shared/literature-deletion'
import type { PdfAnnotation } from '../../../../shared/pdf-annotations'
import * as annotationReveal from '../workspace/annotations/annotation-reveal'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import { useNavigationStore } from '@/stores/navigation-store'
import type { PreviewFileItem } from '@/stores/preview-workbench-store'
import { createInitialProjectState, useProjectStore } from '@/stores/project-store'
import { createInitialSessionState, useSessionStore } from '@/stores/session-store'
import { useSettingsStore } from '@/stores/settings-store'
import { createInitialTagState, useTagStore } from '@/stores/tag-store'
import { literatureJobRequestSchema } from '@aipoch/literature-discovery/jobs'
import type {
  LiteratureCatalogReceipt,
  LiteratureCatalogSearchRequest,
  LiteratureInboxCandidateView,
  LiteratureItemView
} from '@aipoch/literature-library/contracts'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import {
  LITERATURE_IMPORT_IDENTITY_CONFLICT,
  literatureCatalogCommandSchema
} from '@aipoch/literature-library/contracts'
import type { SmartCollectionView } from '@aipoch/literature-screening/contracts'
import {
  literatureOverviewSource,
  type LiteratureOverview
} from '../../../../shared/literature-overview'
import type { OverviewBatch } from '../../../../shared/literature-overview-batch'
import type { LiteratureCatalogSearchPage } from '../../../../shared/literature'
import type { Project } from '../../../../shared/projects'
import { LiteratureLibraryPage } from './LiteratureLibraryPage'
import { LiteratureNoteControl } from './list/LiteratureInlineEditors'
import { LiteratureSearchHighlight } from './list/LiteratureSearchHighlight'
import { LiteratureSearchInput } from './list/LiteratureSearchInput'

// Integration: exercise the real navigation, project and preview adapters.
const { render } = createLiteratureTestRenderer(literatureRendererHost)

describe('literature search highlights', () => {
  afterEach(cleanup)

  it('marks visible matches without changing the rendered text', () => {
    const { container } = render(
      <LiteratureSearchHighlight text="Methods and methods" query="methods" />
    )

    expect(container.textContent).toBe('Methods and methods')
    expect(container.querySelectorAll('[data-literature-search-match]')).toHaveLength(2)
  })

  it('leaves text unmarked when the query is absent', () => {
    const { container } = render(
      <LiteratureSearchHighlight text="A paper about cells" query="genome" />
    )

    expect(container.textContent).toBe('A paper about cells')
    expect(container.querySelector('[data-literature-search-match]')).toBeNull()
  })

  it('keeps a read-only note visible when focused during search', () => {
    const noted = {
      ...libraryItem,
      item: { ...libraryItem.item, personalNote: 'Methods and analysis' }
    }
    const { container } = render(
      <LiteratureNoteControl disabled entry={noted} query="methods" onCommit={vi.fn()} />
    )

    const note = screen.getByRole('textbox', {
      name: `Note for ${noted.item.title}`
    }) as HTMLInputElement
    fireEvent.focus(note)

    expect(note.value).toBe('Methods and analysis')
    expect(note.className).not.toContain('text-transparent')
    expect(note.className).not.toContain('caret-transparent')
    expect(container.querySelector('[data-literature-search-match]')).toBeNull()
  })

  it('highlights matches across line breaks and repeated spaces', () => {
    const { container } = render(
      <LiteratureSearchHighlight text={'Deep\n  learning model'} query="deep learning" />
    )

    expect(container.textContent).toBe('Deep\n  learning model')
    expect(container.querySelector('[data-literature-search-match]')?.textContent).toBe(
      'Deep\n  learning'
    )
  })

  it('highlights Greek final sigma using whole-string case folding', () => {
    const { container } = render(<LiteratureSearchHighlight text="ΟΣ" query="ος" />)

    expect(container.textContent).toBe('ΟΣ')
    expect(container.querySelector('[data-literature-search-match]')?.textContent).toBe('ΟΣ')
  })

  it('highlights substring matches inside compatibility graphemes', () => {
    const { container } = render(<LiteratureSearchHighlight text="ﬃ" query="f" />)

    expect(container.textContent).toBe('ﬃ')
    expect(container.querySelector('[data-literature-search-match]')?.textContent).toBe('ﬃ')
  })

  it('preserves UTF-16 offsets after astral characters', () => {
    const { container } = render(<LiteratureSearchHighlight text="😀 study" query="study" />)

    expect(container.textContent).toBe('😀 study')
    expect(container.querySelector('[data-literature-search-match]')?.textContent).toBe('study')
  })
})

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = (): void => undefined
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}

const { extractLiteraturePdfDraft, completeLiteraturePdfDraft, filePreviewRenderCount } =
  vi.hoisted(() => ({
    extractLiteraturePdfDraft: vi.fn(),
    completeLiteraturePdfDraft: vi.fn(),
    filePreviewRenderCount: { value: 0 }
  }))

const rowTitleRenders = vi.hoisted(() => new Map<string, number>())
vi.mock('./LiteratureTable', async (importOriginal) => {
  const original = await importOriginal<typeof import('./LiteratureTable')>()
  return {
    ...original,
    LiteratureTextTooltip: (props: React.ComponentProps<typeof original.LiteratureTextTooltip>) => {
      if (props.text?.startsWith('Render fixture ') || props.text?.startsWith('Smart trial '))
        rowTitleRenders.set(props.text, (rowTitleRenders.get(props.text) ?? 0) + 1)
      return <original.LiteratureTextTooltip {...props} />
    }
  }
})

vi.mock('./imports/literature-pdf-metadata', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./imports/literature-pdf-metadata')>()),
  extractLiteraturePdfDraft,
  completeLiteraturePdfDraft
}))

vi.mock('../workspace/FilePreviewDialog', () => ({
  FilePreviewDialog: ({
    item,
    allowReadingContext,
    onReadWithAgent,
    onClose
  }: {
    item?: PreviewFileItem
    allowReadingContext?: boolean
    onReadWithAgent?: (item: PreviewFileItem) => void
    onClose: () => void
  }) => {
    filePreviewRenderCount.value += 1
    return item ? (
      <FocusScope trapped asChild>
        <div
          data-testid="literature-pdf-preview"
          data-format={item.format}
          data-attachment={item.managedFileId}
          data-allow-reading-context={String(allowReadingContext)}
        >
          {`${item.title} · ${item.path}`}
          <button type="button" onClick={() => onClose()}>
            Close PDF
          </button>
          {onReadWithAgent ? (
            <button type="button" onClick={() => onReadWithAgent(item)}>
              Read with agent
            </button>
          ) : null}
        </div>
      </FocusScope>
    ) : (
      <span hidden data-testid="literature-preview-ready" />
    )
  }
}))

const inboxPage: LiteratureCatalogSearchPage = {
  entries: [
    {
      id: 'candidate-1',
      state: 'pending',
      candidate: {
        item: {
          itemType: 'journalArticle',
          title: 'Corrective Retrieval Augmented Generation',
          abstract: 'A corrective retrieval method.',
          issuedText: '2024',
          issuedYear: 2024,
          containerTitle: 'arXiv',
          shortTitle: '',
          language: 'en',
          rights: '',
          url: '',
          extra: '',
          typeFields: {},
          creators: [
            {
              nameMode: 'person',
              givenName: 'Shi-Qi',
              familyName: 'Yan',
              creatorType: 'author'
            }
          ],
          identifiers: [{ scheme: 'doi', value: '10.0000/example', isPrimary: true }]
        },
        source: {
          provider: 'Agent search',
          sourceUrl: 'https://example.test/paper',
          rawMetadata: {}
        },
        origin: { kind: 'agent', projectId: 'project-1', sessionId: 'session-1' }
      },
      createdAt: 1,
      updatedAt: 1
    }
  ]
}

const libraryItem: LiteratureItemView = {
  id: 'item-1',
  item: (inboxPage.entries[0] as LiteratureInboxCandidateView).candidate.item,
  attachments: [],
  projectIds: [],
  collectionIds: [],
  metadataRevision: 1,
  createdAt: 1,
  updatedAt: 1
}

const createLibraryItem = (index: number): LiteratureItemView => ({
  ...libraryItem,
  id: `item-${index}`,
  item: {
    ...libraryItem.item,
    title: `Reference ${index}`,
    issuedYear: 2024 - (index % 5)
  },
  metadataRevision: index + 1,
  createdAt: index + 1,
  updatedAt: index + 1
})

const createLibraryItemWithPdf = (): LiteratureItemView => ({
  ...libraryItem,
  attachments: [
    {
      id: 'attachment-1',
      kind: 'fullText',
      title: '',
      sortOrder: 0,
      versions: [
        {
          id: 'version-1',
          versionNumber: 1,
          filename: 'paper.pdf',
          contentType: 'application/pdf',
          sizeBytes: 8,
          checksum: 'a'.repeat(64),
          createdAt: 2
        }
      ],
      createdAt: 2,
      updatedAt: 2
    }
  ]
})

// Keep the real page sizes and batch boundaries without mounting unrelated editors in every row.
const renderLibraryWithColumn = (column: 'year' | 'readingStatus'): void => {
  localStorage.setItem(
    'open-science:literature-table-preferences',
    JSON.stringify({ order: ['readingStatus', 'year'], visible: [column] })
  )
  render(<LiteratureLibraryPage />)
}

const getSelectionToolbar = (): ReturnType<typeof within> =>
  within(document.querySelector<HTMLElement>('[data-slot="literature-selection-toolbar"]')!)

const allMatchingButton = (count?: number): HTMLElement => {
  const name =
    count === undefined
      ? /^Select all matching references/
      : `Select all matching references ${count}`
  return getSelectionToolbar().getByRole('button', { name })
}

const openMenu = async (trigger: Element): Promise<void> => {
  act(() => {
    if (
      !trigger.hasAttribute('aria-haspopup') ||
      trigger.getAttribute('aria-haspopup') === 'dialog'
    )
      fireEvent.click(trigger)
    else trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await act(async () => {
    await Promise.resolve()
  })
  if (
    trigger.closest('[data-slot="literature-selection-toolbar"]') &&
    trigger.textContent?.includes('More actions')
  ) {
    const panel = screen.getByRole('dialog', { name: 'More actions' })
    const actions = within(panel).queryByRole('button', { name: 'Actions' })
    if (actions) await openMenu(actions)
  }
}

const selectionButton = async (name: string | RegExp): Promise<HTMLElement> => {
  let panel = screen.queryByRole('dialog', { name: 'More actions' })
  if (!panel) {
    fireEvent.click(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
    panel = await screen.findByRole('dialog', { name: 'More actions' })
  }
  return within(panel).findByRole('button', { name })
}

const exportMenuItem = async (name: string): Promise<HTMLElement> => {
  const item = screen.queryByRole('menuitem', { name })
  if (item) return item
  const exportTrigger = screen.getByRole('menuitem', { name: 'Export' })
  fireEvent.click(exportTrigger)
  return screen.findByRole('menuitem', { name })
}

const openReferenceDetail = async (trigger: Element): Promise<HTMLElement> => {
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog')
  await waitFor(() => expect(within(dialog).queryByRole('status')).toBeNull())
  return dialog
}

describe('LiteratureLibraryPage', () => {
  beforeAll(async () => {
    // Settle the real lazy adapter before any test measures preview updates.
    const Preview = literatureRendererHost.FilePreviewDialog
    const preview = render(<Preview item={undefined} onClose={() => undefined} />)
    await screen.findByTestId('literature-preview-ready')
    preview.unmount()
  })

  const search = vi.fn()
  const get = vi.fn()
  const formatReferences = vi.fn()
  const citationStyles = vi.fn()
  const completeMetadata = vi.fn()
  const fullText = vi.fn()
  const importRecords = vi.fn()
  const transact = vi.fn().mockResolvedValue({ kind: 'item', id: 'item-1', state: 'present' })
  const importPdf = vi.fn()
  const stageLocalFile = vi.fn()
  const claimLocalFile = vi.fn().mockResolvedValue(undefined)
  const deleteUpload = vi.fn().mockResolvedValue(undefined)
  const filterPdfContextCandidates = vi.fn()
  const createProjectApi = vi.fn()
  const startPdfReadingConversation = vi.fn()
  const startPdfReadingConversations = vi.fn(() => true)
  const startLiteratureReviewConversation = vi.fn(() => true)
  const saveBlobFile = vi.fn()

  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    // Failed assertions must not leak unused one-shot IPC replies into another scenario.
    search.mockReset()
    get.mockReset()
    transact.mockReset().mockResolvedValue({ kind: 'item', id: 'item-1', state: 'present' })
    window.localStorage.clear()
    window.sessionStorage.clear()
    useNavigationStore.setState({
      view: 'library',
      activeProjectId: undefined,
      pendingLiteratureItemId: undefined,
      pendingLiteratureAnnotation: undefined,
      pendingLiteraturePdfImport: undefined,
      pendingLiteratureLibrarySection: undefined,
      pendingLiteratureProjectId: undefined,
      pendingLiteratureCollectionId: undefined,
      startPdfReadingConversation,
      startPdfReadingConversations,
      startLiteratureReviewConversation
    })
    useProjectStore.setState({
      ...createInitialProjectState(),
      projects: [
        {
          id: 'project-1',
          name: 'Retrieval research',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      isLoaded: true
    })
    useTagStore.setState({
      ...createInitialTagState(),
      status: 'ready',
      revision: 1,
      tags: [
        {
          id: 'tag-favorite',
          systemKey: 'favorite',
          createdAt: 1,
          updatedAt: 1
        }
      ],
      assignments: [
        {
          tagId: 'tag-favorite',
          resourceType: 'literature.item',
          resourceId: libraryItem.id,
          createdAt: 1
        }
      ]
    })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'inbox' ? inboxPage : { entries: [] })
    )
    filterPdfContextCandidates.mockImplementation(
      (request: { sources: readonly { sourceKind: string; sourceVersionId: string }[] }) =>
        Promise.resolve({ sources: request.sources, pendingAttachmentIds: [] })
    )
    createProjectApi.mockResolvedValue({
      id: 'reading-project',
      name: 'Reading project',
      description: '',
      agentContext: '',
      isExample: false,
      createdAt: 2,
      updatedAt: 2
    } satisfies Project)
    startPdfReadingConversation.mockReturnValue(true)
    saveBlobFile.mockResolvedValue({ saved: true, filePath: '/tmp/references.bib' })
    get.mockResolvedValue(undefined)
    formatReferences.mockResolvedValue({
      references: [
        {
          itemId: libraryItem.id,
          inText: '(Yan, 2024)',
          reference: 'Yan, S.-Q. (2024). Corrective Retrieval Augmented Generation.'
        }
      ],
      exports: {
        bibtex: '@article{item-1, title = {Corrective Retrieval Augmented Generation}}',
        ris: 'TY  - JOUR\nTI  - Corrective Retrieval Augmented Generation\nER  -'
      }
    })
    citationStyles.mockResolvedValue({
      styles: [
        { id: 'apa', title: 'APA Style 7th edition', source: 'built-in' },
        { id: 'mla', title: 'Modern Language Association 9th edition', source: 'built-in' },
        { id: 'vancouver', title: 'Vancouver', source: 'built-in' }
      ]
    })
    importRecords.mockImplementation((request: { mode: 'commit' | 'preview' }) =>
      Promise.resolve({
        format: 'bibtex',
        items: [libraryItem.item],
        entries: [
          {
            index: 0,
            title: libraryItem.item.title,
            status: 'ready',
            warnings: [],
            item: libraryItem.item
          }
        ],
        errors: [],
        truncated: false,
        scannedEntries: 1,
        ...(request.mode === 'commit'
          ? { imported: { itemIds: [libraryItem.id], createdCount: 1, reusedCount: 0 } }
          : {})
      })
    )
    completeLiteraturePdfDraft.mockImplementation(
      async (_api: unknown, draft: LiteratureItemInput) => draft
    )
    extractLiteraturePdfDraft.mockImplementation(
      (_api: unknown, _file: File, fallback: LiteratureItemInput) => Promise.resolve(fallback)
    )
    completeMetadata.mockImplementation((request: { mode: 'commit' | 'preview' }) => {
      const completedItem = {
        ...libraryItem,
        metadataRevision: request.mode === 'commit' ? 2 : 1,
        item: {
          ...libraryItem.item,
          containerTitle: 'Journal of Retrieval',
          typeFields: { volume: '12', issue: '3', pages: '44-58' }
        }
      }
      return Promise.resolve({
        mode: request.mode,
        provider: 'crossref',
        sourceUrl: 'https://api.crossref.org/works/10.0000%2Fexample',
        item: completedItem,
        filled: [
          { field: 'journal', value: 'Journal of Retrieval' },
          { field: 'volume', value: '12' },
          { field: 'issue', value: '3' },
          { field: 'pages', value: '44-58' }
        ],
        conflicts:
          request.mode === 'preview'
            ? [
                {
                  field: 'title',
                  currentValue: 'Corrective Retrieval Augmented Generation',
                  value: 'Corrective RAG'
                }
              ]
            : []
      })
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        platform: 'darwin',
        saveBlobFile,
        literature: {
          team: async () => ({ ok: false, error: 'unavailable' }),
          searchSource: vi.fn(),
          overviewBatch: vi.fn().mockResolvedValue(null),
          studySnapshot: vi.fn(async (request: { expectedSourceKey: string }) => ({
            sourceKey: request.expectedSourceKey,
            issue: 'not-generated' as const
          })),
          related: vi.fn(),
          cancelRelated: vi.fn().mockResolvedValue(undefined),
          publicationCheck: vi.fn(
            async (request: { itemId: string; expectedMetadataRevision: number }) => ({
              itemId: request.itemId,
              metadataRevision: request.expectedMetadataRevision
            })
          ),
          supplements: vi.fn(),
          supplementAttachment: vi.fn(),
          supplementAttachmentProgress: vi.fn().mockResolvedValue(null),
          getCandidateStates: vi.fn(async () => ({ candidates: [] })),
          journals: vi.fn(async () => ({ datasets: [], matches: [] })),
          collect: vi.fn().mockResolvedValue({
            entries: [],
            savedItemIds: [],
            failures: [],
            pdfCount: 0,
            collections: []
          }),
          exportRecord: vi.fn(),
          sources: vi.fn(async () => []),
          onChanged: vi.fn(() => () => undefined),
          lookupMetadata: vi.fn(async () => libraryItem.item),
          jobs: vi.fn(async () => ({ jobs: [], summaries: [] })),
          search: async (request: LiteratureCatalogSearchRequest) => {
            const page = await search(request)
            if (!request.allItemIds || page.itemIds) return page
            // Legacy fixtures describe their in-memory member set as pages. Adapt only the
            // fixture data; production and real-catalog cases return one ID snapshot.
            const entries = [...page.entries]
            let nextOffset = page.nextOffset
            while (nextOffset !== undefined) {
              const next = await search({ ...request, offset: nextOffset })
              entries.push(...next.entries)
              nextOffset = next.nextOffset
            }
            return {
              entries: [],
              itemIds: entries.map((entry) => entry.id),
              totalCount: entries.length
            }
          },
          transact,
          get,
          completeMetadata,
          fullText: (request: { mode: string }) =>
            request.mode === 'transfer' ? Promise.resolve({ mode: 'transfer' }) : fullText(request),
          citationStyles,
          formatDocument: vi.fn(),
          formatReferences,
          importPdf,
          addPdf: vi.fn(),
          cancelPdfImport: vi.fn().mockResolvedValue({ cancelled: true }),
          importRecords
        },
        uploads: {
          stageLocalFile,
          claimLocalFile,
          deleteUpload,
          finalizeSession: vi.fn(),
          beginTransfer: vi.fn(),
          appendTransfer: vi.fn(),
          getTransferStatus: vi.fn(),
          finishTransfer: vi.fn(),
          abortTransfer: vi.fn().mockResolvedValue(undefined)
        } as unknown as Window['api']['uploads'],
        sessions: {
          filterPdfContextCandidates
        } as unknown as Window['api']['sessions'],
        projects: {
          create: createProjectApi
        } as unknown as Window['api']['projects'],
        tags: {
          snapshot: vi.fn().mockResolvedValue({
            revision: 1,
            tags: [
              {
                id: 'tag-favorite',
                systemKey: 'favorite',
                createdAt: 1,
                updatedAt: 1
              }
            ],
            assignments: [
              {
                tagId: 'tag-favorite',
                resourceType: 'literature.item',
                resourceId: libraryItem.id,
                createdAt: 1
              }
            ]
          }),
          create: vi.fn(),
          update: vi.fn(),
          delete: vi.fn(),
          reorder: vi.fn(),
          setAssignment: vi.fn(),
          onChanged: vi.fn(() => () => undefined)
        } as unknown as Window['api']['tags']
      } satisfies Partial<Window['api']>
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    transact.mockReset().mockResolvedValue({ kind: 'item', id: 'item-1', state: 'present' })
    vi.unstubAllGlobals()
  })

  it.each([false, true])(
    'returns to the selected conversation with collapsed sidebar %s',
    async (collapsed) => {
      useSessionStore.getState().hydrateSessions([
        {
          id: 'older',
          projectId: 'project-1',
          title: 'Earlier work',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'newer',
          projectId: 'project-1',
          title: 'Later work',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 2,
          updatedAt: 2
        }
      ])
      useNavigationStore.getState().openSession('project-1', 'older', 'user')
      useNavigationStore.getState().openLibrary('user')
      render(<LiteratureLibraryPage />)
      if (collapsed) fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar panel' }))
      const back = screen.getByRole('button', { name: 'Back to Project' })
      if (collapsed) {
        expect(back.hasAttribute('title')).toBe(false)
        fireEvent.pointerMove(back, { pointerType: 'mouse' })
        expect((await screen.findByRole('tooltip')).textContent).toBe('Back to Project')
      } else expect(back.textContent).toBe('Back to Project')
      fireEvent.click(back)
      expect(useNavigationStore.getState()).toMatchObject({
        view: 'workspace',
        activeProjectId: 'project-1'
      })
      expect(useSessionStore.getState().selectedSessionId).toBe('older')
    }
  )

  it.each([
    ['matching source and language', undefined, 'en', true],
    ['obsolete source', 'obsolete-source', 'en', false],
    ['another language', undefined, 'fr', false]
  ] as const)(
    'refreshes a mounted detail only for its saved batch result: %s',
    async (_name, otherSource, language, shouldRefresh) => {
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) =>
        request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
      )
      get.mockResolvedValue(libraryItem)
      const sourceKey = literatureOverviewSource(libraryItem).key
      const wave = Promise.withResolvers<void>()
      const job: OverviewBatch = {
        id: '00000000-0000-4000-8000-000000000000',
        paused: true,
        rows: [
          {
            request: {
              itemId: libraryItem.id,
              expectedSourceKey: otherSource ?? sourceKey,
              language
            },
            status: 'pending'
          }
        ]
      }
      const saved: LiteratureOverview = {
        sourceKey: otherSource ?? sourceKey,
        model: 'test',
        coverage: 'abstract',
        sections: {
          question: 'Saved by the batch without another inference',
          population: null,
          methods: null,
          results: null,
          limitations: null
        }
      }
      let stored: LiteratureOverview | undefined
      const overviewRequest = vi.fn<typeof window.api.literature.studySnapshot>(async (request) =>
        request.mode === 'read'
          ? stored &&
            request.language === language &&
            request.expectedSourceKey === stored.sourceKey
            ? stored
            : { sourceKey: request.expectedSourceKey, issue: 'not-generated' }
          : saved
      )
      window.api.literature.studySnapshot = overviewRequest
      vi.mocked(window.api.literature.overviewBatch).mockImplementation(async (request) => {
        if (request.action === 'resume') job.paused = false
        if (request.action === 'advance') {
          await wave.promise
          stored = saved
          job.rows[0].status = 'succeeded'
        }
        return structuredClone(job)
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const row = await screen.findByRole('button', { name: libraryItem.item.title })
      fireEvent.click(await screen.findByRole('button', { name: 'Batch overviews' }))
      const batch = screen.getByRole('dialog', { name: 'Batch overviews' })
      fireEvent.click(within(batch).getByRole('button', { name: 'Continue remaining' }))
      await waitFor(() =>
        expect(window.api.literature.overviewBatch).toHaveBeenCalledWith({
          action: 'advance',
          jobId: job.id
        })
      )
      fireEvent.click(within(batch).getAllByRole('button', { name: 'Close' })[0])
      fireEvent.click(row)
      const overview = await screen.findByRole('region', { name: 'Paper overview' })
      await waitFor(() => expect(overviewRequest).toHaveBeenCalledTimes(1))
      if (shouldRefresh) {
        const generating = within(overview).getByRole('button', { name: 'Generating overview…' })
        expect(generating).toHaveProperty('disabled', true)
        expect(overview.getAttribute('aria-busy')).toBe('true')
        fireEvent.click(generating)
        expect(overviewRequest.mock.calls.every(([request]) => request.mode === 'read')).toBe(true)
      } else {
        expect(within(overview).getByRole('button', { name: 'Generate overview' })).toBeTruthy()
        expect(overview.getAttribute('aria-busy')).toBe('false')
      }

      await act(async () => {
        wave.resolve()
        await wave.promise
      })
      await waitFor(() =>
        expect(window.api.literature.overviewBatch).toHaveBeenCalledWith({
          action: 'advance',
          jobId: job.id
        })
      )

      expect(screen.getByRole('region', { name: 'Paper overview' })).toBe(overview)
      if (shouldRefresh) {
        await within(overview).findByText('Saved by the batch without another inference')
        expect(overviewRequest).toHaveBeenCalledTimes(2)
        expect(within(overview).getByRole('button', { name: 'Regenerate' })).toBeTruthy()
        expect(overview.getAttribute('aria-busy')).toBe('false')
      } else {
        expect(
          within(overview).queryByText('Saved by the batch without another inference')
        ).toBeNull()
        expect(overviewRequest).toHaveBeenCalledTimes(1)
      }
      expect(overviewRequest.mock.calls.every(([request]) => request.mode === 'read')).toBe(true)
    }
  )

  it.each(['failed', 'pending'] as const)(
    'restores the manual overview action after an observed running batch reference becomes %s',
    async (status) => {
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) =>
        request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
      )
      get.mockResolvedValue(libraryItem)
      const job: OverviewBatch = {
        id: '00000000-0000-4000-8000-000000000000',
        paused: true,
        rows: [
          {
            request: {
              itemId: libraryItem.id,
              expectedSourceKey: literatureOverviewSource(libraryItem).key,
              language: 'en'
            },
            status: 'running'
          }
        ]
      }
      vi.mocked(window.api.literature.overviewBatch).mockImplementation(async () =>
        structuredClone(job)
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByRole('button', { name: libraryItem.item.title }))
      const overview = await screen.findByRole('region', { name: 'Paper overview' })
      expect(
        await within(overview).findByRole('button', { name: 'Generating overview…' })
      ).toHaveProperty('disabled', true)
      job.rows[0].status = status
      expect(
        await within(overview).findByRole(
          'button',
          { name: 'Generate overview' },
          { timeout: 2500 }
        )
      ).toHaveProperty('disabled', false)
      expect(overview.getAttribute('aria-busy')).toBe('false')
    }
  )

  it('expands only the active citation graph inside the real detail dialog and restores the list owner', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    vi.mocked(window.api.literature.related).mockImplementation(async (request) => ({
      itemId: request.itemId,
      metadataRevision: request.expectedMetadataRevision,
      direction: request.direction,
      provider: 'europe-pmc',
      state: 'ready',
      records: [],
      seed: { paperId: 'europe-pmc:MED:12345678', item: libraryItem.item },
      resolutionToken: '00000000-0000-4000-8000-000000000000'
    }))
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    fireEvent.click(within(detail).getByRole('button', { name: 'References' }))
    await within(detail).findByRole('button', { name: 'Citation graph' })
    expect(detail.querySelector('[data-citation-graph-active]')).toBeNull()
    expect(detail.className).toContain('w-[min(760px,calc(100vw-2rem))]')
    expect(detail.className).toContain(
      'has-[[data-citation-graph-active]]:w-[min(1440px,calc(100vw-2rem))]'
    )
    fireEvent.click(within(detail).getByRole('button', { name: 'Citation graph' }))
    await within(detail).findByRole('group', { name: 'Citation graph' })
    expect(detail.querySelector('[data-citation-graph-active]')).not.toBeNull()
    fireEvent.click(within(detail).getByRole('button', { name: 'List' }))
    expect(detail.querySelector('[data-citation-graph-active]')).toBeNull()
    expect(within(detail).queryByRole('group', { name: 'Citation graph' })).toBeNull()
    expect(within(detail).getByRole('tab', { name: 'References' })).toBeTruthy()
  })

  it('keeps batch details in a dialog and generation in the selection menu', async () => {
    const records = Array.from({ length: 5 }, (_, index) => createLibraryItem(index))
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) =>
      request.scope === 'library' ? { entries: records } : { entries: [] }
    )
    get.mockImplementation(async (id) => records.find((item) => item.id === id))
    vi.mocked(window.api.literature.overviewBatch).mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000000',
      paused: true,
      rows: records.map((item, index) => ({
        request: { itemId: item.id, expectedSourceKey: item.id, language: 'en' },
        status: index === 0 ? 'failed' : 'succeeded',
        issue: index === 0 ? 'source-unavailable' : undefined
      }))
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('button', { name: records[0].item.title })
    expect(screen.queryByRole('button', { name: 'Generate overviews' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Batch overviews' }))
    const batch = screen.getByRole('dialog', { name: 'Batch overviews' })
    expect(within(batch).getAllByRole('listitem')).toHaveLength(5)
    expect(within(batch).queryByRole('button', { name: 'View details' })).toBeNull()
    const savedRow = within(batch).getByRole('button', { name: records[1].item.title })
    expect(savedRow.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(savedRow)
    expect(savedRow.getAttribute('aria-expanded')).toBe('true')
    expect(within(batch).getAllByRole('button', { name: 'View details' })).toHaveLength(1)
    expect(
      within(batch).getByText('Add an abstract or readable full-text PDF to generate an overview.')
    ).toBeTruthy()
    expect(batch.closest('[data-slot="literature-action-rail"]')).toBeNull()
    fireEvent.click(within(batch).getAllByRole('button', { name: 'Close' })[0])
    fireEvent.click(screen.getByLabelText(`Select ${records[0].item.title}`))
    expect(screen.queryByRole('button', { name: 'Generate overviews' })).toBeNull()
    const toolbar = screen
      .getByRole('button', { name: 'Clear selection' })
      .closest('[data-slot="literature-selection-toolbar"]') as HTMLElement
    fireEvent.click(within(toolbar).getByRole('button', { name: 'More actions' }))
    const generate = await screen.findByRole('button', { name: 'Generate overviews' })
    expect(generate).toHaveProperty('disabled', false)
    expect(generate.closest('[data-slot="literature-selection-toolbar"]')).toBeNull()
    fireEvent.click(generate)
    await screen.findByRole('dialog', { name: 'Batch overviews' })
    expect(screen.queryByRole('button', { name: 'Generate overviews' })).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByRole('button', { name: 'Generate overviews' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Batch overviews' }))
    expect(within(screen.getByRole('dialog')).getAllByRole('listitem')).toHaveLength(5)
  })

  describe('reading status', () => {
    const filterUnread = async (): Promise<void> => {
      fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
      fireEvent.click(screen.getByRole('combobox', { name: 'Reading status' }))
      fireEvent.click(screen.getByRole('option', { name: 'Unread' }))
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Reading status' }), { key: 'Escape' })
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({ filter: expect.objectContaining({ readingStatus: 'unread' }) })
        )
      )
    }
    const chooseBatchStatus = async (): Promise<void> => {
      fireEvent.click(screen.getByRole('combobox', { name: 'Set reading status' }))
      fireEvent.click(screen.getByRole('option', { name: 'Read' }))
      await act(async () => {})
    }
    const mockReadingLibrary = (records: LiteratureItemView[]): void => {
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope !== 'library') return { entries: [] }
        const matching = records.filter(
          (item) =>
            (!request.projectId || item.projectIds.includes(request.projectId)) &&
            (!request.filter?.readingStatus ||
              (item.readingStatus ?? 'unread') === request.filter.readingStatus)
        )
        if (request.allItemIds)
          return { entries: [], itemIds: matching.map(({ id }) => id), totalCount: matching.length }
        const offset = request.offset ?? 0
        const end = offset + (request.limit ?? 25)
        return {
          entries: matching.slice(offset, end).map((item) => structuredClone(item)),
          totalCount: matching.length,
          nextOffset: end < matching.length ? end : undefined
        }
      })
      get.mockImplementation(async (id) => structuredClone(records.find((item) => item.id === id)))
      transact.mockImplementation(async (command) => {
        literatureCatalogCommandSchema.parse(command)
        if (command.kind === 'set-reading-status') {
          for (const record of records)
            if (command.itemIds.includes(record.id)) record.readingStatus = command.readingStatus
        }
        return { kind: 'item', itemIds: command.itemIds, state: 'present' }
      })
    }

    it.each([false, true])(
      'edits reading status directly in the table (failure: %s)',
      async (fails) => {
        const records = [structuredClone(libraryItem)]
        mockReadingLibrary(records)
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const write = transact.getMockImplementation()!
        transact.mockImplementation(async (command) => {
          await gate
          if (fails) throw new Error('Write failed')
          return write(command)
        })
        render(<LiteratureLibraryPage />)
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        const name = `Reading status: ${libraryItem.item.title}`
        const select = await screen.findByRole('combobox', { name })
        fireEvent.click(select)
        fireEvent.click(screen.getByRole('option', { name: 'Read' }))
        await waitFor(() => expect(select).toHaveProperty('disabled', true))
        expect(transact).toHaveBeenCalledExactlyOnceWith({
          kind: 'set-reading-status',
          itemIds: ['item-1'],
          readingStatus: 'read'
        })
        expect(screen.queryByRole('dialog')).toBeNull()
        await act(async () => {
          release()
          await gate
        })
        await waitFor(() =>
          expect(screen.getByRole('combobox', { name })).toHaveProperty('disabled', false)
        )
        expect(screen.getByRole('combobox', { name }).textContent).toBe(fails ? 'Unread' : 'Read')
        expect(screen.getByLabelText(`Select ${libraryItem.item.title}`)).toHaveProperty(
          'checked',
          false
        )
        if (fails)
          expect(await screen.findByText('Literature could not be updated.')).not.toBeNull()
      }
    )

    it('upgrades old columns and preserves hidden and reordered reading status across remounts', async () => {
      const key = 'open-science:literature-table-preferences'
      localStorage.setItem(key, JSON.stringify({ order: ['year'], visible: ['year'] }))
      const records = (['unread', 'reading', 'read'] as const).map((readingStatus, index) => ({
        ...createLibraryItem(index + 1),
        readingStatus
      }))
      mockReadingLibrary(records)
      let view = render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByRole('button', { name: records[0].item.title })
      const statusIndex = (): number =>
        screen
          .getAllByRole('columnheader')
          .indexOf(screen.getByRole('columnheader', { name: 'Status' }))
      const statusCells = (): string[] =>
        records.map((record) => {
          const row = screen.getByRole('button', { name: record.item.title }).closest('tr')!
          const cells = within(row).getAllByRole('cell')
          expect(cells).toHaveLength(screen.getAllByRole('columnheader').length)
          return cells[statusIndex()].textContent!
        })
      expect(statusIndex()).toBe(3)
      expect(statusCells()).toEqual(['Unread', 'Reading', 'Read'])
      expect(screen.queryByRole('columnheader', { name: 'Rating' })).toBeNull()
      const shownWidth = screen.getByRole('table').style.minWidth
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
      fireEvent.click(screen.getByRole('button', { name: 'Status: Hide column' }))
      expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull()
      expect(screen.getByRole('table').style.minWidth).not.toBe(shownWidth)
      view.unmount()
      view = render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByRole('button', { name: records[0].item.title })
      expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
      fireEvent.click(screen.getByRole('button', { name: 'Status: Show column' }))
      fireEvent.keyDown(screen.getByRole('button', { name: 'Move Status' }), {
        key: 'ArrowDown'
      })
      expect(statusIndex()).toBe(4)
      expect(statusCells()).toEqual(['Unread', 'Reading', 'Read'])
      view.unmount()
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByRole('button', { name: records[0].item.title })
      expect(statusIndex()).toBe(4)
      expect(statusCells()).toEqual(['Unread', 'Reading', 'Read'])
    })

    it('shows the default status and saves a single status without replacing concurrent metadata', async () => {
      const records = [structuredClone(libraryItem)]
      mockReadingLibrary(records)
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      expect(await screen.findByText('Unread')).not.toBeNull()
      const headers = screen.getAllByRole('columnheader')
      const statusColumn = headers.indexOf(screen.getByRole('columnheader', { name: 'Status' }))
      const row = screen.getByRole('button', { name: libraryItem.item.title }).closest('tr')!
      const cells = within(row).getAllByRole('cell')
      expect(cells).toHaveLength(headers.length)
      expect(cells[statusColumn].textContent).toBe('Unread')
      expect(cells[statusColumn - 1].textContent).toBe(libraryItem.item.title)
      const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
      const select = within(dialog).getByRole('combobox', { name: 'Reading status' })
      expect(select.textContent).toBe('Unread')
      records[0].item = {
        ...records[0].item,
        title: 'Concurrent metadata title',
        personalNote: 'Keep this note'
      }
      records[0].metadataRevision = 2
      fireEvent.click(select)
      fireEvent.click(screen.getByRole('option', { name: 'Reading' }))
      await waitFor(() => expect(select.textContent).toBe('Reading'))
      expect(transact).toHaveBeenCalledExactlyOnceWith({
        kind: 'set-reading-status',
        itemIds: ['item-1'],
        readingStatus: 'reading'
      })
      expect(
        within(dialog).getByRole('heading', { name: 'Concurrent metadata title' })
      ).not.toBeNull()
      expect(records[0].metadataRevision).toBe(2)
      expect(records[0].item.personalNote).toBe('Keep this note')
    })

    it.each(['write', 'readback'] as const)(
      'shows a single reading status %s failure inside the detail',
      async (phase) => {
        const records = [structuredClone(libraryItem)]
        mockReadingLibrary(records)
        render(<LiteratureLibraryPage />)
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        if (phase === 'write')
          transact.mockRejectedValueOnce(new Error('Status could not be saved'))
        else get.mockRejectedValueOnce(new Error('Readback failed'))
        const select = within(dialog).getByRole('combobox', { name: 'Reading status' })
        fireEvent.click(select)
        fireEvent.click(screen.getByRole('option', { name: 'Reading' }))
        const error = await within(dialog).findByRole('alert')
        expect(error.textContent).toContain(
          phase === 'write'
            ? 'Literature could not be updated.'
            : 'The reference was saved, but could not be reloaded.'
        )
        await waitFor(() => expect(select.hasAttribute('disabled')).toBe(false))
        expect(select.textContent).toBe('Unread')
        expect(records[0].readingStatus).toBe(phase === 'write' ? undefined : 'reading')
      }
    )

    it('resets pagination when reading status changes or filters are cleared', async () => {
      const records = Array.from({ length: 30 }, (_, index) => ({
        ...createLibraryItem(index),
        readingStatus: index < 5 ? ('read' as const) : ('unread' as const)
      }))
      mockReadingLibrary(records)
      renderLibraryWithColumn('readingStatus')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
      await screen.findByText('Reference 29')
      await filterUnread()
      await screen.findByText('Reference 5')
      expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, filter: {} }))
      )
    })

    it('rechecks a mixed page and includes the off-page match in the batch', async () => {
      const records = Array.from({ length: 26 }, (_, index) => createLibraryItem(index))
      mockReadingLibrary(records)
      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const header = await screen.findByLabelText<HTMLInputElement>('Select all references')
      fireEvent.click(header)
      fireEvent.click(allMatchingButton(26))
      const rows = screen.getAllByLabelText<HTMLInputElement>(/^Select Reference \d+$/)
      fireEvent.click(rows[1]!)
      fireEvent.click(rows[4]!, { shiftKey: true })
      expect(rows.filter((row) => row.checked)).toHaveLength(21)
      expect(screen.getByText('22 selected')).not.toBeNull()
      expect(header.indeterminate).toBe(true)

      fireEvent.click(header)
      expect(rows.filter((row) => row.checked)).toHaveLength(25)
      expect(header.checked).toBe(true)
      expect(header.indeterminate).toBe(false)
      expect(screen.getByText('26 selected')).not.toBeNull()
      await chooseBatchStatus()
      expect(transact).toHaveBeenCalledExactlyOnceWith({
        kind: 'set-reading-status',
        itemIds: records.map(({ id }) => id),
        readingStatus: 'read'
      })
    })

    it('clears all matching references on explicit clear or page navigation', async () => {
      mockReadingLibrary(Array.from({ length: 26 }, (_, index) => createLibraryItem(index)))
      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const header = await screen.findByLabelText<HTMLInputElement>('Select all references')
      fireEvent.click(header)
      fireEvent.click(allMatchingButton(26))
      fireEvent.click(screen.getByLabelText('Select Reference 0'))
      fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
      expect(header.indeterminate).toBe(false)
      expect(header.checked).toBe(false)
      expect(screen.queryByText(/ selected$/)).toBeNull()

      fireEvent.click(header)
      fireEvent.click(allMatchingButton(26))
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
      expect(await screen.findByLabelText('Select Reference 25')).toHaveProperty('checked', false)
      expect(screen.queryByText(/ selected$/)).toBeNull()
    })

    it('snapshots all filtered targets before batching and preserves excluded references', async () => {
      const records = Array.from({ length: 225 }, (_, index) => createLibraryItem(index))
      mockReadingLibrary(records)
      renderLibraryWithColumn('readingStatus')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText('Reference 0')
      await filterUnread()
      fireEvent.click(await screen.findByLabelText('Select all references'))
      fireEvent.click(allMatchingButton(225))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select Reference 0' }))
      await chooseBatchStatus()
      await waitFor(() => expect(screen.queryByText('224 selected')).toBeNull())
      const writes = transact.mock.calls
        .map(([command]) => command)
        .filter((command) => command.kind === 'set-reading-status')
      expect(writes.map((command) => command.itemIds.length)).toEqual([200, 24])
      expect(writes.flatMap((command) => command.itemIds)).toEqual(
        records.slice(1).map(({ id }) => id)
      )
      expect(records[0].readingStatus).toBeUndefined()
      expect(records.slice(1).every((record) => record.readingStatus === 'read')).toBe(true)
      const snapshotIndex = search.mock.calls.findIndex(([request]) => request.allItemIds)
      expect(search.mock.invocationCallOrder[snapshotIndex]).toBeLessThan(
        transact.mock.invocationCallOrder[0]
      )
      expect(search.mock.calls.filter(([request]) => request.allItemIds)).toHaveLength(1)
      expect(await screen.findByText('Unread')).not.toBeNull()
    })

    it('keeps only the failed reading status batch selected for retry', async () => {
      const records = Array.from({ length: 225 }, (_, index) => createLibraryItem(index))
      mockReadingLibrary(records)
      const write = transact.getMockImplementation()!
      let failed = false
      transact.mockImplementation(async (command) => {
        if (
          command.kind === 'set-reading-status' &&
          command.itemIds.includes('item-224') &&
          !failed
        ) {
          failed = true
          throw new Error('Second batch failed')
        }
        return write(command)
      })
      renderLibraryWithColumn('readingStatus')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText('Reference 0')
      await filterUnread()
      fireEvent.click(await screen.findByLabelText('Select all references'))
      fireEvent.click(allMatchingButton(225))
      await chooseBatchStatus()
      await screen.findByText('25 selected')
      await screen.findByText('Literature could not be updated.')
      await chooseBatchStatus()
      await waitFor(() => expect(screen.queryByText('25 selected')).toBeNull())
      const writes = transact.mock.calls
        .map(([command]) => command)
        .filter((command) => command.kind === 'set-reading-status')
      expect(writes.map((command) => command.itemIds.length)).toEqual([200, 25, 25])
      expect(writes[2].itemIds).toEqual(records.slice(200).map(({ id }) => id))
    })

    it.each([false, true])(
      'locks selection and pagination until a reading status write settles (failure: %s)',
      async (fails) => {
        const records = Array.from({ length: 30 }, (_, index) => createLibraryItem(index))
        mockReadingLibrary(records)
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const write = transact.getMockImplementation()!
        transact.mockImplementation(async (command) => {
          if (command.kind === 'set-reading-status') {
            await gate
            if (fails) throw new Error('Write failed')
          }
          return write(command)
        })
        renderLibraryWithColumn('readingStatus')
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        const selected = await screen.findByLabelText('Select Reference 0')
        fireEvent.click(selected)
        await chooseBatchStatus()
        await waitFor(() => expect(transact).toHaveBeenCalledOnce())
        const rowActions = within(selected.closest('tr')!).getByRole('button', {
          name: 'More actions'
        })
        expect.soft(rowActions).toHaveProperty('disabled', true)
        expect(selected).toHaveProperty('disabled', true)
        expect(screen.getByLabelText('Select all references')).toHaveProperty('disabled', true)
        expect(
          screen.getByRole('button', { name: 'Next page' }).closest('fieldset')
        ).toHaveProperty('disabled', true)
        await act(async () => {
          release()
          await gate
        })
        await waitFor(() => expect(selected).toHaveProperty('disabled', false))
        expect(rowActions).toHaveProperty('disabled', false)
        expect(screen.getByLabelText('Select all references')).toHaveProperty('disabled', false)
        expect(
          screen.getByRole('button', { name: 'Next page' }).closest('fieldset')
        ).toHaveProperty('disabled', false)
        if (fails) {
          expect(selected).toHaveProperty('checked', true)
          expect(screen.getByText('1 selected')).not.toBeNull()
        } else {
          expect(selected).toHaveProperty('checked', false)
          expect(screen.queryByText('1 selected')).toBeNull()
        }
      }
    )

    it.each(['selection read', 'first write'] as const)(
      'rejects old reading status work after a scope round trip during %s',
      async (phase) => {
        const records = Array.from({ length: 225 }, (_, index) => createLibraryItem(index))
        mockReadingLibrary(records)
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const read = search.getMockImplementation()!
        search.mockImplementation(async (request) => {
          if (phase === 'selection read' && request.allItemIds) await gate
          return read(request)
        })
        const write = transact.getMockImplementation()!
        transact.mockImplementation(async (command) => {
          if (phase === 'first write' && command.kind === 'set-reading-status') await gate
          return write(command)
        })
        renderLibraryWithColumn('readingStatus')
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        fireEvent.click(await screen.findByLabelText('Select all references'))
        fireEvent.click(allMatchingButton(225))
        await chooseBatchStatus()
        if (phase === 'first write') await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
        fireEvent.click(screen.getByRole('button', { name: 'Retrieval research' }))
        await screen.findByRole('heading', { name: 'Retrieval research' })
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        await screen.findByText('Reference 0')
        await act(async () => {
          release()
          await gate
        })
        await waitFor(() =>
          expect(
            screen.getByRole('button', { name: /^Filters/ }).closest('fieldset')?.disabled
          ).not.toBe(true)
        )
        expect(
          transact.mock.calls.filter(([command]) => command.kind === 'set-reading-status')
        ).toHaveLength(phase === 'selection read' ? 0 : 1)
        expect(screen.queryByText('Literature could not be updated.')).toBeNull()
      }
    )
  })

  it('opens All references for an explicit user-level Literature section intent', async () => {
    search.mockImplementation(async ({ scope }: { scope?: string }) =>
      scope === 'library' ? { entries: [libraryItem], totalCount: 1 } : { entries: [] }
    )
    useNavigationStore.setState({ pendingLiteratureLibrarySection: 'library' })

    render(<LiteratureLibraryPage />)

    expect(await screen.findByRole('heading', { name: 'All references' })).not.toBeNull()
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'library' }))
    )
    expect(useNavigationStore.getState().pendingLiteratureLibrarySection).toBeUndefined()
  })

  it('imports a Workspace PDF through the existing metadata dialog into its Project without re-uploading', async () => {
    const source = {
      kind: 'upload-version' as const,
      projectId: 'project-1',
      sessionId: 'session-1',
      sourceFileId: 'upload-1',
      versionId: 'version-1',
      checksum: 'a'.repeat(64),
      name: 'workspace-paper.pdf',
      path: 'upload-version:version-1'
    }
    useNavigationStore.getState().openProjectLiterature('project-1', 'user', { pdf: source })
    vi.mocked(window.api.literature.addPdf).mockResolvedValue({ item: libraryItem })
    render(<LiteratureLibraryPage />)
    expect(await screen.findByRole('dialog', { name: 'Import PDF' })).not.toBeNull()
    const title = await screen.findByLabelText('Title')
    expect((title as HTMLInputElement).value).toBe('workspace paper')
    expect(extractLiteraturePdfDraft).toHaveBeenCalledWith(
      expect.objectContaining({ api: window.api }),
      source,
      expect.anything(),
      expect.any(Function)
    )
    expect(window.api.literature.addPdf).not.toHaveBeenCalled()
    fireEvent.change(title, { target: { value: 'Reviewed Workspace paper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(window.api.literature.addPdf).toHaveBeenCalledWith({
        source,
        itemId: libraryItem.id,
        operationId: expect.any(String)
      })
    )
    expect(transact).toHaveBeenCalledWith({
      kind: 'create-item',
      item: expect.objectContaining({ title: 'Reviewed Workspace paper' })
    })
    expect(transact).toHaveBeenCalledWith({
      kind: 'set-project-item',
      projectId: 'project-1',
      itemId: libraryItem.id,
      included: true,
      source: 'library'
    })
    expect(transact.mock.calls.some(([command]) => command.kind === 'set-collection-item')).toBe(
      false
    )
    expect(stageLocalFile).not.toHaveBeenCalled()
    expect(importPdf).not.toHaveBeenCalled()
    expect(deleteUpload).not.toHaveBeenCalled()
    expect(useNavigationStore.getState().pendingLiteraturePdfImport).toBeUndefined()
  })

  it.each(['home', 'deleted', 'archived'] as const)('returns Home for a %s origin', (kind) => {
    useNavigationStore.setState({ activeProjectId: kind === 'home' ? undefined : 'project-1' })
    if (kind === 'deleted') useProjectStore.setState({ projects: [] })
    if (kind === 'archived')
      useProjectStore.setState({
        projects: useProjectStore
          .getState()
          .projects.map((project) => ({ ...project, archivedAt: 2 }))
      })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }))
    expect(useNavigationStore.getState()).toMatchObject({
      view: 'home',
      activeProjectId: undefined
    })
  })

  it.each(['Edit metadata', 'New collection'])(
    'preserves the %s draft when Escape cancels composition',
    async (action) => {
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      if (action === 'Edit metadata') {
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        await openMenu(screen.getByRole('button', { name: 'More actions' }))
        fireEvent.click(screen.getByRole('menuitem', { name: action }))
      } else {
        fireEvent.click(screen.getByRole('button', { name: action }))
      }
      const dialog = screen.getByRole('dialog')
      const input = within(dialog).getByLabelText(action === 'Edit metadata' ? 'Title' : 'Name')
      fireEvent.change(input, { target: { value: 'Existing draft' } })
      fireEvent.compositionStart(input)
      // Move beyond the unrelated child-menu dismissal grace period.
      vi.useFakeTimers()
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000)
        })
        fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
        expect(transact).not.toHaveBeenCalled()
        expect(screen.queryByRole('dialog')).toBe(dialog)
        expect((input as HTMLInputElement).value).toBe('Existing draft')
        fireEvent.compositionEnd(input)
        fireEvent.keyDown(input, { key: 'Escape', isComposing: false })
        expect(screen.queryByRole('dialog')).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('waits for an explicit Enter after metadata identifier composition before querying', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    await openMenu(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
    const input = screen.getByRole('textbox', { name: 'DOI' })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false })
    expect(completeMetadata).not.toHaveBeenCalled()
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: '10.1234/zhong' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(completeMetadata).not.toHaveBeenCalled()
    expect(transact).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false })
    expect(screen.getByRole('button', { name: 'Search', hidden: true }).matches(':disabled')).toBe(
      true
    )
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false })
    await waitFor(() =>
      expect(completeMetadata).toHaveBeenCalledExactlyOnceWith({
        mode: 'preview',
        itemId: libraryItem.id,
        identifier: { scheme: 'doi', value: '10.1234/zhong' }
      })
    )
  })

  it.each([
    ['zhong', '中文'],
    ['にほん', '日本'],
    ['ㅎ', '한']
  ])('defers catalog search until composition ends: %s → %s', async (intermediate, final) => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'library' }))
    )
    const input = screen.getByLabelText('Search references')
    vi.useFakeTimers()
    try {
      search.mockClear()
      fireEvent.compositionStart(input)
      fireEvent.change(input, { target: { value: intermediate } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(301)
      })
      expect(search).not.toHaveBeenCalledWith(expect.objectContaining({ query: intermediate }))
      fireEvent.compositionEnd(input, { data: final, target: { value: final } })
      // Some browsers send a final input/change after compositionend.
      fireEvent.change(input, { target: { value: final } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(299)
      })
      expect(search).not.toHaveBeenCalledWith(expect.objectContaining({ query: final }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'library', query: final })
      )
      expect(search.mock.calls.filter(([request]) => request.query === final)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['中文', ''])(
    'keeps selection aligned with a composition-end-only search value: %s',
    async (final) => {
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText(libraryItem.item.title)
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all references' }))
      expect(screen.queryByText('1 selected')).not.toBeNull()
      const input = screen.getByLabelText('Search references')
      fireEvent.compositionStart(input)
      fireEvent.compositionEnd(input, { data: final, target: { value: final } })
      if (final) expect(screen.queryByText('1 selected')).toBeNull()
      else expect(screen.queryByText('1 selected')).not.toBeNull()
    }
  )

  it('cancels a pending catalog search when composition starts before another change', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'library' }))
    )
    const input = screen.getByLabelText('Search references')
    vi.useFakeTimers()
    try {
      search.mockClear()
      fireEvent.change(input, { target: { value: 'draft' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      fireEvent.compositionStart(input)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(301)
      })
      expect(search).not.toHaveBeenCalledWith(expect.objectContaining({ query: 'draft' }))
      fireEvent.compositionEnd(input)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(301)
      })
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'library', query: 'draft' })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['committed', 'pending'] as const)(
    'clears the catalog search and its %s draft without a stale debounce restoring it',
    async (phase) => {
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'library' }))
      )
      if (phase === 'pending') {
        fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
        fireEvent.change(screen.getByLabelText('From year'), { target: { value: '2020' } })
        await waitFor(() =>
          expect(search).toHaveBeenCalledWith(
            expect.objectContaining({ filter: expect.objectContaining({ yearFrom: 2020 }) })
          )
        )
        fireEvent.keyDown(screen.getByLabelText('From year'), { key: 'Escape' })
      }
      const input = screen.getByLabelText('Search references') as HTMLInputElement
      vi.useFakeTimers()
      try {
        fireEvent.change(input, { target: { value: 'missing' } })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(phase === 'committed' ? 301 : 200)
        })
        fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
        expect(input.value).toBe('')
        expect(screen.getByLabelText('Search references')).toBe(input)
        search.mockClear()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(301)
        })
        expect(search).not.toHaveBeenCalledWith(expect.objectContaining({ query: 'missing' }))
        fireEvent.change(input, { target: { value: 'new search' } })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(300)
        })
        expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'new search' }))
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('keeps a newer search draft when its own earlier commit is acknowledged', async () => {
    const commit = vi.fn()
    const props = { resetRevision: 0, onCommit: commit, onDraftChange: vi.fn() }
    const { rerender } = render(<LiteratureSearchInput initialValue="" {...props} />)
    const input = screen.getByLabelText('Search references') as HTMLInputElement
    vi.useFakeTimers()
    try {
      fireEvent.change(input, { target: { value: 'first' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(commit).toHaveBeenCalledExactlyOnceWith('first')
      fireEvent.change(input, { target: { value: 'newer' } })
      rerender(<LiteratureSearchInput initialValue="first" {...props} />)
      expect(input.value).toBe('newer')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(commit).toHaveBeenLastCalledWith('newer')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets a composing search draft even when the owner query is already empty', async () => {
    const commit = vi.fn()
    const props = { initialValue: '', onCommit: commit, onDraftChange: vi.fn() }
    const { rerender } = render(<LiteratureSearchInput resetRevision={0} {...props} />)
    const input = screen.getByLabelText('Search references') as HTMLInputElement
    vi.useFakeTimers()
    try {
      fireEvent.compositionStart(input)
      fireEvent.change(input, { target: { value: 'zhong' } })
      rerender(<LiteratureSearchInput resetRevision={1} {...props} />)
      expect(input.value).toBe('')
      fireEvent.compositionEnd(input)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(commit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['focus', 'visibility', 'scope return', 'remount'] as const)(
    'reads externally committed references after %s',
    async (recovery) => {
      const original = {
        ...libraryItem,
        item: { ...libraryItem.item, title: 'Original from server' }
      }
      let records = [original]
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
        entries: request.scope === 'library' ? records : [],
        totalCount: request.scope === 'library' ? records.length : 0
      }))
      const mounted = render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText('Original from server')
      const libraryQueries = (): number =>
        search.mock.calls.filter(([request]) => request.scope === 'library' && !request.allItemIds)
          .length
      const before = libraryQueries()
      records = [
        {
          ...original,
          metadataRevision: 2,
          item: { ...original.item, title: 'Updated by another client' }
        },
        {
          ...original,
          id: 'external-new-item',
          item: { ...original.item, title: 'Added by another client' }
        }
      ]
      if (recovery === 'remount') {
        mounted.unmount()
        render(<LiteratureLibraryPage />)
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      } else {
        await act(async () => {
          if (recovery !== 'visibility') window.dispatchEvent(new Event('focus'))
          if (recovery !== 'focus') document.dispatchEvent(new Event('visibilitychange'))
        })
        if (recovery === 'scope return') {
          fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
          await screen.findByRole('heading', { name: 'Inbox' })
          fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        }
      }
      await waitFor(() => expect(libraryQueries()).toBeGreaterThan(before))
      expect(await screen.findByText('Updated by another client')).not.toBeNull()
      expect(await screen.findByText('Added by another client')).not.toBeNull()
      expect(screen.queryByText('Original from server')).toBeNull()
    }
  )

  it('trashes all 26 members despite an update between target reads', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { createProjectDbClient } = await import('../../../../main/projects/prisma-client')
    const { migrateApplicationDatabase } =
      await import('../../../../main/database/migration-service')
    const { LiteratureCatalog } = await import('../../../../main/literature/catalog')
    const root = await mkdtemp(join(tmpdir(), 'literature-batch-membership-'))
    const client = createProjectDbClient(root)
    let recordWrite!: (result: Promise<unknown>) => void
    const written = new Promise<unknown>((resolve) => {
      recordWrite = resolve
    })
    try {
      await migrateApplicationDatabase(client)
      const catalog = new LiteratureCatalog(async () => client)
      const { itemIds } = await catalog.importItems(
        Array.from({ length: 26 }, (_, index) => ({
          ...libraryItem.item,
          title: `Member ${index}`,
          identifiers: []
        }))
      )
      const initial = await catalog.search({ scope: 'library', sortBy: 'updated', limit: 100 })
      const lastId = (initial.entries[25] as LiteratureItemView).id
      let resolving = false
      let edited = false
      const edit = async (): Promise<void> => {
        edited = true
        const view = (await catalog.get(lastId))!
        await catalog.transact({
          kind: 'update-item',
          itemId: lastId,
          expectedMetadataRevision: view.metadataRevision,
          item: { ...view.item, abstract: 'Concurrent metadata edit' }
        })
      }
      // Use the actual catalog API, bypassing the legacy fixture pagination adapter.
      window.api.literature.search = async (request) => {
        if (resolving && !edited && request.scope === 'library' && request.offset === 25)
          await edit()
        const page = await catalog.search(request)
        if (resolving && !edited && request.allItemIds) await edit()
        return page
      }
      transact.mockImplementation((command) => {
        const operation = (async () => {
          const result = await catalog.transact(command)
          // Model a slow IPC response after the real SQLite write has committed.
          await new Promise((resolve) => setTimeout(resolve, 1500))
          return result
        })()
        recordWrite(operation)
        return operation
      })
      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByLabelText('Select all references'))
      fireEvent.click(allMatchingButton(26))
      resolving = true
      await openMenu(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
      await written
      await waitFor(() => expect(screen.queryByText('26 selected')).toBeNull())
      expect(edited).toBe(true)
      const deleted = await client.literatureItem.findMany({ where: { deletedAt: { not: null } } })
      expect(deleted.map(({ id }) => id).sort()).toEqual([...itemIds].sort())
      expect(await client.literatureItem.count({ where: { deletedAt: null } })).toBe(0)
    } finally {
      await Promise.allSettled(transact.mock.results.map(({ value }) => value))
      cleanup()
      await client.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  }, 120000)

  it('isolates full rows during selection and cloned IPC refreshes in a 1,029-reference library', async () => {
    localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ order: [], visible: ['year'] })
    )
    let rows = Array.from({ length: 50 }, (_, i) => ({
      ...structuredClone(libraryItem),
      id: `render-${i}`,
      item: { ...structuredClone(libraryItem.item), title: `Render fixture ${i}` }
    }))
    search.mockImplementation(async ({ scope }) =>
      scope === 'library'
        ? { entries: structuredClone(rows), totalCount: 1029, nextOffset: 50 }
        : { entries: [] }
    )
    vi.mocked(window.api.literature.journals).mockImplementation(async (request) =>
      request.action === 'list'
        ? {
            datasets: [
              {
                id: 'stable',
                source: 'Stable metadata',
                year: 2031,
                revision: 1,
                count: 50,
                importedAt: 1,
                fields: [{ id: 'score', label: 'Score', kind: 'number', colors: {}, visible: true }]
              }
            ]
          }
        : { matches: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('button', { name: 'Render fixture 0' })
    await act(async () => {})
    rowTitleRenders.clear()
    fireEvent.click(screen.getByLabelText('Select Render fixture 0'))
    expect([...rowTitleRenders.values()].reduce((a, b) => a + b, 0)).toBe(0)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect([...rowTitleRenders.values()].reduce((a, b) => a + b, 0)).toBe(0)
    await act(async () => {
      window.dispatchEvent(new Event('open-science:web-events-open'))
    })
    expect([...rowTitleRenders.values()].reduce((a, b) => a + b, 0)).toBe(0)
    rows = rows.map((entry, i) =>
      i === 3
        ? {
            ...entry,
            item: { ...entry.item, issuedYear: 2030 },
            metadataRevision: entry.metadataRevision + 1
          }
        : entry
    )
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect([...rowTitleRenders.entries()]).toEqual([['Render fixture 3', 1]])
    expect(screen.getByText('2030')).toBeTruthy()
  })

  it.each([false, true])(
    'finishes accepted queued decisions after switching collections, retry: %s',
    async (retry) => {
      const collections = ['Alpha', 'Beta'].map((name) => ({
        id: name,
        name,
        revision: 1,
        description: '',
        itemCount: 2,
        createdAt: 1,
        updatedAt: 1,
        smart: true
      }))
      const rows = [0, 1].map((i) => ({
        ...structuredClone(libraryItem),
        id: `queue-${i}`,
        item: { ...libraryItem.item, title: `Smart trial ${i}` },
        smartDecision: {
          id: `queue-${i}`,
          title: `Smart trial ${i}`,
          verdict: 'match',
          decisionSource: 'ai'
        }
      }))
      const view = {
        configured: true,
        sourceAvailable: true,
        scope: { kind: 'library' },
        counts: { match: 2, review: 0, 'no-match': 0, pending: 0 },
        total: 2,
        matches: 2,
        pending: 0,
        overrides: 0,
        rows: rows.map((row) => row.smartDecision)
      }
      search.mockImplementation(async ({ scope }) =>
        scope === 'collections'
          ? { entries: collections }
          : scope === 'library'
            ? { entries: structuredClone(rows), totalCount: 2 }
            : { entries: [] }
      )
      const completions: Array<(value: unknown) => void> = []
      const failures: Array<(error: Error) => void> = []
      transact.mockImplementation((command) =>
        command.action === 'override'
          ? new Promise((resolve, reject) => {
              completions.push(resolve)
              failures.push(reject)
            })
          : Promise.resolve({
              kind: 'collection',
              id: command.collectionId,
              smart: structuredClone(view)
            })
      )
      useNavigationStore.setState({ pendingLiteratureCollectionId: 'Alpha' })
      render(<LiteratureLibraryPage />)
      await screen.findByRole('button', { name: 'Smart trial 0' })
      for (const i of [0, 1])
        fireEvent.click(
          within(screen.getByRole('button', { name: `Smart trial ${i}` }).closest('tr')!).getByRole(
            'button',
            { name: 'Exclude' }
          )
        )
      await waitFor(() => expect(completions).toHaveLength(1))
      fireEvent.click(screen.getByRole('button', { name: /^Beta/ }))
      await screen.findAllByRole('heading', { name: 'Beta' })
      await act(async () =>
        completions[0]({
          kind: 'collection',
          id: 'Alpha',
          smart: { ...view, counts: { ...view.counts, match: 1 } }
        })
      )
      await waitFor(() => expect(completions).toHaveLength(2))
      expect(
        transact.mock.calls
          .filter(([c]) => c.action === 'override')
          .map(([c]) => [c.collectionId, c.itemId])
      ).toEqual([
        ['Alpha', 'queue-0'],
        ['Alpha', 'queue-1']
      ])
      if (retry) {
        await act(async () => failures[1](new Error('write unavailable')))
        await screen.findByText('The decision could not be saved in Alpha.')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(completions).toHaveLength(3))
        expect(
          transact.mock.calls.filter(([c]) => c.action === 'override').at(-1)?.[0]
        ).toMatchObject({ collectionId: 'Alpha', itemId: 'queue-1' })
      }
      await act(async () =>
        completions[retry ? 2 : 1]({
          kind: 'collection',
          id: 'Alpha',
          smart: { ...view, counts: { ...view.counts, match: 0 } }
        })
      )
      expect(screen.getAllByRole('heading', { name: 'Beta' })).toHaveLength(2)
      expect(within(screen.getByRole('button', { name: /^Alpha/ })).getByText('0')).toBeTruthy()
      expect(screen.queryByText('1 selected')).toBeNull()
    }
  )

  it('ignores an old panel startup receipt after returning to the same collection', async () => {
    const collections = ['Alpha', 'Beta'].map((id) => ({
      id,
      name: id,
      description: '',
      revision: 1,
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1,
      smart: true
    }))
    const view: SmartCollectionView = {
      configured: true,
      sourceAvailable: true,
      sourceName: '',
      scope: { kind: 'library' },
      counts: { match: 0, review: 0, 'no-match': 0, pending: 0 },
      total: 0,
      matches: 0,
      pending: 0,
      overrides: 0,
      rows: []
    }
    const pending: Array<(value: unknown) => void> = []
    const persisted: { receipt?: LiteratureCatalogReceipt } = {}
    search.mockImplementation(async ({ scope }) => ({
      entries: scope === 'collections' ? collections : [],
      totalCount: 0
    }))
    transact.mockImplementation(async (command) => {
      if (command.action === 'refresh') return new Promise((resolve) => pending.push(resolve))
      if (command.kind === 'read-smart-run-progress')
        return {
          kind: 'collection',
          id: command.collectionId,
          smartRunProgress: {
            runId: command.runId,
            state: 'running',
            total: 0,
            done: 0,
            counts: { match: 0, review: 0, noMatch: 0, pending: 0, error: 0, unavailable: 0 },
            candidates: [],
            outcomes: []
          }
        }
      return (
        persisted.receipt ?? {
          kind: 'collection',
          id: command.collectionId,
          smart: structuredClone(view)
        }
      )
    })
    useNavigationStore.setState({ pendingLiteratureCollectionId: 'Alpha' })
    render(<LiteratureLibraryPage />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Update collection' }, { timeout: 5000 })
    )
    await waitFor(() => expect(pending).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /^Beta/ }))
    await screen.findByRole('button', { name: 'Update collection' }, { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }))
    await screen.findByRole('button', { name: 'Update collection' }, { timeout: 5000 })
    expect(screen.queryByRole('region', { name: 'Screening process' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Update collection' }))
    await waitFor(() => expect(pending).toHaveLength(2))
    const receipt = (id: string): LiteratureCatalogReceipt => ({
      kind: 'collection',
      id: 'Alpha',
      smart: {
        ...view,
        run: {
          id,
          kind: 'refresh',
          state: 'running',
          done: 0,
          total: 0,
          inputTokens: 0,
          outputTokens: 0,
          usageIncomplete: false,
          updatedAt: 1
        }
      }
    })
    await act(async () => pending[0](receipt('old-run')))
    expect(
      within(screen.getByRole('region', { name: 'Screening process' })).getByText('Loading…')
    ).toBeTruthy()
    persisted.receipt = receipt('new-run')
    await act(async () => pending[1](persisted.receipt))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'read-smart-run-progress',
        collectionId: 'Alpha',
        runId: 'new-run'
      })
    )
    expect(
      within(screen.getByRole('region', { name: 'Screening process' })).queryByText('Loading…')
    ).toBeNull()
  })

  it.each([false, true])(
    'keeps manual decisions row-local with refresh failure: %s',
    async (refreshFailed) => {
      const collection = {
        id: 'smart-test',
        revision: 1,
        name: 'Smart trials',
        description: '',
        itemCount: 100,
        createdAt: 1,
        updatedAt: 1,
        smart: true
      }
      const rows = Array.from({ length: 100 }, (_, i) => ({
        ...structuredClone(libraryItem),
        id: `smart-${i}`,
        item: { ...libraryItem.item, title: `Smart trial ${i}` },
        smartDecision: {
          id: `smart-${i}`,
          title: `Smart trial ${i}`,
          verdict: 'match',
          decisionSource: 'ai'
        }
      }))
      const view = {
        configured: true,
        sourceAvailable: true,
        scope: { kind: 'library' },
        counts: { match: 100, review: 0, 'no-match': 0, pending: 0 },
        total: 100,
        matches: 100,
        pending: 0,
        overrides: 0,
        rows: rows.map((row) => row.smartDecision)
      }
      let delayReads = false
      let staleCollections!: (value: unknown) => void
      let stalePanel!: (value: unknown) => void
      search.mockImplementation(async ({ scope }) =>
        scope === 'collections' && delayReads
          ? new Promise((resolve) => {
              staleCollections = resolve
            })
          : scope === 'collections'
            ? { entries: [collection] }
            : scope === 'library'
              ? { entries: structuredClone(rows), totalCount: 100 }
              : { entries: [] }
      )
      let complete!: (value: unknown) => void
      transact.mockImplementation((command) =>
        command.action === 'read' && delayReads
          ? new Promise((resolve) => {
              stalePanel = resolve
            })
          : command.action === 'override'
            ? new Promise((resolve) => {
                complete = resolve
              })
            : Promise.resolve({
                kind: 'collection',
                id: collection.id,
                smart: structuredClone(view)
              })
      )
      useNavigationStore.setState({ pendingLiteratureCollectionId: collection.id })
      renderLibraryWithColumn('year')
      // Scope role queries to the relevant row instead of computing names for 100 rows.
      const first = (await screen.findByText('Smart trial 0')).closest('tr')!
      await act(async () => {})
      const second = screen.getByText('Smart trial 1').closest('tr')!
      expect(within(first).getByRole('button', { name: 'Smart trial 0' })).toBeTruthy()
      expect(within(second).getByRole('button', { name: 'Smart trial 1' })).toBeTruthy()
      delayReads = true
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => {
        expect(staleCollections).toBeTypeOf('function')
        expect(stalePanel).toBeTypeOf('function')
      })
      delayReads = false
      rowTitleRenders.clear()
      const exclude = within(first).getByRole('button', { name: 'Exclude' })
      fireEvent.click(exclude)
      fireEvent.click(exclude)
      await waitFor(() =>
        expect(transact.mock.calls.filter(([c]) => c.action === 'override')).toHaveLength(1)
      )
      expect(exclude.hasAttribute('disabled')).toBe(true)
      expect(within(second).getByRole('button', { name: 'Exclude' }).hasAttribute('disabled')).toBe(
        false
      )
      expect(
        within(second).getByRole('button', { name: 'Re-evaluate' }).hasAttribute('disabled')
      ).toBe(true)
      expect([...rowTitleRenders.keys()]).toEqual(['Smart trial 0'])
      await act(async () => {
        complete(
          refreshFailed
            ? { kind: 'collection', id: collection.id, smartRefreshFailed: true }
            : {
                kind: 'collection',
                id: collection.id,
                smart: { ...view, counts: { ...view.counts, match: 99 } }
              }
        )
      })
      await waitFor(() => expect(exclude.hasAttribute('disabled')).toBe(false))
      expect(
        within(second).getByRole('button', { name: 'Re-evaluate' }).hasAttribute('disabled')
      ).toBe(false)
      await act(async () => {
        staleCollections({ entries: [collection] })
        stalePanel({ kind: 'collection', id: collection.id, smart: view })
      })
      if (refreshFailed) {
        const notice = (
          await screen.findByText(
            'Decision saved, but results could not be refreshed. Reload the collection to see the latest results.'
          )
        ).closest('section')!
        fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
        await waitFor(() =>
          expect(
            screen.queryByText(
              'Decision saved, but results could not be refreshed. Reload the collection to see the latest results.'
            )
          ).toBeNull()
        )
        expect(transact.mock.calls.filter(([c]) => c.action === 'override')).toHaveLength(1)
      } else {
        expect(
          within(
            screen.getByText('Smart trials', { selector: 'button span' }).closest('button')!
          ).getByText('99')
        ).toBeTruthy()
      }
      expect(screen.queryByText('1 selected')).toBeNull()
      rowTitleRenders.clear()
      rows.shift()
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(first.isConnected).toBe(false))
      expect([...rowTitleRenders.keys()]).toEqual([])
      expect(second.querySelector('[data-row-number]')?.textContent).toBe('1')
    },
    30_000
  )

  it('TB-01 keeps the real page usable when preference writes fail', async () => {
    search.mockImplementation(async ({ scope }) =>
      scope === 'library' ? { entries: [libraryItem], totalCount: 1 } : { entries: [] }
    )
    const original = window.localStorage.setItem.bind(window.localStorage)
    const write = vi
      .spyOn(window.localStorage, 'setItem')
      .mockImplementation(function (key, value) {
        if (key === 'open-science:literature-table-preferences')
          throw new DOMException('Injected preference quota', 'QuotaExceededError')
        original(key, value)
      })
    try {
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText(libraryItem.item.title)
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Notes: Show column' }))
      expect(screen.getByRole('columnheader', { name: 'Notes' })).not.toBeNull()
      const attempts = write.mock.calls.length
      await act(async () => {})
      expect(write.mock.calls.length).toBe(attempts)
    } finally {
      write.mockRestore()
    }
  })

  it.each([true, false])(
    'TB-03 preserves external columns when storage event delivered: %s',
    async (deliverEvent) => {
      localStorage.setItem(
        'open-science:literature-table-preferences',
        JSON.stringify({ order: [], visible: ['year'] })
      )
      search.mockImplementation(async ({ scope }) =>
        scope === 'library' ? { entries: [libraryItem], totalCount: 1 } : { entries: [] }
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText(libraryItem.item.title)
      const key = 'open-science:literature-table-preferences'
      const stored = JSON.parse(localStorage.getItem(key)!)
      const value = JSON.stringify({ ...stored, visible: [...stored.visible, 'abstract'] })
      act(() => {
        localStorage.setItem(key, value)
        const event = new StorageEvent('storage', { key, newValue: value })
        Object.defineProperty(event, 'storageArea', { value: window.localStorage })
        if (deliverEvent) window.dispatchEvent(event)
      })
      if (deliverEvent)
        expect.soft(screen.queryByRole('columnheader', { name: 'Abstract' })).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Notes: Show column' }))
      expect(JSON.parse(localStorage.getItem(key)!).visible).toEqual(
        expect.arrayContaining(['abstract', 'notes'])
      )
    }
  )

  it('extends selection in either direction in displayed order and forgets cleared anchors', async () => {
    const entries = Array.from({ length: 16 }, (_, index) => createLibraryItem(index + 1))
    search.mockImplementation(async ({ scope }) =>
      scope === 'library' ? { entries, totalCount: entries.length } : { entries: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const all = await screen.findByLabelText('Select all references')
    const rows = screen.getAllByLabelText<HTMLInputElement>(/^Select Reference \d+$/)
    const selected = (): number[] => rows.flatMap((row, index) => (row.checked ? [index + 1] : []))
    fireEvent.click(rows[1]!)
    fireEvent.click(rows[7]!)
    fireEvent.click(rows[14]!, { shiftKey: true })
    expect(selected()).toEqual([2, 8, 9, 10, 11, 12, 13, 14, 15])
    expect(screen.getByText('9 selected')).not.toBeNull()
    fireEvent.click(all)
    fireEvent.click(all)
    fireEvent.click(rows[5]!, { shiftKey: true })
    expect(selected()).toEqual([6])
    fireEvent.click(rows[2]!, { shiftKey: true })
    expect(selected()).toEqual([3, 4, 5, 6])
  })

  it('excludes and restores ranges without dropping off-page matches', async () => {
    const entries = Array.from({ length: 25 }, (_, index) => createLibraryItem(index))
    search.mockImplementation(async ({ scope }) =>
      scope === 'library' ? { entries, totalCount: 26, nextOffset: 25 } : { entries: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByLabelText('Select all references'))
    fireEvent.click(screen.getByRole('button', { name: 'Select all matching references 26' }))
    const rows = screen.getAllByLabelText<HTMLInputElement>(/^Select Reference \d+$/)
    fireEvent.click(rows[1]!)
    fireEvent.click(rows[4]!, { shiftKey: true })
    expect(screen.getByText('22 selected')).not.toBeNull()
    expect(rows.filter((row) => !row.checked)).toEqual(rows.slice(1, 5))
    fireEvent.click(rows[1]!, { shiftKey: true })
    expect(screen.getByText('26 selected')).not.toBeNull()
    expect(rows.every((row) => row.checked)).toBe(true)
  })

  it('keeps the selected count when trashing an excluded row across pages', async () => {
    let entries = Array.from({ length: 27 }, (_, index) => createLibraryItem(index))
    const pending = Promise.withResolvers<void>()
    search.mockImplementation(async ({ scope, offset = 0, allItemIds }) => {
      if (scope !== 'library') return { entries: [] }
      if (allItemIds) return { entries: [], itemIds: entries.map((entry) => entry.id) }
      return {
        entries: entries.slice(offset, offset + 25),
        totalCount: entries.length,
        nextOffset: offset + 25 < entries.length ? offset + 25 : undefined
      }
    })
    transact.mockImplementationOnce(async (command) => {
      await pending.promise
      entries = entries.filter(({ id }) => !command.itemIds.includes(id))
      return { kind: 'item', id: 'item-1', state: 'deleted' }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByLabelText('Select all references'))
    fireEvent.click(screen.getByRole('button', { name: 'Select all matching references 27' }))
    const excluded = screen.getByLabelText('Select Reference 1')
    fireEvent.click(excluded)
    expect(screen.getByText('26 selected')).not.toBeNull()
    fireEvent.contextMenu(excluded.closest('tr')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to Trash' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledExactlyOnceWith({
        kind: 'set-item-lifecycle',
        itemIds: ['item-1'],
        state: 'deleted'
      })
    )
    const pagination = (): HTMLFieldSetElement | null =>
      screen.getByRole('button', { name: 'Next page' }).closest('fieldset')
    expect.soft(pagination()).toHaveProperty('disabled', true)
    await act(async () => pending.resolve())
    await waitFor(() => expect(screen.queryByLabelText('Select Reference 1')).toBeNull())
    await waitFor(() => expect(pagination()).toHaveProperty('disabled', false))
    expect(entries).toHaveLength(26)
    expect(screen.getByText('26 selected')).not.toBeNull()
  })

  it('exits cross-page selection when a Trash retry empties the list', async () => {
    let entries = Array.from({ length: 26 }, (_, index) => createLibraryItem(index))
    search.mockImplementation(async ({ scope, allItemIds }) => {
      if (scope !== 'library') return { entries: [] }
      if (allItemIds) return { entries: [], itemIds: entries.map((entry) => entry.id) }
      return {
        entries: entries.slice(0, 25),
        totalCount: entries.length,
        nextOffset: entries.length > 25 ? 25 : undefined
      }
    })
    transact
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockImplementationOnce(async (command) => {
        entries = entries.filter(({ id }) => !command.itemIds.includes(id))
        return { kind: 'item', id: 'item-0', state: 'deleted' }
      })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByLabelText('Select all references'))
    fireEvent.click(screen.getByRole('button', { name: 'Select all matching references 26' }))
    fireEvent.contextMenu(screen.getByLabelText('Select Reference 0').closest('tr')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to Trash' }))
    await screen.findByText('Updated: 0. Not updated: 26.')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveProperty('disabled', false)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Select all matching references 26' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    expect(entries).toHaveLength(0)
    expect(screen.queryByText('0 selected')).toBeNull()
    expect(screen.getByRole('button', { name: 'Filters' })).not.toBeNull()
  })

  describe('row selection and context actions', () => {
    const displayOrder = [3, 1, 4, 2]
    let entries: LiteratureItemView[]
    const checkbox = (id: number): HTMLInputElement =>
      screen.getByLabelText(`Select Reference ${id}`)
    const row = (id: number): HTMLTableRowElement => checkbox(id).closest('tr')!
    const selected = (): number[] =>
      displayOrder.filter(
        (id) => screen.queryByLabelText<HTMLInputElement>(`Select Reference ${id}`)?.checked
      )
    const openRowMenu = async (id: number): Promise<void> => {
      await act(async () => {
        fireEvent.contextMenu(row(id), { clientX: 37, clientY: 51 })
      })
      await screen.findByRole('menu')
    }
    const copyFromMenu = async (name = 'Copy title'): Promise<void> => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
      const command = await screen.findByRole('menuitem', { name })
      await act(async () => {
        fireEvent.click(command)
      })
    }

    beforeEach(async () => {
      entries = displayOrder.map(createLibraryItem)
      entries[1]!.item.identifiers = []
      search.mockImplementation(async ({ scope }) =>
        scope === 'library' ? { entries, totalCount: entries.length } : { entries: [] }
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByLabelText('Select Reference 2')
    })

    it('extends selection with Shift-click on a row in displayed order', () => {
      fireEvent.click(checkbox(1))
      fireEvent.click(row(2), { shiftKey: true })
      expect(selected()).toEqual([1, 4, 2])
      expect(screen.getByText('3 selected')).not.toBeNull()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it.each(['ctrlKey', 'metaKey'] as const)(
      'toggles a row with %s without replacing the other selected rows',
      (modifier) => {
        fireEvent.click(checkbox(3))
        fireEvent.click(row(2), { [modifier]: true })
        expect(selected()).toEqual([3, 2])
        fireEvent.click(row(3), { [modifier]: true })
        expect(selected()).toEqual([2])
        expect(screen.getByText('1 selected')).not.toBeNull()
        expect(screen.queryByRole('dialog')).toBeNull()
      }
    )

    it('copies selected row titles one per line in displayed order from the context Copy submenu', async () => {
      fireEvent.click(checkbox(2))
      fireEvent.click(checkbox(4))
      fireEvent.click(checkbox(3))
      await openRowMenu(4)
      expect(selected()).toEqual([3, 4, 2])
      await copyFromMenu()
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(
          'Reference 3\nReference 4\nReference 2'
        )
      )
      expect(selected()).toEqual([3, 4, 2])
      expect(screen.getByText('3 selected')).not.toBeNull()
    })

    it('copies only an unselected context row title and preserves the existing multi-selection', async () => {
      fireEvent.click(checkbox(2))
      fireEvent.click(checkbox(3))
      await openRowMenu(1)
      expect(selected()).toEqual([3, 2])
      await copyFromMenu()
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('Reference 1')
      )
      expect(selected()).toEqual([3, 2])
      expect(screen.getByText('2 selected')).not.toBeNull()
    })

    it('copies only available DOIs and leaves the clipboard alone when none exist', async () => {
      await openRowMenu(1)
      await copyFromMenu('Copy DOI')
      expect(await screen.findByText('No DOI available.')).not.toBeNull()
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
      fireEvent.click(checkbox(1))
      fireEvent.click(checkbox(4))
      await openRowMenu(1)
      await copyFromMenu('Copy DOI')
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('10.0000/example')
    })

    it('orders formatted references by the table even if the formatter returns them reversed', async () => {
      formatReferences.mockResolvedValueOnce({
        references: [
          { itemId: 'item-2', reference: 'Second' },
          { itemId: 'item-3', reference: 'First' }
        ]
      })
      fireEvent.click(checkbox(2))
      fireEvent.click(checkbox(3))
      await openRowMenu(2)
      await copyFromMenu('Copy reference')
      expect(formatReferences).toHaveBeenCalledWith({
        itemIds: ['item-3', 'item-2'],
        styleId: 'apa',
        locale: 'en-US'
      })
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('First\nSecond')
    })

    it('discards a pending reference copy after leaving the list', async () => {
      const pending = Promise.withResolvers<{
        references: { itemId: string; reference: string }[]
      }>()
      formatReferences.mockReturnValueOnce(pending.promise)
      await openRowMenu(2)
      await copyFromMenu('Copy reference')
      expect(formatReferences).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
      await screen.findByRole('heading', { name: 'Inbox' })
      await act(async () => {
        pending.resolve({ references: [{ itemId: 'item-2', reference: 'Old citation' }] })
      })
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    })

    it('applies a context reading status to every selected row and no others', async () => {
      fireEvent.click(checkbox(3))
      fireEvent.click(checkbox(2))
      await openRowMenu(2)
      expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
      fireEvent.click(screen.getByRole('menuitem', { name: 'Set reading status' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Read' }))
      await waitFor(() =>
        expect(transact).toHaveBeenCalledWith({
          kind: 'set-reading-status',
          itemIds: ['item-3', 'item-2'],
          readingStatus: 'read'
        })
      )
    })

    it('dismisses the row context menu on the first Escape and clears selection on the second', async () => {
      fireEvent.click(checkbox(3))
      fireEvent.click(checkbox(2))
      await openRowMenu(3)
      await act(async () => {
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(selected()).toEqual([3, 2])
      expect(screen.getByText('2 selected')).not.toBeNull()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(selected()).toEqual([])
      expect(screen.queryByText('2 selected')).toBeNull()
    })

    it('keeps a new Shift selection through a failed and successful context Trash retry', async () => {
      transact
        .mockRejectedValueOnce(new Error('Unavailable'))
        .mockRejectedValueOnce(new Error('Unavailable'))
        .mockImplementationOnce(async (command) => {
          entries = entries.filter(({ id }) => !command.itemIds.includes(id))
          return { kind: 'item', id: 'item-3', state: 'deleted' }
        })
      fireEvent.click(checkbox(3))
      fireEvent.click(checkbox(1))
      await openRowMenu(1)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
      const retry = async (): Promise<void> => {
        const button = await screen.findByRole('button', { name: 'Retry' })
        await waitFor(() => expect(button).toHaveProperty('disabled', false))
        await act(async () => {
          fireEvent.click(button)
        })
      }
      await screen.findByText('Updated: 0. Not updated: 2.')
      await waitFor(() => expect(checkbox(3).disabled).toBe(false))
      fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
      fireEvent.click(checkbox(1))
      fireEvent.click(checkbox(2), { shiftKey: true })
      expect(selected()).toEqual([1, 4, 2])
      await retry()
      expect.soft(selected()).toEqual([1, 4, 2])
      await retry()
      await waitFor(() => expect(screen.queryByLabelText('Select Reference 1')).toBeNull())
      expect(selected()).toEqual([4, 2])
      expect(transact.mock.calls.map(([command]) => command.itemIds)).toEqual(
        Array(3).fill(['item-3', 'item-1'])
      )
    })

    it('locks row gestures and checkboxes while a context Trash write is pending', async () => {
      const pending = Promise.withResolvers<LiteratureCatalogReceipt>()
      transact.mockReturnValueOnce(pending.promise)
      fireEvent.click(checkbox(3))
      fireEvent.click(checkbox(1))
      await openRowMenu(1)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
      await waitFor(() =>
        expect(transact).toHaveBeenCalledExactlyOnceWith({
          kind: 'set-item-lifecycle',
          itemIds: ['item-3', 'item-1'],
          state: 'deleted'
        })
      )
      fireEvent.click(screen.getByRole('button', { name: 'Reference 2' }), { shiftKey: true })
      expect.soft(screen.queryByRole('dialog')).toBeNull()
      expect.soft(selected()).toEqual([3, 1])
      expect.soft(checkbox(2).disabled).toBe(true)
      expect
        .soft(within(row(2)).getByRole('button', { name: 'More actions' }))
        .toHaveProperty('disabled', true)
      expect.soft(screen.getByLabelText('Select all references')).toHaveProperty('disabled', true)
      await act(async () => {
        entries = entries.filter(({ id }) => id !== 'item-3' && id !== 'item-1')
        pending.resolve({ kind: 'item', id: 'item-3', state: 'deleted' })
      })
      await waitFor(() => expect(checkbox(2).disabled).toBe(false))
      expect(within(row(2)).getByRole('button', { name: 'More actions' })).toHaveProperty(
        'disabled',
        false
      )
      fireEvent.click(row(2), { shiftKey: true })
      expect(selected()).toEqual([2])
    })

    it('moves only an unselected context row to Trash and preserves the existing multi-selection', async () => {
      transact.mockImplementationOnce(async (command) => {
        entries = entries.filter(({ id }) => !command.itemIds.includes(id))
        return { kind: 'item', id: 'item-1', state: 'deleted' }
      })
      fireEvent.click(checkbox(3))
      fireEvent.click(checkbox(2))
      await openRowMenu(1)
      expect(selected()).toEqual([3, 2])
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
      })
      await waitFor(() => expect(screen.queryByLabelText('Select Reference 1')).toBeNull())
      expect(transact).toHaveBeenCalledExactlyOnceWith({
        kind: 'set-item-lifecycle',
        itemIds: ['item-1'],
        state: 'deleted'
      })
      expect(selected()).toEqual([3, 2])
      expect(checkbox(4).checked).toBe(false)
      expect(screen.getByText('2 selected')).not.toBeNull()
    })
  })

  it('TB-04 exposes mixed selection for the visible page', async () => {
    search.mockImplementation(async ({ scope }) =>
      scope === 'library'
        ? { entries: [createLibraryItem(1), createLibraryItem(2)], totalCount: 2 }
        : { entries: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const all = (await screen.findByLabelText('Select all references')) as HTMLInputElement
    const rows = screen.getAllByRole('checkbox').filter((input) => input !== all)
    fireEvent.click(rows[0]!)
    expect(screen.getByText('1 selected')).not.toBeNull()
    expect(all.checked).toBe(false)
    expect(all.indeterminate).toBe(true)
    fireEvent.click(all)
    expect(all.checked).toBe(true)
    expect(all.indeterminate).toBe(false)
    fireEvent.click(all)
    expect(all.checked).toBe(false)
    expect(all.indeterminate).toBe(false)
  })

  it.each(
    ['Complete metadata', 'Find full-text PDF'].flatMap((action) =>
      [1000, 1001].map((count) => ({ action, count }))
    )
  )(
    'TB-02 $action validates $count matching references before creating a job',
    async ({ action, count }) => {
      const items = Array.from({ length: count }, (_, index) => createLibraryItem(index))
      search.mockImplementation(async (request) => {
        if (request.scope !== 'library') return { entries: [] }
        if (request.allItemIds)
          return { entries: [], itemIds: items.map(({ id }) => id), totalCount: count }
        return { entries: items.slice(0, 25), totalCount: count, nextOffset: 25 }
      })
      const jobs = vi.mocked(window.api.literature.jobs)
      jobs.mockImplementation(async (request) => {
        literatureJobRequestSchema.parse(request)
        return { jobs: [], summaries: [] }
      })
      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByLabelText('Select all references'))
      fireEvent.click(allMatchingButton())
      await openMenu(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: action }))
      await act(async () => {})
      if (count > 1000) {
        expect(
          screen.queryByText('Select no more than 1000 references for this task.')
        ).not.toBeNull()
        expect(jobs.mock.calls.filter(([r]) => r.action === 'create')).toHaveLength(0)
        expect(screen.queryByRole('dialog')).toBeNull()
      } else {
        expect(jobs.mock.calls.filter(([r]) => r.action === 'create')).toHaveLength(1)
        const request = jobs.mock.calls.find(([r]) => r.action === 'create')![0]
        expect(literatureJobRequestSchema.safeParse(request).success).toBe(true)
        expect(request.action === 'create' && request.itemIds.length).toBe(1000)
      }
    }
  )

  it('shows the load error after the initial Inbox request settles', async () => {
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      request.scope === 'inbox' && request.limit !== 1
        ? Promise.reject(new Error('Inbox unavailable'))
        : Promise.resolve({ entries: [], totalCount: 0 })
    )
    render(<LiteratureLibraryPage />)
    await act(async () => {})
    expect(
      search.mock.calls.some(([request]) => request.scope === 'inbox' && request.limit !== 1)
    ).toBe(true)
    expect(screen.queryByText('Literature could not be loaded.')).not.toBeNull()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.queryByText('Inbox is clear')).toBeNull()
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(request.scope === 'inbox' ? inboxPage : { entries: [] })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText(libraryItem.item.title)
    expect(screen.queryByText('Literature could not be loaded.')).toBeNull()
  })

  it('makes every collection reachable when navigation spans multiple pages', async () => {
    const collections = Array.from({ length: 101 }, (_, index) => ({
      id: `collection-${index + 1}`,
      name: `Collection ${index + 1}`,
      description: '',
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1
    }))
    search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
      const offset = request.offset ?? 0
      return Promise.resolve(
        request.scope === 'collections'
          ? {
              entries: collections.slice(offset, offset + 100),
              totalCount: 101,
              nextOffset: offset === 0 ? 100 : undefined
            }
          : { entries: [], totalCount: 0 }
      )
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show all collections' }))
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Collection 100' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Collection 101' })).not.toBeNull()
  })

  it.each(['Escape', 'Cancel', 'Back', 'Close'])(
    'confirms dirty metadata dismissal through %s and retains cancelled drafts',
    async (action) => {
      search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
        Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
      )
      get.mockResolvedValue(libraryItem)
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const detail = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit metadata' }))
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Keep this draft' } })
      const dismiss = (): void => {
        if (action === 'Escape')
          fireEvent.keyDown(screen.getByLabelText('Title'), { key: 'Escape' })
        else fireEvent.click(within(detail).getByRole('button', { name: action }))
      }
      dismiss()
      expect(await screen.findByRole('alertdialog')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Keep this draft')
      expect(transact).not.toHaveBeenCalled()
      dismiss()
      fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
      expect(screen.queryByLabelText('Title')).toBeNull()
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it('prevents metadata edits from being lost while a save is in flight', async () => {
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    get.mockResolvedValue(libraryItem)
    let finish: () => void = () => {}
    transact.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: 'item', id: libraryItem.id, state: 'present' })
        })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    await openMenu(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit metadata' }))
    const title = screen.getByLabelText('Title') as HTMLInputElement
    fireEvent.change(title, { target: { value: 'Submitted title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const saving = screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement
    expect(saving.disabled).toBe(true)
    expect(saving.getAttribute('aria-busy')).toBe('true')
    const locked = title.matches(':disabled') || title.readOnly
    if (!locked) fireEvent.change(title, { target: { value: 'New unsaved title' } })
    expect(title.value).toBe(locked ? 'Submitted title' : 'New unsaved title')
    get.mockResolvedValue({
      ...libraryItem,
      metadataRevision: 2,
      item: { ...libraryItem.item, title: 'Submitted title' }
    })
    await act(async () => finish())
    expect(transact).toHaveBeenCalledTimes(1)
    expect(
      locked ||
        (screen.queryByLabelText('Title') as HTMLInputElement | null)?.value === 'New unsaved title'
    ).toBe(true)
  })

  it('previews selected duplicate groups before committing and reports the batch result', async () => {
    let merged = false
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'duplicates'
        ? {
            entries: merged
              ? []
              : [
                  {
                    id: 'group-1',
                    title: 'Duplicate study',
                    itemIds: ['item-1', 'item-2'],
                    match: 'identifier'
                  }
                ],
            totalCount: merged ? 0 : 1
          }
        : { entries: [] }
    )
    transact.mockImplementationOnce(async () => ({
      kind: 'item',
      id: 'item-1',
      batch: { eligible: 1, reduced: 1, review: 0, succeeded: 0, skipped: 0, failed: 0 }
    }))
    transact.mockImplementationOnce(async () => {
      merged = true
      return {
        kind: 'item',
        id: 'item-1',
        batch: { eligible: 1, reduced: 1, review: 0, succeeded: 1, skipped: 0, failed: 0 }
      }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select groups on this page' }))
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Preview batch merge' }))
    expect(await screen.findByText(/Selected groups: 1 · Ready to merge: 1/)).not.toBeNull()
    expect(transact).toHaveBeenCalledWith({
      kind: 'merge-duplicates',
      mode: 'preview',
      strategy: 'conflict-free',
      groups: [['item-1', 'item-2']]
    })
    fireEvent.click(screen.getByRole('button', { name: 'Merge conflict-free groups' }))
    expect(await screen.findByText('Succeeded: 1 · Skipped: 0 · Failed: 0')).not.toBeNull()
    expect(transact).toHaveBeenLastCalledWith({
      kind: 'merge-duplicates',
      mode: 'commit',
      strategy: 'conflict-free',
      expectedItems: undefined,
      groups: [['item-1', 'item-2']]
    })
    expect(await screen.findByText('No duplicates found')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    expect(await screen.findByText('No references yet')).not.toBeNull()
  })

  it('shows duplicate group count between All references and Trash and reviews a group before merging', async () => {
    let merged = false
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'duplicates'
        ? {
            entries: merged
              ? []
              : [
                  {
                    id: 'group-1',
                    title: libraryItem.item.title,
                    itemIds: ['item-1', 'item-2'],
                    match: 'metadata'
                  }
                ],
            totalCount: merged ? 0 : 1
          }
        : { entries: [] }
    )
    get.mockImplementation(async (id: string) => ({
      ...libraryItem,
      id,
      item: {
        ...libraryItem.item,
        personalNote: id === 'item-2' ? 'Check the methods' : '',
        rating: id === 'item-2' ? 5 : 0
      }
    }))
    transact.mockImplementationOnce(async () => {
      merged = true
      return { kind: 'item', id: 'item-1', state: 'merged' }
    })
    render(<LiteratureLibraryPage />)
    const nav = screen.getByRole('navigation', { name: 'Literature library' })
    const buttons = within(nav)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label'))
    expect(buttons.indexOf('Duplicates')).toBe(buttons.indexOf('All references') + 1)
    expect(buttons.indexOf('Trash')).toBe(buttons.indexOf('Duplicates') + 1)
    expect(buttons.indexOf('Journals')).toBeGreaterThan(buttons.indexOf('Trash'))
    expect(buttons.indexOf('Citation styles')).toBeGreaterThan(buttons.indexOf('Journals'))
    expect(await within(nav).findByLabelText('1 duplicate group')).not.toBeNull()
    fireEvent.click(within(nav).getByRole('button', { name: 'All references' }))
    expect(await screen.findByText('No references yet')).not.toBeNull()
    const libraryRequests = search.mock.calls.filter(
      ([request]) => request.scope === 'library' && !request.countOnly
    ).length
    fireEvent.click(within(nav).getByRole('button', { name: 'Duplicates' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review duplicates' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2)
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge references' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'merge-items',
          survivorId: 'item-1',
          duplicateIds: ['item-2'],
          expectedItems: expect.arrayContaining([
            expect.objectContaining({
              id: 'item-1',
              metadataRevision: expect.any(Number),
              updatedAt: expect.any(Number)
            }),
            expect.objectContaining({
              id: 'item-2',
              metadataRevision: expect.any(Number),
              updatedAt: expect.any(Number)
            })
          ]),
          item: expect.objectContaining({ personalNote: 'Check the methods', rating: 5 })
        })
      )
    )
    expect(await screen.findByText('No duplicates found')).not.toBeNull()
    expect(within(nav).getByLabelText('0 duplicate groups')).not.toBeNull()
    fireEvent.click(within(nav).getByRole('button', { name: 'All references' }))
    await waitFor(() =>
      expect(
        search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
      ).toHaveLength(libraryRequests + 1)
    )
  })

  it('merges the field values chosen in the duplicate comparison', async () => {
    search.mockImplementation(async (request: { scope: string }) => ({
      entries:
        request.scope === 'duplicates'
          ? [
              {
                id: 'group-1',
                title: libraryItem.item.title,
                itemIds: ['item-1', 'item-2'],
                match: 'identifier'
              }
            ]
          : [],
      totalCount: request.scope === 'duplicates' ? 1 : 0
    }))
    const second = {
      ...libraryItem.item,
      title: 'Updated title',
      creators: [
        { nameMode: 'organization' as const, literalName: 'Research Team', creatorType: 'author' }
      ],
      typeFields: { volume: '12' }
    }
    get.mockImplementation(async (id: string) => ({
      ...libraryItem,
      id,
      item: id === 'item-2' ? second : { ...libraryItem.item, typeFields: { volume: '10' } }
    }))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review duplicates' }))
    const dialog = await screen.findByRole('dialog')
    for (const field of ['Title', 'Authors', 'Volume']) {
      fireEvent.click(within(dialog).getByRole('radio', { name: `Use ${field} from reference 2` }))
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge references' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'merge-items',
          survivorId: 'item-1',
          duplicateIds: ['item-2'],
          item: expect.objectContaining({
            title: second.title,
            creators: second.creators,
            typeFields: second.typeFields
          })
        })
      )
    )
  })

  it('preserves the loaded reference rows when visiting Duplicates and returning without changes', async () => {
    const entries = Array.from({ length: 50 }, (_, index) => createLibraryItem(index))
    search.mockImplementation(async (request: { scope: string }) => ({
      entries: request.scope === 'library' ? entries : [],
      totalCount: request.scope === 'library' ? entries.length : 0
    }))
    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const row = await screen.findByLabelText('Select Reference 0')
    const libraryRequests = search.mock.calls.filter(
      ([request]) => request.scope === 'library' && !request.countOnly
    ).length
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    expect(document.body.contains(row)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    expect(screen.getByLabelText('Select Reference 0')).toBe(row)
    expect(
      search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
    ).toHaveLength(libraryRequests)
  })

  it('shows detection errors with retry instead of reporting no duplicates', async () => {
    search.mockImplementation(async (request: { scope: string }) => {
      if (request.scope === 'duplicates') throw new Error('unavailable')
      return { entries: [] }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).not.toBeNull()
    expect(screen.queryByText('No duplicates found')).toBeNull()
    search.mockResolvedValue({ entries: [], totalCount: 0 })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No duplicates found')).not.toBeNull()
  })

  it('keeps duplicate review open and shows a failed merge inside the dialog', async () => {
    search.mockImplementation(async (request: { scope: string }) => ({
      entries:
        request.scope === 'duplicates'
          ? [
              {
                id: 'group-1',
                title: libraryItem.item.title,
                itemIds: ['item-1', 'item-2'],
                match: 'metadata'
              }
            ]
          : [],
      totalCount: 1
    }))
    get.mockImplementation(async (id: string) => ({ ...libraryItem, id }))
    transact.mockRejectedValueOnce(new Error('Metadata changed'))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review duplicates' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge references' }))
    expect(await within(dialog).findByText('Literature could not be merged.')).not.toBeNull()
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2)
  })

  it('reviews an Agent candidate before accepting it into the library', async () => {
    render(<LiteratureLibraryPage />)

    expect(await screen.findByText('Corrective Retrieval Augmented Generation')).not.toBeNull()
    expect(screen.getByText('Shi-Qi Yan')).not.toBeNull()
    expect(screen.getByText('2024 · arXiv')).not.toBeNull()
    expect(screen.getByText('A corrective retrieval method.')).not.toBeNull()
    expect(screen.getByText('Found via Agent search')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
    fireEvent.click(
      screen.getByRole('button', {
        name: 'View details: Corrective Retrieval Augmented Generation'
      })
    )

    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('A corrective retrieval method.')
    expect(dialog.textContent).toContain('10.0000/example')
    expect(within(dialog).getByRole('link', { name: 'DOI: 10.0000/example' })).toHaveProperty(
      'href',
      'https://doi.org/10.0000/example'
    )
    expect(dialog.textContent).toContain('Agent search')
    expect(within(dialog).getByRole('link', { name: 'https://example.test/paper' })).toHaveProperty(
      'href',
      'https://example.test/paper'
    )

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Accept' })))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'accept-candidate',
        candidateId: 'candidate-1'
      })
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('provides a persistent dismissed-candidate recovery path after remount', async () => {
    let state: 'pending' | 'dismissed' = 'pending'
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({
        entries:
          request.scope === 'inbox' && (request.inboxState ?? 'pending') === state
            ? [{ ...inboxPage.entries[0], state }]
            : []
      })
    )
    transact.mockImplementation(async (command: { kind: string }) => {
      if (command.kind === 'dismiss-candidate') state = 'dismissed'
      if (command.kind === 'restore-candidates') state = 'pending'
      return { kind: 'candidate', id: 'candidate-1', state }
    })
    const page = render(<LiteratureLibraryPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await screen.findByRole('button', { name: 'Undo' })
    page.unmount()
    render(<LiteratureLibraryPage />)
    await screen.findByRole('button', { name: 'Inbox' })
    // The persisted candidate must remain reachable without the former component's Undo state.
    const dismissed = await screen.findByRole('tab', { name: /^Dismissed/ })
    fireEvent.mouseDown(dismissed, { button: 0, ctrlKey: false })
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'inbox',
          inboxState: 'dismissed'
        })
      )
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'restore-candidates',
        candidateIds: ['candidate-1']
      })
    )
  })

  it('shows zero counts on both Inbox tabs and supports keyboard activation', async () => {
    search.mockResolvedValue({ entries: [], totalCount: 0 })
    render(<LiteratureLibraryPage />)
    const pending = await screen.findByRole('tab', { name: /^Pending/ })
    const dismissed = await screen.findByRole('tab', { name: /^Dismissed/ })
    await within(pending).findByText('0')
    await within(dismissed).findByText('0')
    expect(pending.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(dismissed, { key: 'Enter' })
    await waitFor(() => expect(dismissed.getAttribute('aria-selected')).toBe('true'))
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(dismissed.id)
  })

  it('keeps the pending badge independent of dismissed pagination and restores the selected candidates', async () => {
    const dismissed = [1, 2].map((index) => ({
      ...inboxPage.entries[0],
      id: `dismissed-${index}`,
      state: 'dismissed'
    }))
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
      if (request.scope !== 'inbox') return { entries: [] }
      return request.inboxState === 'dismissed'
        ? { entries: dismissed, totalCount: 2 }
        : { entries: inboxPage.entries, totalCount: 7 }
    })
    render(<LiteratureLibraryPage />)
    const inbox = await screen.findByRole('button', { name: 'Inbox' })
    await waitFor(() => expect(within(inbox).getByText('7')).not.toBeNull())
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Dismissed/ }), {
      button: 0,
      ctrlKey: false
    })
    await screen.findAllByRole('button', { name: 'Restore' })
    expect(within(inbox).getByText('7')).not.toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all references' }))
    const restores = screen.getAllByRole('button', { name: 'Restore' })
    fireEvent.click(restores[0])
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'restore-candidates',
        candidateIds: ['dismissed-1', 'dismissed-2']
      })
    )
  })

  it('keeps a dismissed candidate available when restoration fails and allows retry', async () => {
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
      entries:
        request.scope === 'inbox' && request.inboxState === 'dismissed'
          ? [{ ...inboxPage.entries[0], state: 'dismissed' }]
          : []
    }))
    transact.mockRejectedValueOnce(new Error('Storage unavailable'))
    render(<LiteratureLibraryPage />)
    fireEvent.mouseDown(await screen.findByRole('tab', { name: /^Dismissed/ }), {
      button: 0,
      ctrlKey: false
    })
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'View details: Corrective Retrieval Augmented Generation'
      })
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('button', { name: 'Accept' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))
    await screen.findByText(
      'Already restored: 0. Accepted or unavailable, skipped: 0. Still dismissed: 1.'
    )
    expect(screen.getByRole('dialog')).toBe(dialog)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(transact).toHaveBeenCalledTimes(2)
  })

  it('shows all discovered project names before accepting a candidate', async () => {
    const first = inboxPage.entries[0] as LiteratureInboxCandidateView
    useProjectStore.setState({
      projects: [
        ...useProjectStore.getState().projects,
        {
          id: 'project-2',
          name: 'Second research project',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
      entries:
        request.scope === 'inbox'
          ? [
              {
                ...first,
                discoveries: [
                  { origin: first.candidate.origin, createdAt: 1 },
                  {
                    origin: { kind: 'agent', projectId: 'project-2', sessionId: 'session-2' },
                    createdAt: 2
                  }
                ]
              }
            ]
          : []
    }))
    render(<LiteratureLibraryPage />)
    const copy = 'Accepting will link to: Retrieval research, Second research project'
    await screen.findByText(copy)
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'View details: Corrective Retrieval Augmented Generation'
      })
    )
    expect(within(await screen.findByRole('dialog')).getByText(copy)).not.toBeNull()
  })

  it('offers to restore a dismissed Inbox candidate', async () => {
    render(<LiteratureLibraryPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'dismiss-candidate',
        candidateId: 'candidate-1'
      })
    )

    const undo = await screen.findByRole('button', { name: 'Undo' })
    fireEvent.click(undo)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'restore-candidates',
        candidateIds: ['candidate-1']
      })
    )
  })

  describe('Inbox recovery', () => {
    const mockInbox = (count: number): LiteratureInboxCandidateView[] => {
      const first = inboxPage.entries[0] as LiteratureInboxCandidateView
      const rows: LiteratureInboxCandidateView[] = Array.from({ length: count }, (_, index) => ({
        ...first,
        id: `candidate-${index + 1}`,
        candidate: {
          ...first.candidate,
          item: { ...first.candidate.item, title: `Discovery ${index + 1}` }
        }
      }))
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope !== 'inbox') return { entries: [] }
        const matching = rows.filter(
          ({ state, candidate }) =>
            state === (request.inboxState ?? 'pending') &&
            (!request.query || candidate.item.title.includes(request.query))
        )
        const offset = request.offset ?? 0
        const limit = request.limit ?? 50
        return {
          entries: matching.slice(offset, offset + limit),
          totalCount: matching.length,
          nextOffset: offset + limit < matching.length ? offset + limit : undefined
        }
      })
      transact.mockImplementation(async (input) => {
        // Exercise the real IPC input limit, including requests accumulated across actions.
        const command = literatureCatalogCommandSchema.parse(input)
        if (command.kind === 'settle-candidates' || command.kind === 'restore-candidates') {
          const required = command.kind === 'restore-candidates' ? 'dismissed' : 'pending'
          const selected = rows.filter(({ id }) => command.candidateIds.includes(id))
          if (
            selected.length !== command.candidateIds.length ||
            selected.some(({ state }) => state !== required)
          ) {
            throw new Error(`One or more Literature Inbox candidates are not ${required}.`)
          }
          const state = command.kind === 'restore-candidates' ? 'pending' : command.state
          selected.forEach((row) => {
            row.state = state
          })
          return { kind: 'candidate', id: command.candidateIds[0], state, count: selected.length }
        }
        if (command.kind === 'dismiss-candidate' || command.kind === 'accept-candidate') {
          const state = command.kind === 'dismiss-candidate' ? 'dismissed' : 'accepted'
          rows.find(({ id }) => id === command.candidateId)!.state = state
          return { kind: 'candidate', id: command.candidateId, state }
        }
        throw new Error('Unexpected candidate command')
      })
      return rows
    }

    const settlePage = async (action: 'Dismiss' | 'Accept'): Promise<void> => {
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all references' }))
      await act(async () => fireEvent.click(screen.getAllByRole('button', { name: action })[0]!))
    }

    it('preserves unrelated Undo members when restoring from the dismissed list', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      fireEvent.mouseDown(screen.getByRole('tab', { name: /^Dismissed/ }), {
        button: 0,
        ctrlKey: false
      })
      const first = (await screen.findByText('Discovery 1')).closest('article')!
      await act(async () => fireEvent.click(within(first).getByRole('button', { name: 'Restore' })))
      expect(rows[0]!.state).toBe('pending')
      expect(rows[1]!.state).toBe('dismissed')
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-2']
      })
      expect(rows.every(({ state }) => state === 'pending')).toBe(true)
    })

    it('recovers a stale dismissed-list restore without an existing Undo', async () => {
      const rows = mockInbox(2)
      rows.forEach((row) => {
        row.state = 'dismissed'
      })
      render(<LiteratureLibraryPage />)
      fireEvent.mouseDown(await screen.findByRole('tab', { name: /^Dismissed/ }), {
        button: 0,
        ctrlKey: false
      })
      await screen.findByText('Discovery 1')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all references' }))
      rows[0]!.state = 'pending'
      await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0]!))
      expect(
        await screen.findByText(
          'Already restored: 1. Accepted or unavailable, skipped: 0. Still dismissed: 1.'
        )
      ).not.toBeNull()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-2']
      })
      expect(rows.every(({ state }) => state === 'pending')).toBe(true)
    })

    it('restores every candidate after dismissing batches of 51 and 50', async () => {
      const rows = mockInbox(101)
      render(<LiteratureLibraryPage />)
      const pageSize = await screen.findByRole('combobox', { name: 'References per page' })
      fireEvent.keyDown(pageSize, { key: 'ArrowDown' })
      fireEvent.click(await screen.findByRole('option', { name: '100' }))
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(100))
      for (const row of screen.getAllByRole('article').slice(0, 51)) {
        fireEvent.click(within(row).getByRole('checkbox'))
      }
      await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!))
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(50))
      await settlePage('Dismiss')
      expect(rows.filter(({ state }) => state === 'dismissed')).toHaveLength(101)
      expect(transact.mock.calls.map(([command]) => command.candidateIds.length)).toEqual([51, 50])
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(rows.filter(({ state }) => state === 'dismissed')).toHaveLength(0)
      expect(screen.queryByText('Literature could not be updated.')).toBeNull()
    })

    it('keeps accepted candidates removed when project counts fail after the Inbox refresh', async () => {
      const rows = mockInbox(2)
      const originalSearch = search.getMockImplementation()!
      let rejectCounts: (reason: Error) => void = () => {
        throw new Error('Counts refresh did not start')
      }
      let committed = false
      search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'project-counts' && committed) {
          return new Promise((_resolve, reject) => {
            rejectCounts = reject
          })
        }
        return originalSearch(request)
      })
      render(<LiteratureLibraryPage />)
      await screen.findByText('Discovery 1')
      committed = true
      await settlePage('Accept')
      expect(rows.every(({ state }) => state === 'accepted')).toBe(true)
      expect(await screen.findByText('Inbox is clear')).not.toBeNull()
      await act(async () => rejectCounts(new Error('Project counts unavailable')))
      expect(screen.queryByText('Discovery 1')).toBeNull()
      expect(screen.queryByText('Discovery 2')).toBeNull()
      expect(within(screen.getByRole('button', { name: 'Inbox' })).queryByText('2')).toBeNull()
      expect(screen.getByText('Project counts could not be refreshed.')).not.toBeNull()
      search.mockImplementation(originalSearch)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
      expect(transact).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('Project counts could not be refreshed.')).toBeNull()
    })

    it('retains the failed restore batch and retries only its remaining IDs', async () => {
      const rows = mockInbox(101)
      render(<LiteratureLibraryPage />)
      fireEvent.keyDown(await screen.findByRole('combobox', { name: 'References per page' }), {
        key: 'ArrowDown'
      })
      fireEvent.click(await screen.findByRole('option', { name: '100' }))
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(100))
      await settlePage('Dismiss')
      // Exercise the single-dismiss entry point joining an existing batch Undo.
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' })))
      const originalTransact = transact.getMockImplementation()!
      let restoreCalls = 0
      transact.mockImplementation(async (command) => {
        if (command.kind === 'restore-candidates' && ++restoreCalls === 2)
          throw new Error('Database busy')
        return originalTransact(command)
      })
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(rows.filter(({ state }) => state === 'pending')).toHaveLength(100)
      expect(rows[100]!.state).toBe('dismissed')
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-101']
      })
      expect(rows.every(({ state }) => state === 'pending')).toBe(true)
      expect(screen.queryByTestId('literature-dismiss-undo')).toBeNull()
    })

    it('rechecks without replaying a stale restore when reconciliation initially fails', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      rows[0]!.state = 'pending'
      const originalSearch = search.getMockImplementation()!
      search.mockImplementation(async (request) => {
        if (request.inboxState === 'dismissed') throw new Error('Offline')
        return originalSearch(request)
      })
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      const writes = transact.mock.calls.length
      search.mockImplementation(originalSearch)
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Recheck' })))
      expect(transact).toHaveBeenCalledTimes(writes)
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-2']
      })
      expect(rows[1]!.state).toBe('pending')
    })

    it('skips accepted and unavailable members without changing another callers decision', async () => {
      const rows = mockInbox(4)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      rows[0]!.state = 'pending'
      rows[1]!.state = 'accepted'
      rows.splice(2, 1)
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(
        await screen.findByText(
          'Already restored: 1. Accepted or unavailable, skipped: 2. Still dismissed: 1.'
        )
      ).not.toBeNull()
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-4']
      })
      expect(rows.find(({ id }) => id === 'candidate-2')!.state).toBe('accepted')
    })

    it('reconciles a lost acceptance response without inventing a rollback or repeating the write', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await screen.findByText('Discovery 1')
      const originalTransact = transact.getMockImplementation()!
      transact.mockImplementationOnce(async (command) => {
        await originalTransact(command)
        throw new Error('Response lost')
      })
      await settlePage('Accept')
      expect(rows.every(({ state }) => state === 'accepted')).toBe(true)
      expect(screen.queryByText('Discovery 1')).toBeNull()
      expect(
        await screen.findByText(
          'The update could not be confirmed. Check the Inbox before trying again.'
        )
      ).not.toBeNull()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
      expect(transact).toHaveBeenCalledTimes(1)
      expect(screen.getByText('Inbox is clear')).not.toBeNull()
    })

    it.each(['Accept', 'Dismiss'] as const)(
      'refreshes the global Inbox count after a lost %s response in a filtered view',
      async (action) => {
        const rows = mockInbox(2)
        render(<LiteratureLibraryPage />)
        await screen.findByText('Discovery 1')
        expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox2')
        fireEvent.change(screen.getByLabelText('Search references'), {
          target: { value: 'Discovery 1' }
        })
        await waitFor(() => expect(screen.queryByText('Discovery 2')).toBeNull())
        const originalTransact = transact.getMockImplementation()!
        transact.mockImplementationOnce(async (command) => {
          await originalTransact(command)
          throw new Error('Response lost after commit')
        })
        await settlePage(action)
        expect(rows[0]!.state).toBe(action === 'Accept' ? 'accepted' : 'dismissed')
        expect(screen.queryByText('Discovery 1')).toBeNull()
        expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox1')
        expect(transact).toHaveBeenCalledTimes(1)
      }
    )

    it('refreshes the global Inbox count when reconciling a stale Undo from the Library', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await waitFor(() =>
        expect(screen.getByRole('heading', { name: 'All references' })).not.toBeNull()
      )
      rows[0]!.state = 'pending'
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
      expect(rows[1]!.state).toBe('dismissed')
      expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox1')
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
      expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox2')
    })

    it('hides an unconfirmed global Inbox count and retries its read without another write', async () => {
      const rows = mockInbox(3)
      render(<LiteratureLibraryPage />)
      await screen.findByText('Discovery 1')
      fireEvent.change(screen.getByLabelText('Search references'), {
        target: { value: 'Discovery 1' }
      })
      await waitFor(() => expect(screen.queryByText('Discovery 2')).toBeNull())
      const originalTransact = transact.getMockImplementation()!
      const originalSearch = search.getMockImplementation()!
      transact.mockImplementationOnce(async (command) => {
        await originalTransact(command)
        search.mockImplementation(async (request) => {
          if (request.scope === 'inbox' && request.limit === 1) throw new Error('Count unavailable')
          return originalSearch(request)
        })
        throw new Error('Response lost after commit')
      })
      await settlePage('Accept')
      expect(rows[0]!.state).toBe('accepted')
      expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox')
      search.mockImplementation(originalSearch)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
      expect(screen.getByRole('button', { name: 'Inbox' }).textContent).toBe('Inbox2')
      expect(transact).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('closes a successfully accepted detail even when the count refresh fails', async () => {
      const rows = mockInbox(1)
      render(<LiteratureLibraryPage />)
      fireEvent.click(await screen.findByRole('button', { name: 'View details: Discovery 1' }))
      const dialog = await screen.findByRole('dialog')
      const originalSearch = search.getMockImplementation()!
      search.mockImplementation(async (request) => {
        if (request.scope === 'project-counts') throw new Error('Counts unavailable')
        return originalSearch(request)
      })
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Accept' })))
      expect(rows[0]!.state).toBe('accepted')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(await screen.findByText('Project counts could not be refreshed.')).not.toBeNull()
    })

    it('does not show a stale candidate snapshot when both the write response and reconciliation fail', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await screen.findByText('Discovery 1')
      const originalTransact = transact.getMockImplementation()!
      const originalSearch = search.getMockImplementation()!
      transact.mockImplementationOnce(async (command) => {
        await originalTransact(command)
        search.mockRejectedValue(new Error('Offline'))
        throw new Error('Response lost')
      })
      await settlePage('Accept')
      expect(rows.every(({ state }) => state === 'accepted')).toBe(true)
      expect(screen.queryByText('Discovery 1')).toBeNull()
      expect(screen.queryByText('Inbox is clear')).toBeNull()
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
      search.mockImplementation(originalSearch)
      const warning = screen
        .getByText('The update could not be confirmed. Check the Inbox before trying again.')
        .closest('section')!
      await act(async () =>
        fireEvent.click(within(warning as HTMLElement).getByRole('button', { name: 'Retry' }))
      )
      expect(transact).toHaveBeenCalledTimes(1)
      expect(await screen.findByText('Inbox is clear')).not.toBeNull()
    })

    it('pages through dismissed history without restoring references outside this Undo', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      rows[0]!.state = 'pending'
      rows.unshift(
        ...Array.from({ length: 100 }, (_, index) => ({ ...rows[1]!, id: `unrelated-${index}` }))
      )
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(search).toHaveBeenCalledWith({
        scope: 'inbox',
        inboxState: 'dismissed',
        limit: 100,
        offset: 100
      })
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      expect(transact.mock.calls.at(-1)?.[0]).toEqual({
        kind: 'restore-candidates',
        candidateIds: ['candidate-2']
      })
      expect(rows.slice(0, 100).every(({ state }) => state === 'dismissed')).toBe(true)
    })

    it('keeps the Undo action and dismissal disabled while a restore is pending', async () => {
      mockInbox(1)
      render(<LiteratureLibraryPage />)
      const dismiss = await screen.findByRole('button', { name: 'Dismiss' })
      await act(async () => fireEvent.click(dismiss))
      let complete: () => void = () => {
        throw new Error('Restore did not start')
      }
      transact.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () =>
              resolve({ kind: 'candidate', id: 'candidate-1', state: 'pending', count: 1 })
          })
      )
      fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
      const toast = screen.getByTestId('literature-dismiss-undo')
      expect(within(toast).getByRole('button', { name: 'Undo' }).matches(':disabled')).toBe(true)
      expect(within(toast).getByRole('button', { name: 'Close' }).matches(':disabled')).toBe(true)
      await act(async () => complete())
      expect(screen.queryByTestId('literature-dismiss-undo')).toBeNull()
    })

    it.each([
      ['single', false],
      ['batch', false],
      ['single', true],
      ['batch', true]
    ] as const)(
      'preserves Undo after a lost %s dismissal response (offline recheck: %s)',
      async (mode, offline) => {
        const rows = mockInbox(2)
        render(<LiteratureLibraryPage />)
        await screen.findByText('Discovery 1')
        const originalTransact = transact.getMockImplementation()!
        const originalSearch = search.getMockImplementation()!
        transact.mockImplementationOnce(async (command) => {
          await originalTransact(command)
          if (offline) search.mockRejectedValue(new Error('Offline'))
          throw new Error('Response lost after commit')
        })
        if (mode === 'batch') await settlePage('Dismiss')
        else
          await act(async () =>
            fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!)
          )
        expect(rows[0]!.state).toBe('dismissed')
        if (offline) {
          expect(screen.queryByText('Discovery 1')).toBeNull()
          search.mockImplementation(originalSearch)
          const writes = transact.mock.calls.length
          await act(async () =>
            fireEvent.click(await screen.findByRole('button', { name: 'Recheck' }))
          )
          expect(transact).toHaveBeenCalledTimes(writes)
        }
        await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
        expect(rows.every(({ state }) => state === 'pending')).toBe(true)
      }
    )

    it('disables Inbox selection and batch controls during a single candidate update', async () => {
      mockInbox(2)
      render(<LiteratureLibraryPage />)
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all references' }))
      let finish: () => void = () => {
        throw new Error('Dismiss did not start')
      }
      transact.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ kind: 'candidate', id: 'candidate-1', state: 'dismissed' })
          })
      )
      fireEvent.click(
        within(screen.getAllByRole('article')[0]!).getByRole('button', { name: 'Dismiss' })
      )
      try {
        expect(
          screen.getAllByRole('checkbox').every((control) => control.matches(':disabled'))
        ).toBe(true)
        for (const name of ['Accept', 'Dismiss', 'Clear selection']) {
          expect(
            screen.getAllByRole('button', { name }).every((control) => control.matches(':disabled'))
          ).toBe(true)
        }
      } finally {
        await act(async () => finish())
      }
    })

    it('recovers the remaining dismissed candidate after another window restores one', async () => {
      const rows = mockInbox(2)
      render(<LiteratureLibraryPage />)
      await settlePage('Dismiss')
      rows[0]!.state = 'pending'
      const readsBeforeUndo = search.mock.calls.length
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo' })))
      // A conflict may be reconciled immediately or leave a corrected subset for an explicit retry.
      const undo = screen.queryByRole('button', { name: 'Undo' })
      if (undo) await act(async () => fireEvent.click(undo))
      expect(
        transact.mock.calls.filter(([command]) => command.kind === 'restore-candidates')
      ).not.toHaveLength(0)
      expect(rows[1]!.state).toBe('pending')
      expect(search.mock.calls.length).toBeGreaterThan(readsBeforeUndo)
    })
  })

  it('shows the total pending Inbox count instead of the loaded page length', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'inbox' ? { ...inboxPage, totalCount: 73 } : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)

    const inbox = await screen.findByRole('button', { name: 'Inbox' })
    await waitFor(() => expect(within(inbox).getByText('73')).not.toBeNull())
    expect(within(inbox).queryByText('1')).toBeNull()
  })

  it('selects and settles the loaded Inbox page as one batch', async () => {
    const first = inboxPage.entries[0] as LiteratureInboxCandidateView
    const second: LiteratureInboxCandidateView = {
      ...first,
      id: 'candidate-2',
      candidate: {
        ...first.candidate,
        item: { ...first.candidate.item, title: 'A second discovery' }
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'inbox' ? { entries: [first, second], totalCount: 2 } : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all references' }))
    expect(screen.getByText('2 selected')).not.toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Accept' })[0]!)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'settle-candidates',
        candidateIds: ['candidate-1', 'candidate-2'],
        state: 'accepted'
      })
    )
  })

  it('shows the current reference URL when opening a table row', async () => {
    const urlOnlyItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, url: 'https://example.test/A', identifiers: [] }
    }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(request.scope === 'library' ? { entries: [urlOnlyItem] } : { entries: [] })
    )
    get.mockResolvedValue(urlOnlyItem)
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))

    const detail = await openReferenceDetail(await screen.findByText(urlOnlyItem.item.title))
    expect(
      within(detail)
        .getByRole('link', { name: `URL: ${urlOnlyItem.item.url}` })
        .getAttribute('href')
    ).toBe(urlOnlyItem.item.url)
  })

  it('shows the current reference URL after cancelling metadata edits and switching references', async () => {
    const first: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, url: 'https://example.test/A', identifiers: [] }
    }
    const second: LiteratureItemView = {
      ...libraryItem,
      id: 'item-2',
      item: {
        ...libraryItem.item,
        title: 'Second reference',
        url: 'https://example.test/B',
        identifiers: []
      }
    }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(request.scope === 'library' ? { entries: [first, second] } : { entries: [] })
    )
    get.mockImplementation((id: string) => Promise.resolve(id === first.id ? first : second))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const firstDetail = await openReferenceDetail(await screen.findByText(first.item.title))
    await openMenu(within(firstDetail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit metadata' }))
    fireEvent.click(within(firstDetail).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull())
    expect(
      within(firstDetail)
        .getByRole('link', { name: `URL: ${first.item.url}` })
        .getAttribute('href')
    ).toBe(first.item.url)
    fireEvent.click(within(firstDetail).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const secondDetail = await openReferenceDetail(await screen.findByText(second.item.title))
    expect(
      within(secondDetail)
        .getByRole('link', { name: `URL: ${second.item.url}` })
        .getAttribute('href')
    ).toBe(second.item.url)
    expect(within(secondDetail).queryByRole('link', { name: `URL: ${first.item.url}` })).toBeNull()
  })

  it('opens the Literature detail selected by a one-shot navigation intent', async () => {
    const urlOnlyItem: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        url: 'https://example.test/reference',
        identifiers: []
      }
    }
    get.mockResolvedValue(urlOnlyItem)
    useNavigationStore.getState().openLiteratureItem(urlOnlyItem.id, 'user')

    render(<LiteratureLibraryPage />)

    await waitFor(() => expect(get).toHaveBeenCalledWith(urlOnlyItem.id))
    const dialog = await screen.findByRole('dialog')
    expect(await screen.findByRole('heading', { name: urlOnlyItem.item.title })).not.toBeNull()
    const urlLink = within(dialog).getByRole('link', {
      name: `URL: ${urlOnlyItem.item.url}`
    })
    expect(urlLink.getAttribute('href')).toBe(urlOnlyItem.item.url)
    expect(urlLink.getAttribute('target')).toBe('_blank')
    expect(urlLink.getAttribute('rel')).toBe('noreferrer')
    expect(useNavigationStore.getState().pendingLiteratureItemId).toBeUndefined()
  })

  it('opens the exact tagged PDF version and reveals its annotation after preview mounting', async () => {
    const annotation: PdfAnnotation = {
      id: 'tagged-note',
      version: 1,
      origin: 'user',
      kind: 'page-note',
      note: 'Check this page',
      tagIds: [],
      literatureVersionId: 'saved-version',
      target: {
        source: {
          kind: 'literature-attachment-version',
          sourceFileId: 'attachment-1',
          versionId: 'saved-version',
          name: 'Saved.pdf',
          path: 'literature-attachment-version:saved-version',
          checksum: 'a'.repeat(64)
        },
        selector: { kind: 'page-note', pageNumber: 3, pageRotation: 0, coordinateVersion: 1 }
      },
      createdAt: '2026-09-20T00:00:00.000Z',
      updatedAt: '2026-09-20T00:00:00.000Z'
    }
    const reveal = vi
      .spyOn(annotationReveal, 'requestPdfAnnotationReveal')
      .mockResolvedValue('revealed')
    get.mockResolvedValue(libraryItem)
    useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user', annotation)
    render(<LiteratureLibraryPage />)
    expect((await screen.findByTestId('literature-pdf-preview')).textContent).toContain(
      'Saved.pdf · literature-attachment-version:saved-version'
    )
    await waitFor(() => expect(reveal).toHaveBeenCalledWith(annotation))
    expect(useNavigationStore.getState().pendingLiteratureAnnotation).toBeUndefined()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close PDF' }))
    expect(screen.queryByTestId('literature-pdf-preview')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    reveal.mockRestore()
  })

  it.each([false, true])(
    'omits empty publication details while retaining identifiers: %s',
    async (hasIdentifier) => {
      get.mockResolvedValue({
        ...libraryItem,
        item: {
          ...libraryItem.item,
          issuedYear: undefined,
          issuedText: '',
          containerTitle: '',
          language: '',
          typeFields: {},
          url: '',
          identifiers: hasIdentifier ? libraryItem.item.identifiers : []
        }
      })
      useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user')
      render(<LiteratureLibraryPage />)
      const detail = within(await screen.findByRole('dialog'))
      expect(detail.getAllByText('Journal article')).toHaveLength(1)
      expect(detail.queryByText('Reference type')).toBeNull()
      expect(Boolean(detail.queryByText('Publication metadata'))).toBe(hasIdentifier)
      if (hasIdentifier)
        expect(detail.getByRole('link', { name: 'DOI: 10.0000/example' })).not.toBeNull()
      expect(
        detail
          .getByRole('button', { name: 'Manage Tags' })
          .compareDocumentPosition(detail.getByRole('heading', { name: libraryItem.item.title })) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(detail.getByRole('button', { name: 'References' })).not.toBeNull()
      expect(detail.getByRole('button', { name: 'Cited by' })).not.toBeNull()
    }
  )

  it('offers stored metadata sources from reference details', async () => {
    get.mockResolvedValue(libraryItem)
    useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user')
    render(<LiteratureLibraryPage />)
    expect(await screen.findByRole('dialog')).not.toBeNull()
    expect(await screen.findByText('Metadata sources')).not.toBeNull()
  })

  it('explains when a linked Literature reference no longer exists', async () => {
    get.mockResolvedValue(undefined)
    useNavigationStore.getState().openLiteratureItem('missing-item', 'user')

    render(<LiteratureLibraryPage />)

    expect(await screen.findByText('This reference is no longer in your Library.')).not.toBeNull()
    expect(useNavigationStore.getState().pendingLiteratureItemId).toBeUndefined()
  })

  it('opens an explicitly scoped Project view and can return to its Workspace', async () => {
    const longProjectName = `Retrieval research ${'project '.repeat(12)}`.trim()
    const openProject = vi.fn(() => true)
    useProjectStore.setState({
      projects: [
        {
          id: 'project-1',
          name: longProjectName,
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useNavigationStore.setState({
      pendingLiteratureProjectId: 'project-1',
      openProject
    })

    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(
        request.scope === 'project-counts'
          ? { entries: [{ projectId: 'project-1', itemCount: 1 }] }
          : request.scope === 'library'
            ? { entries: [libraryItem] }
            : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)

    const projectHeading = await screen.findByRole('heading', { name: longProjectName })
    expect(projectHeading.className).toContain('truncate')
    expect(projectHeading.parentElement?.className).toContain('w-fit')
    expect(projectHeading.parentElement?.className).toContain('max-w-full')
    expect(projectHeading.getAttribute('title')).toBe(longProjectName)
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'library', projectId: 'project-1' })
      )
    )
    expect(useNavigationStore.getState().pendingLiteratureProjectId).toBeUndefined()

    const openProjectButton = screen.getByRole('button', { name: 'Open project' })
    expect(openProjectButton.className).toContain('shrink-0')
    expect(openProjectButton.querySelector('.lucide-external-link')).not.toBeNull()
    expect(projectHeading.nextElementSibling).toBe(openProjectButton)
    fireEvent.click(openProjectButton)
    expect(openProject).toHaveBeenCalledWith('project-1', 'user')

    const reviewButton = screen.getByRole('button', { name: 'Review with agent' })
    expect(reviewButton.getAttribute('data-variant')).toBe('default')
    expect(reviewButton.getAttribute('data-attention')).toBe('true')
    expect(reviewButton.querySelector('.literature-review-cta__content')).not.toBeNull()
    expect(reviewButton.querySelector('.literature-review-cta__mark')).not.toBeNull()
    expect(window.sessionStorage.getItem('open-science:literature-review-cta-attention-seen')).toBe(
      'true'
    )
    fireEvent.click(reviewButton)
    expect(startLiteratureReviewConversation).toHaveBeenCalledWith(
      'project-1',
      { type: 'literature-scope', scope: 'project' },
      'Synthesize this literature into a concise review.'
    )
  })

  it('keeps the selected Project sidebar count aligned with its loaded result total', async () => {
    search.mockImplementation((request: { scope: string; projectId?: string; query?: string }) =>
      Promise.resolve(
        request.scope === 'library' && request.projectId === 'project-1'
          ? { entries: [libraryItem], totalCount: request.query ? 1 : 50 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })

    render(<LiteratureLibraryPage />)

    const projectButton = await screen.findByRole('button', { name: 'Retrieval research' })
    await waitFor(() => expect(within(projectButton).getByText('50')).not.toBeNull())

    filePreviewRenderCount.value = 0
    fireEvent.change(screen.getByLabelText('Search references'), {
      target: { value: 'focused' }
    })
    fireEvent.change(screen.getByLabelText('Search references'), {
      target: { value: 'focused result' }
    })
    expect(filePreviewRenderCount.value).toBe(0)
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'project-1', query: 'focused result' })
      )
    )
    expect(within(projectButton).getByText('50')).not.toBeNull()
  })

  it('opens an explicitly scoped Collection view', async () => {
    const collection = {
      id: 'collection-1',
      revision: 1,
      name: 'TP53 evidence',
      description: 'Curated TP53 studies.',
      itemCount: 1,
      createdAt: 1,
      updatedAt: 1
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: [collection], totalCount: 1 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )
    useNavigationStore.setState({
      activeProjectId: 'project-1',
      pendingLiteratureCollectionId: collection.id
    })

    render(<LiteratureLibraryPage />)

    expect(await screen.findByRole('heading', { name: collection.name })).not.toBeNull()
    expect(screen.getByText(collection.description)).not.toBeNull()
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'library', collectionId: collection.id })
      )
    )
    expect(useNavigationStore.getState().pendingLiteratureCollectionId).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Review with agent' }))
    expect(startLiteratureReviewConversation).toHaveBeenCalledWith(
      'project-1',
      {
        type: 'literature-scope',
        scope: 'collection',
        collectionId: collection.id,
        name: collection.name
      },
      'Synthesize this literature into a concise review.'
    )
  })

  it('keeps the Collection editor open and explains duplicate-name rejection', async () => {
    transact.mockRejectedValueOnce(
      new Error('Error invoking remote method: literature_collection_name_conflict')
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New collection' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Review' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create collection' }))
    expect(
      await within(dialog).findByText(
        'A collection with this name already exists at this level. Choose another name.'
      )
    ).not.toBeNull()
    expect(within(dialog).getByLabelText('Name').getAttribute('value')).toBe('Review')
    expect(screen.getByRole('dialog')).toBe(dialog)
  })

  it.each(['pending', 'failed'] as const)(
    'reopens a saved Collection with its committed revision while directory reload is %s',
    async (reload) => {
      let collection = {
        id: 'collection-1',
        name: 'Screening',
        description: 'Original description',
        revision: 1,
        itemCount: 0,
        createdAt: 1,
        updatedAt: 1
      }
      search.mockImplementation((request: { scope: string }) => {
        if (request.scope === 'collections') {
          if (collection.revision > 1) {
            return reload === 'failed'
              ? Promise.reject(new Error('Directory unavailable'))
              : new Promise(() => {})
          }
          return Promise.resolve({ entries: [{ ...collection }], totalCount: 1 })
        }
        return Promise.resolve(request.scope === 'inbox' ? inboxPage : { entries: [] })
      })
      transact.mockImplementation(
        (command: { expectedRevision?: number; name?: string; description?: string }) => {
          if (command.expectedRevision !== collection.revision)
            return Promise.reject(new Error('literature_collection_revision_conflict'))
          collection = {
            ...collection,
            name: command.name ?? collection.name,
            description: command.description ?? collection.description,
            revision: collection.revision + 1
          }
          return Promise.resolve({ kind: 'collection', id: collection.id })
        }
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(await screen.findByRole('button', { name: collection.name }))
      for (const description of ['First saved description', 'Second saved description']) {
        await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
        fireEvent.click(screen.getByRole('menuitem', { name: 'Edit collection' }))
        const dialog = await screen.findByRole('dialog')
        fireEvent.change(within(dialog).getByLabelText('Description'), {
          target: { value: description }
        })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      }
      expect(collection.revision).toBe(3)
      expect(collection.description).toBe('Second saved description')
      expect(transact.mock.calls.map(([command]) => command.expectedRevision)).toEqual([1, 2])
    }
  )

  it('creates and edits Collections with one shared name and description form', async () => {
    let collection:
      | {
          id: string
          name: string
          description: string
          itemCount: number
          revision: number
          createdAt: number
          updatedAt: number
        }
      | undefined
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: collection ? [collection] : [], totalCount: collection ? 1 : 0 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )
    transact.mockImplementation(
      (command: { kind: string; name?: string; description?: string }) => {
        if (command.kind === 'create-collection') {
          collection = {
            id: 'collection-1',
            revision: 1,
            name: command.name ?? '',
            description: command.description ?? '',
            itemCount: 0,
            createdAt: 1,
            updatedAt: 1
          }
          return Promise.resolve({ kind: 'collection', id: collection.id })
        }
        if (command.kind === 'update-collection' && collection) {
          collection = {
            ...collection,
            name: command.name ?? collection.name,
            description: command.description ?? collection.description,
            updatedAt: 2
          }
          return Promise.resolve({ kind: 'collection', id: collection.id })
        }
        return Promise.resolve({ kind: 'item', id: libraryItem.id, state: 'present' })
      }
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'New collection' }))

    let dialog = await screen.findByRole('dialog')
    const descriptionHelp =
      "Shown in the Library for your reference — not included in the agent's prompt."
    expect(within(dialog).queryByText(descriptionHelp)).toBeNull()
    const descriptionHelpTrigger = within(dialog).getByRole('button', {
      name: descriptionHelp
    })
    fireEvent.focus(descriptionHelpTrigger)
    expect((await screen.findByRole('tooltip')).textContent).toBe(descriptionHelp)
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Screening' }
    })
    fireEvent.change(within(dialog).getByLabelText('Description'), {
      target: { value: 'Papers awaiting review.' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create collection' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'create-collection',
        name: 'Screening',
        description: 'Papers awaiting review.'
      })
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Screening' }))
    expect(await screen.findByText('Papers awaiting review.')).not.toBeNull()

    await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit collection' }))
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Name').getAttribute('value')).toBe('Screening')
    expect(within(dialog).getByLabelText('Description').textContent).toBe('Papers awaiting review.')
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Included studies' }
    })
    fireEvent.change(within(dialog).getByLabelText('Description'), {
      target: { value: 'Final synthesis set.' }
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-collection',
        expectedRevision: 1,
        collectionId: 'collection-1',
        name: 'Included studies',
        description: 'Final synthesis set.'
      })
    )
    expect(await screen.findByRole('heading', { name: 'Included studies' })).not.toBeNull()
    expect(screen.getByText('Final synthesis set.')).not.toBeNull()
  })

  it('opens the Collection editor from its collapsed group without toggling or rerendering the page', () => {
    render(<LiteratureLibraryPage />)
    const collectionsGroup = screen.getByRole('button', { name: 'Collections' })
    const newCollectionButton = screen.getByRole('button', { name: 'New collection' })
    expect(collectionsGroup.parentElement).toBe(newCollectionButton.parentElement)
    expect(collectionsGroup.contains(newCollectionButton)).toBe(false)
    expect(screen.getByRole('button', { name: 'Citation styles' }).parentElement).not.toBe(
      newCollectionButton.parentElement
    )
    fireEvent.click(collectionsGroup)
    filePreviewRenderCount.value = 0

    fireEvent.click(newCollectionButton)

    expect(screen.getByRole('dialog')).not.toBeNull()
    expect(collectionsGroup.getAttribute('aria-expanded')).toBe('false')
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it.each([false, true])(
    'handles Collection deletion while keeping the user in the Library (name conflict: %s)',
    async (nameConflict) => {
      const collection = {
        id: 'collection-1',
        revision: 1,
        name: 'Screening',
        description: 'Papers awaiting review.',
        itemCount: 1,
        createdAt: 1,
        updatedAt: 1
      }
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(
          request.scope === 'collections'
            ? { entries: [collection], totalCount: 1 }
            : request.scope === 'inbox'
              ? inboxPage
              : { entries: [] }
        )
      )
      useNavigationStore.setState({ pendingLiteratureCollectionId: collection.id })

      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', { name: collection.name })
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      const editCollection = screen.getByRole('menuitem', { name: 'Edit collection' })
      const deleteCollection = screen.getByRole('menuitem', { name: 'Delete collection' })
      expect(editCollection.className).toContain('gap-2')
      expect(editCollection.querySelector('svg')?.getAttribute('class')).toContain('shrink-0')
      expect(deleteCollection.className).toContain('gap-2')
      expect(deleteCollection.querySelector('svg')?.getAttribute('class')).toContain('shrink-0')
      fireEvent.click(deleteCollection)

      const alert = await screen.findByRole('alertdialog')
      expect(within(alert).getByText(`Delete “${collection.name}”?`)).not.toBeNull()
      expect(
        within(alert).getByText(
          'References in this collection will remain in All references. This action cannot be undone.'
        )
      ).not.toBeNull()
      if (nameConflict) {
        transact.mockRejectedValueOnce(new Error('literature_collection_name_conflict'))
      } else {
        transact.mockResolvedValueOnce({ kind: 'collection', id: collection.id })
      }
      fireEvent.click(within(alert).getByRole('button', { name: 'Delete collection' }))

      await waitFor(() =>
        expect(transact).toHaveBeenCalledWith({
          kind: 'delete-collection',
          collectionId: collection.id
        })
      )
      if (nameConflict) {
        expect(
          await within(alert).findByText(
            'A child collection would duplicate a top-level name. Rename it before deleting this collection.'
          )
        ).not.toBeNull()
        fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
        expect(await screen.findByRole('heading', { name: collection.name })).not.toBeNull()
      } else {
        expect(await screen.findByRole('heading', { name: 'All references' })).not.toBeNull()
      }
    }
  )

  it.each(['Reading', 'reading'])(
    'allows deleting a parent when its promoted child shares its name (%s)',
    async (childName) => {
      const parent = {
        id: 'parent',
        revision: 1,
        name: 'Reading',
        description: '',
        itemCount: 0,
        createdAt: 1,
        updatedAt: 1
      }
      const child = { ...parent, id: 'child', name: childName, parentId: parent.id }
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(
          request.scope === 'collections' ? { entries: [parent, child] } : { entries: [] }
        )
      )
      useNavigationStore.setState({ pendingLiteratureCollectionId: parent.id })
      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', { name: parent.name })
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete collection' }))
      const alert = await screen.findByRole('alertdialog')
      expect(
        within(alert).getByText('Child collections will move to the top level.')
      ).not.toBeNull()
      expect(
        within(alert).queryByRole('button', { name: 'Rename conflicting collection' })
      ).toBeNull()
      const deleteButton = within(alert).getByRole('button', { name: 'Delete collection' })
      expect(deleteButton.hasAttribute('disabled')).toBe(false)
      transact.mockResolvedValueOnce({ kind: 'collection', id: parent.id })
      fireEvent.click(deleteButton)
      await waitFor(() =>
        expect(transact).toHaveBeenCalledWith({
          kind: 'delete-collection',
          collectionId: parent.id
        })
      )
      expect(await screen.findByRole('heading', { name: 'All references' })).not.toBeNull()
    }
  )

  it('previews promoted children and opens the conflicting child in the existing editor', async () => {
    const parent = {
      id: 'parent',
      revision: 1,
      name: 'Parent',
      description: '',
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1
    }
    const child = { ...parent, id: 'child', name: 'Review', parentId: parent.id }
    const root = { ...parent, id: 'root', name: 'review' }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections' ? { entries: [parent, child, root] } : { entries: [] }
      )
    )
    useNavigationStore.setState({ pendingLiteratureCollectionId: parent.id })
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: parent.name })
    await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete collection' }))
    const alert = await screen.findByRole('alertdialog')
    expect(within(alert).getByText('Child collections will move to the top level.')).not.toBeNull()
    expect(
      within(alert).getByRole('button', { name: 'Delete collection' }).hasAttribute('disabled')
    ).toBe(true)
    fireEvent.click(within(alert).getByRole('button', { name: 'Rename conflicting collection' }))
    const editor = await screen.findByRole('dialog', { name: 'Edit collection' })
    const name = within(editor).getByLabelText('Name')
    expect((name as HTMLInputElement).value).toBe(child.name)
    fireEvent.change(name, { target: { value: 'Child review' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-collection',
        collectionId: child.id,
        expectedRevision: 1,
        name: 'Child review',
        description: ''
      })
    )
    expect(transact).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'delete-collection' })
    )
  })

  it('truncates a long Collection view name without squeezing the action toolbar', async () => {
    const longCollectionName = `Collection ${'research '.repeat(12)}`.trim()
    const collection = {
      id: 'collection-long',
      name: longCollectionName,
      description: '',
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: [collection], totalCount: 1 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(await screen.findByRole('button', { name: longCollectionName }))

    const collectionHeading = await screen.findByRole('heading', { name: longCollectionName })
    expect(collectionHeading.className).toContain('truncate')
    expect(collectionHeading.parentElement?.className).toContain('max-w-full')
    expect(collectionHeading.getAttribute('title')).toBe(longCollectionName)
    expect(
      screen.getByLabelText('Search references').closest('label')?.parentElement?.className
    ).toContain('shrink-0')
  })

  it('adapts navigation to its container until the user chooses a sidebar state', () => {
    let width = 420
    const resize: (() => void)[] = []
    const disconnected = vi.fn()
    const measure = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return { width: this.tagName === 'MAIN' ? width : 0 } as DOMRect
      })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private main = false
        constructor(private callback: () => void) {}
        observe(element: Element): void {
          if (element.tagName === 'MAIN') {
            this.main = true
            resize.push(this.callback)
          }
        }
        unobserve(): void {
          // The production observers disconnect their entire observation set.
        }
        disconnect(): void {
          if (this.main) disconnected()
        }
      }
    )
    try {
      const view = render(<LiteratureLibraryPage />)
      const sidebar = screen.getByRole('complementary')
      expect(sidebar.className).toContain('w-14')
      expect(window.innerWidth).toBeGreaterThan(width)
      const resizeTo = (nextWidth: number): void => {
        width = nextWidth
        act(() => resize.forEach((callback) => callback()))
      }
      resizeTo(1100)
      expect(sidebar.className).toContain('w-60')
      resizeTo(420)
      expect(sidebar.className).toContain('w-14')
      fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar panel' }))
      resizeTo(1100)
      resizeTo(420)
      expect(sidebar.className).toContain('w-60')
      fireEvent.keyDown(window, { key: 'b', metaKey: true })
      expect(sidebar.className).toContain('w-14')
      resizeTo(1100)
      expect(sidebar.className).toContain('w-14')
      view.unmount()
      expect(disconnected).toHaveBeenCalledTimes(1)
    } finally {
      measure.mockRestore()
    }
  })

  it('collapses the Literature navigation into an icon rail', async () => {
    render(<LiteratureLibraryPage />)

    const sidebar = screen.getByRole('complementary')
    expect(sidebar.className).toContain('w-60')
    filePreviewRenderCount.value = 0

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar panel' }))

    expect(sidebar.className).toContain('w-14')
    expect(filePreviewRenderCount.value).toBe(0)
    expect(screen.queryByText('Your research references')).toBeNull()
    expect(screen.getByRole('button', { name: 'Expand sidebar panel' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'All references' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Citation styles' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Journals' })).not.toBeNull()
    expect(
      screen.getByRole('button', { name: 'Citation styles' }).querySelector('.lucide-file-cog')
    ).not.toBeNull()
    expect(
      screen.getByRole('button', { name: 'Journals' }).querySelector('.lucide-library-big')
    ).not.toBeNull()
    for (const label of [
      'Expand sidebar panel',
      'Inbox',
      'All references',
      'Duplicates',
      'Trash',
      'New collection',
      'Citation styles',
      'Journals'
    ]) {
      const button = screen.getByRole('button', { name: label })
      expect(button.hasAttribute('title')).toBe(false)
      fireEvent.pointerMove(button, { pointerType: 'mouse' })
      await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(label))
      fireEvent.pointerLeave(button, { pointerType: 'mouse' })
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    }
    expect(
      screen.getByRole('button', { name: 'New collection' }).parentElement?.className
    ).toContain('items-center')
    fireEvent.click(screen.getByRole('button', { name: 'New collection' }))
    const collectionDialog = screen.getByRole('dialog')
    expect(within(collectionDialog).getByLabelText('Name')).not.toBeNull()
    fireEvent.click(within(collectionDialog).getByRole('button', { name: 'Cancel' }))
    filePreviewRenderCount.value = 0

    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar panel' }))

    expect(sidebar.className).toContain('w-60')
    expect(filePreviewRenderCount.value).toBe(0)
    expect(screen.getByText('Your research references')).not.toBeNull()
  })

  it('keeps large Project and Collection groups compact, collapsible, and selection-aware', async () => {
    useProjectStore.setState({
      projects: Array.from({ length: 8 }, (_, index) => ({
        id: `project-${index + 1}`,
        name: `Project ${index + 1}`,
        description: '',
        isExample: false,
        createdAt: index + 1,
        updatedAt: index + 1
      })),
      isLoaded: true
    })
    const collectionEntries = Array.from({ length: 8 }, (_, index) => ({
      id: `collection-${index + 1}`,
      name: `Collection ${index + 1}`,
      description: '',
      itemCount: index + 1,
      createdAt: index + 1,
      updatedAt: index + 1
    }))
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: collectionEntries, totalCount: collectionEntries.length }
          : request.scope === 'project-counts'
            ? {
                entries: Array.from({ length: 8 }, (_, index) => ({
                  projectId: `project-${index + 1}`,
                  itemCount: (index + 1) * 10
                })),
                totalCount: 8
              }
            : request.scope === 'inbox'
              ? inboxPage
              : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    await screen.findByRole('button', { name: 'Collection 1' })

    expect(screen.queryByRole('button', { name: 'Project 6' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Collection 6' })).toBeNull()
    const sidebarSeparators = within(screen.getByRole('complementary')).getAllByRole('separator')
    expect(sidebarSeparators).toHaveLength(2)
    expect(
      sidebarSeparators.every((separator) => separator.className.includes('bg-border-300/80'))
    ).toBe(true)
    expect(
      screen
        .getByRole('button', { name: 'Project 1' })
        .querySelector('.lucide-gallery-vertical-end')
    ).not.toBeNull()
    await waitFor(() =>
      expect(
        within(screen.getByRole('button', { name: 'Project 1' })).getByText('10')
      ).not.toBeNull()
    )
    expect(screen.getByRole('button', { name: 'Project 1' }).className).not.toContain(
      'transition-colors'
    )
    expect(screen.getByRole('button', { name: 'Collection 1' }).className).not.toContain(
      'transition-colors'
    )

    const projectsGroup = screen.getByRole('button', { name: 'Projects' })
    expect(projectsGroup.className).toContain('h-9')
    expect(projectsGroup.className).toContain('rounded-lg')
    expect(projectsGroup.className).toContain('hover:bg-bg-300')
    expect(projectsGroup.className).not.toContain('transition-colors')
    expect(projectsGroup.getAttribute('aria-expanded')).toBe('true')
    filePreviewRenderCount.value = 0
    fireEvent.click(projectsGroup)
    expect(projectsGroup.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Project 1' })).toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
    fireEvent.click(projectsGroup)

    const showAllProjects = screen.getByRole('button', { name: 'Show all projects' })
    expect(showAllProjects.className.split(/\s+/)).toContain('transition-none')
    fireEvent.click(showAllProjects)
    fireEvent.click(screen.getByRole('button', { name: 'Project 8' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer projects' }))
    expect(screen.getByRole('button', { name: 'Project 8' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Project 5' })).toBeNull()

    const collectionsGroup = screen.getByRole('button', { name: 'Collections' })
    expect(collectionsGroup.className).toContain('h-9')
    expect(collectionsGroup.className).toContain('rounded-lg')
    expect(collectionsGroup.className).toContain('hover:bg-bg-300')
    expect(collectionsGroup.className).not.toContain('transition-colors')
    expect(collectionsGroup.getAttribute('aria-expanded')).toBe('true')
    filePreviewRenderCount.value = 0
    fireEvent.click(collectionsGroup)
    expect(collectionsGroup.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Collection 1' })).toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
    fireEvent.click(collectionsGroup)

    const showAllCollections = screen.getByRole('button', { name: 'Show all collections' })
    expect(showAllCollections.className.split(/\s+/)).toContain('transition-none')
    fireEvent.click(showAllCollections)
    fireEvent.click(screen.getByRole('button', { name: 'Collection 8' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer collections' }))
    expect(screen.getByRole('button', { name: 'Collection 8' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Collection 5' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar panel' }))
    for (const label of ['Project 1', 'Collection 8']) {
      const button = screen.getByRole('button', { name: label })
      fireEvent.pointerMove(button, { pointerType: 'mouse' })
      await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(label))
      fireEvent.keyDown(button, { key: 'Escape' })
      fireEvent.pointerLeave(button, { pointerType: 'mouse' })
    }
  })

  it('toggles the Literature navigation with the platform sidebar shortcut', () => {
    render(<LiteratureLibraryPage />)

    const sidebar = screen.getByRole('complementary')
    const toggle = screen.getByRole('button', { name: 'Collapse sidebar panel' })
    expect(toggle.getAttribute('aria-keyshortcuts')).toBe('Meta+B')

    const collapse = new KeyboardEvent('keydown', {
      key: 'b',
      metaKey: true,
      bubbles: true,
      cancelable: true
    })
    act(() => window.dispatchEvent(collapse))

    expect(collapse.defaultPrevented).toBe(true)
    expect(sidebar.className).toContain('w-14')

    act(() =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'b',
          metaKey: true,
          bubbles: true,
          cancelable: true
        })
      )
    )
    expect(sidebar.className).toContain('w-60')
  })

  it.each(['Complete metadata', 'Find full-text PDF'])(
    'opens batch %s from More actions without writing references',
    async (action) => {
      const entries = [createLibraryItem(1), createLibraryItem(2)]
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries, totalCount: 2 } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByLabelText('Select all references'))
      const toolbar = document.querySelector('[data-slot="literature-selection-toolbar"]')!
      expect(within(toolbar as HTMLElement).queryByRole('button', { name: action })).toBeNull()
      await openMenu(within(toolbar as HTMLElement).getByRole('button', { name: 'More actions' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: action }))
      const dialog = await screen.findByRole('dialog', { name: action })
      expect(within(dialog).getByRole('heading', { name: action })).not.toBeNull()
      expect(within(dialog).getByText('Reference 1')).not.toBeNull()
      expect(within(dialog).getByText('Reference 2')).not.toBeNull()
      expect(completeMetadata).not.toHaveBeenCalled()
      expect(fullText).not.toHaveBeenCalled()
    }
  )

  it.each(['notes.txt'])('attaches mixed file drops including %s', async (secondName) => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    stageLocalFile.mockResolvedValue({
      id: 'upload-1',
      sessionId: '.pending',
      name: 'first.pdf',
      originalName: 'first.pdf',
      path: '/managed/first.pdf',
      mimeType: 'application/pdf',
      size: 8
    })
    importPdf.mockResolvedValue({ item: libraryItem })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(
      await screen.findByText('Corrective Retrieval Augmented Generation')
    )
    await act(async () => {
      fireEvent.drop(detail.querySelector('[data-slot="literature-pdf-drop-zone"]')!, {
        dataTransfer: {
          types: ['Files'],
          files: [
            new File(['%PDF-1.7'], 'first.pdf', { type: 'application/pdf' }),
            new File(['second'], secondName)
          ]
        }
      })
    })
    expect(stageLocalFile).toHaveBeenCalledTimes(2)
    expect(importPdf).toHaveBeenCalledTimes(2)
    expect(within(detail).queryByRole('alert')).toBeNull()
  })

  it.each(['bib', 'bibtex', 'ris', 'nbib', 'txt'])(
    'routes a dropped %s file to reference preview',
    async (extension) => {
      const file = new File(['references'], `references.${extension}`)
      Object.defineProperty(file, 'text', { value: async () => 'reference contents' })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const zone = document.querySelector('[data-slot="literature-import-drop-zone"]')!
      fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [file] } })
      await waitFor(() =>
        expect(importRecords).toHaveBeenCalledWith({
          mode: 'preview',
          content: 'reference contents'
        })
      )
      expect(transact).not.toHaveBeenCalled()
      expect(importPdf).not.toHaveBeenCalled()
    }
  )

  it.each([['paper.pdf', 'references.nbib'], ['one.ris', 'two.bib'], ['notes.docx']])(
    'rejects an unsupported or mixed library drop: %s',
    async (...names) => {
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const files = names.map((name) => new File(['contents'], name))
      fireEvent.drop(document.querySelector('[data-slot="literature-import-drop-zone"]')!, {
        dataTransfer: { types: ['Files'], files }
      })
      expect(screen.getByRole('alert')).not.toBeNull()
      expect(importRecords).not.toHaveBeenCalled()
      expect(transact).not.toHaveBeenCalled()
      expect(stageLocalFile).not.toHaveBeenCalled()
    }
  )

  it('routes dropped PDFs to the existing single and batch review flows', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const zone = document.querySelector('[data-slot="literature-import-drop-zone"]')!
    fireEvent.drop(zone, {
      dataTransfer: { types: ['Files'], files: [new File(['pdf'], 'first.pdf')] }
    })
    expect(await screen.findByRole('dialog', { name: 'Import PDF' })).not.toBeNull()
    expect(stageLocalFile).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.drop(zone, {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['pdf'], 'first.pdf'), new File(['pdf'], 'second.pdf')]
      }
    })
    expect(await screen.findByRole('dialog', { name: 'Import PDFs' })).not.toBeNull()
    expect(stageLocalFile).not.toHaveBeenCalled()
  })

  it.each(['drop', 'picker'])(
    'adds multiple attachments through %s and retains successful files around a failure',
    async (method) => {
      const attached = {
        ...libraryItem,
        attachments: [
          {
            id: 'existing',
            kind: 'fullText' as const,
            title: '',
            sortOrder: 0,
            createdAt: 1,
            updatedAt: 1,
            versions: [
              {
                id: 'existing-v1',
                versionNumber: 1,
                filename: 'existing.pdf',
                contentType: 'application/pdf',
                sizeBytes: 8,
                checksum: 'a'.repeat(64),
                createdAt: 1
              }
            ]
          }
        ]
      }
      search.mockImplementation(async (request: { scope: string }) =>
        request.scope === 'library' ? { entries: [attached] } : { entries: [] }
      )
      stageLocalFile.mockImplementation(async (file: File) => ({
        id: file.name,
        sessionId: '.pending',
        name: file.name,
        originalName: file.name,
        path: `/managed/${file.name}`,
        mimeType: 'application/pdf',
        size: file.size
      }))
      importPdf.mockImplementation(async ({ attachment }: { attachment: { name: string } }) => {
        if (attachment.name === 'bad.pdf') throw new Error('[pdf-invalid]')
        attached.attachments.push({
          ...attached.attachments[0],
          id: attachment.name,
          versions: [
            {
              ...attached.attachments[0].versions[0],
              id: attachment.name,
              filename: attachment.name
            }
          ]
        })
        return { item: { ...attached, attachments: [...attached.attachments] } }
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const detail = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
      const files = ['first.pdf', 'bad.pdf', 'last.pdf'].map(
        (name) => new File(['%PDF'], name, { type: 'application/pdf' })
      )
      if (method === 'drop')
        fireEvent.drop(detail.querySelector('[data-slot="literature-pdf-drop-zone"]')!, {
          dataTransfer: { types: ['Files'], files }
        })
      else fireEvent.change(within(detail).getByLabelText('Add files'), { target: { files } })
      await waitFor(() => expect(importPdf).toHaveBeenCalledTimes(3))
      await screen.findByRole('button', { name: 'Preview last.pdf' })
      expect(screen.getByRole('button', { name: 'Preview first.pdf' })).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Preview existing.pdf' })).not.toBeNull()
      expect(within(detail).getByRole('alert').textContent).toContain(
        'bad.pdf: This PDF is damaged or invalid.'
      )
      expect(importPdf.mock.calls.every(([request]) => request.itemId === libraryItem.id)).toBe(
        true
      )
      expect(importRecords).not.toHaveBeenCalled()
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it('blocks a library drop while reference details are open', async () => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    fireEvent.drop(document.querySelector('[data-slot="literature-import-drop-zone"]')!, {
      dataTransfer: { types: ['Files'], files: [new File(['pdf'], 'paper.pdf')] }
    })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(stageLocalFile).not.toHaveBeenCalled()
    expect(transact).not.toHaveBeenCalled()
  })

  it('shows a cancellable reference import while the file is still being read', async () => {
    let finishRead!: (content: string) => void
    const file = new File(['references'], 'slow.bib')
    Object.defineProperty(file, 'text', {
      value: () =>
        new Promise<string>((resolve) => {
          finishRead = resolve
        })
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    try {
      expect(importRecords).not.toHaveBeenCalled()
      const dialog = screen.queryByRole('dialog')
      expect(dialog).not.toBeNull()
      expect(within(dialog!).getByRole('status')).not.toBeNull()
      expect(within(dialog!).getByText('slow.bib')).not.toBeNull()
      fireEvent.click(within(dialog!).getByRole('button', { name: 'Cancel' }))
    } finally {
      await act(async () => {
        finishRead('@article{x,title={Example}}')
      })
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(importRecords).not.toHaveBeenCalled()
  })

  it('keeps the selection-time reference destination through delayed reading and submission', async () => {
    let finishRead!: (content: string) => void
    const file = new File(['references'], 'slow.bib')
    Object.defineProperty(file, 'text', {
      value: () =>
        new Promise<string>((resolve) => {
          finishRead = resolve
        })
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Retrieval research' }))
    const allReferences = screen.getByRole('button', { name: 'All references' })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    // External navigation can still update page state behind a modal.
    fireEvent.click(allReferences)
    await act(async () => {
      finishRead('@article{x,title={Example}}')
    })
    expect(within(screen.getByRole('dialog')).getByText('Retrieval research')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'set-project-items',
          projectId: 'project-1',
          itemIds: [libraryItem.id]
        })
      )
    )
  })

  it.each(['success', 'failure'] as const)(
    'keeps record import open until delayed destination linking settles with %s',
    async (outcome) => {
      const linking = Promise.withResolvers<LiteratureCatalogReceipt>()
      transact.mockImplementationOnce(() => linking.promise)
      const file = new File(['references'], 'references.bib')
      Object.defineProperty(file, 'text', { value: async () => '@article{x,title={Example}}' })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Retrieval research' }))
      fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
      const dialog = await screen.findByRole('dialog')
      const submit = await within(dialog).findByRole('button', { name: 'Import selected' })
      await waitFor(() => expect(submit).toHaveProperty('disabled', false))
      fireEvent.click(submit)
      await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
      const done = within(dialog).getByRole('button', { name: 'Done' })
      expect(done).toHaveProperty('disabled', true)
      fireEvent.click(done)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.getByRole('dialog')).toBe(dialog)
      await act(async () => {
        if (outcome === 'success') linking.resolve({ kind: 'item', id: libraryItem.id })
        else linking.reject(new Error('Destination unavailable'))
      })
      if (outcome === 'failure')
        expect(
          await within(dialog).findByText(
            'References were saved, but the destination could not be updated. You can find them in All references.'
          )
        ).not.toBeNull()
      await waitFor(() => expect(done).toHaveProperty('disabled', false))
      expect(
        importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
      ).toHaveLength(1)
      fireEvent.click(done)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    }
  )

  // Cross the real 200-item command boundary with one unlinked record.
  it('keeps the committed records and only the linked project subset after a later import batch fails', async () => {
    const importedItems = Array.from({ length: 201 }, (_, index) => {
      const item = createLibraryItem(index)
      return {
        ...item,
        item: {
          ...item.item,
          title: `Partial import reference ${index}`,
          identifiers: [
            { scheme: 'doi' as const, value: `10.0000/import-${index}`, isPrimary: true }
          ]
        }
      }
    })
    const savedItems = new Map<string, LiteratureItemView>()
    const linkedIds = new Set<string>()
    const secondBatch = Promise.withResolvers<LiteratureCatalogReceipt>()
    let revision = 0
    const broadcastSavedItems = (itemIds: string[]): void => {
      // Successful catalog writes publish itemIds before returning their receipt.
      const event = { revision: ++revision, itemIds }
      vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) => listener(event))
    }
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
      if (request.scope === 'project-counts')
        return { entries: [{ projectId: 'project-1', itemCount: linkedIds.size }] }
      if (request.scope !== 'library') return { entries: [], totalCount: 0 }
      const matching = [...savedItems.values()]
        .filter((item) => !request.projectId || item.projectIds.includes(request.projectId))
        .sort((a, b) => b.createdAt - a.createdAt)
      const offset = request.offset ?? 0
      const limit = request.limit ?? 50
      return {
        entries: request.countOnly ? [] : matching.slice(offset, offset + limit),
        totalCount: matching.length,
        nextOffset:
          !request.countOnly && offset + limit < matching.length ? offset + limit : undefined
      }
    })
    importRecords.mockImplementation(async (request: { mode: 'commit' | 'preview' }) => {
      if (request.mode === 'commit') {
        importedItems.forEach((item) => savedItems.set(item.id, item))
        broadcastSavedItems(importedItems.map((item) => item.id))
      }
      return {
        format: 'bibtex',
        items: importedItems.map((item) => item.item),
        entries: importedItems.map((item, index) => ({
          index,
          title: item.item.title,
          status: 'ready',
          warnings: [],
          item: item.item
        })),
        errors: [],
        truncated: false,
        scannedEntries: importedItems.length,
        ...(request.mode === 'commit'
          ? {
              imported: {
                itemIds: importedItems.map((item) => item.id),
                createdCount: importedItems.length,
                reusedCount: 0
              }
            }
          : {})
      }
    })
    transact.mockImplementation((command) => {
      if (command.kind !== 'set-project-items') throw new Error('Unexpected catalog command')
      if (transact.mock.calls.length === 2) return secondBatch.promise
      command.itemIds.forEach((id: string) => {
        linkedIds.add(id)
        savedItems.set(id, { ...savedItems.get(id)!, projectIds: [command.projectId] })
      })
      broadcastSavedItems(command.itemIds)
      return Promise.resolve({ kind: 'item', id: command.itemIds[0], state: 'linked' })
    })
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    const projectButton = screen.getByRole('button', { name: 'Retrieval research' })
    const libraryButton = screen.getByRole('button', { name: 'All references' })
    await within(projectButton).findByText('0')
    const content = '@article{example, title={Example}}'
    const file = new File([content], 'references.bib')
    Object.defineProperty(file, 'text', { value: async () => content })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    const dialog = await screen.findByRole('dialog')
    const submit = await within(dialog).findByRole('button', { name: 'Import selected' })
    await waitFor(() => expect(submit).toHaveProperty('disabled', false))
    fireEvent.click(submit)
    await waitFor(() => expect(transact).toHaveBeenCalledTimes(2))
    expect(transact.mock.calls.map(([command]) => command)).toEqual([
      {
        kind: 'set-project-items',
        projectId: 'project-1',
        itemIds: importedItems.slice(0, 200).map((item) => item.id),
        included: true,
        source: 'library'
      },
      {
        kind: 'set-project-items',
        projectId: 'project-1',
        itemIds: [importedItems[200].id],
        included: true,
        source: 'library'
      }
    ])
    await within(projectButton).findByText('200')
    await within(libraryButton).findByText('201')
    const done = within(dialog).getByRole('button', { name: 'Done' })
    expect(done).toHaveProperty('disabled', true)
    await act(async () => secondBatch.reject(new Error('Second project batch unavailable')))
    expect(
      await within(dialog).findByText(
        'References were saved, but the destination could not be updated. You can find them in All references.'
      )
    ).not.toBeNull()
    expect(within(dialog).getByText('Created').parentElement?.textContent).toBe('201Created')
    expect(within(dialog).getByText('Failed').parentElement?.textContent).toBe('0Failed')
    await waitFor(() => expect(done).toHaveProperty('disabled', false))
    expect(within(dialog).queryByRole('button', { name: 'Import selected' })).toBeNull()
    expect(importRecords.mock.calls.filter(([request]) => request.mode === 'commit')).toEqual([
      [{ mode: 'commit', content }]
    ])
    expect(savedItems.size).toBe(201)
    expect(linkedIds).toEqual(new Set(importedItems.slice(0, 200).map((item) => item.id)))
    fireEvent.click(done)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(within(projectButton).getByText('200')).not.toBeNull()
    expect(screen.getByText(/200 references/)).not.toBeNull()
    await screen.findByLabelText('Select Partial import reference 199')
    expect(screen.queryByLabelText('Select Partial import reference 200')).toBeNull()
    fireEvent.click(libraryButton)
    await screen.findByLabelText('Select Partial import reference 200')
    expect(screen.getByText(/201 references/)).not.toBeNull()
    expect(within(libraryButton).getByText('201')).not.toBeNull()
    expect(within(projectButton).getByText('200')).not.toBeNull()
    expect(transact).toHaveBeenCalledTimes(2)
    expect(importRecords.mock.calls.filter(([request]) => request.mode === 'commit')).toHaveLength(
      1
    )
  }, 60_000)

  it('cleans up a cancelled desktop stage that returns a managed file late', async () => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    let finishStage!: (value: unknown) => void
    stageLocalFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStage = resolve
        })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    fireEvent.change(screen.getByLabelText('Add files'), {
      target: { files: [new File(['pdf'], 'paper.pdf'), new File(['pdf'], 'next.pdf')] }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }))
    await act(async () => {
      finishStage({
        id: 'upload-late',
        sessionId: '.pending',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/managed/late.pdf',
        mimeType: 'application/pdf',
        size: 3
      })
    })
    expect(deleteUpload).toHaveBeenCalledWith({ path: '/managed/late.pdf' })
    expect(stageLocalFile).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toContain('Not added: next.pdf')
    expect(importPdf).not.toHaveBeenCalled()
    expect(claimLocalFile).not.toHaveBeenCalled()
  })

  it('stops remaining PDFs after native annotation cancellation while retaining the committed attachment', async () => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    type Progress = import('../../../../shared/pdf-annotations').PdfNativeAnnotationImportProgress
    let progress!: (event: Progress) => void
    window.api.pdfAnnotations = {
      ...window.api.pdfAnnotations,
      onImportProgress: (listener) => {
        progress = listener
        return () => {}
      }
    }
    stageLocalFile.mockResolvedValue({
      id: 'paper',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/managed/paper.pdf',
      mimeType: 'application/pdf',
      size: 3
    })
    let finishImport!: (value: unknown) => void
    importPdf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishImport = resolve
        })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    fireEvent.change(screen.getByLabelText('Add files'), {
      target: { files: [new File(['pdf'], 'paper.pdf'), new File(['pdf'], 'next.pdf')] }
    })
    await waitFor(() => expect(importPdf).toHaveBeenCalledOnce())
    const operationId = importPdf.mock.calls[0][0].operationId
    act(() =>
      progress({
        operationId,
        phase: 'parsing',
        pagesProcessed: 0,
        pageCount: 2,
        importedCount: 0,
        unsupportedCount: 0
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }))
    expect(window.api.literature.cancelPdfImport).toHaveBeenCalledWith({ operationId })
    const committed = createLibraryItemWithPdf()
    get.mockResolvedValue(committed)
    await act(async () => finishImport({ item: committed }))
    expect(stageLocalFile).toHaveBeenCalledTimes(1)
    expect(importPdf).toHaveBeenCalledTimes(1)
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('Not added: next.pdf')
  })

  it('does not start PDF staging after a pending reference creation outlives the page', async () => {
    let finishCreate!: (value: unknown) => void
    transact.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = resolve
        })
    )
    stageLocalFile.mockResolvedValue({
      id: 'late',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/managed/late.pdf',
      mimeType: 'application/pdf',
      size: 3
    })
    importPdf.mockResolvedValue({ item: libraryItem })
    const page = render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.change(screen.getByLabelText('Import PDFs'), {
      target: { files: [new File(['pdf'], 'paper.pdf')] }
    })
    await screen.findByLabelText('Title')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(transact).toHaveBeenCalledOnce()
    page.unmount()
    await act(async () => {
      finishCreate({ kind: 'item', id: libraryItem.id, state: 'present' })
    })
    expect(stageLocalFile).not.toHaveBeenCalled()
    expect(importPdf).not.toHaveBeenCalled()
  })

  it('aborts the active backend transfer when the library unmounts during native staging', async () => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    let finishStage!: (value: unknown) => void
    stageLocalFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStage = resolve
        })
    )
    const page = render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    fireEvent.change(screen.getByLabelText('Add files'), {
      target: { files: [new File(['pdf'], 'paper.pdf')] }
    })
    const request = stageLocalFile.mock.calls[0][1]
    page.unmount()
    try {
      expect(window.api.uploads.abortTransfer).toHaveBeenCalledWith({
        transferId: request.transferId
      })
    } finally {
      await act(async () => {
        finishStage({
          id: 'upload-late',
          sessionId: '.pending',
          name: 'paper.pdf',
          originalName: 'paper.pdf',
          path: '/managed/late.pdf',
          mimeType: 'application/pdf',
          size: 3
        })
      })
    }
    expect(importPdf).not.toHaveBeenCalled()
    expect(deleteUpload).toHaveBeenCalledWith({ path: '/managed/late.pdf' })
  })

  it.each(['existing', 'new'])(
    'reports cancellation when native staging rejects with an IPC Error for an %s reference',
    async (owner) => {
      search.mockImplementation(async (request: { scope: string }) =>
        request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
      )
      get.mockResolvedValue(libraryItem)
      let rejectStage!: (error: Error) => void
      stageLocalFile.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectStage = reject
          })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const file = new File(['pdf'], 'paper.pdf')
      if (owner === 'existing') {
        await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        fireEvent.change(screen.getByLabelText('Add files'), { target: { files: [file] } })
      } else {
        fireEvent.change(screen.getByLabelText('Import PDFs'), { target: { files: [file] } })
        await screen.findByLabelText('Title')
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      }
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel upload' }))
      await act(async () => {
        rejectStage(new Error('Upload transfer is no longer active.'))
      })
      expect((await screen.findByRole('alert')).textContent).toContain(
        owner === 'existing'
          ? 'Upload cancelled. The reference was kept.'
          : 'PDF upload cancelled. The reference was kept.'
      )
      expect(importPdf).not.toHaveBeenCalled()
    }
  )

  it.each(['existing', 'new'])(
    'shows byte progress and cancellation for a %s reference while a Web PDF chunk is pending',
    async (owner) => {
      search.mockImplementation(async (request: { scope: string }) =>
        request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
      )
      get.mockResolvedValue(libraryItem)
      const uploads = window.api.uploads
      delete uploads.stageLocalFile
      const size = 8 * 1024 * 1024 + 1
      const status = {
        transferId: 'upload-web',
        name: 'large.pdf',
        receivedBytes: 0,
        totalBytes: size
      }
      vi.mocked(uploads.beginTransfer).mockResolvedValue(status)
      let finishChunk!: () => void
      vi.mocked(uploads.appendTransfer).mockImplementation(async (request) => {
        if (request.offset > 0)
          await new Promise<void>((resolve) => {
            finishChunk = resolve
          })
        return { ...status, receivedBytes: request.offset + request.chunk.byteLength }
      })
      vi.mocked(uploads.finishTransfer).mockResolvedValue({
        id: 'upload-web',
        sessionId: '.pending',
        name: 'large.pdf',
        originalName: 'large.pdf',
        path: '/managed/large.pdf',
        mimeType: 'application/pdf',
        size
      })
      importPdf.mockResolvedValue({ item: libraryItem })
      const file = new File([new Uint8Array(size)], 'large.pdf', { type: 'application/pdf' })
      // jsdom Blob lacks arrayBuffer; keep the real staging algorithm and its 8 MiB boundary.
      Object.defineProperty(file, 'slice', {
        value: (start: number, end: number) => ({
          arrayBuffer: async () => new ArrayBuffer(end - start)
        })
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      if (owner === 'existing') {
        await openReferenceDetail(
          await screen.findByText('Corrective Retrieval Augmented Generation')
        )
        fireEvent.change(screen.getByLabelText('Add files'), { target: { files: [file] } })
      } else {
        fireEvent.change(screen.getByLabelText('Import PDFs'), { target: { files: [file] } })
        await screen.findByLabelText('Title')
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      }
      const detail = screen.getByRole('dialog')
      await waitFor(() => expect(uploads.appendTransfer).toHaveBeenCalledTimes(2))
      try {
        expect(within(detail).getByRole('progressbar').getAttribute('value')).toBe(String(size - 1))
        expect(within(detail).getByRole('progressbar').getAttribute('max')).toBe(String(size))
        expect(
          within(detail)
            .getAllByRole('button', { name: 'Close' })
            .every((button) => (button as HTMLButtonElement).disabled)
        ).toBe(true)
        fireEvent.keyDown(detail, { key: 'Escape' })
        expect(screen.getByRole('dialog')).toBe(detail)
        const cancel = within(detail).queryByRole('button', { name: /cancel/i })
        expect(cancel).not.toBeNull()
        fireEvent.click(cancel!)
        expect(within(detail).getByText('Cancelling…')).not.toBeNull()
        expect(uploads.abortTransfer).toHaveBeenCalled()
        expect(importPdf).not.toHaveBeenCalled()
      } finally {
        await act(async () => {
          finishChunk()
        })
      }
      expect(uploads.abortTransfer).toHaveBeenCalled()
      expect(importPdf).not.toHaveBeenCalled()
      expect(uploads.finishTransfer).not.toHaveBeenCalled()
      expect((await screen.findByRole('alert')).textContent).toContain(
        owner === 'existing'
          ? 'Upload cancelled. The reference was kept.'
          : 'PDF upload cancelled. The reference was kept.'
      )
      if (owner === 'new') expect(transact).toHaveBeenCalledTimes(1)
    }
  )

  it('adds a selected PDF to an existing Literature Item through managed staging', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    const staged = {
      id: 'upload-1',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/managed/paper.pdf',
      mimeType: 'application/pdf',
      size: 8
    }
    stageLocalFile.mockResolvedValue(staged)
    importPdf.mockResolvedValue({
      item: {
        ...libraryItem,
        attachments: [
          {
            id: 'attachment-1',
            kind: 'fullText',
            title: '',
            sortOrder: 0,
            versions: [
              {
                id: 'version-1',
                versionNumber: 1,
                filename: 'paper.pdf',
                contentType: 'application/pdf',
                sizeBytes: 8,
                checksum: 'a'.repeat(64),
                createdAt: 2
              }
            ],
            createdAt: 2,
            updatedAt: 2
          }
        ]
      }
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const file = new File(['%PDF-1.7'], 'paper.pdf', { type: 'application/pdf' })
    expect(
      screen.getByText('Drop files here to attach to this reference, or choose files.')
    ).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'Attachments' })).not.toBeNull()
    expect(screen.queryByRole('heading', { name: 'Files' })).toBeNull()
    const dropZone = document.querySelector<HTMLElement>('[data-slot="literature-pdf-drop-zone"]')!
    const pdfInput = screen.getByLabelText('Add files') as HTMLInputElement
    const inputClick = vi.spyOn(pdfInput, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Add files' }))
    expect(inputClick).toHaveBeenCalledOnce()
    const dropEvent = new Event('drop', { bubbles: true })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { types: ['Files'], files: [file] }
    })
    fireEvent(dropZone, dropEvent)

    await waitFor(() =>
      expect(importPdf).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: libraryItem.id,
          attachment: staged,
          operationId: expect.any(String)
        })
      )
    )
    expect(claimLocalFile).toHaveBeenCalledWith({ transferId: expect.any(String) })
    expect(await screen.findByText('8 B')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Preview paper.pdf' }))

    expect(screen.getByTestId('literature-pdf-preview').textContent).toContain(
      'paper.pdf · literature-attachment-version:version-1'
    )
    expect(screen.getByTestId('literature-pdf-preview').dataset.allowReadingContext).toBe('false')

    fireEvent.click(
      within(screen.getByTestId('literature-pdf-preview')).getByRole('button', {
        name: 'Read with agent',
        hidden: true
      })
    )
    expect(await screen.findByRole('heading', { name: 'Read with agent' })).not.toBeNull()
    expect(screen.getByText('Choose a project for this Reading session.')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retrieval research' }))

    await waitFor(() =>
      expect(filterPdfContextCandidates).toHaveBeenCalledWith({
        projectId: 'project-1',
        sources: [
          {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
    expect(startPdfReadingConversation).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({
        path: 'literature-attachment-version:version-1',
        source: 'literature'
      }),
      {
        sourceKind: 'literature-attachment-version',
        sourceFileId: 'attachment-1',
        sourceVersionId: 'version-1'
      }
    )
  })

  it('keeps every Reading project selectable and creation outside the scrolling list', async () => {
    const entry = createLibraryItemWithPdf()
    const template = useProjectStore.getState().projects[0]
    useProjectStore.setState({
      projects: Array.from({ length: 35 }, (_, index) => ({
        ...template,
        id: `project-${index + 1}`,
        name: `Reading project ${index + 1}`
      }))
    })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Preview paper.pdf' }))
    fireEvent.click(
      within(screen.getByTestId('literature-pdf-preview')).getByRole('button', {
        name: 'Read with agent',
        hidden: true
      })
    )
    const dialog = await screen.findByRole('dialog', { name: 'Read with agent' })
    const viewport = dialog.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const lastProject = within(dialog).getByRole('button', { name: 'Reading project 35' })
    expect(viewport.contains(lastProject)).toBe(true)
    expect(viewport.contains(within(dialog).getByRole('button', { name: 'New project' }))).toBe(
      false
    )
    expect(within(viewport).getAllByRole('button')).toHaveLength(35)
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'project 35' } })
    expect(within(viewport).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(lastProject)
    await waitFor(() =>
      expect(startPdfReadingConversation).toHaveBeenCalledWith(
        'project-35',
        expect.objectContaining({ source: 'literature' }),
        {
          sourceKind: 'literature-attachment-version',
          sourceFileId: 'attachment-1',
          sourceVersionId: 'version-1'
        }
      )
    )
  })

  it('reviews a batch of references and opens a three-PDF Reading draft without silently including missing PDFs', async () => {
    const entries = [1, 2, 3, 4].map((id) => {
      const entry = createLibraryItemWithPdf()
      return {
        ...entry,
        id: `item-${id}`,
        item: { ...entry.item, title: `Paper ${id}` },
        attachments: entry.attachments.map((attachment) => ({
          ...attachment,
          id: `attachment-${id}`,
          versions: attachment.versions.map((version) => ({
            ...version,
            id: `version-${id}`,
            filename: `paper-${id}.pdf`
          }))
        }))
      }
    })
    entries.push({ ...createLibraryItem(5), attachments: [] })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library' ? { entries, totalCount: entries.length } : { entries: [] }
      )
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByLabelText('Select all references'))
    fireEvent.click(await selectionButton('Read with agent'))
    await screen.findByText('Choose up to 3 PDFs to read together.')
    expect(await screen.findByText('No readable PDF')).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    for (const id of [1, 2, 3]) fireEvent.click(screen.getByLabelText(`Read Paper ${id}`))
    expect((screen.getByLabelText('Read Paper 4') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Read Paper 2'))
    fireEvent.click(screen.getByLabelText('Read Paper 4'))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retrieval research' }))
    await waitFor(() =>
      expect(startPdfReadingConversations).toHaveBeenCalledWith('project-1', [
        expect.objectContaining({
          source: {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-1',
            sourceVersionId: 'version-1'
          }
        }),
        expect.objectContaining({
          source: {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-3',
            sourceVersionId: 'version-3'
          }
        }),
        expect.objectContaining({
          source: {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-4',
            sourceVersionId: 'version-4'
          }
        })
      ])
    )
    expect(filterPdfContextCandidates).toHaveBeenCalledWith({
      projectId: 'project-1',
      sources: [1, 3, 4].map((id) => ({
        sourceKind: 'literature-attachment-version',
        sourceFileId: `attachment-${id}`,
        sourceVersionId: `version-${id}`
      }))
    })
  })

  it('loads Reading candidates across all matching pages and rejects a partially unreadable selection', async () => {
    const first = createLibraryItemWithPdf()
    const last = {
      ...createLibraryItemWithPdf(),
      id: 'last-item',
      item: { ...libraryItem.item, title: 'Last paper' },
      attachments: first.attachments.map((attachment) => ({
        ...attachment,
        id: 'last-attachment',
        versions: attachment.versions.map((version) => ({ ...version, id: 'last-version' }))
      }))
    }
    const entries = [
      first,
      ...Array.from({ length: 49 }, (_, index) => createLibraryItem(index + 2)),
      last
    ]
    search.mockImplementation((request: { scope: string; offset?: number; limit?: number }) => {
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 50
      return Promise.resolve({
        entries: entries.slice(offset, offset + limit),
        totalCount: 51,
        ...(offset + limit < entries.length ? { nextOffset: offset + limit } : {})
      })
    })
    filterPdfContextCandidates.mockResolvedValue({
      sources: [{ sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' }],
      pendingAttachmentIds: []
    })
    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByLabelText('Select all references'))
    fireEvent.click(allMatchingButton())
    fireEvent.click(await selectionButton('Read with agent'))
    await screen.findByLabelText('Read Last paper')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retrieval research' }))
    expect(
      await screen.findByText('Some selected PDFs cannot be read. Review your selection.')
    ).not.toBeNull()
    expect(startPdfReadingConversations).not.toHaveBeenCalled()
    expect(filterPdfContextCandidates).toHaveBeenCalledWith({
      projectId: 'project-1',
      sources: [
        {
          sourceKind: 'literature-attachment-version',
          sourceFileId: 'attachment-1',
          sourceVersionId: 'version-1'
        },
        {
          sourceKind: 'literature-attachment-version',
          sourceFileId: 'last-attachment',
          sourceVersionId: 'last-version'
        }
      ]
    })
  })

  describe.each(['Retry file verification', 'Remove attachment'])(
    'pending attachment action: %s',
    (action) => {
      const startPendingAction = async (): Promise<{
        detail: HTMLElement
        remount: () => void
        finish: (error?: Error) => Promise<void>
      }> => {
        const entry = createLibraryItemWithPdf()
        search.mockImplementation((request: { scope: string }) =>
          Promise.resolve(
            request.scope === 'library'
              ? { entries: [entry, createLibraryItem(2)] }
              : { entries: [] }
          )
        )
        get.mockResolvedValue(entry)
        let resolve!: (value: unknown) => void
        let reject!: (error: Error) => void
        const pending = new Promise((done, fail) => {
          resolve = done
          reject = fail
        })
        transact.mockImplementation(() => pending)
        const view = render(<LiteratureLibraryPage />)
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        const detail = await openReferenceDetail(
          await within(await screen.findByRole('table')).findByText(entry.item.title)
        )
        fireEvent.click(
          within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
        )
        fireEvent.click(await screen.findByRole('menuitem', { name: action }))
        if (action === 'Remove attachment' && screen.queryByRole('alertdialog')) {
          fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
        }
        await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
        return {
          detail,
          remount: () => {
            view.rerender(<></>)
            view.rerender(<LiteratureLibraryPage />)
          },
          finish: async (error) => {
            await act(async () => {
              if (error) reject(error)
              else
                resolve({
                  kind: 'item',
                  id: entry.id,
                  state: action === 'Remove attachment' ? 'unlinked' : 'present'
                })
              await pending.catch(() => undefined)
            })
          }
        }
      }

      it('does not submit the same operation again after closing and reopening details', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          const original = transact.mock.calls[0][0]
          fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
          fireEvent.click(
            await within(await screen.findByRole('table')).findByText(libraryItem.item.title)
          )
          const reopened = await screen.findByRole('dialog')
          fireEvent.click(
            await within(reopened).findByRole('button', {
              name: 'Attachment actions for paper.pdf'
            })
          )
          fireEvent.click(await screen.findByRole('menuitem', { name: action }))
          if (action === 'Remove attachment' && screen.queryByRole('alertdialog')) {
            fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
          }
          await act(async () => {
            await Promise.resolve()
          })
          expect(transact.mock.calls.map(([command]) => command)).toEqual([original])
        } finally {
          await finish()
        }
      })

      it('keeps progress and the completed result visible after details close', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
          expect(await screen.findByRole('status')).not.toBeNull()
          expect(screen.getByRole('button', { name: 'Preview paper.pdf' })).toHaveProperty(
            'disabled',
            true
          )
          expect(
            screen.getByText(
              action === 'Remove attachment' ? 'Removing attachment…' : 'Verifying file…'
            )
          ).not.toBeNull()
          await finish()
          expect(
            await screen.findByText(
              action === 'Remove attachment' ? 'Attachment removed.' : 'File integrity verified'
            )
          ).not.toBeNull()
          fireEvent.click(
            screen.getByRole('button', { name: 'Dismiss attachment result for paper.pdf' })
          )
          expect(screen.queryByRole('status')).toBeNull()
        } finally {
          await finish()
        }
      })

      it('retains admission when the entire library page remounts', async () => {
        const { finish, remount } = await startPendingAction()
        try {
          remount()
          fireEvent.click(screen.getByRole('button', { name: 'All references' }))
          fireEvent.click(
            await within(await screen.findByRole('table')).findByText(libraryItem.item.title)
          )
          const detail = await screen.findByRole('dialog')
          fireEvent.click(
            await within(detail).findByRole('button', { name: 'Attachment actions for paper.pdf' })
          )
          fireEvent.click(await screen.findByRole('menuitem', { name: action }))
          if (action === 'Remove attachment' && screen.queryByRole('alertdialog')) {
            fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
          }
          expect(transact).toHaveBeenCalledTimes(1)
          await finish()
          await waitFor(() => expect(detail.querySelector('[aria-busy="true"]')).toBeNull())
        } finally {
          await finish()
        }
      })

      it('does not replace a different reference when the operation completes', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
          const other = createLibraryItem(2)
          get.mockResolvedValue(other)
          const otherDetail = await openReferenceDetail(
            await within(await screen.findByRole('table')).findByText(other.item.title)
          )
          get.mockResolvedValue(createLibraryItemWithPdf())
          await finish()
          expect(within(otherDetail).getByText(other.item.title)).not.toBeNull()
          expect(
            within(otherDetail).queryByRole('button', { name: 'Preview paper.pdf' })
          ).toBeNull()
        } finally {
          await finish()
        }
      })

      it('shows a failure after closing and permits a deliberate retry', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
          await finish(new Error('Storage unavailable'))
          expect(await screen.findByRole('alert')).not.toBeNull()
          fireEvent.click(
            await within(await screen.findByRole('table')).findByText(libraryItem.item.title)
          )
          const reopened = await screen.findByRole('dialog')
          transact.mockResolvedValue({ kind: 'item', id: 'item-1', state: 'present' })
          fireEvent.click(
            await within(reopened).findByRole('button', {
              name: 'Attachment actions for paper.pdf'
            })
          )
          fireEvent.click(await screen.findByRole('menuitem', { name: action }))
          if (action === 'Remove attachment' && screen.queryByRole('alertdialog')) {
            fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
          }
          await waitFor(() => expect(transact).toHaveBeenCalledTimes(2))
        } finally {
          await finish()
        }
      })

      it('blocks conflicting actions within the same opening', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          fireEvent.click(
            within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
          )
          fireEvent.click(
            await screen.findByRole('menuitem', {
              name: action === 'Remove attachment' ? 'Retry file verification' : 'Remove attachment'
            })
          )
          expect(transact).toHaveBeenCalledTimes(1)
        } finally {
          await finish()
        }
      })

      it('exposes waiting feedback and disables preview while the operation is pending', async () => {
        const { detail, finish } = await startPendingAction()
        try {
          expect.soft(within(detail).queryByRole('status')).not.toBeNull()
          expect.soft(detail.querySelector('[aria-busy="true"]')).not.toBeNull()
          expect
            .soft(within(detail).getByRole('button', { name: 'Preview paper.pdf' }))
            .toHaveProperty('disabled', true)
          expect.soft(within(detail).queryByText('File integrity verified')).toBeNull()
        } finally {
          await finish()
        }
      })
    }
  )

  it.each(['deletion', 'merge'] as const)(
    'closes an open reference and its preview when returning after %s in another window',
    async (change) => {
      const entry = createLibraryItemWithPdf()
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await openReferenceDetail(await screen.findByText(entry.item.title))
      fireEvent.click(screen.getByRole('button', { name: 'Preview paper.pdf' }))
      expect(screen.getByTestId('literature-pdf-preview')).not.toBeNull()
      // A deleted ID is unavailable; a merged ID resolves to its active survivor.
      const survivor = {
        ...entry,
        id: 'surviving-item',
        item: { ...entry.item, title: 'Surviving reference' }
      }
      search.mockResolvedValue({ entries: change === 'merge' ? [survivor] : [] })
      get.mockResolvedValue(change === 'merge' ? survivor : undefined)
      fireEvent.focus(window)
      await waitFor(() => expect(screen.queryByTestId('literature-pdf-preview')).toBeNull())
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => expect(screen.queryByText(entry.item.title)).toBeNull())
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it.each(['active', 'read failure'] as const)(
    'keeps the open reference on focus after an %s result',
    async (result) => {
      const entry = createLibraryItemWithPdf()
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
      get.mockClear()
      if (result === 'active') get.mockResolvedValue(entry)
      else get.mockRejectedValue(new Error('Controlled lifecycle read failure'))
      await act(async () => fireEvent.focus(window))
      expect(get).toHaveBeenCalledWith(entry.id)
      expect(screen.getByRole('dialog')).toBe(detail)
      expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
    }
  )

  it('offers removal of an individual PDF while retaining the reference', async () => {
    const entry = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(
      await screen.findByText('Corrective Retrieval Augmented Generation')
    )
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
    get.mockResolvedValue({ ...entry, attachments: [] })
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove attachment' }))
    expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'delete-attachment',
        itemId: entry.id,
        attachmentId: 'attachment-1'
      })
    )
    await waitFor(() =>
      expect(within(detail).queryByRole('button', { name: 'Preview paper.pdf' })).toBeNull()
    )
    expect(within(detail).getByText(entry.item.title)).not.toBeNull()
  })

  it('shows a known missing file and retries verification through the attachment menu', async () => {
    const entry = createLibraryItemWithPdf()
    entry.attachments[0].versions[0].availability = 'unavailable'
    entry.attachments[0].versions[0].verificationFailure = 'missing'
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Attachment unavailable')
    const tablePreview = screen.getByRole('button', { name: 'Preview paper.pdf' })
    expect(tablePreview).toHaveProperty('disabled', true)
    fireEvent.click(tablePreview)
    expect(screen.queryByTestId('literature-pdf-preview')).toBeNull()
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    expect(within(detail).getByText('File missing')).not.toBeNull()
    expect(
      (within(detail).getByRole('button', { name: 'Preview paper.pdf' }) as HTMLButtonElement)
        .disabled
    ).toBe(true)
    const repaired = createLibraryItemWithPdf()
    repaired.attachments[0].versions[0].availability = 'available'
    get.mockResolvedValue(repaired)
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Retry file verification' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'verify-attachment',
        itemId: entry.id,
        versionId: 'version-1'
      })
    )
    await waitFor(() => expect(within(detail).queryByText('File missing')).toBeNull())
    expect(within(detail).getByText('File integrity verified')).not.toBeNull()
  })

  it('explains why a session-referenced attachment cannot be removed and keeps its preview', async () => {
    const entry = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    transact.mockRejectedValueOnce(
      new Error('Error invoking remote method: LITERATURE_ATTACHMENT_IN_USE')
    )
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove attachment' }))
    expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
    expect(
      await within(detail).findByText(
        'This PDF is referenced by a chat or its message history and cannot be removed. Unlinking the current chat does not remove historical references.'
      )
    ).not.toBeNull()
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
  })

  it.each([
    ['chat reference', 'LITERATURE_ATTACHMENT_IN_USE'],
    [
      'unreadable session catalog',
      'Cannot remove an attachment without a complete Session catalog.'
    ]
  ])('offers actionable details when removal is blocked by %s', async (_reason, message) => {
    const entry = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    transact.mockRejectedValueOnce(new Error(message))
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove attachment' }))
    expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
    const alert = await within(detail).findByRole('alert')
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
    expect.soft(alert.textContent).not.toBe('The attachment operation failed. Try again.')
    // A user must be able to inspect the blocking reference or recovery diagnosis.
    expect(
      [
        ...within(alert.closest('section')!).queryAllByRole('button'),
        ...within(alert.closest('section')!).queryAllByRole('link')
      ].length
    ).toBeGreaterThan(0)
  })

  it.each(['attachment', 'permanent item'] as const)(
    'shows historical locations and handles unavailable navigation after %s deletion is blocked',
    async (entryPoint) => {
      const entry = createLibraryItemWithPdf()
      const navigate = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(false)
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
      )
      try {
        render(<LiteratureLibraryPage />)
        fireEvent.click(
          screen.getByRole('button', {
            name: entryPoint === 'attachment' ? 'All references' : 'Trash'
          })
        )
        let container: HTMLElement
        if (entryPoint === 'attachment') {
          container = await openReferenceDetail(await screen.findByText(entry.item.title))
          fireEvent.click(
            within(container).getByRole('button', { name: 'Attachment actions for paper.pdf' })
          )
        } else {
          const row = (await screen.findByText(entry.item.title)).closest('tr')!
          await openMenu(within(row).getByRole('button', { name: 'More actions' }))
        }
        transact.mockRejectedValueOnce(
          literatureDeletionError({
            reason: 'referenced',
            issues: [],
            truncated: false,
            references: [
              {
                attachmentId: 'attachment-1',
                versionId: 'version-1',
                projectId: 'project-1',
                sessionId: 'history-session',
                sessionTitle: 'Retained history',
                location: 'message-history',
                messageId: 'historical-message',
                branchId: 'inactive-branch',
                frameId: 'root-frame'
              }
            ]
          })
        )
        fireEvent.click(
          await screen.findByRole('menuitem', {
            name: entryPoint === 'attachment' ? 'Remove attachment' : 'Delete permanently'
          })
        )
        if (entryPoint === 'permanent item') {
          container = screen.getByRole('alertdialog')
          fireEvent.click(within(container).getByRole('button', { name: 'Delete permanently' }))
        } else {
          expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
          fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
        }
        fireEvent.click(await screen.findByRole('button', { name: 'View affected conversations' }))
        expect(screen.getByText('Retained history')).not.toBeNull()
        expect(screen.getByText('Project: Retrieval research')).not.toBeNull()
        expect(screen.getByText('Historical message')).not.toBeNull()
        expect(screen.getByText('Message: historical-message')).not.toBeNull()
        expect(screen.getByText('Branch: inactive-branch')).not.toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'View conversation' }))
        expect(navigate.mock.calls[0]?.slice(0, 3)).toEqual([
          'project-1',
          'history-session',
          'user'
        ])
        expect(
          screen.getByText(
            'This conversation is unavailable here. It may be archived or not loaded.'
          )
        ).not.toBeNull()
        expect(transact).toHaveBeenCalledTimes(1)
      } finally {
        navigate.mockRestore()
      }
    }
  )

  it('opens the diagnosed recovery folder and reports folder access failure without retrying deletion', async () => {
    const entry = createLibraryItemWithPdf()
    const openRecovery = vi
      .fn()
      .mockRejectedValueOnce(new Error('Folder unavailable'))
      .mockResolvedValue(undefined)
    window.api.sessions.openRecoveryFolder = openRecovery
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    transact.mockRejectedValueOnce(
      literatureDeletionError({
        reason: 'scan-incomplete',
        references: [],
        truncated: false,
        issues: [
          {
            projectId: 'project-1',
            fileName: 'damaged-session.json',
            kind: 'corrupt',
            recovered: true
          }
        ]
      })
    )
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove attachment' }))
    expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
    fireEvent.click(await screen.findByRole('button', { name: 'View recovery details' }))
    expect(screen.getByText('damaged-session.json')).not.toBeNull()
    expect(
      screen.getByText('The damaged file was moved aside; its references are still unknown.')
    ).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open recovery folder' }))
    expect(await screen.findByText('Could not open that folder.')).not.toBeNull()
    expect(openRecovery).toHaveBeenCalledWith({ projectId: 'project-1' })
    fireEvent.click(screen.getByRole('button', { name: 'Open recovery folder' }))
    await waitFor(() => expect(screen.queryByText('Could not open that folder.')).toBeNull())
    expect(transact).toHaveBeenCalledTimes(1)
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).not.toBeNull()
  })

  it('refreshes the diagnosis when attachment verification fails', async () => {
    const entry = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    const missing = createLibraryItemWithPdf()
    missing.attachments[0].versions[0].availability = 'unavailable'
    missing.attachments[0].versions[0].verificationFailure = 'missing'
    get.mockResolvedValue(missing)
    transact.mockRejectedValueOnce(new Error('Verification failed'))
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Retry file verification' }))
    expect(
      await within(detail).findByText('The attachment operation failed. Try again.')
    ).not.toBeNull()
    expect(await within(detail).findByText('File missing')).not.toBeNull()
    expect(within(detail).getByRole('button', { name: 'Preview paper.pdf' })).toHaveProperty(
      'disabled',
      true
    )
  })

  it('retains attachment removal success when content cleanup is pending', async () => {
    const entry = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(await screen.findByText(entry.item.title))
    transact.mockResolvedValueOnce({
      kind: 'item',
      id: entry.id,
      state: 'unlinked',
      cleanupPending: true
    })
    get.mockResolvedValue({ ...entry, attachments: [] })
    fireEvent.click(
      within(detail).getByRole('button', { name: 'Attachment actions for paper.pdf' })
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove attachment' }))
    expect(screen.getByRole('alertdialog').textContent).toContain('paper.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete attachment' }))
    expect(await within(detail).findByRole('alert')).not.toBeNull()
    expect(
      within(detail).getByText('Attachment removed. Storage cleanup could not finish.')
    ).not.toBeNull()
    expect(within(detail).queryByRole('button', { name: 'Preview paper.pdf' })).toBeNull()
  })

  function renderAttachmentRow(
    files: {
      id: string
      filename: string
      kind?: string
      unavailable?: boolean
      previous?: string
    }[]
  ): void {
    const entry = createLibraryItemWithPdf()
    const [paper] = entry.attachments
    entry.attachments = files.map(({ id, filename, kind, unavailable, previous }, sortOrder) => {
      const version = {
        ...paper.versions[0],
        id: `version-${id}`,
        filename,
        contentType: 'application/octet-stream',
        checksum: (sortOrder * 2).toString(16).padStart(64, '0'),
        versionNumber: previous ? 2 : 1
      }
      const versions: typeof paper.versions = [
        { ...version, availability: unavailable ? 'unavailable' : undefined }
      ]
      if (previous) {
        versions.push({
          ...version,
          id: `previous-${id}`,
          filename: previous,
          checksum: (sortOrder * 2 + 1).toString(16).padStart(64, '0'),
          versionNumber: 1
        })
      }
      return { ...paper, id, kind: kind ?? 'supplementary', sortOrder, versions }
    })
    search.mockImplementation(async ({ scope }) => ({
      entries: scope === 'library' ? [entry] : []
    }))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
  }

  it('previews the first attachment from the row context menu', async () => {
    renderAttachmentRow([
      { id: 'table', filename: 'S1.xlsx' },
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText' }
    ])
    const button = await screen.findByRole('button', { name: 'Preview paper.pdf' })
    fireEvent.contextMenu(button.closest('tr')!, { clientX: 37, clientY: 51 })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Preview' }))
    const preview = await screen.findByTestId('literature-pdf-preview')
    expect(preview.dataset.attachment).toBe('table')
    expect(preview.textContent).toContain('literature-attachment-version:version-table')
  })

  it('opens a single supplementary table from the row even when the PDF is unavailable', async () => {
    renderAttachmentRow([
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText', unavailable: true },
      { id: 'table', filename: 'S1.XLSX' }
    ])
    expect(await screen.findByRole('button', { name: 'Preview paper.pdf' })).toHaveProperty(
      'disabled',
      true
    )
    fireEvent.click(screen.getByRole('button', { name: 'Preview S1.XLSX' }))
    const preview = await screen.findByTestId('literature-pdf-preview')
    expect(preview.dataset.format).toBe('spreadsheet')
    expect(preview.dataset.attachment).toBe('table')
    expect(preview.textContent).toContain('literature-attachment-version:version-table')
    expect(within(preview).queryByRole('button', { name: 'Read with agent' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a direct attachment shortcut for a standalone figure', async () => {
    renderAttachmentRow([{ id: 'figure', filename: 'figure.png' }])
    fireEvent.click(await screen.findByRole('button', { name: 'Preview figure.png' }))
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('figure')
  })

  it.each([true, false])(
    'opens the single extra attachment directly with the figure first: %s',
    async (figureFirst) => {
      const figure = { id: 'figure', filename: 'figure.png' }
      const paper = { id: 'paper', filename: 'paper.pdf', kind: 'fullText' }
      renderAttachmentRow(figureFirst ? [figure, paper] : [paper, figure])
      const pdf = await screen.findByRole('button', { name: 'Preview paper.pdf' })
      expect(pdf.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      const trigger = screen.getByRole('button', { name: 'Preview figure.png' })
      expect(trigger.textContent).toBe('1')
      act(() => trigger.focus())
      fireEvent.click(trigger)
      const preview = await screen.findByTestId('literature-pdf-preview')
      expect(preview.dataset.attachment).toBe('figure')
      fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF' }))
      await waitFor(() => expect(document.activeElement).toBe(trigger))
    }
  )

  it.each([true, false])(
    'asks which full-text PDF to preview with the supplement first: %s',
    async (supplementFirst) => {
      const paper = { id: 'paper', filename: 'Paper.pdf', kind: 'fullText' }
      const supplement = { id: 'extra', filename: 'Supplementary.pdf', kind: 'fullText' }
      const files = supplementFirst ? [supplement, paper] : [paper, supplement]
      renderAttachmentRow([...files, { id: 'table', filename: 'Data.xlsx' }])
      const trigger = await screen.findByRole('button', { name: 'PDF (2)' })
      expect(screen.getByRole('button', { name: 'Preview Data.xlsx' }).textContent).toBe('1')
      await openMenu(trigger)
      expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(
        files.map((file) => file.filename)
      )
      fireEvent.click(screen.getByRole('menuitem', { name: 'Paper.pdf' }))
      const preview = await screen.findByTestId('literature-pdf-preview')
      expect(preview.dataset.attachment).toBe('paper')
      fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF' }))
      await waitFor(() => expect(document.activeElement).toBe(trigger))
    }
  )

  it('disables unavailable files in the full-text PDF picker', async () => {
    renderAttachmentRow([
      { id: 'missing', filename: 'missing.pdf', kind: 'fullText', unavailable: true },
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText' }
    ])
    await openMenu(await screen.findByRole('button', { name: 'PDF (2)' }))
    expect(
      screen.getByRole('menuitem', { name: 'missing.pdf' }).getAttribute('aria-disabled')
    ).toBe('true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'paper.pdf' }))
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('paper')
  })

  it('groups non-PDF attachments by format regardless of role', async () => {
    renderAttachmentRow([
      { id: 'missing', filename: 'missing.txt', kind: 'supplementary', unavailable: true },
      { id: 'figure', filename: 'figure.jpg' },
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText' },
      { id: 'table', filename: 'data.csv' }
    ])
    expect(await screen.findByRole('button', { name: 'Preview paper.pdf' })).toHaveProperty(
      'disabled',
      false
    )
    const trigger = screen.getByRole('button', { name: 'Attachments: 3' })
    expect(trigger.textContent).toBe('3')
    await openMenu(trigger)
    for (const [name, filename] of [
      ['Tables', 'data.csv'],
      ['Images', 'figure.jpg'],
      ['Other files', 'missing.txt']
    ] as const) {
      const group = screen.getByRole('group', { name })
      expect(within(group).getByRole('menuitem', { name: filename })).not.toBeNull()
    }
    expect(screen.queryByRole('menuitem', { name: 'paper.pdf' })).toBeNull()
    expect(
      screen.getByRole('menuitem', { name: 'missing.txt' }).getAttribute('aria-disabled')
    ).toBe('true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'figure.jpg' }))
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('figure')
  })

  it('opens a single supplementary PDF through the PDF shortcut', async () => {
    renderAttachmentRow([{ id: 'appendix', filename: 'appendix.pdf' }])
    const button = await screen.findByRole('button', { name: /Preview appendix\.pdf/ })
    expect(button.getAttribute('aria-label')).toContain('Supplement')
    expect(button.textContent).toBe('')
    fireEvent.click(button)
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('appendix')
  })

  it('labels the supplementary PDF in the PDF menu when the paper is unavailable', async () => {
    renderAttachmentRow([
      { id: 'appendix', filename: 'appendix.pdf' },
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText', unavailable: true },
      { id: 'table', filename: 'S1.csv' }
    ])
    await openMenu(await screen.findByRole('button', { name: 'PDF (2)' }))
    const appendix = screen.getByRole('menuitem', { name: /appendix\.pdf.*Supplement/ })
    expect(screen.getByRole('menuitem', { name: 'paper.pdf' }).getAttribute('aria-disabled')).toBe(
      'true'
    )
    fireEvent.click(appendix)
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('appendix')
  })

  it('groups current tables across attachment roles and previews the selected file alongside the PDF shortcut', async () => {
    renderAttachmentRow([
      { id: 'missing', filename: 'S1.csv', unavailable: true, previous: 'old.csv' },
      { id: 'selected', filename: 'S2.tsv', previous: 'prior.tsv' },
      { id: 'appendix', filename: 'appendix.pdf', previous: 'old.csv' },
      { id: 'notes', filename: 'notes.csv', kind: 'other' },
      { id: 'paper', filename: 'paper.pdf', kind: 'fullText' }
    ])
    await openMenu(await screen.findByRole('button', { name: 'Attachments: 3' }))
    const tables = within(screen.getByRole('group', { name: 'Tables' }))
    expect(tables.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'S1.csv',
      'S2.tsv',
      'notes.csv'
    ])
    expect(screen.getByRole('menuitem', { name: 'S1.csv' }).getAttribute('aria-disabled')).toBe(
      'true'
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'S2.tsv' }))
    const preview = await screen.findByTestId('literature-pdf-preview')
    expect(preview.dataset.format).toBe('csv')
    expect(preview.dataset.attachment).toBe('selected')
    expect(preview.textContent).toContain('literature-attachment-version:version-selected')
    fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF' }))
    await openMenu(await screen.findByRole('button', { name: 'PDF (2)' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'paper.pdf' }))
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('paper')
  })

  it('keeps duplicate attachment labels distinct from existing numbered filenames', async () => {
    renderAttachmentRow([
      { id: 'first', filename: 'notes' },
      { id: 'second', filename: 'notes' },
      { id: 'numbered', filename: 'notes (2)' }
    ])
    await openMenu(await screen.findByRole('button', { name: 'Attachments: 3' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'notes',
      'notes (3)',
      'notes (2)'
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'notes (3)' }))
    expect(screen.getByTestId('literature-pdf-preview').dataset.attachment).toBe('second')
  })

  it('distinguishes visually equivalent filenames and previews the selected original', async () => {
    renderAttachmentRow([
      { id: 'first', filename: 'Café data.csv' },
      { id: 'second', filename: 'Cafe\u0301  data.csv' },
      { id: 'third', filename: 'Café  data.csv' }
    ])
    await openMenu(await screen.findByRole('button', { name: 'Attachments: 3' }))
    const items = screen.getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Café data.csv',
      'Café data.csv (2)',
      'Café data.csv (3)'
    ])
    fireEvent.click(items[1])
    const preview = await screen.findByTestId('literature-pdf-preview')
    expect(preview.dataset.attachment).toBe('second')
    expect(preview.textContent).toContain('literature-attachment-version:version-second')
  })

  it('distinguishes same-name supplementary tables and returns keyboard focus after preview', async () => {
    renderAttachmentRow([
      { id: 'first', filename: 'data.csv' },
      { id: 'second', filename: 'data.csv' }
    ])
    const trigger = await screen.findByRole('button', { name: 'Attachments: 2' })
    expect(screen.queryByRole('button', { name: 'Preview data.csv' })).toBeNull()
    act(() => trigger.focus())
    await openMenu(trigger)
    expect(screen.getByRole('menuitem', { name: 'data.csv' })).not.toBeNull()
    const second = screen.getByRole('menuitem', { name: 'data.csv (2)' })
    act(() => second.focus())
    fireEvent.keyDown(second, { key: 'Enter' })
    const preview = await screen.findByTestId('literature-pdf-preview')
    expect(preview.dataset.attachment).toBe('second')
    expect(preview.textContent).toContain('literature-attachment-version:version-second')
    fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF' }))
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('keeps an open PDF preview isolated from unrelated library renders', async () => {
    const itemWithPdf = createLibraryItemWithPdf()
    search.mockImplementation(async ({ scope }) => ({
      entries: scope === 'library' ? [itemWithPdf] : []
    }))
    const page = render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(itemWithPdf.item.title))
    fireEvent.click(screen.getByRole('button', { name: 'Preview paper.pdf' }))
    const preview = screen.getByTestId('literature-pdf-preview')
    await act(async () => {})
    filePreviewRenderCount.value = 0
    page.rerender(<LiteratureLibraryPage />)
    expect(filePreviewRenderCount.value).toBe(0)
    expect(screen.getByTestId('literature-pdf-preview')).toBe(preview)
    fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF', hidden: true }))
    await waitFor(() => expect(screen.queryByTestId('literature-pdf-preview')).toBeNull())
  })

  it('preserves reference detail and scroll position while releasing only the PDF scroll lock', async () => {
    const itemWithPdf = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [itemWithPdf] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(
      await screen.findByText('Corrective Retrieval Augmented Generation')
    )
    const trigger = within(detail).getByRole('button', { name: 'Preview paper.pdf' })
    const scrim = detail.previousElementSibling
    const scroll = within(detail).getByText('Attachments').closest('.overflow-y-auto')!
    scroll.scrollTop = 120
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog')).toBe(detail)
    expect(detail.previousElementSibling).toBe(scrim)
    expect(trigger.isConnected).toBe(true)
    expect(scroll.scrollTop).toBe(120)
    const preview = screen.getByTestId('literature-pdf-preview')
    const previewClose = within(preview).getByRole('button', { name: 'Close PDF', hidden: true })
    previewClose.focus()
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 600 })
    await act(async () => {
      preview.dispatchEvent(wheel)
    })
    expect(wheel.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(previewClose)
    fireEvent.click(within(preview).getByRole('button', { name: 'Close PDF', hidden: true }))
    expect(await screen.findByRole('button', { name: 'Preview paper.pdf' })).toBe(trigger)
    expect(screen.getByRole('dialog')).toBe(detail)
    expect(detail.previousElementSibling).toBe(scrim)
    expect(scroll.scrollTop).toBe(120)
    const outsideWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 600 })
    await act(async () => {
      document.body.dispatchEvent(outsideWheel)
    })
    expect(outsideWheel.defaultPrevented).toBe(true)
  })

  it('creates the first Project from the Reading chooser and continues the Reading session', async () => {
    const itemWithPdf = createLibraryItemWithPdf()
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [itemWithPdf] } : { entries: [] })
    )
    useProjectStore.setState({ projects: [], isLoaded: true })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    fireEvent.click(screen.getByRole('button', { name: 'Preview paper.pdf' }))
    fireEvent.click(
      within(screen.getByTestId('literature-pdf-preview')).getByRole('button', {
        name: 'Read with agent',
        hidden: true
      })
    )

    expect(await screen.findByRole('heading', { name: 'No projects yet' })).not.toBeNull()
    expect(
      screen.getByText('Create a project to keep this paper and its Reading session together.')
    ).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    fireEvent.change(await screen.findByLabelText('Name'), {
      target: { value: 'Reading project' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }))

    await waitFor(() =>
      expect(createProjectApi).toHaveBeenCalledWith({
        name: 'Reading project',
        description: '',
        agentContext: '',
        optimizationPrompt: ''
      })
    )
    await waitFor(() =>
      expect(filterPdfContextCandidates).toHaveBeenCalledWith({
        projectId: 'reading-project',
        sources: [
          {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
    expect(startPdfReadingConversation).toHaveBeenCalledWith(
      'reading-project',
      expect.objectContaining({ path: 'literature-attachment-version:version-1' }),
      {
        sourceKind: 'literature-attachment-version',
        sourceFileId: 'attachment-1',
        sourceVersionId: 'version-1'
      }
    )
  })

  it('starts Reading directly in the current Project view', async () => {
    const itemWithPdf = { ...createLibraryItemWithPdf(), projectIds: ['project-1'] }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [itemWithPdf] } : { entries: [] })
    )
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })

    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    fireEvent.click(screen.getByRole('button', { name: 'Preview paper.pdf' }))
    fireEvent.click(
      within(screen.getByTestId('literature-pdf-preview')).getByRole('button', {
        name: 'Read with agent',
        hidden: true
      })
    )

    expect(screen.queryByRole('heading', { name: 'Read with agent' })).toBeNull()
    await waitFor(() =>
      expect(filterPdfContextCandidates).toHaveBeenCalledWith({
        projectId: 'project-1',
        sources: [
          {
            sourceKind: 'literature-attachment-version',
            sourceFileId: 'attachment-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
    expect(startPdfReadingConversation).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ path: 'literature-attachment-version:version-1' }),
      {
        sourceKind: 'literature-attachment-version',
        sourceFileId: 'attachment-1',
        sourceVersionId: 'version-1'
      }
    )
  })

  it('previews and copies a formatted reference from the Literature detail', async () => {
    citationStyles.mockResolvedValueOnce({
      styles: [
        { id: 'apa', title: 'APA Style 7th edition', source: 'built-in' },
        { id: 'mla', title: 'MLA Handbook 9th edition', source: 'built-in' },
        {
          id: 'chicago-author-date',
          title: 'Chicago Manual of Style 18th edition (author-date)',
          source: 'built-in'
        },
        {
          id: 'vancouver',
          title: 'Elsevier - NLM/Vancouver (citation-sequence)',
          source: 'built-in'
        },
        { id: 'ieee', title: 'IEEE Reference Guide version 11.29.2023', source: 'built-in' },
        { id: 'nature', title: 'Nature', source: 'built-in' },
        {
          id: 'american-medical-association',
          title: 'AMA Manual of Style 11th edition',
          source: 'built-in'
        },
        {
          id: 'harvard-cite-them-right',
          title: 'Cite Them Right 12th edition (author-date/Harvard)',
          source: 'built-in'
        }
      ]
    })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    await openMenu(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Citation' }))

    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('heading', { name: 'Citation' })).not.toBeNull()
    await waitFor(() =>
      expect(formatReferences).toHaveBeenCalledWith({
        itemIds: [libraryItem.id],
        styleId: 'apa',
        locale: 'en-US'
      })
    )
    const styleSelect = screen.getByRole('combobox', { name: 'Citation style' })
    await waitFor(() => expect(styleSelect.textContent).toContain('APA Style 7th edition'))
    expect(screen.getByTestId('citation-preview').className).toContain('min-h-48')
    expect(await screen.findByText('(Yan, 2024)')).not.toBeNull()
    expect(
      screen.getByText('Yan, S.-Q. (2024). Corrective Retrieval Augmented Generation.')
    ).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Copy reference' }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'Yan, S.-Q. (2024). Corrective Retrieval Augmented Generation.'
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'Copy BibTeX' }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        '@article{item-1, title = {Corrective Retrieval Augmented Generation}}'
      )
    )

    filePreviewRenderCount.value = 0
    fireEvent.click(styleSelect)
    const styleList = await screen.findByRole('listbox')
    expect(
      within(styleList).getByRole('option', {
        name: 'Chicago Manual of Style 18th edition (author-date)'
      })
    ).not.toBeNull()
    expect(within(styleList).getByRole('option', { name: 'Nature' })).not.toBeNull()
    expect(within(styleList).getAllByRole('option', { name: /Vancouver/ })).toHaveLength(1)
    fireEvent.click(await screen.findByRole('option', { name: 'MLA Handbook 9th edition' }))
    await waitFor(() =>
      expect(formatReferences).toHaveBeenCalledWith({
        itemIds: [libraryItem.id],
        styleId: 'mla',
        locale: 'en-US'
      })
    )
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))

    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(
      screen.getByRole('heading', { name: 'Corrective Retrieval Augmented Generation' })
    ).not.toBeNull()
  })

  it('keeps the Citation view open when the style selector is toggled twice quickly', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    await openMenu(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Citation' }))

    const detailDialog = screen.getByRole('dialog')
    const detailOverlay = detailDialog.previousElementSibling as HTMLElement
    fireEvent.click(within(detailDialog).getByRole('combobox', { name: 'Citation style' }))
    fireEvent.click(screen.getByRole('option', { name: 'APA' }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    fireEvent.pointerDown(detailOverlay, { button: 0, ctrlKey: false })
    fireEvent.click(detailOverlay)

    expect(screen.getAllByRole('dialog')).toEqual([detailDialog])
    expect(within(detailDialog).getByRole('heading', { name: 'Citation' })).not.toBeNull()
  })

  it('opens the Citation styles manager from its Literature navigation entry', async () => {
    render(<LiteratureLibraryPage />)

    const settingsButton = screen.getByRole('button', { name: 'Citation styles' })
    const newCollectionButton = screen.getByRole('button', { name: 'New collection' })
    expect(settingsButton.closest('aside')).not.toBeNull()
    expect(
      newCollectionButton.compareDocumentPosition(settingsButton) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    fireEvent.click(settingsButton)

    expect(await screen.findByRole('heading', { name: 'Citation styles' })).not.toBeNull()
    const allReferences = screen.getByRole('button', { name: 'All references' })
    expect(allReferences.className).not.toContain('font-medium')
    expect(allReferences.getAttribute('aria-current')).toBeNull()
    expect(settingsButton.getAttribute('aria-current')).toBe('page')
  })

  it('opens the Journals manager inside Literature', async () => {
    render(<LiteratureLibraryPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Journals' }))

    expect(
      await screen.findByRole('heading', { name: 'Journals' }, { timeout: 10_000 })
    ).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Download template' })).not.toBeNull()
    expect(await screen.findByRole('button', { name: 'Import attributes' })).not.toBeNull()
    expect(screen.getByText('Drag and drop or click to upload')).not.toBeNull()
  })

  it.each([
    { id: 'custom:preview', title: 'Imported journal style', source: 'custom' as const },
    { id: 'vancouver', title: 'Vancouver', source: 'built-in' as const }
  ])('shows styles before generating the $source CSL preview on hover', async (style) => {
    const styles = [style]
    let resolvePreview!: (value: {
      styles: typeof styles
      preview: { styleId: string; inText: string; reference: string }
    }) => void
    citationStyles.mockImplementation((request: { kind: string }) =>
      request.kind === 'list'
        ? Promise.resolve({ styles })
        : new Promise((resolve) => {
            resolvePreview = resolve
          })
    )
    render(<LiteratureLibraryPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Citation styles' }))
    expect(await screen.findByRole('heading', { name: 'Citation styles' })).not.toBeNull()
    expect(await screen.findByText(style.title)).not.toBeNull()
    expect(citationStyles).toHaveBeenCalledTimes(1)

    const customPreviewTrigger = screen.getByLabelText(`Preview: ${style.title}`)
    expect(screen.queryByText('(Rivera and Chen 2024)')).toBeNull()
    fireEvent.pointerEnter(customPreviewTrigger, { pointerType: 'mouse' })
    fireEvent.pointerMove(customPreviewTrigger, { pointerType: 'mouse' })

    await waitFor(() =>
      expect(citationStyles).toHaveBeenLastCalledWith({
        kind: 'preview',
        styleId: style.id
      })
    )
    expect((await screen.findAllByText('Loading preview…')).length).toBeGreaterThan(0)
    await act(async () =>
      resolvePreview({
        styles,
        preview: {
          styleId: style.id,
          inText: '(Rivera and Chen 2024)',
          reference: 'Rivera, Alex, and Wei Chen. 2024. Genome Editing in Human Cells.'
        }
      })
    )

    expect((await screen.findAllByText('(Rivera and Chen 2024)')).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Rivera, Alex, and Wei Chen/).length).toBeGreaterThan(0)
  })

  it('adds a Library reference to an active Project from its detail', async () => {
    let resolveProjectLink: (() => void) | undefined
    transact.mockImplementationOnce(
      () => new Promise((resolve) => (resolveProjectLink = () => resolve({ kind: 'item' })))
    )
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const project = screen.getByRole('checkbox', { name: 'Retrieval research' })
    expect(screen.queryByLabelText('Search projects')).toBeNull()
    expect(project.getAttribute('aria-checked')).toBe('false')
    filePreviewRenderCount.value = 0
    fireEvent.click(project)

    expect(project.getAttribute('aria-checked')).toBe('true')
    expect(project.getAttribute('aria-busy')).toBe('true')
    expect(filePreviewRenderCount.value).toBe(0)
    expect(project.className).not.toContain('disabled:opacity-50')

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-project-item',
        projectId: 'project-1',
        itemId: 'item-1',
        included: true,
        source: 'library'
      })
    )
    await act(async () => resolveProjectLink?.())
    await waitFor(() => expect(project.getAttribute('aria-busy')).toBe('false'))
  })

  it('rolls back an optimistic Project link when persistence fails', async () => {
    transact.mockRejectedValueOnce(new Error('database is locked'))
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const project = screen.getByRole('checkbox', { name: 'Retrieval research' })
    fireEvent.click(project)

    expect(project.getAttribute('aria-checked')).toBe('true')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Project link could not be updated.'
    )
    await waitFor(() => expect(project.getAttribute('aria-checked')).toBe('false'))
  })

  it('removes an unlinked reference from the active Project view', async () => {
    const projectItem = { ...libraryItem, projectIds: ['project-1'] }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [projectItem] } : { entries: [] })
    )
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })

    render(<LiteratureLibraryPage />)
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const project = screen.getByRole('checkbox', { name: 'Retrieval research' })
    expect(project.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(project)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-project-item',
        projectId: 'project-1',
        itemId: 'item-1',
        included: false,
        source: 'library'
      })
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('searches a long Project list and keeps long names inside the Project column', async () => {
    const longProjectName = `P5 ${'5'.repeat(48)}`
    useProjectStore.setState({
      projects: Array.from({ length: 6 }, (_, index) => ({
        id: `project-${index + 1}`,
        name: index === 4 ? longProjectName : `P${index + 1}`,
        description: '',
        isExample: false,
        createdAt: index + 1,
        updatedAt: index + 1
      })),
      isLoaded: true
    })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detailDialog = screen.getByRole('dialog')
    const projectSearch = screen.getByLabelText('Search projects')
    const longProjectLabel = within(detailDialog).getByText(longProjectName)
    expect(longProjectLabel.className).toContain('truncate')
    expect(longProjectLabel.parentElement?.className).toContain('min-w-0')
    filePreviewRenderCount.value = 0
    fireEvent.change(projectSearch, { target: { value: 'P4' } })

    expect(screen.getByRole('checkbox', { name: 'P4' })).not.toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'P1' })).toBeNull()

    fireEvent.change(projectSearch, { target: { value: 'missing project' } })
    expect(screen.getByText('No matching projects')).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('organizes a Library reference in an existing collection', async () => {
    let resolveCollectionLink: (() => void) | undefined
    transact.mockImplementationOnce(
      () => new Promise((resolve) => (resolveCollectionLink = () => resolve({ kind: 'item' })))
    )
    search.mockImplementation((request: { scope: string }) => {
      if (request.scope === 'collections') {
        return Promise.resolve({
          entries: [
            {
              id: 'collection-1',
              revision: 1,
              name: 'Retrieval methods',
              itemCount: 0,
              createdAt: 1,
              updatedAt: 1
            },
            ...Array.from({ length: 5 }, (_, index) => ({
              id: `collection-${index + 2}`,
              name: `Collection ${index + 2}`,
              itemCount: 0,
              createdAt: index + 2,
              updatedAt: index + 2
            }))
          ]
        })
      }
      return Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : inboxPage)
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const collectionSearch = await screen.findByLabelText('Search collections')
    filePreviewRenderCount.value = 0
    fireEvent.change(collectionSearch, { target: { value: 'Retrieval' } })

    const collection = screen.getByRole('checkbox', { name: 'Retrieval methods' })
    expect(screen.queryByRole('checkbox', { name: 'Collection 2' })).toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
    expect(collection.className).toContain('w-full')
    expect(collection.className).toContain('hover:bg-muted')
    expect(collection.getAttribute('aria-checked')).toBe('false')
    filePreviewRenderCount.value = 0
    fireEvent.click(collection)

    expect(collection.getAttribute('aria-checked')).toBe('true')
    expect(collection.getAttribute('aria-busy')).toBe('true')
    expect(filePreviewRenderCount.value).toBe(0)
    expect(collection.className).not.toContain('disabled:opacity-50')

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-collection-item',
        collectionId: 'collection-1',
        itemId: libraryItem.id,
        included: true
      })
    )
    await act(async () => resolveCollectionLink?.())
    await waitFor(() => expect(collection.getAttribute('aria-busy')).toBe('false'))
  })

  it('rolls back an optimistic Collection link when persistence fails', async () => {
    transact.mockRejectedValueOnce(new Error('database is locked'))
    search.mockImplementation((request: { scope: string }) => {
      if (request.scope === 'collections') {
        return Promise.resolve({
          entries: [
            {
              id: 'collection-1',
              revision: 1,
              name: 'Retrieval methods',
              itemCount: 0,
              createdAt: 1,
              updatedAt: 1
            }
          ]
        })
      }
      return Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : inboxPage)
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const collection = await screen.findByRole('checkbox', { name: 'Retrieval methods' })
    fireEvent.click(collection)

    expect(collection.getAttribute('aria-checked')).toBe('true')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Collection link could not be updated.'
    )
    await waitFor(() => expect(collection.getAttribute('aria-checked')).toBe('false'))
  })

  it('keeps the detail Tag menu open after an assignment snapshot refresh', async () => {
    const tagsApi = window.api.tags as unknown as {
      snapshot: ReturnType<typeof vi.fn>
      setAssignment: ReturnType<typeof vi.fn>
      onChanged: ReturnType<typeof vi.fn>
    }
    let emitChanged: ((event: { revision: number }) => void) | undefined
    const assignedSnapshot = {
      revision: 2,
      tags: [
        {
          id: 'tag-favorite',
          systemKey: 'favorite' as const,
          createdAt: 1,
          updatedAt: 2
        }
      ],
      assignments: []
    }
    tagsApi.setAssignment.mockResolvedValue(assignedSnapshot)
    tagsApi.snapshot.mockResolvedValue(assignedSnapshot)
    tagsApi.onChanged.mockImplementation((listener: (event: { revision: number }) => void) => {
      emitChanged = listener
      return () => undefined
    })
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detailDialog = screen.getByRole('dialog')
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Manage Tags' }))
    fireEvent.click(screen.getByRole('option', { name: 'Favorites' }))
    await waitFor(() => expect(tagsApi.setAssignment).toHaveBeenCalledOnce())
    await act(async () => {
      emitChanged?.({ revision: 3 })
      await Promise.resolve()
    })

    expect(screen.getByText('Add or remove Tags')).not.toBeNull()
    expect(screen.getByRole('option', { name: 'Favorites' })).not.toBeNull()

    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('Add or remove Tags')).toBeNull())
  })

  it('keeps the reference detail open when the Tag menu trigger is toggled', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detail = screen.getByRole('dialog')
    const trigger = within(detail).getByRole('button', { name: 'Manage Tags' })
    expect(trigger.style.pointerEvents).toBe('auto')
    filePreviewRenderCount.value = 0
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)
    expect(screen.getByRole('listbox')).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('dialog')).toBe(detail)
  })

  it('keeps the reference detail open when a portaled child requests a delayed dismiss', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detail = screen.getByRole('dialog')
    const trigger = within(detail).getByRole('button', { name: 'Manage Tags' })
    fireEvent.click(trigger)
    expect(screen.getByRole('listbox')).not.toBeNull()

    fireEvent.click(trigger)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10))
    })

    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('dialog')).toBe(detail)
  })

  it('updates citation metadata from the Literature detail', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    const updatedItem: LiteratureItemView = {
      ...libraryItem,
      metadataRevision: 2,
      item: {
        ...libraryItem.item,
        title: 'Corrective RAG',
        creators: [
          {
            nameMode: 'person',
            givenName: 'Shiqi',
            familyName: 'Yan',
            creatorType: 'author'
          }
        ]
      }
    }
    get.mockResolvedValue(updatedItem)

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detailDialog = screen.getByRole('dialog')
    expect(detailDialog.className).toContain('h-[min(840px,calc(100vh-2rem))]')
    await openMenu(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit metadata' }))

    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('dialog')).toBe(detailDialog)
    expect(screen.getByRole('heading', { name: 'Edit metadata' })).not.toBeNull()

    const identifierValue = screen.getByRole('textbox', { name: 'DOI' })
    const identifierType = within(identifierValue.parentElement!).getByRole('combobox', {
      name: 'Type'
    })
    expect(identifierType.className).toContain('h-8')
    expect(identifierValue.className).toContain('h-8')

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Corrective RAG' } })
    fireEvent.change(screen.getByLabelText('Given name'), { target: { value: 'Shiqi' } })
    fireEvent.click(screen.getByText('Advanced settings'))
    fireEvent.change(screen.getByLabelText('Volume'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('Issue'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('Pages'), { target: { value: '44–58' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-item',
        itemId: libraryItem.id,
        expectedMetadataRevision: 1,
        item: expect.objectContaining({
          title: 'Corrective RAG',
          creators: [
            expect.objectContaining({
              givenName: 'Shiqi',
              familyName: 'Yan',
              creatorType: 'author'
            })
          ],
          typeFields: expect.objectContaining({ volume: '12', issue: '3', pages: '44–58' })
        })
      })
    )
    await waitFor(() => expect(get).toHaveBeenCalledWith(libraryItem.id))
    expect(await screen.findByRole('heading', { name: 'Corrective RAG' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('presents reference details in a compact reading-first hierarchy', async () => {
    const sparseItem: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        creators: [],
        issuedYear: undefined,
        containerTitle: '',
        typeFields: { publisher: 'Open Research Press' }
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [sparseItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByText('Unknown')).toBeNull()
    expect(
      within(dialog)
        .getAllByText('Journal article')
        .filter((element) => !element.className.includes('sr-only'))
    ).toHaveLength(1)
    expect(within(dialog).getByText('Open Research Press')).not.toBeNull()

    const headings = within(dialog)
      .getAllByRole('heading')
      .map((heading) => heading.textContent)
    expect(headings.indexOf('Abstract')).toBeLessThan(headings.indexOf('Publication metadata'))
  })

  it('uses the full journal title when only an article short title is available', async () => {
    const entry: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        containerTitle: 'Journal of Useful Results',
        shortTitle: 'Article short title',
        issuedText: '2024',
        typeFields: {},
        identifiers: []
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [entry] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText(entry.item.title))
    expect(
      within(screen.getByRole('dialog')).getByText('Journal of Useful Results. 2024')
    ).not.toBeNull()
  })

  it('orders a reference detail as publication, title, full authors, abstract, then metadata', async () => {
    const richItem: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        itemType: 'review',
        issuedText: '2024 Jan',
        shortTitle: 'Article short title',
        typeFields: {
          volume: '12',
          issue: '3',
          pages: '44-58',
          journalAbbreviation: 'J Retrieval'
        },
        creators: [
          ...libraryItem.item.creators,
          {
            nameMode: 'person',
            givenName: 'Jia-Chen',
            familyName: 'Gu',
            creatorType: 'author'
          },
          {
            nameMode: 'person',
            givenName: 'Yun',
            familyName: 'Zhu',
            creatorType: 'author'
          },
          {
            nameMode: 'person',
            givenName: 'Zhen-Hua',
            familyName: 'Ling',
            creatorType: 'author'
          }
        ]
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [richItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const dialog = screen.getByRole('dialog')
    const publication = within(dialog).getByText(
      'J Retrieval. 2024 Jan;12(3):44-58. doi: 10.0000/example'
    )
    const title = within(dialog).getByRole('heading', {
      name: 'Corrective Retrieval Augmented Generation'
    })
    const authors = within(dialog)
      .getAllByText('Shi-Qi Yan, Jia-Chen Gu, Yun Zhu, Zhen-Hua Ling')
      .find((element) => !element.className.includes('sr-only'))!
    const abstract = within(dialog).getByRole('heading', { name: 'Abstract' })
    const metadata = within(dialog).getByRole('heading', { name: 'Publication metadata' })

    expect(
      publication.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(title.compareDocumentPosition(authors) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      authors.compareDocumentPosition(abstract) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      abstract.compareDocumentPosition(metadata) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(title.className).toContain('line-clamp-3')
    expect(authors.className).not.toContain('truncate')
    expect(authors.className).toContain('line-clamp-5')
    expect(authors.closest('section')?.parentElement?.className).toContain('overflow-y-auto')
    expect(within(dialog).getAllByText('Review')).toHaveLength(1)
  })

  it('collapses an overflowing author list until the reader expands it', async () => {
    const creators = Array.from({ length: 20 }, (_, index) => ({
      nameMode: 'person' as const,
      givenName: `Author ${index + 1}`,
      familyName: 'Researcher',
      creatorType: 'author'
    }))
    const longItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, abstract: '', creators }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [longItem] } : { entries: [] })
    )
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(240)
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120)

    try {
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await openReferenceDetail(
        await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
      )

      const authorsSection = within(screen.getByRole('dialog'))
        .getByRole('heading', { name: 'Authors' })
        .closest('section')!
      const authors = authorsSection.querySelector('p')!
      expect(authors.className).toContain('line-clamp-5')
      fireEvent.click(within(authorsSection).getByRole('button', { name: 'Show more' }))
      expect(authors.className).not.toContain('line-clamp-5')
      expect(within(authorsSection).getByRole('button', { name: 'Show less' })).not.toBeNull()
    } finally {
      scrollHeight.mockRestore()
      clientHeight.mockRestore()
    }
  })

  it('collapses an overflowing abstract until the reader expands it', async () => {
    const longAbstract = Array.from(
      { length: 12 },
      (_, index) => `Abstract line ${index + 1}`
    ).join('\n')
    const longItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, abstract: longAbstract }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [longItem] } : { entries: [] })
    )
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(288)
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(192)

    try {
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await openReferenceDetail(
        await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
      )

      const dialog = within(screen.getByRole('dialog'))
      const abstract = dialog.getByText(
        (_content, element) => element?.tagName === 'P' && element.textContent === longAbstract
      )
      const abstractSection = abstract.closest('section')!
      expect(abstract.className).toContain('line-clamp-8')
      const showMore = within(abstractSection).getByRole('button', { name: 'Show more' })
      expect(showMore.className).toContain('hover:bg-primary/10')
      expect(showMore.className).toContain('px-2')
      fireEvent.click(showMore)
      expect(abstract.className).not.toContain('line-clamp-8')
      expect(within(abstractSection).getByRole('button', { name: 'Show less' })).not.toBeNull()
    } finally {
      scrollHeight.mockRestore()
      clientHeight.mockRestore()
    }
  })

  it('shows metadata URLs as icon-only external links when enabled', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['url'] })
    )
    const linkedItem: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        url: 'https://pubmed.ncbi.nlm.nih.gov/39125710/'
      }
    }
    const unsafeItem: LiteratureItemView = {
      ...libraryItem,
      id: 'item-unsafe-url',
      item: {
        ...libraryItem.item,
        title: 'Unsafe URL reference',
        url: 'javascript:alert(1)'
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library' ? { entries: [linkedItem, unsafeItem] } : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Corrective Retrieval Augmented Generation')

    expect(screen.getByRole('columnheader', { name: 'URL' })).not.toBeNull()
    const link = screen.getByRole('link', {
      name: 'URL: https://pubmed.ncbi.nlm.nih.gov/39125710/'
    })
    expect(within(link).getByText('https://pubmed.ncbi.nlm.nih.gov/39125710/').className).toContain(
      'sr-only'
    )
    expect(link.getAttribute('href')).toBe('https://pubmed.ncbi.nlm.nih.gov/39125710/')
    expect(link.getAttribute('target')).toBe('_blank')
    const unsafeRow = screen.getByRole('button', { name: 'Unsafe URL reference' }).closest('tr')
    expect(unsafeRow).not.toBeNull()
    expect(within(unsafeRow!).queryByRole('link')).toBeNull()
  })

  it.each([
    ['10.1234/part/../one', 'https://doi.org/10.1234/part%2F..%2Fone'],
    ['10.1234/.', undefined]
  ])('keeps a DOI identity intact in detail navigation: %s', async (doi, href) => {
    const linkedItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, identifiers: [{ scheme: 'doi', value: doi!, isPrimary: true }] }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [linkedItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(
      await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
    )
    if (href) {
      expect(within(detail).getByRole('link', { name: `DOI: ${doi}` })).toHaveProperty('href', href)
    } else {
      expect(within(detail).queryByRole('link', { name: `DOI: ${doi}` })).toBeNull()
      expect(within(detail).getByText(doi!)).not.toBeNull()
    }
  })

  it('links DOI, PMID, and PMCID identifiers from reference details', async () => {
    const linkedItem: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        identifiers: [
          { scheme: 'doi', value: '10.1234/exampleCopyright', isPrimary: true },
          { scheme: 'pmid', value: '32877581', isPrimary: false },
          { scheme: 'pmcid', value: 'PMC7610567', isPrimary: false }
        ]
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [linkedItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const detail = await openReferenceDetail(
      await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
    )

    expect(
      within(detail).getByRole('link', { name: 'DOI: 10.1234/exampleCopyright' })
    ).toHaveProperty('href', 'https://doi.org/10.1234/exampleCopyright')
    expect(within(detail).getByRole('link', { name: 'PMID: 32877581' })).toHaveProperty(
      'href',
      'https://pubmed.ncbi.nlm.nih.gov/32877581/'
    )
    expect(within(detail).getByRole('link', { name: 'PMCID: PMC7610567' })).toHaveProperty(
      'href',
      'https://pmc.ncbi.nlm.nih.gov/articles/PMC7610567/'
    )
  })

  it('starts supplement queries only from the attachment button and supports Back and reopening', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    const supplements = vi.fn(async ({ provider, itemId, expectedMetadataRevision }) => ({
      itemId,
      metadataRevision: expectedMetadataRevision,
      provider,
      state: 'complete' as const,
      records: [],
      issues: []
    }))
    window.api.literature.supplements = supplements
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    expect(supplements).not.toHaveBeenCalled()
    fireEvent.click(within(detail).getByRole('button', { name: 'Find supplementary materials' }))
    await within(detail).findByText('No supplementary materials found in the searched sources.')
    expect(supplements).toHaveBeenCalledTimes(3)
    expect(
      within(detail).getByRole('heading', { name: 'Find supplementary materials' })
    ).toBeTruthy()
    fireEvent.click(within(detail).getByRole('button', { name: 'Back' }))
    expect(within(detail).getByRole('heading', { name: 'Attachments' })).toBeTruthy()
    fireEvent.click(within(detail).getByRole('button', { name: 'Find supplementary materials' }))
    await waitFor(() => expect(supplements).toHaveBeenCalledTimes(6))
  })

  it('finds a full-text PDF and attaches it only after the source is confirmed', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    fullText.mockResolvedValueOnce({
      mode: 'search',
      notices: [],
      candidates: [
        {
          id: 'candidate-1',
          provider: 'openalex',
          source: 'Example repository',
          url: 'https://journal.example/paper.pdf',
          sourceUrl: 'https://journal.example/articles/paper',
          version: 'accepted',
          license: 'cc-by'
        }
      ]
    })
    fullText.mockResolvedValueOnce({ mode: 'attach', item: libraryItem })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    fireEvent.click(within(detail).getByRole('button', { name: 'Find full-text PDF' }))
    await within(detail).findByText('Example repository')
    expect(fullText).toHaveBeenCalledTimes(1)
    expect(fullText).toHaveBeenCalledWith({ mode: 'search', itemId: libraryItem.id })
    expect(within(detail).getByText(/Accepted manuscript/)).not.toBeNull()
    expect(within(detail).getByRole('link', { name: 'Open source' })).toHaveProperty(
      'href',
      'https://journal.example/articles/paper'
    )
    fireEvent.click(
      within(within(detail).getByRole('region', { name: 'Search results' })).getByRole('button', {
        name: 'Add attachment'
      })
    )
    await waitFor(() =>
      expect(fullText).toHaveBeenCalledWith({
        mode: 'attach',
        itemId: libraryItem.id,
        candidateId: 'candidate-1'
      })
    )
    await within(detail).findByRole('heading', { name: libraryItem.item.title })
  })

  it('offers metadata completion when full-text search has no identifiers', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    fullText.mockResolvedValueOnce({
      mode: 'search',
      notices: ['missing-identifiers'],
      candidates: []
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Find full-text PDF' }))
    fireEvent.click(await within(detail).findByRole('button', { name: 'Complete metadata' }))
    expect(within(detail).getByRole('heading', { name: 'Complete metadata' })).not.toBeNull()
    expect(within(detail).queryByRole('button', { name: 'Add attachment' })).toBeNull()
  })

  it('opens OpenAlex configuration inside the existing full-text dialog', async () => {
    search.mockImplementation(async (request: { scope: string }) =>
      request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
    )
    fullText.mockResolvedValueOnce({
      mode: 'search',
      candidates: [],
      notices: ['openalex-not-configured']
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Find full-text PDF' })
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Configure OpenAlex' }))
    expect(within(screen.getByRole('dialog')).getByLabelText('OpenAlex API key')).not.toBeNull()
    expect(useSettingsStore.getState().pendingSettingsIntent).toBeUndefined()
  })

  it('keeps the full-text candidate available after a failed download', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    fullText.mockResolvedValueOnce({
      mode: 'search',
      notices: ['openalex-unavailable'],
      candidates: [
        {
          id: 'candidate-1',
          provider: 'europe-pmc',
          source: 'Europe PMC',
          url: 'https://journal.example/paper.pdf'
        }
      ]
    })
    fullText.mockRejectedValueOnce(new Error('Not a PDF'))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    fireEvent.click(within(detail).getByRole('button', { name: 'Find full-text PDF' }))
    fireEvent.click(
      await within(within(detail).getByRole('region', { name: 'Search results' })).findByRole(
        'button',
        { name: 'Add attachment' }
      )
    )
    await within(detail).findByRole('alert')
    expect(
      within(within(detail).getByRole('region', { name: 'Search results' })).getByRole('button', {
        name: 'Add attachment'
      })
    ).toHaveProperty('disabled', false)
    expect(within(detail).getAllByRole('button', { name: 'Add attachment' })).toHaveLength(2)
    expect(
      within(within(detail).getByRole('region', { name: 'OpenAlex' })).getByRole('status')
    ).not.toBeNull()
  })

  it.each(['Close', 'Escape'])('returns focus to the reference title after %s', async (method) => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const title = await screen.findByRole('button', { name: libraryItem.item.title })
    title.focus()
    const detail = await openReferenceDetail(title)
    await waitFor(() => expect(detail.contains(document.activeElement)).toBe(true))
    if (method === 'Close') fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
    else fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(title.isConnected).toBe(true)
    await waitFor(() => expect(document.activeElement).toBe(title))
  })

  it('exposes exactly one current destination across library navigation changes', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve({
        entries:
          request.scope === 'collections'
            ? [
                {
                  id: 'collection',
                  name: 'Reading list',
                  description: '',
                  itemCount: 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            : []
      })
    )
    render(<LiteratureLibraryPage />)
    await screen.findByRole('button', { name: 'Reading list' })
    for (const name of [
      'Inbox',
      'All references',
      'Retrieval research',
      'Reading list',
      'Duplicates',
      'Trash',
      'All references'
    ]) {
      const button = screen.getByRole('button', { name })
      fireEvent.click(button)
      await act(async () => {})
      expect(button.getAttribute('aria-current')).toBe('page')
      expect(document.querySelectorAll('aside [aria-current="page"]')).toHaveLength(1)
    }
  })

  it.each([
    ['Filters', 'Filters'],
    ['Customize', 'Customize columns']
  ])('names the %s popover from its visible heading', async (trigger, name) => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByRole('button', { name: trigger }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(name)).toBeTruthy()
    expect(screen.getByRole('dialog', { name })).toBe(dialog)
  })

  it.each([false, true])(
    'exposes the metadata overwrite selection with supplemental sources: %s',
    async (supplemental) => {
      const provider = supplemental ? 'Use Crossref / Europe PMC' : 'Use Crossref'
      if (supplemental) {
        const reply = await completeMetadata.getMockImplementation()!({ mode: 'preview' })
        completeMetadata.mockResolvedValueOnce({
          ...reply,
          sources: [
            {
              provider: 'crossref',
              sourceUrl: 'https://api.crossref.org/works/10.0000/example',
              rawMetadata: {}
            },
            {
              provider: 'europe-pmc',
              sourceUrl: 'https://europepmc.org/article/MED/123',
              rawMetadata: {}
            }
          ],
          failures: [{ code: 'rate-limit', phase: 'search', source: 'pubmed', retryable: true }]
        })
      }
      search.mockImplementation((request: { scope: string }) =>
        Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const detail = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
      await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))
      const choice = await screen.findByRole('button', { name: provider })
      if (supplemental) {
        expect(
          screen.getByText('Some sources were unavailable. Results may be incomplete.')
        ).toBeTruthy()
        expect(screen.getByRole('link', { name: 'Europe PMC' }).getAttribute('href')).toBe(
          'https://europepmc.org/article/MED/123'
        )
      }
      expect(choice.getAttribute('aria-pressed')).toBe('false')
      expect(
        screen.getByRole('button', { name: provider, description: /Title.*Corrective RAG/ })
      ).toBe(choice)
      fireEvent.click(choice)
      expect(choice.getAttribute('aria-pressed')).toBe('true')
      fireEvent.click(choice)
      expect(choice.getAttribute('aria-pressed')).toBe('false')
      fireEvent.click(choice)
      const pressed = choice.getAttribute('aria-pressed')
      fireEvent.click(screen.getByRole('button', { name: 'Apply metadata' }))
      await waitFor(() =>
        expect(completeMetadata).toHaveBeenCalledWith(
          expect.objectContaining({
            mode: 'commit',
            overwriteFields: ['title']
          })
        )
      )
      expect(pressed).toBe('true')
    }
  )

  it('shows identifier-only additions and submits one publication-date conflict choice', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    completeMetadata.mockResolvedValue({
      mode: 'preview',
      provider: 'crossref',
      reviewVersion: 1,
      reviewToken: '9323d39a-2ae2-49c8-8826-a589c78f1f5d',
      sourceUrl: 'https://api.crossref.org/works/10.0000/example',
      item: libraryItem,
      filled: [{ field: 'identifiers', value: 'DOI: 10.0000/example ★; PMID: 12345678' }],
      conflicts: [{ field: 'publicationDate', currentValue: '2020', value: '2021-02-03' }]
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
    fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))
    expect(await screen.findByText('Identifiers (★ primary)')).toBeTruthy()
    expect(screen.getByText('DOI: 10.0000/example ★; PMID: 12345678')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Apply metadata' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Use Crossref' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Use Crossref' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata' }))
    await waitFor(() =>
      expect(completeMetadata).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: 'commit',
          overwriteFields: ['publicationDate']
        })
      )
    )
  })

  it('previews and applies missing publication metadata from Crossref', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    expect(within(detail).queryByRole('button', { name: 'Search' })).toBeNull()
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))

    expect(within(detail).getByRole('heading', { name: 'Complete metadata' })).not.toBeNull()
    filePreviewRenderCount.value = 0
    fireEvent.change(within(detail).getByRole('textbox', { name: 'DOI' }), {
      target: { value: 'doi:10.1234/exampleCopy' }
    })
    fireEvent.change(within(detail).getByRole('textbox', { name: 'DOI' }), {
      target: { value: 'doi:10.1234/exampleCopyright' }
    })
    expect(filePreviewRenderCount.value).toBe(0)
    fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))

    await waitFor(() =>
      expect(completeMetadata).toHaveBeenCalledWith({
        mode: 'preview',
        itemId: libraryItem.id,
        identifier: { scheme: 'doi', value: '10.1234/exampleCopyright' }
      })
    )
    expect(await screen.findByText('Journal of Retrieval')).not.toBeNull()
    expect(screen.getByText('Fields to add: 4')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Use Crossref' }))

    // The catalog read after a successful commit observes the saved metadata.
    const committed = await completeMetadata.getMockImplementation()!({ mode: 'commit' })
    get.mockResolvedValue(committed.item)
    fireEvent.click(screen.getByRole('button', { name: 'Apply metadata' }))
    await waitFor(() =>
      expect(completeMetadata).toHaveBeenCalledWith({
        mode: 'commit',
        itemId: libraryItem.id,
        expectedMetadataRevision: 1,
        identifier: { scheme: 'doi', value: '10.1234/exampleCopyright' },
        overwriteFields: ['title']
      })
    )
    expect(await screen.findByText('Fields completed: 4')).not.toBeNull()
    fireEvent.click(within(detail).getByRole('button', { name: 'Back' }))
    expect(within(detail).getByText('Publication metadata')).not.toBeNull()
    expect(within(detail).queryByRole('button', { name: 'Search' })).toBeNull()
  })

  it('marks equivalent metadata as unchanged instead of offering a replacement', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    completeMetadata.mockResolvedValueOnce({
      mode: 'preview',
      provider: 'crossref',
      sourceUrl: 'https://api.crossref.org/works/10.0000%2Fexample',
      item: libraryItem,
      filled: [],
      conflicts: [
        {
          field: 'title',
          currentValue: 'Corrective Retrieval Augmented Generation',
          value: 'Corrective Retrieval Augmented Generation.'
        }
      ]
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))
    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
    fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))

    expect(await screen.findByText('Unchanged')).not.toBeNull()
    expect(screen.getByText('Kept')).not.toBeNull()
    expect(screen.getByText('Crossref')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Use Crossref' })).toBeNull()
  })

  it('creates a manual reference directly in the Library', async () => {
    let total = 0
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
      entries: [],
      totalCount: request.scope === 'library' ? total : 0
    }))
    transact.mockImplementationOnce(async () => {
      total = 1
      return { kind: 'item', id: libraryItem.id, state: 'created' }
    })
    const createdItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, title: 'Manual paper', creators: [], identifiers: [] }
    }
    get.mockResolvedValue(createdItem)

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const countButton = screen.getByRole('button', { name: 'All references' })
    await within(countButton).findByText('0')
    fireEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    fireEvent.click(countButton)
    fireEvent.change(screen.getByLabelText('Search references'), {
      target: { value: 'query' }
    })
    expect(
      search.mock.calls.filter(([request]) => request.scope === 'library' && request.countOnly)
    ).toHaveLength(1)
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))

    expect(screen.getByLabelText('Reference type').textContent).toContain('Journal article')
    expect(screen.getByRole('dialog').querySelector('select')).toBeNull()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Manual paper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'create-item',
        item: expect.objectContaining({
          itemType: 'journalArticle',
          title: 'Manual paper'
        })
      })
    )
    await waitFor(() => expect(get).toHaveBeenCalledWith(libraryItem.id))
    expect(await screen.findByRole('heading', { name: 'Manual paper' })).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Add reference' })).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await within(countButton).findByText('1')
    expect(
      search.mock.calls.filter(([request]) => request.scope === 'library' && request.countOnly)
    ).toHaveLength(2)
  })

  it.each([
    ['readback', 'reuse'],
    ['project link', 'reuse'],
    ['collection link', 'reuse'],
    ['readback', 'separate']
  ] as const)(
    'resumes acknowledged manual creation after failed %s with %s policy',
    async (boundary, policy) => {
      const { mkdtemp, rm } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const { createProjectDbClient } = await import('../../../../main/projects/prisma-client')
      const { migrateApplicationDatabase } =
        await import('../../../../main/database/migration-service')
      const { LiteratureCatalog } = await import('../../../../main/literature/catalog')
      const root = await mkdtemp(join(tmpdir(), 'literature-manual-retry-'))
      const client = createProjectDbClient(root)
      try {
        await migrateApplicationDatabase(client)
        await client.project.create({ data: { id: 'project-1', name: 'Retrieval research' } })
        const catalog = new LiteratureCatalog(async () => client)
        const collection = await catalog.transact({
          kind: 'create-collection',
          name: 'Manual destination'
        })
        window.api.literature.search = (request) => catalog.search(request)
        let fail = true
        let committedId: string | undefined
        transact.mockImplementation(async (command) => {
          if (
            fail &&
            ((boundary === 'project link' && command.kind === 'set-project-item') ||
              (boundary === 'collection link' && command.kind === 'set-collection-item'))
          ) {
            fail = false
            throw new Error('Temporary destination failure')
          }
          const receipt = await catalog.transact(command)
          if (command.kind === 'create-item') committedId ??= receipt.id
          return receipt
        })
        get.mockImplementation(async (id: string) => {
          if (fail && boundary === 'readback' && committedId) {
            fail = false
            throw new Error('Temporary read failure')
          }
          return catalog.get(id)
        })
        if (boundary === 'project link')
          useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
        render(<LiteratureLibraryPage />)
        if (boundary === 'project link')
          await screen.findByRole('heading', { name: 'Retrieval research' })
        else if (boundary === 'collection link')
          fireEvent.click(await screen.findByRole('button', { name: 'Manual destination' }))
        else fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        await openMenu(screen.getByRole('button', { name: 'Add' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
        if (policy === 'separate') {
          fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }))
          await openMenu(screen.getByRole('combobox', { name: 'When identifiers match' }))
          fireEvent.click(screen.getByRole('option', { name: 'Keep as separate reference' }))
        }
        fireEvent.change(screen.getByLabelText('Title'), {
          target: { value: 'No identifier manual reference' }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        // This integration fixture commits to real SQLite before the failed readback is rendered.
        await within(screen.getByRole('dialog')).findByRole('alert', {}, { timeout: 10_000 })
        expect(await client.literatureItem.count()).toBe(1)
        expect((await catalog.get(committedId!))?.item.identifiers).toEqual([])
        const dialog = screen.getByRole('dialog')
        fireEvent.click(
          within(dialog).queryByRole('button', { name: /retry/i }) ??
            within(dialog).getByRole('button', { name: 'Save' })
        )
        await screen.findByRole(
          'heading',
          { name: 'No identifier manual reference' },
          { timeout: 10_000 }
        )
        expect
          .soft(await client.literatureItem.findMany({ select: { id: true, title: true } }))
          .toEqual([{ id: committedId, title: 'No identifier manual reference' }])
        expect
          .soft(transact.mock.calls.filter(([command]) => command.kind === 'create-item'))
          .toHaveLength(1)
        const saved = (await catalog.get(committedId!))!
        if (boundary === 'project link') expect(saved.projectIds).toEqual(['project-1'])
        if (boundary === 'collection link') expect(saved.collectionIds).toEqual([collection.id])
      } finally {
        cleanup()
        await client.$disconnect()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('locks acknowledged metadata and retries only readback after a successful project link', async () => {
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
    get
      .mockRejectedValueOnce(new Error('Read unavailable'))
      .mockRejectedValueOnce(new Error('Still unavailable'))
      .mockResolvedValue({
        ...libraryItem,
        projectIds: ['project-1'],
        item: { ...libraryItem.item, title: 'Saved metadata' }
      })
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saved metadata' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    expect(screen.getByLabelText('Title').matches(':disabled')).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/created.*retry/i)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Retry' }).matches(':disabled')).toBe(false)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('heading', { name: 'Saved metadata' })
    expect(transact.mock.calls.map(([command]) => command.kind)).toEqual([
      'create-item',
      'set-project-item'
    ])
  })

  it('permits a fresh creation intent after closing an acknowledged recovery', async () => {
    get
      .mockRejectedValueOnce(new Error('Read unavailable'))
      .mockResolvedValue({ ...libraryItem, item: { ...libraryItem.item, title: 'Second intent' } })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'First intent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toMatch(/remains.*library/i)
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Second intent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('heading', { name: 'Second intent' })
    expect(
      transact.mock.calls
        .filter(([command]) => command.kind === 'create-item')
        .map(([command]) => command.item.title)
    ).toEqual(['First intent', 'Second intent'])
  })

  it('links a manually created reference to the current Project', async () => {
    const createdItem: LiteratureItemView = {
      ...libraryItem,
      projectIds: ['project-1'],
      item: { ...libraryItem.item, title: 'Project paper', creators: [], identifiers: [] }
    }
    get.mockResolvedValue(createdItem)
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })

    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Project paper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-project-item',
        projectId: 'project-1',
        itemId: libraryItem.id,
        included: true,
        source: 'library'
      })
    )
  })

  it('links a manually created reference to the current Collection', async () => {
    const collection = {
      id: 'collection-1',
      revision: 1,
      name: 'Review set',
      description: '',
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1
    }
    const createdItem: LiteratureItemView = {
      ...libraryItem,
      collectionIds: [collection.id],
      item: { ...libraryItem.item, title: 'Collection paper', creators: [], identifiers: [] }
    }
    get.mockResolvedValue(createdItem)
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: [collection], totalCount: 1 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Review set' }))
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add reference' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Collection paper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-collection-item',
        collectionId: collection.id,
        itemId: libraryItem.id,
        included: true
      })
    )
  })

  it('returns from reference details to the same journal alignment page', async () => {
    const token = '11111111-1111-4111-8111-111111111111'
    get.mockResolvedValue(libraryItem)
    const journals = vi.mocked(window.api.literature.journals)
    journals.mockImplementation(async (request) => {
      if (request.action === 'list')
        return {
          datasets: [
            {
              id: 'alignment-dataset',
              source: 'WOS',
              year: 2025,
              revision: 1,
              count: 1,
              importedAt: 1,
              fields: []
            }
          ]
        }
      if (request.action === 'entries') return { total: 0, entries: [] }
      if (request.action === 'audit-step') return { scan: { token, processed: 60, done: true } }
      if (request.action === 'audit')
        return {
          alignment: {
            token,
            counts: { matched: 0, missing: 60, ambiguous: 0 },
            total: 60,
            rows: [
              {
                itemId: libraryItem.id,
                metadataRevision: 1,
                bindingRevision: null,
                title: libraryItem.item.title,
                identity: { name: 'Example Journal', aliases: [], issns: [] },
                status: 'missing',
                reason: 'not-found',
                candidates: [],
                candidateTotal: 0
              }
            ]
          }
        }
      return { matches: [] }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Journals' }))
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Journal alignment' }))
    const alignment = await screen.findByRole('dialog', { name: 'Journal alignment' })
    fireEvent.click(within(alignment).getByRole('button', { name: 'Check library' }))
    fireEvent.click(await within(alignment).findByRole('button', { name: 'Page 2' }))
    await waitFor(() =>
      expect(journals).toHaveBeenCalledWith({
        action: 'audit',
        token,
        status: 'missing',
        offset: 25,
        limit: 25
      })
    )
    await waitFor(() =>
      expect(
        within(alignment).getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')
      ).toBe('page')
    )
    const table = within(alignment).getByRole('table')
    table.parentElement!.scrollTop = 80
    const reference = within(alignment).getByRole('button', { name: libraryItem.item.title })
    fireEvent.click(reference)
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBe(alignment))
    const detail = screen.getByRole('dialog')
    fireEvent.pointerDown(within(detail).getByRole('button', { name: 'Close' }))
    fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'Journal alignment' })).toBe(alignment)
    )
    expect(within(alignment).getByRole('table')).toBe(table)
    expect(table.parentElement!.scrollTop).toBe(80)
    expect(
      within(alignment).getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')
    ).toBe('page')
    expect(journals.mock.calls.filter(([request]) => request.action === 'audit-step')).toHaveLength(
      1
    )
    expect(useNavigationStore.getState().pendingLiteratureItemId).toBeUndefined()
    fireEvent.click(within(alignment).getByRole('button', { name: 'Close' }))
    expect(screen.getByRole('heading', { name: 'Journals' })).toBeTruthy()
  })

  it('retains the Journals page and avoids rereading its table when navigating back', async () => {
    const journalDataset = {
      id: 'retained-dataset',
      source: 'Retained source',
      year: 2031,
      revision: 1,
      count: 123,
      importedAt: 1,
      fields: [{ id: 'score', label: 'Score', kind: 'number' as const, colors: {}, visible: true }]
    }
    const journals = vi.mocked(window.api.literature.journals)
    journals.mockImplementation(async (request) =>
      request.action === 'list'
        ? { datasets: [structuredClone(journalDataset)] }
        : request.action === 'entries'
          ? {
              total: 123,
              entries: [
                {
                  id: 'journal-retained',
                  row: 1,
                  name: 'Retained journal',
                  aliases: [],
                  issns: [],
                  values: { score: '3' }
                }
              ]
            }
          : { matches: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Journals' }))
    await screen.findByText('Retained journal')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search journals' }), {
      target: { value: 'Retained' }
    })
    await waitFor(() =>
      expect(journals).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'entries', query: 'Retained' })
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe(
        'page'
      )
    )
    const row = screen.getByText('Retained journal')
    journals.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('textbox', { name: 'Search references' })
    fireEvent.click(screen.getByRole('button', { name: 'Journals' }))
    expect(screen.getByText('Retained journal')).toBe(row)
    expect(
      (screen.getByRole('textbox', { name: 'Search journals' }) as HTMLInputElement).value
    ).toBe('Retained')
    expect(screen.getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe('page')
    await act(async () => {})
    expect(journals.mock.calls.filter(([request]) => request.action === 'entries')).toHaveLength(0)
  })

  it('shares source-year choices between Journals and the literature column menu', async () => {
    const datasets = [2032, 2031].map((year) => ({
      id: `year-${year}`,
      source: 'Shared source',
      year,
      revision: 1,
      count: 0,
      importedAt: 1,
      fields: [{ id: 'score', label: 'Score', kind: 'number' as const, visible: true, colors: {} }]
    }))
    localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ order: ['journal:year-2032:score'], visible: ['journal:year-2032:score'] })
    )
    vi.mocked(window.api.literature.journals).mockImplementation(async (request) =>
      request.action === 'list'
        ? { datasets }
        : request.action === 'entries'
          ? { entries: [], total: 0 }
          : { matches: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    const source = await screen.findByRole('combobox', { name: 'Journal data for Shared source' })
    fireEvent.click(source)
    fireEvent.click(await screen.findByRole('option', { name: '2031' }))
    expect(JSON.parse(localStorage.getItem('open-science:journal-source-years')!)).toEqual({
      'Shared source': 2031
    })
    expect(
      await screen.findByRole('button', { name: 'Score · Shared source 2031: Hide column' })
    ).toBeTruthy()
    fireEvent.keyDown(source, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Journals' }))
    const toggle = await screen.findByRole('switch', { name: 'Show in literature' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    expect(JSON.parse(localStorage.getItem('open-science:journal-source-years')!)).toEqual({
      'Shared source': 2032
    })
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    expect(
      screen.getByRole('combobox', { name: 'Journal data for Shared source' }).textContent
    ).toContain('2032')
    expect(
      screen.getByRole('button', { name: 'Score · Shared source 2032: Hide column' })
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('combobox', { name: 'Journal data for Shared source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Do not show' }))
    expect(
      screen.queryByRole('button', { name: 'Score · Shared source 2032: Hide column' })
    ).toBeNull()
    cleanup()
    localStorage.removeItem('open-science:journal-source-years')
  })

  it('selects, reorders and restores independently defined journal columns', async () => {
    let nextYear = false
    const field = {
      id: 'signal',
      label: 'Observatory score',
      kind: 'number' as const,
      colors: {},
      visible: true
    }
    const dataset = {
      id: 'invented-source',
      source: 'Fictional evaluation',
      year: 2031,
      revision: 1,
      fields: [field],
      count: 1,
      importedAt: 1
    }
    vi.mocked(window.api.literature.journals).mockImplementation(async (request) =>
      request.action === 'list'
        ? {
            datasets: [
              nextYear
                ? {
                    ...dataset,
                    id: 'invented-next-year',
                    year: 2032,
                    fields: [{ ...field, columnKey: 'invented-source:signal' }]
                  }
                : dataset
            ]
          }
        : request.action === 'resolve'
          ? {
              matches: request.identities.map(() => ({
                status: 'matched' as const,
                attributes: [
                  {
                    ...field,
                    key: 'invented-source:signal',
                    value: '<0.5',
                    source: dataset.source,
                    year: nextYear ? 2032 : dataset.year
                  }
                ]
              }))
            }
          : {}
    )
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library'
          ? {
              entries: [
                {
                  ...libraryItem,
                  item: { ...libraryItem.item, containerTitle: 'Imaginary Review of Lunar Gardens' }
                }
              ]
            }
          : { entries: [] }
      )
    )
    const label = 'Observatory score · Fictional evaluation 2031'
    const view = render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('button', { name: libraryItem.item.title })
    expect(screen.queryByRole('columnheader', { name: label })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    fireEvent.click(await screen.findByRole('button', { name: `${label}: Show column` }))
    expect(await screen.findByRole('columnheader', { name: label })).not.toBeNull()
    expect(await screen.findByText('<0.5')).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: `Move ${label}` }), { key: 'ArrowUp' })
    expect(
      document
        .querySelector('[data-column="journal:invented-source:signal"]')
        ?.nextElementSibling?.getAttribute('data-column')
    ).toBe('url')
    view.unmount()
    nextYear = true
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    expect(
      await screen.findByRole('columnheader', {
        name: 'Observatory score · Fictional evaluation 2032'
      })
    ).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    await waitFor(() =>
      expect(
        document.querySelector('[data-column="journal:invented-source:signal"]')
      ).not.toBeNull()
    )
  })

  it('groups creation actions and preserves customizable table columns', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))

    expect(await screen.findByText('Corrective Retrieval Augmented Generation')).not.toBeNull()
    const referenceRow = screen
      .getByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
      .closest('tr')
    expect(referenceRow?.className).toContain('hover:bg-bg-200')
    expect(referenceRow?.className).toContain('bg-bg-000')
    expect(referenceRow?.className).not.toContain('transition-colors')
    const stickyRowCells = Array.from(referenceRow?.querySelectorAll('td') ?? []).filter((cell) =>
      cell.classList.contains('@min-[640px]/literature-results:sticky')
    )
    expect(stickyRowCells).toHaveLength(2)
    for (const cell of stickyRowCells) {
      expect(cell.className).toContain('bg-inherit')
      expect(cell.className).not.toContain('group-hover:bg-bg-200')
    }
    expect(
      screen
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
        .filter(Boolean)
        .slice(0, 9)
    ).toEqual(['#', 'Title', 'Status', 'Year', 'Publication', 'Authors', 'Type', 'Tags', 'Rating'])
    expect(document.querySelector('[data-row-number="1"]')?.textContent).toBe('1')
    expect(screen.queryByRole('columnheader', { name: 'Publisher' })).toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Rating' })).not.toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Notes' })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'URL' })).toBeNull()
    expect(screen.getByText('arXiv')).not.toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Abstract' })).toBeNull()
    expect(referenceRow?.querySelector('button span')?.className).toContain('line-clamp-2')
    expect(screen.getByText('Favorites')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Manage Tags' }).className).toContain('w-full')
    expect(screen.getByRole('columnheader', { name: 'Attachment' }).className).toContain('right-12')
    expect(screen.getByRole('columnheader', { name: 'Attachment' }).className).toContain(
      'group-data-[overflow-right=true]/journal-scroll:before:opacity-100'
    )
    expect(screen.getByRole('columnheader', { name: 'Attachment' }).className).toContain(
      'bg-bg-200'
    )
    expect(screen.getByRole('columnheader', { name: 'Actions' }).className).toContain('sticky')
    expect(screen.getByRole('columnheader', { name: 'Actions' }).className).toContain('bg-bg-200')
    expect(screen.getByRole('columnheader', { name: 'Attachment' }).className).toContain('w-28')
    const tableScroll = document.querySelector<HTMLElement>('[data-slot="literature-table-scroll"]')
    expect(tableScroll?.className).toContain('group/journal-scroll')
    for (const cell of [
      stickyRowCells[0],
      screen.getByRole('columnheader', { name: 'Attachment' })
    ]) {
      expect(cell.className).toContain('before:pointer-events-none')
      expect(cell.className).toContain('before:right-full')
      expect(cell.className).toContain('before:from-foreground/5')
      expect(cell.className).not.toContain('shadow-card-opaque')
      expect(cell.className).not.toContain('overflow-hidden')
    }
    Object.defineProperties(tableScroll!, {
      clientWidth: { value: 600, configurable: true },
      scrollWidth: { value: 1000, configurable: true }
    })
    fireEvent.scroll(tableScroll!)
    expect(tableScroll?.dataset.overflowRight).toBe('true')
    tableScroll!.scrollLeft = 400
    fireEvent.scroll(tableScroll!)
    expect(tableScroll?.dataset.overflowRight).toBe('false')
    expect(tableScroll?.className).toContain('pb-3')
    expect(tableScroll?.className).toContain('h-full')
    expect(tableScroll?.className).not.toContain('100vh')
    expect(tableScroll?.closest('section')?.className).toContain('overflow-hidden')
    expect(tableScroll?.closest('main')?.className).toContain('overflow-hidden')
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))
    const customizePanel = await screen.findByRole('dialog', { name: 'Customize columns' })
    expect(customizePanel.hasAttribute('data-popover-panel')).toBe(true)
    expect(
      screen.getByText('Drag or use the up and down arrow keys to reorder. Select columns to show.')
        .className
    ).not.toContain('whitespace-nowrap')
    for (const column of [
      'Abstract',
      'Year',
      'Publication',
      'Authors',
      'Type',
      'Tags',
      'Rating',
      'Notes',
      'URL'
    ]) {
      const shown = !['Abstract', 'Notes', 'URL'].includes(column)
      expect(
        screen
          .getByRole('button', { name: `${column}: ${shown ? 'Hide' : 'Show'} column` })
          .getAttribute('aria-pressed')
      ).toBe(String(shown))
    }
    fireEvent.click(screen.getByRole('button', { name: 'Year: Hide column' }))
    expect(screen.queryByRole('columnheader', { name: 'Year' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Year: Show column' }))
    expect(screen.getByRole('columnheader', { name: 'Year' })).not.toBeNull()
    for (const column of ['Abstract', 'Notes', 'URL']) {
      fireEvent.click(screen.getByRole('button', { name: `${column}: Show column` }))
    }
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move Abstract' }), {
      key: 'ArrowDown'
    })
    expect(
      screen
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
        .filter(Boolean)
        .slice(0, 5)
    ).toEqual(['#', 'Title', 'Status', 'Year', 'Abstract'])
    expect(screen.getByRole('columnheader', { name: 'Abstract' })).not.toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Rating' })).not.toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Notes' })).not.toBeNull()
    expect(screen.getByRole('columnheader', { name: 'Publication' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit metadata' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Import PDFs' })).toBeNull()
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Add reference' })).not.toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Import PDFs' })).not.toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Import references' })).not.toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Smart collection' })).toBeNull()
    expect(screen.getByText('Create metadata manually')).not.toBeNull()
    expect(screen.getByText('Create references from PDF files')).not.toBeNull()
    expect(screen.getByText('BibTeX, RIS, or PubMed NBIB')).not.toBeNull()
    expect(screen.queryByText('Only the first 1,000 references will be imported.')).toBeNull()
  })

  it('opens Zotero import from the literature Add menu', async () => {
    const collections =
      Promise.withResolvers<Awaited<ReturnType<typeof window.api.literature.collect>>>()
    vi.mocked(window.api.literature.collect).mockReturnValueOnce(collections.promise)
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openMenu(await screen.findByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import from Zotero' }))
    expect(await screen.findByRole('dialog', { name: 'Import from Zotero' })).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: 'Reading collections…' }) as HTMLButtonElement).disabled
    ).toBe(true)
    collections.resolve({
      entries: [],
      savedItemIds: [],
      failures: [],
      pdfCount: 0,
      collections: []
    })
    expect(await screen.findByRole('button', { name: 'Preview Zotero library' })).toBeTruthy()
  })

  it('shows the insertion edge while dragging a table column', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Corrective Retrieval Augmented Generation')
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }))

    fireEvent.click(screen.getByRole('button', { name: 'Abstract: Show column' }))
    const source = document.querySelector<HTMLElement>('[data-column="abstract"]')!
    const target = document.querySelector<HTMLElement>('[data-column="year"]')!
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 140,
      left: 0,
      right: 256,
      width: 256,
      height: 40,
      x: 0,
      y: 100,
      toJSON: () => undefined
    })
    const values = new Map<string, string>()
    const dataTransfer = {
      dropEffect: 'none',
      effectAllowed: 'none',
      getData: (type: string) => values.get(type) ?? '',
      setData: (type: string, value: string) => {
        values.set(type, value)
      }
    } as unknown as DataTransfer

    filePreviewRenderCount.value = 0
    fireEvent.dragStart(source, { dataTransfer })
    fireEvent.dragOver(target, { clientY: 139, dataTransfer })

    expect(source.className).toContain('ring-primary/30')
    expect(
      target
        .querySelector('[data-slot="literature-column-drop-indicator"]')
        ?.getAttribute('data-edge')
    ).toBe('after')
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.drop(target, { dataTransfer })
    expect(
      screen
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
        .filter(Boolean)
        .slice(0, 5)
    ).toEqual(['#', 'Title', 'Status', 'Year', 'Abstract'])
    expect(document.querySelector('[data-slot="literature-column-drop-indicator"]')).toBeNull()
  })

  it('edits the reference type inline and opens the same details from title and Edit', async () => {
    let resolveType: (() => void) | undefined
    const updatedItem = {
      ...libraryItem,
      metadataRevision: 2,
      item: { ...libraryItem.item, itemType: 'preprint' as const }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    transact.mockImplementationOnce(
      () => new Promise((resolve) => (resolveType = () => resolve({ kind: 'item' })))
    )
    get.mockResolvedValue(updatedItem)

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const referenceRow = (
      await screen.findByText('Corrective Retrieval Augmented Generation')
    ).closest('tr')!

    fireEvent.click(
      screen.getByRole('combobox', {
        name: 'Reference type: Corrective Retrieval Augmented Generation'
      })
    )
    filePreviewRenderCount.value = 0
    fireEvent.click(screen.getByRole('option', { name: 'Preprint' }))

    expect(
      screen.getByRole('combobox', {
        name: 'Reference type: Corrective Retrieval Augmented Generation'
      }).textContent
    ).toContain('Preprint')
    expect(filePreviewRenderCount.value).toBe(0)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-item',
        itemId: libraryItem.id,
        expectedMetadataRevision: libraryItem.metadataRevision,
        item: { ...libraryItem.item, itemType: 'preprint' }
      })
    )
    await act(async () => {
      resolveType?.()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', {
          name: 'Reference type: Corrective Retrieval Augmented Generation'
        }).textContent
      ).toContain('Preprint')
    )

    await openMenu(within(referenceRow).getByRole('button', { name: 'More actions' }))
    expect(screen.getAllByRole('menuitem')[0]?.textContent).toContain('Edit')
    await openReferenceDetail(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(screen.getByRole('dialog')).not.toBeNull()
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'More actions' })
    ).not.toBeNull()
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Collections' })).not.toBeNull()
  })

  it('retains an unsaved note after persistence rejects so it can be retried', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['rating', 'notes'] })
    )
    const saved = { ...libraryItem, item: { ...libraryItem.item, personalNote: 'Old saved note' } }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({ entries: request.scope === 'library' ? [saved] : [] })
    )
    transact.mockRejectedValueOnce(new Error('persistence unavailable'))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const input = await screen.findByRole('textbox', { name: `Note for ${saved.item.title}` })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Important new unsaved analysis' } })
    fireEvent.blur(input)
    await screen.findByText('Literature could not be updated.')
    expect(transact).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedMetadataRevision: 1,
        item: expect.objectContaining({ personalNote: 'Important new unsaved analysis' })
      })
    )
    expect(
      (screen.getByRole('textbox', { name: `Note for ${saved.item.title}` }) as HTMLInputElement)
        .value
    ).toBe('Important new unsaved analysis')
  })

  it('highlights the note preview, restores editing text on focus, and follows the search query', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['notes'] })
    )
    const noted = {
      ...libraryItem,
      item: { ...libraryItem.item, personalNote: 'Methods and analysis' }
    }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({ entries: request.scope === 'library' ? [noted] : [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('textbox', { name: `Note for ${noted.item.title}` })
    const searchInput = screen.getByLabelText('Search references')
    const currentNoteCell = (): HTMLTableCellElement =>
      screen.getByRole('textbox', { name: `Note for ${noted.item.title}` }).closest('td')!

    fireEvent.change(searchInput, { target: { value: 'methods' } })
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'methods' }))
    )
    await waitFor(() =>
      expect(currentNoteCell().querySelectorAll('[data-literature-search-match]')).toHaveLength(1)
    )

    const currentNote = screen.getByRole('textbox', {
      name: `Note for ${noted.item.title}`
    }) as HTMLInputElement
    fireEvent.focus(currentNote)
    expect(currentNoteCell().querySelector('[data-literature-search-match]')).toBeNull()
    expect(currentNote.value).toBe('Methods and analysis')
    fireEvent.blur(currentNote)

    fireEvent.change(searchInput, { target: { value: 'analysis' } })
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'analysis' }))
    )
    await waitFor(() =>
      expect(currentNoteCell().querySelector('[data-literature-search-match]')?.textContent).toBe(
        'analysis'
      )
    )
  })

  it.each([false, true])(
    'reloads a committed note without repeating the write (edited during recovery: %s)',
    async (edited) => {
      window.localStorage.setItem(
        'open-science:literature-table-preferences',
        JSON.stringify({ visible: ['notes'] })
      )
      search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
        Promise.resolve({ entries: request.scope === 'library' ? [libraryItem] : [] })
      )
      get
        .mockRejectedValueOnce(new Error('read unavailable'))
        .mockRejectedValueOnce(new Error('still unavailable'))
        .mockResolvedValue({
          ...libraryItem,
          metadataRevision: 2,
          item: { ...libraryItem.item, personalNote: 'Committed analysis' }
        })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const input = (await screen.findByRole('textbox', {
        name: `Note for ${libraryItem.item.title}`
      })) as HTMLInputElement
      fireEvent.change(input, { target: { value: 'Committed analysis' } })
      fireEvent.blur(input)
      await screen.findByText('The reference was saved, but could not be reloaded.')
      expect(input.value).toBe('Committed analysis')
      expect(transact).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Retry' }).hasAttribute('disabled')).toBe(false)
      )
      expect(input.value).toBe('Committed analysis')
      expect(transact).toHaveBeenCalledTimes(1)
      if (edited) fireEvent.change(input, { target: { value: 'Further analysis' } })
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(3))
      expect(transact).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(input.getAttribute('aria-invalid')).toBeNull())
      expect(input.value).toBe(edited ? 'Further analysis' : 'Committed analysis')
      if (edited) {
        fireEvent.blur(input)
        await waitFor(() => expect(transact).toHaveBeenCalledTimes(2))
        expect(transact.mock.calls[1][0]).toEqual(
          expect.objectContaining({
            expectedMetadataRevision: 2,
            item: expect.objectContaining({ personalNote: 'Further analysis' })
          })
        )
      }
    }
  )

  it('does not retry a preserved failed note after returning to a cached Trash row', async () => {
    localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['notes'] })
    )
    search.mockImplementation((request) =>
      Promise.resolve({
        entries:
          request.scope === 'library'
            ? [{ ...libraryItem, deletedAt: request.lifecycle === 'deleted' ? 2 : undefined }]
            : []
      })
    )
    render(<LiteratureLibraryPage />)
    // Another window restores the reference after this first Trash read, then trashes it
    // again after the failed edit. The prior Trash page remains cached under the same ID.
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    await screen.findByText(libraryItem.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const note = await screen.findByRole('textbox', { name: `Note for ${libraryItem.item.title}` })
    await waitFor(() => expect((note as HTMLInputElement).readOnly).toBe(false))
    transact.mockRejectedValueOnce(new Error('Controlled note save failure'))
    fireEvent.focus(note)
    fireEvent.change(note, { target: { value: 'Preserved failed draft' } })
    fireEvent.blur(note)
    await screen.findByText('Draft preserved. Escape to discard.')
    expect(transact).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const trashNote = await screen.findByRole('textbox', {
      name: `Note for ${libraryItem.item.title}`
    })
    expect((trashNote as HTMLInputElement).readOnly).toBe(true)
    const retry = within(trashNote.closest('td')!).getByRole('button', { name: 'Retry' })
    fireEvent.click(retry)
    expect(transact).toHaveBeenCalledTimes(1)
    expect((retry as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const restoredRetry = within(
      (await screen.findByRole('textbox', { name: `Note for ${libraryItem.item.title}` })).closest(
        'td'
      )!
    ).getByRole('button', { name: 'Retry' })
    await waitFor(() => expect((restoredRetry as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(restoredRetry)
    await waitFor(() => expect(transact).toHaveBeenCalledTimes(2))
    expect(transact.mock.calls[1][0]).toMatchObject({
      kind: 'update-item',
      item: { personalNote: 'Preserved failed draft' }
    })
  })

  it('retries a failed note without losing text and adopts the next clean snapshot', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['rating', 'notes'] })
    )
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({ entries: request.scope === 'library' ? [libraryItem] : [] })
    )
    transact.mockRejectedValueOnce(new Error('offline'))
    get
      .mockResolvedValueOnce({
        ...libraryItem,
        metadataRevision: 2,
        item: { ...libraryItem.item, personalNote: 'Retry this draft' }
      })
      .mockResolvedValueOnce({
        ...libraryItem,
        metadataRevision: 3,
        item: { ...libraryItem.item, personalNote: 'New saved note', rating: 4 }
      })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const input = (await screen.findByRole('textbox', {
      name: `Note for ${libraryItem.item.title}`
    })) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Retry this draft' } })
    fireEvent.blur(input)
    await screen.findByText('Draft preserved. Escape to discard.')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.queryByText('Draft preserved. Escape to discard.')).toBeNull()
    )
    expect(input.value).toBe('Retry this draft')
    expect(transact.mock.calls[1][0]).toEqual(transact.mock.calls[0][0])
    fireEvent.click(screen.getByRole('button', { name: 'Set rating to 4' }))
    await waitFor(() => expect(input.value).toBe('New saved note'))
  })

  it('preserves a note being edited when a pending rating save completes', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['rating', 'notes'] })
    )
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({ entries: request.scope === 'library' ? [libraryItem] : [] })
    )
    let finish!: () => void
    transact.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: 'item', id: libraryItem.id })
        })
    )
    get.mockResolvedValue({
      ...libraryItem,
      metadataRevision: 2,
      item: { ...libraryItem.item, rating: 4 }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const input = await screen.findByRole('textbox', { name: `Note for ${libraryItem.item.title}` })
    fireEvent.click(screen.getByRole('button', { name: 'Set rating to 4' }))
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'Draft typed while rating saves' } })
    await act(async () => {
      finish()
    })
    expect(get).toHaveBeenCalledWith(libraryItem.id)
    expect(transact).toHaveBeenCalledTimes(1)
    const current = screen.getByRole('textbox', { name: `Note for ${libraryItem.item.title}` })
    expect((current as HTMLInputElement).value).toBe('Draft typed while rating saves')
    expect(current).toBe(input)
    transact.mockRejectedValueOnce(new Error('Literature Item changed.'))
    fireEvent.blur(current)
    await screen.findByText('Literature could not be updated.')
    expect(transact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedMetadataRevision: 1,
        item: expect.objectContaining({ personalNote: 'Draft typed while rating saves' })
      })
    )
    expect((current as HTMLInputElement).value).toBe('Draft typed while rating saves')
    act(() => current.focus())
    fireEvent.keyDown(current, { key: 'Escape' })
    expect((current as HTMLInputElement).value).toBe('')
    expect(transact).toHaveBeenCalledTimes(2)
  })

  it('keeps a saved rating and queries its new order when returning to a cached sort', async () => {
    const first = {
      ...createLibraryItem(1),
      item: { ...libraryItem.item, title: 'First ranked', rating: 4 }
    }
    let second = {
      ...createLibraryItem(2),
      item: { ...libraryItem.item, title: 'Second ranked', rating: 1 }
    }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve({
        entries:
          request.scope === 'library'
            ? request.sortBy === 'rating' && second.item.rating === 5
              ? [second, first]
              : [first, second]
            : [],
        totalCount: request.scope === 'library' ? 2 : 0
      })
    )
    transact.mockImplementationOnce(async () => {
      second = {
        ...second,
        metadataRevision: second.metadataRevision + 1,
        item: { ...second.item, rating: 5 }
      }
      return { kind: 'item', id: second.id }
    })
    get.mockImplementation(async (id: string) => (id === second.id ? second : first))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Second ranked')
    fireEvent.click(screen.getByLabelText('Sort references'))
    fireEvent.click(screen.getByRole('option', { name: 'Highest rated' }))
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'library', sortBy: 'rating' })
      )
    )
    fireEvent.click(
      within(screen.getByText('Second ranked').closest('tr')!).getByRole('button', {
        name: 'Set rating to 5'
      })
    )
    await waitFor(() => expect(get).toHaveBeenCalledWith(second.id))
    await act(async () => {
      await Promise.resolve()
    })
    expect(
      within(screen.getByText('Second ranked').closest('tr')!)
        .getByRole('button', { name: 'Set rating to 5' })
        .querySelector('svg')
        ?.getAttribute('class')
    ).toContain('fill-amber-400')
    fireEvent.click(screen.getByLabelText('Sort references'))
    fireEvent.click(screen.getByRole('option', { name: 'Recently updated' }))
    await screen.findByText('Second ranked')
    fireEvent.click(screen.getByLabelText('Sort references'))
    fireEvent.click(screen.getByRole('option', { name: 'Highest rated' }))
    await screen.findByText('Second ranked')
    expect(
      within(screen.getByText('Second ranked').closest('tr')!)
        .getByRole('button', { name: 'Set rating to 5' })
        .querySelector('svg')
        ?.getAttribute('class')
    ).toContain('fill-amber-400')
    expect(
      screen.getAllByRole('row').filter((row) => row.textContent?.includes('ranked'))[0].textContent
    ).toContain('Second ranked')
  })

  it.each([
    { filtered: true, remains: false, retry: false },
    { filtered: false, remains: true, retry: false },
    { filtered: true, remains: true, retry: false },
    { filtered: true, remains: true, retry: true }
  ])(
    'refreshes a Favorites result after a tag event with filtered=$filtered, remains=$remains and retry=$retry',
    async ({ filtered, remains, retry }) => {
      window.localStorage.setItem(
        'open-science:literature-table-preferences',
        JSON.stringify({ visible: ['notes'] })
      )
      let emitChanged!: (event: { revision: number }) => void
      vi.mocked(window.api.tags.onChanged).mockImplementation((listener) => {
        emitChanged = listener
        return () => undefined
      })
      let assigned = true
      let failRefresh = false
      search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'library' && request.tagId && failRefresh) {
          failRefresh = false
          return Promise.reject(new Error('Tag-filter refresh unavailable'))
        }
        return Promise.resolve({
          entries: request.scope === 'library' && (!request.tagId || assigned) ? [libraryItem] : [],
          totalCount: request.scope === 'library' && (!request.tagId || assigned) ? 1 : 0
        })
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText(libraryItem.item.title)
      if (filtered) {
        fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
        fireEvent.click(screen.getByLabelText('Filter by Tag'))
        fireEvent.click(screen.getByRole('option', { name: 'Favorites' }))
        await waitFor(() =>
          expect(search).toHaveBeenCalledWith(
            expect.objectContaining({ scope: 'library', tagId: 'tag-favorite' })
          )
        )
      }
      const previousQueries = search.mock.calls.filter(
        ([request]) => request.scope === 'library' && !request.countOnly
      ).length
      const input = screen.getByRole('textbox', {
        name: `Note for ${libraryItem.item.title}`
      }) as HTMLInputElement
      fireEvent.change(input, { target: { value: 'Draft during tag refresh' } })
      assigned = remains
      failRefresh = retry
      vi.mocked(window.api.tags.snapshot).mockResolvedValue({
        revision: 2,
        tags: useTagStore.getState().tags,
        assignments: remains ? useTagStore.getState().assignments : []
      })
      await act(async () => {
        emitChanged({ revision: 2 })
      })
      await waitFor(() => expect(useTagStore.getState().revision).toBe(2))
      if (retry) {
        await screen.findByText('Literature could not be loaded.')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(screen.getByRole('textbox', { name: `Note for ${libraryItem.item.title}` })).toBe(
          input
        )
        await waitFor(() =>
          expect(screen.queryByText('Literature could not be loaded.')).toBeNull()
        )
      }
      if (remains) {
        expect(screen.getByRole('textbox', { name: `Note for ${libraryItem.item.title}` })).toBe(
          input
        )
        expect(input.value).toBe('Draft during tag refresh')
      }
      if (!filtered) {
        expect(screen.getByText(libraryItem.item.title)).not.toBeNull()
        expect(
          search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
        ).toHaveLength(previousQueries)
        return
      }
      if (!remains)
        await waitFor(() => expect(screen.queryByText(libraryItem.item.title)).toBeNull())
      expect(
        search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
          .length
      ).toBeGreaterThan(previousQueries)
    }
  )

  it('edits rating and notes directly in optional table columns', async () => {
    window.localStorage.setItem(
      'open-science:literature-table-preferences',
      JSON.stringify({ visible: ['rating', 'notes'] })
    )
    let resolveRating: (() => void) | undefined
    let resolveNote: (() => void) | undefined
    const ratedItem = {
      ...libraryItem,
      metadataRevision: 2,
      item: { ...libraryItem.item, rating: 4, personalNote: '' }
    }
    const notedItem = {
      ...ratedItem,
      metadataRevision: 3,
      item: { ...ratedItem.item, personalNote: 'Discuss in the next lab meeting.' }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    transact
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveRating = () => resolve({ kind: 'item' })))
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveNote = () => resolve({ kind: 'item' })))
      )
    get.mockResolvedValueOnce(ratedItem).mockResolvedValueOnce(notedItem)

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Corrective Retrieval Augmented Generation')

    const ratingButton = screen.getByRole('button', { name: 'Set rating to 4' })
    filePreviewRenderCount.value = 0
    fireEvent.click(ratingButton)

    expect(ratingButton.querySelector('svg')?.getAttribute('class')).toContain('fill-amber-400')
    expect(filePreviewRenderCount.value).toBe(0)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-item',
        itemId: libraryItem.id,
        expectedMetadataRevision: libraryItem.metadataRevision,
        item: { ...libraryItem.item, rating: 4 }
      })
    )
    await act(async () => {
      resolveRating?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(get).toHaveBeenCalledWith(libraryItem.id))

    const noteInput = await screen.findByRole('textbox', {
      name: 'Note for Corrective Retrieval Augmented Generation'
    })
    filePreviewRenderCount.value = 0
    fireEvent.change(noteInput, { target: { value: 'Discuss in the next lab meeting.' } })
    fireEvent.blur(noteInput)

    expect((noteInput as HTMLInputElement).value).toBe('Discuss in the next lab meeting.')
    expect(filePreviewRenderCount.value).toBe(0)

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'update-item',
        itemId: libraryItem.id,
        expectedMetadataRevision: 2,
        item: {
          ...libraryItem.item,
          rating: 4,
          personalNote: 'Discuss in the next lab meeting.'
        }
      })
    )
    await act(async () => {
      resolveNote?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))

    const savedNoteInput = await screen.findByRole('textbox', {
      name: 'Note for Corrective Retrieval Augmented Generation'
    })
    fireEvent.change(savedNoteInput, { target: { value: 'Discard this draft.' } })
    fireEvent.keyDown(savedNoteInput, { key: 'Escape' })
    expect((savedNoteInput as HTMLInputElement).value).toBe('Discuss in the next lab meeting.')
    expect(transact).toHaveBeenCalledTimes(2)
  })

  it('rolls back an optimistic rating when saving fails', async () => {
    let rejectRating: ((error: Error) => void) | undefined
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    transact.mockImplementationOnce(
      () => new Promise((_, reject) => (rejectRating = (error) => reject(error)))
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Corrective Retrieval Augmented Generation')

    fireEvent.click(screen.getByRole('button', { name: 'Set rating to 3' }))
    expect(
      screen
        .getByRole('button', { name: 'Set rating to 3' })
        .querySelector('svg')
        ?.getAttribute('class')
    ).toContain('fill-amber-400')

    await act(async () => {
      rejectRating?.(new Error('save failed'))
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'Set rating to 3' })
          .querySelector('svg')
          ?.getAttribute('class')
      ).not.toContain('fill-amber-400')
    )
    expect(await screen.findByText('Literature could not be updated.')).not.toBeNull()
  })

  it('looks up missing publication metadata by PMID', async () => {
    const itemWithoutIdentifiers = {
      ...libraryItem,
      item: { ...libraryItem.item, identifiers: [] }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library' ? { entries: [itemWithoutIdentifiers] } : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
    fireEvent.click(within(detail).getByRole('combobox', { name: 'Type' }))
    fireEvent.click(screen.getByRole('option', { name: 'PMID' }))
    fireEvent.change(within(detail).getByRole('textbox', { name: 'PMID' }), {
      target: { value: '12345678' }
    })
    fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))

    await waitFor(() =>
      expect(completeMetadata).toHaveBeenCalledWith({
        mode: 'preview',
        itemId: libraryItem.id,
        identifier: { scheme: 'pmid', value: '12345678' }
      })
    )
  })

  it('preserves an opaque stored DOI suffix when requesting completed metadata', async () => {
    const itemWithOpaqueSuffix: LiteratureItemView = {
      ...libraryItem,
      item: {
        ...libraryItem.item,
        identifiers: [{ scheme: 'doi', value: '10.1234/exampleCopyright', isPrimary: true }]
      }
    }
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library' ? { entries: [itemWithOpaqueSuffix] } : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))

    expect((within(detail).getByRole('textbox', { name: 'DOI' }) as HTMLInputElement).value).toBe(
      '10.1234/exampleCopyright'
    )
    fireEvent.click(within(detail).getByRole('button', { name: 'Search' }))
    await waitFor(() =>
      expect(completeMetadata).toHaveBeenCalledWith({
        mode: 'preview',
        itemId: libraryItem.id,
        identifier: { scheme: 'doi', value: '10.1234/exampleCopyright' }
      })
    )
  })

  it('keeps the reference detail open when the metadata identifier selector is dismissed', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openReferenceDetail(await screen.findByText('Corrective Retrieval Augmented Generation'))

    const detail = screen.getByRole('dialog')
    await openMenu(within(detail).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
    const identifierType = within(detail).getByRole('combobox', { name: 'Type' })
    const identifierValue = within(detail).getByRole('textbox', { name: 'DOI' })
    const searchButton = within(detail).getByRole('button', { name: 'Search' })

    expect(identifierType.className).toContain('h-8')
    expect(identifierType.style.pointerEvents).toBe('auto')
    expect(identifierValue.className).toContain('h-8')
    expect(searchButton.className).toContain('h-8')

    filePreviewRenderCount.value = 0
    fireEvent.click(identifierType)
    const listbox = screen.getByRole('listbox')
    expect(listbox).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.keyDown(listbox, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('dialog')).toBe(detail)
  })

  it('reviews metadata before importing a PDF as a Library reference', async () => {
    const staged = {
      id: 'upload-2',
      sessionId: '.pending',
      name: '2024_corrective-rag.pdf',
      originalName: '2024_corrective-rag.pdf',
      path: '/managed/import.pdf',
      mimeType: 'application/pdf',
      size: 8
    }
    const importedItem: LiteratureItemView = {
      ...libraryItem,
      item: { ...libraryItem.item, title: 'Corrective RAG' },
      attachments: [
        {
          id: 'attachment-2',
          kind: 'fullText',
          title: '',
          sortOrder: 0,
          versions: [
            {
              id: 'version-2',
              versionNumber: 1,
              filename: staged.name,
              contentType: 'application/pdf',
              sizeBytes: staged.size,
              checksum: 'b'.repeat(64),
              createdAt: 2
            }
          ],
          createdAt: 2,
          updatedAt: 2
        }
      ]
    }
    stageLocalFile.mockResolvedValue(staged)
    importPdf.mockResolvedValue({ item: importedItem })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['%PDF-1.7'], staged.name, { type: 'application/pdf' })
    fireEvent.change(screen.getByLabelText('Import PDFs'), { target: { files: [file] } })

    expect(((await screen.findByLabelText('Title')) as HTMLInputElement).value).toBe(
      '2024 corrective rag'
    )
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Corrective RAG' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'create-item',
        item: expect.objectContaining({ title: 'Corrective RAG' })
      })
    )
    await waitFor(() =>
      expect(importPdf).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: libraryItem.id,
          attachment: staged,
          operationId: expect.any(String)
        })
      )
    )
    expect(claimLocalFile).toHaveBeenCalledWith({ transferId: expect.any(String) })
    expect(await screen.findByRole('heading', { name: 'Corrective RAG' })).not.toBeNull()
    expect(await screen.findByText('8 B')).not.toBeNull()
  })

  it('opens immediately and prefills metadata extracted from an imported PDF', async () => {
    let resolveMetadata!: (item: LiteratureItemInput) => void
    extractLiteraturePdfDraft.mockReturnValueOnce(
      new Promise<LiteratureItemInput>((resolve) => {
        resolveMetadata = resolve
      })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['%PDF-1.7'], 'opaque-name.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByLabelText('Import PDFs'), { target: { files: [file] } })

    expect(screen.getByRole('dialog')).not.toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Reading…')

    await act(async () => {
      resolveMetadata({
        ...libraryItem.item,
        title: 'Mapping cancer origins',
        issuedYear: 2011,
        issuedText: '2011',
        containerTitle: 'Cell',
        creators: [
          {
            nameMode: 'person',
            givenName: '',
            familyName: 'Richard J Gilbertson',
            creatorType: 'author'
          }
        ],
        identifiers: [{ scheme: 'doi', value: '10.1234/extracted', isPrimary: true }]
      })
      await Promise.resolve()
    })

    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
      'Mapping cancer origins'
    )
    expect((screen.getByLabelText('Year') as HTMLInputElement).value).toBe('2011')
    expect((screen.getByLabelText('Publication') as HTMLInputElement).value).toBe('Cell')
    expect((screen.getByLabelText('Family name') as HTMLInputElement).value).toBe(
      'Richard J Gilbertson'
    )
    expect((screen.getByLabelText('DOI') as HTMLInputElement).value).toBe('10.1234/extracted')
  })

  it('waits for remote PDF metadata and ignores completion from a closed import', async () => {
    let finishOld!: (draft: LiteratureItemInput) => void
    let finishCurrent!: (draft: LiteratureItemInput) => void
    completeLiteraturePdfDraft
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCurrent = resolve
          })
      )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const upload = (name: string): void => {
      fireEvent.change(screen.getByLabelText('Import PDFs'), {
        target: { files: [new File(['%PDF-1.7'], name, { type: 'application/pdf' })] }
      })
    }
    upload('old.pdf')
    await waitFor(() => expect(completeLiteraturePdfDraft).toHaveBeenCalledTimes(1))
    expect(screen.queryByLabelText('Title')).toBeNull()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    upload('current.pdf')
    await waitFor(() => expect(completeLiteraturePdfDraft).toHaveBeenCalledTimes(2))
    await act(async () => finishOld({ ...libraryItem.item, title: 'Obsolete result' }))
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Reading…')
    await act(async () => finishCurrent({ ...libraryItem.item, title: 'Resolved Crossref title' }))
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
      'Resolved Crossref title'
    )
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'User reviewed title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'create-item',
        item: expect.objectContaining({ title: 'User reviewed title' })
      })
    )
  })

  it('opens one batch preview for multiple PDFs without creating references', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const picker = screen.getByLabelText('Import PDFs') as HTMLInputElement
    expect(picker.multiple).toBe(true)
    fireEvent.change(picker, {
      target: {
        files: [
          new File(['%PDF-1.7'], 'first.pdf', { type: 'application/pdf' }),
          new File(['%PDF-1.7'], 'second.pdf', { type: 'application/pdf' })
        ]
      }
    })
    const dialog = await screen.findByRole('dialog', { name: 'Import PDFs' })
    expect(within(dialog).getByRole('checkbox', { name: 'Select first.pdf' })).not.toBeNull()
    expect(within(dialog).getByRole('checkbox', { name: 'Select second.pdf' })).not.toBeNull()
    expect(transact.mock.calls.filter(([command]) => command.kind === 'create-item')).toHaveLength(
      0
    )
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('button', { name: 'Import selected' }) as HTMLButtonElement)
          .disabled
      ).toBe(false)
    )
  })

  it('imports PDFs with empty normalized stems using their original filenames', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.change(screen.getByLabelText('Import PDFs'), {
      target: {
        files: ['.pdf', '___---.PDF'].map(
          (name) => new File(['%PDF-1.7'], name, { type: 'application/pdf' })
        )
      }
    })
    const dialog = await screen.findByRole('dialog', { name: 'Import PDFs' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import selected' }))
    await waitFor(() => {
      const created = transact.mock.calls.filter(([command]) => command.kind === 'create-item')
      expect(created.map(([command]) => command.item.title)).toEqual(['.pdf', '___---.PDF'])
    })
  })

  it('falls back to the PDF filename when local metadata cannot be read', async () => {
    extractLiteraturePdfDraft.mockRejectedValueOnce(new Error('Unreadable PDF'))

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.change(screen.getByLabelText('Import PDFs'), {
      target: {
        files: [new File(['not-a-pdf'], 'fallback-title.pdf', { type: 'application/pdf' })]
      }
    })

    expect(screen.getByRole('dialog')).not.toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Reading…')
    expect(((await screen.findByLabelText('Title')) as HTMLInputElement).value).toBe(
      'fallback title'
    )
  })

  it.each([
    ['Keep as separate reference', 'separate'],
    ['Fill empty fields', 'fill-missing']
  ])('passes the selected import duplicate policy: %s', async (label, duplicatePolicy) => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = '@article{crag, title={Corrective Retrieval Augmented Generation}}'
    const file = new File([content], 'references.bib')
    Object.defineProperty(file, 'text', { value: vi.fn().mockResolvedValue(content) })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    fireEvent.click(await screen.findByText('Import settings'))
    const select = await screen.findByRole('combobox', { name: 'When identifiers match' })
    const dialog = screen.getByRole('dialog')
    const overlay = dialog.previousElementSibling!
    fireEvent.click(select)
    await screen.findByRole('listbox')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    await act(async () => {
      fireEvent.pointerDown(overlay, { button: 0 })
      fireEvent.pointerUp(overlay, { button: 0 })
      fireEvent.click(overlay, { button: 0 })
    })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('dialog')).toBe(dialog)
    fireEvent.click(select)
    fireEvent.click(await screen.findByRole('option', { name: label }))
    expect(screen.getByRole('dialog')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    await waitFor(() =>
      expect(importRecords).toHaveBeenCalledWith({ mode: 'commit', content, duplicatePolicy })
    )
  })

  it('refreshes conflict details when identities change between preview and commit', async () => {
    let changed = false
    importRecords.mockImplementation(async (request: { mode: 'commit' | 'preview' }) => {
      if (request.mode === 'commit') {
        changed = true
        throw new Error(LITERATURE_IMPORT_IDENTITY_CONFLICT)
      }
      return {
        format: 'bibtex',
        items: [libraryItem.item],
        errors: [],
        scannedEntries: 1,
        truncated: false,
        entries: [
          {
            index: 0,
            title: libraryItem.item.title,
            item: libraryItem.item,
            warnings: [],
            status: changed ? 'conflict' : 'ready',
            ...(changed
              ? {
                  conflict: {
                    identifiers: libraryItem.item.identifiers,
                    matches: [{ itemId: 'new-owner', title: 'New matching reference' }]
                  }
                }
              : {})
          }
        ]
      }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['reference'], 'references.bib')
    Object.defineProperty(file, 'text', { value: async () => 'reference' })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    await screen.findByRole('dialog')
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected' }))
    expect(await screen.findByText('Library reference: New matching reference')).not.toBeNull()
    expect(
      (screen.getByRole('button', { name: 'Import selected' }) as HTMLButtonElement).disabled
    ).toBe(true)
    expect(importRecords.mock.calls.map(([request]) => request.mode)).toEqual([
      'preview',
      'commit',
      'preview'
    ])
  })

  it('imports explicitly selected references and retains excluded conflict diagnostics', async () => {
    const conflict = { ...libraryItem.item, title: 'Conflicting reference' }
    const content = 'mixed references'
    importRecords.mockImplementation(async (request: { mode: 'commit' | 'preview' }) => ({
      format: 'bibtex',
      items: [libraryItem.item, conflict],
      errors: [],
      scannedEntries: 2,
      truncated: false,
      entries: [
        {
          index: 0,
          title: libraryItem.item.title,
          item: libraryItem.item,
          warnings: [],
          status: 'ready'
        },
        {
          index: 1,
          title: conflict.title,
          item: conflict,
          warnings: [],
          status: 'conflict',
          conflict: {
            identifiers: conflict.identifiers,
            matches: [{ itemId: 'other', title: 'Other reference' }]
          }
        }
      ],
      ...(request.mode === 'commit'
        ? { imported: { itemIds: [libraryItem.id], createdCount: 1, reusedCount: 0 } }
        : {})
    }))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File([content], 'references.bib')
    Object.defineProperty(file, 'text', { value: async () => content })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    const submit = (await screen.findByRole('button', {
      name: 'Import selected'
    })) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Exclude conflicting references' }))
    expect(submit.disabled).toBe(true)
    await waitFor(() => expect(submit.disabled).toBe(false))
    expect(
      (
        screen.getByRole('checkbox', {
          name: 'Select reference 2: Conflicting reference'
        }) as HTMLInputElement
      ).checked
    ).toBe(false)
    fireEvent.click(submit)
    await waitFor(() =>
      expect(importRecords).toHaveBeenCalledWith({
        mode: 'commit',
        content,
        selectedItemIndexes: [0]
      })
    )
    expect(
      await screen.findByText('Excluded references were not imported. Their details remain below.')
    ).not.toBeNull()
    expect(screen.getByText('Library reference: Other reference')).not.toBeNull()
    expect((screen.getByText(/View details/).closest('details') as HTMLDetailsElement).open).toBe(
      true
    )
    const excluded = screen.getByRole('checkbox', {
      name: 'Select reference 2: Conflicting reference'
    }) as HTMLInputElement
    expect(excluded.disabled).toBe(true)
    expect(excluded.checked).toBe(false)
  })

  it('previews and imports BibTeX records into the Library', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = '@article{crag, title={Corrective Retrieval Augmented Generation}}'
    const file = new File([content], 'references.bib', { type: 'application/x-bibtex' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    const importInput = screen.getByLabelText('Import references')
    expect(importInput.getAttribute('accept')).toContain('.nbib')
    fireEvent.change(importInput, {
      target: { files: [file] }
    })

    await waitFor(() => expect(importRecords).toHaveBeenCalledWith({ mode: 'preview', content }))
    expect(await screen.findByRole('dialog')).not.toBeNull()
    expect(screen.getByText('Corrective Retrieval Augmented Generation')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    await waitFor(() => expect(importRecords).toHaveBeenCalledWith({ mode: 'commit', content }))
    expect(await screen.findByText('Created')).not.toBeNull()
    expect(screen.getByText('Reused')).not.toBeNull()
    expect(screen.getByText('Skipped').parentElement?.textContent).toBe('0Skipped')
    expect(screen.getByText('Failed').parentElement?.textContent).toBe('0Failed')
    expect((screen.getByText(/View details/).closest('details') as HTMLDetailsElement).open).toBe(
      false
    )
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('links imported references to the current Project', async () => {
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    const content = '@article{crag, title={Corrective Retrieval Augmented Generation}}'
    const file = new File([content], 'references.bib', { type: 'application/x-bibtex' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-project-items',
        projectId: 'project-1',
        itemIds: [libraryItem.id],
        included: true,
        source: 'library'
      })
    )
  })

  it('keeps a cancelled import preview closed when parsing finishes later', async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    importRecords.mockImplementationOnce(async () => {
      await pending
      return {
        format: 'nbib',
        items: [],
        entries: [],
        errors: [],
        truncated: false,
        scannedEntries: 0
      }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['PMID- 123'], 'references.nbib')
    Object.defineProperty(file, 'text', { value: vi.fn().mockResolvedValue('PMID- 123') })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => {
      finish()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('explains truncated and invalid references in the skipped import summary', async () => {
    importRecords.mockImplementation((request: { mode: 'commit' | 'preview' }) =>
      Promise.resolve({
        format: 'nbib',
        items: [libraryItem.item],
        entries: [
          {
            index: 0,
            title: libraryItem.item.title,
            status: 'ready',
            warnings: [],
            item: libraryItem.item
          },
          {
            index: 1,
            title: '',
            status: 'invalid',
            warnings: [],
            errors: ['Title is required.']
          }
        ],
        errors: [],
        truncated: true,
        scannedEntries: 1_002,
        ...(request.mode === 'commit'
          ? { imported: { itemIds: [libraryItem.id], createdCount: 1, reusedCount: 0 } }
          : {})
      })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = 'PMID- 41057692\r\nTI  - TP53 and cancer\r\n\r\n'
    const file = new File([content], 'references.nbib', { type: 'text/plain' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    await screen.findByRole('dialog')
    expect(
      await screen.findByText('Only the first 1,000 references will be imported.')
    ).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    expect(await screen.findByText('Created')).not.toBeNull()
    expect(screen.getByText('Skipped').parentElement?.textContent).toContain('1001Skipped')

    fireEvent.focus(screen.getByRole('button', { name: 'Why were references skipped?' }))
    await waitFor(() =>
      expect(screen.getAllByText('References after the first 1,000 were skipped.')).toHaveLength(2)
    )
    expect(
      screen.getAllByText(
        'Invalid references were skipped. Open View details to review their errors.'
      )
    ).toHaveLength(2)
  })

  it('preserves the import receipt when adding saved references to a project fails', async () => {
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
    transact.mockRejectedValueOnce(new Error('Project unavailable'))
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    const file = new File(['@article{example, title={Example}}'], 'references.bib')
    Object.defineProperty(file, 'text', {
      value: vi.fn().mockResolvedValue('@article{example, title={Example}}')
    })
    fireEvent.change(screen.getByLabelText('Import references'), { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected' }))
    expect((await screen.findByRole('alert')).textContent).toContain('References were saved')
    expect(screen.getByText('Created').parentElement?.textContent).toBe('1Created')
    expect(screen.getByText('Failed').parentElement?.textContent).toBe('0Failed')
    expect(screen.getByRole('button', { name: 'Done' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Import selected' })).toBeNull()
  })

  it('accepts a 21 MB PubMed NBIB file and delegates record limits to the parser', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = 'PMID- 41057692\r\nTI  - TP53 and cancer\r\n\r\n'
    const file = new File([content], 'pubmed-tp53andcan-set.nbib', { type: 'text/plain' })
    Object.defineProperty(file, 'size', {
      configurable: true,
      value: 22_294_440
    })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })

    await waitFor(() => expect(importRecords).toHaveBeenCalledWith({ mode: 'preview', content }))
    expect(screen.queryByText('Reference file could not be read.')).toBeNull()
  })

  it('reports the file size limit before reading an oversized reference file', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['PMID- 41057692'], 'oversized.nbib', { type: 'text/plain' })
    const read = vi.fn().mockResolvedValue('PMID- 41057692')
    Object.defineProperty(file, 'size', {
      configurable: true,
      value: 32 * 1024 * 1024 + 1
    })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: read
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })

    expect(
      await screen.findByText('oversized.nbib: file is too large (limit 32 MB).')
    ).not.toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(importRecords).not.toHaveBeenCalled()
  })

  it('keeps the read failure message for a reference file that cannot be opened', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const file = new File(['PMID- 41057692'], 'unreadable.nbib', { type: 'text/plain' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockRejectedValue(new Error('read failed'))
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })

    expect(await screen.findByText('Reference file could not be read.')).not.toBeNull()
    expect(importRecords).not.toHaveBeenCalled()
  })

  it('keeps a large import preview bounded until more rows are requested', async () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      index,
      title: `Imported reference ${index}`,
      status: 'ready' as const,
      warnings: [],
      item: { ...libraryItem.item, title: `Imported reference ${index}` }
    }))
    importRecords.mockResolvedValueOnce({
      format: 'bibtex',
      items: entries.map((entry) => entry.item),
      entries,
      errors: [],
      truncated: false,
      scannedEntries: entries.length
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = '@article{many, title={Many references}}'
    const file = new File([content], 'many.bib', { type: 'application/x-bibtex' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })

    expect(await screen.findByText('Imported reference 99')).not.toBeNull()
    expect(screen.queryByText('Imported reference 100')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('Imported reference 100')).not.toBeNull()
  })

  it('shows invalid-only imports and keeps their entry details available', async () => {
    importRecords.mockResolvedValueOnce({
      format: 'bibtex',
      items: [],
      entries: [
        {
          index: 0,
          title: '@broken{',
          status: 'invalid',
          warnings: [],
          error: 'Invalid BibTeX'
        }
      ],
      errors: [{ preview: '@broken{', error: 'Invalid BibTeX' }],
      truncated: false,
      scannedEntries: 1
    })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = '@broken{'
    const file = new File([content], 'broken.bib', { type: 'application/x-bibtex' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })

    expect(await screen.findByText('No valid references found.')).not.toBeNull()
    expect(screen.getByText('Invalid BibTeX')).not.toBeNull()
    expect(screen.getByText('Invalid')).not.toBeNull()
    expect(
      (screen.getByRole('button', { name: 'Import selected' }) as HTMLButtonElement).disabled
    ).toBe(true)
  })

  it('reports all valid records as failed when the atomic import is rolled back', async () => {
    importRecords
      .mockImplementationOnce((request: { mode: 'commit' | 'preview' }) =>
        Promise.resolve({
          format: 'bibtex',
          items: [libraryItem.item],
          entries: [
            {
              index: 0,
              title: libraryItem.item.title,
              status: 'ready',
              warnings: [],
              item: libraryItem.item
            }
          ],
          errors: [],
          truncated: false,
          scannedEntries: 1,
          ...(request.mode === 'commit'
            ? { imported: { itemIds: [libraryItem.id], createdCount: 1, reusedCount: 0 } }
            : {})
        })
      )
      .mockRejectedValueOnce(new Error('disk unavailable'))

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const content = '@article{crag, title={Corrective Retrieval Augmented Generation}}'
    const file = new File([content], 'references.bib', { type: 'application/x-bibtex' })
    Object.defineProperty(file, 'text', {
      configurable: true,
      value: vi.fn().mockResolvedValue(content)
    })

    fireEvent.change(screen.getByLabelText('Import references'), {
      target: { files: [file] }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected' }))

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Reference import failed. Please try again.'
    )
    expect(screen.getByText('Failed').parentElement?.textContent).toBe('1Failed')
    expect(
      (screen.getByRole('button', { name: 'Import selected' }) as HTMLButtonElement).disabled
    ).toBe(false)
  })

  it('sends explicit ordering for each sort choice', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    for (const [label, sortBy, sortDirection] of [
      ['Recently added', 'created', 'desc'],
      ['First added', 'created', 'asc'],
      ['Title: A–Z', 'title', 'asc'],
      ['Title: Z–A', 'title', 'desc'],
      ['Year: newest first', 'year', 'desc'],
      ['Year: oldest first', 'year', 'asc'],
      ['Highest rated', 'rating', 'desc'],
      ['Recently updated', 'updated', 'desc']
    ]) {
      fireEvent.click(screen.getByLabelText('Sort references'))
      fireEvent.click(screen.getByRole('option', { name: label }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({ scope: 'library', sortBy, sortDirection, offset: 0 })
        )
      )
    }
  })

  it('counts only applied years after an invalid draft is dismissed', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.change(screen.getByLabelText('From year'), { target: { value: '2020' } })
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'library',
          filter: expect.objectContaining({ yearFrom: 2020 })
        })
      )
    )
    fireEvent.change(screen.getByLabelText('To year'), { target: { value: '2010' } })
    await waitFor(() =>
      expect(screen.getByLabelText('To year').getAttribute('aria-invalid')).toBe('true')
    )
    fireEvent.keyDown(screen.getByLabelText('To year'), { key: 'Escape' })
    expect(screen.queryByLabelText('To year')).toBeNull()
    const requests = search.mock.calls
      .map(([request]) => request)
      .filter((request) => request.scope === 'library')
    expect(requests.at(-1).filter).toMatchObject({ yearFrom: 2020 })
    expect(requests.at(-1).filter.yearTo).toBeUndefined()
    expect(screen.getByRole('button', { name: /^Filters/ }).textContent).toBe('Filters1')
  })

  it('adds smart results to a manual collection from the row menu and toolbar', async () => {
    const entries = [createLibraryItem(1), createLibraryItem(2)]
    const collections = [
      { id: 'screen', name: 'Screening', smart: true, itemCount: 2 },
      { id: 'target', name: 'Saved', itemCount: 0 }
    ]
    search.mockImplementation(async ({ scope }) => {
      if (scope === 'collections') return { entries: collections }
      if (scope === 'library') return { entries, totalCount: entries.length }
      return { entries: [] }
    })
    transact.mockImplementation(async (command) => {
      if (command.kind === 'smart-collection')
        return {
          kind: 'collection',
          id: 'screen',
          smart: {
            configured: true,
            sourceAvailable: true,
            scope: { kind: 'library' },
            counts: { match: 2, review: 0, 'no-match': 0, pending: 0 },
            matches: 2,
            pending: 0,
            total: 2,
            overrides: 0,
            rows: []
          }
        }
      return { kind: 'item', id: 'item-1', state: 'linked' }
    })
    useNavigationStore.setState({ pendingLiteratureCollectionId: 'screen' })
    render(<LiteratureLibraryPage />)
    const first = await screen.findByLabelText<HTMLInputElement>('Select Reference 1')
    fireEvent.click(first)
    fireEvent.contextMenu(screen.getByLabelText('Select Reference 2').closest('tr')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to collection' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Saved' }))
    const add = { kind: 'move-collection-items', targetCollectionId: 'target' }
    await waitFor(() => expect(transact).toHaveBeenCalledWith({ ...add, itemIds: ['item-2'] }))
    await waitFor(() =>
      expect(screen.getByLabelText('Select Reference 1')).toHaveProperty('disabled', false)
    )
    expect(screen.getByLabelText('Select Reference 1')).toHaveProperty('checked', true)
    fireEvent.click(await selectionButton('Add to collection'))
    const menu = within(
      document.querySelector<HTMLElement>('[data-slot="literature-batch-collection-popover"]')!
    )
    fireEvent.click(await menu.findByRole('button', { name: /Saved/ }))
    await waitFor(() => expect(transact).toHaveBeenCalledWith({ ...add, itemIds: ['item-1'] }))
  })

  it('selects Trash ranges by title and stops reading when the restore selection is complete', async () => {
    const entries = Array.from({ length: 250 }, (_, index) => ({
      ...createLibraryItem(index),
      deletedAt: 2,
      ...(index === 2 ? { mergedIntoItemId: 'survivor' } : {})
    }))
    const offsets: number[] = []
    search.mockImplementation(async ({ scope, lifecycle, offset = 0, limit = 25 }) => {
      if (scope !== 'library' || lifecycle !== 'deleted') return { entries: [] }
      offsets.push(offset)
      return {
        entries: entries.slice(offset, offset + limit),
        totalCount: entries.length,
        nextOffset: offset + limit < entries.length ? offset + limit : undefined
      }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const first = await screen.findByLabelText('Select Reference 1')
    fireEvent.click(first)
    const title = screen.getByText('Reference 3')
    expect(title.closest('button')).toBeNull()
    fireEvent.click(title, { shiftKey: true })
    expect(screen.getByText('3 selected')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    offsets.length = 0
    fireEvent.contextMenu(first.closest('tr')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }))
    expect(await screen.findByText('Can restore: 2. Merged duplicates skipped: 1.')).toBeTruthy()
    expect(offsets).toEqual([0])
    expect(transact).not.toHaveBeenCalled()
  })

  it('disables context restoration when all selected rows are merged aliases', async () => {
    const entries = [1, 2].map((id) => ({
      ...createLibraryItem(id),
      mergedIntoItemId: 'survivor',
      deletedAt: 2
    }))
    search.mockImplementation(async ({ scope, lifecycle }) =>
      scope === 'library' && lifecycle === 'deleted' ? { entries, totalCount: 2 } : { entries: [] }
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const first = await screen.findByLabelText('Select Reference 1')
    fireEvent.click(first)
    fireEvent.click(screen.getByLabelText('Select Reference 2'))
    fireEvent.contextMenu(first.closest('tr')!)
    expect(
      (await screen.findByRole('menuitem', { name: 'Restore' })).getAttribute('aria-disabled')
    ).toBe('true')
  })

  it.each(['single', 'batch'] as const)(
    'does not offer enabled %s restoration for merged aliases',
    async (surface) => {
      const alias = { ...libraryItem, mergedIntoItemId: 'survivor', deletedAt: 2 }
      search.mockImplementation((request: { lifecycle?: string; scope: string }) =>
        Promise.resolve(
          request.scope === 'library' && request.lifecycle === 'deleted'
            ? { entries: [alias], totalCount: 1 }
            : { entries: [] }
        )
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      const row = (await screen.findByText(alias.item.title)).closest('tr')!
      expect(within(row).getByText('Merged duplicate')).not.toBeNull()
      if (surface === 'single') {
        await openMenu(within(row).getByRole('button', { name: 'More actions' }))
        expect(
          screen.getByRole('menuitem', { name: 'Restore' }).getAttribute('aria-disabled')
        ).toBe('true')
      } else {
        fireEvent.click(screen.getByLabelText('Select all references'))
        expect(((await selectionButton('Restore')) as HTMLButtonElement).disabled).toBe(true)
      }
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it('keeps invalid-only year drafts visible and clearable outside the popover', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.change(screen.getByLabelText('From year'), { target: { value: '10000' } })
    await waitFor(() =>
      expect(screen.getByLabelText('From year').getAttribute('aria-invalid')).toBe('true')
    )
    fireEvent.keyDown(screen.getByLabelText('From year'), { key: 'Escape' })
    expect.soft(screen.queryByText('Enter a valid year range (0–9999).')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
    expect(
      (screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)! as HTMLButtonElement)
        .disabled
    ).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!)
    expect((screen.getByLabelText('From year') as HTMLInputElement).value).toBe('')
    expect(screen.queryByText('Enter a valid year range (0–9999).')).toBeNull()
  })

  it('previews recoverable and merged counts across all matching Trash pages', async () => {
    const entries = Array.from({ length: 26 }, (_, index) => ({
      ...createLibraryItem(index),
      deletedAt: 2,
      ...(index === 25 ? {} : { mergedIntoItemId: 'survivor' })
    }))
    search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
      if (request.scope !== 'library' || request.lifecycle !== 'deleted')
        return Promise.resolve({ entries: [] })
      if (request.allItemIds)
        return Promise.resolve({
          entries: [],
          itemIds: entries.map(({ id }) => id),
          totalCount: 26
        })
      const offset = request.offset ?? 0,
        limit = request.limit ?? 25
      return Promise.resolve({
        entries: entries.slice(offset, offset + limit),
        totalCount: 26,
        nextOffset: offset + limit < entries.length ? offset + limit : undefined
      })
    })
    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(allMatchingButton(26))
    fireEvent.click(await selectionButton('Restore'))
    const dialog = await screen.findByRole('alertdialog')
    expect(
      within(dialog).getByText('Can restore: 1. Merged duplicates skipped: 25.')
    ).not.toBeNull()
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-item-lifecycle',
        itemIds: ['item-25'],
        state: 'active'
      })
    )
    expect(transact).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    'opens a merged alias retained reference with availability %s',
    async (available) => {
      const alias = { ...libraryItem, mergedIntoItemId: 'survivor', deletedAt: 2 }
      search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
        Promise.resolve(
          request.scope === 'library' && request.lifecycle === 'deleted'
            ? { entries: [alias], totalCount: 1 }
            : { entries: [] }
        )
      )
      get.mockResolvedValue(
        available
          ? {
              ...libraryItem,
              id: 'survivor',
              item: { ...libraryItem.item, title: 'Retained reference' }
            }
          : undefined
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      const row = (await screen.findByText(alias.item.title)).closest('tr')!
      await openMenu(within(row).getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open retained reference' }))
      await waitFor(() => expect(get).toHaveBeenCalledWith('survivor'))
      if (available) await screen.findByText('Retained reference')
      else await screen.findByText('This reference is no longer in your Library.')
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it('applies pending years after closing Filters and restores the drafts when reopened', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.change(screen.getByLabelText('From year'), { target: { value: '2020' } })
    fireEvent.keyDown(screen.getByLabelText('From year'), { key: 'Escape' })
    expect(screen.queryByLabelText('From year')).toBeNull()
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'library',
          filter: expect.objectContaining({ yearFrom: 2020 })
        })
      )
    )
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }))
    expect((screen.getByLabelText('From year') as HTMLInputElement).value).toBe('2020')
    fireEvent.change(screen.getByLabelText('To year'), { target: { value: '2024' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!)
    expect((screen.getByLabelText('From year') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('To year') as HTMLInputElement).value).toBe('')
  })

  it('filters and moves the current view to Trash', async () => {
    let resolveFilteredSearch!: (page: { entries: (typeof libraryItem)[] }) => void
    const filteredSearch = new Promise<{ entries: (typeof libraryItem)[] }>((resolve) => {
      resolveFilteredSearch = resolve
    })
    search.mockImplementation(
      (request: { scope: string; filter?: { yearFrom?: number; hasFullText?: boolean } }) => {
        if (request.filter?.yearFrom === 2020 && request.filter.hasFullText === true) {
          return filteredSearch
        }
        return Promise.resolve(
          request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
        )
      }
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByLabelText('Reference type'))
    fireEvent.click(screen.getByRole('option', { name: 'Journal article' }))
    fireEvent.change(screen.getByLabelText('From year'), { target: { value: '2020' } })
    fireEvent.click(screen.getByLabelText('PDF'))
    fireEvent.click(screen.getByRole('option', { name: 'With PDF' }))

    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'library',
          filter: expect.objectContaining({
            itemTypes: ['journalArticle'],
            yearFrom: 2020,
            hasFullText: true
          })
        })
      )
    )

    // The search call can be observed before its response renders the filtered row.
    setTimeout(() => resolveFilteredSearch({ entries: [libraryItem] }), 0)
    fireEvent.click(
      await screen.findByLabelText('Select Corrective Retrieval Augmented Generation')
    )
    expect(screen.queryByLabelText('Sort references')).toBeNull()
    expect(screen.getByRole('button', { name: 'Clear selection' })).not.toBeNull()
    const actionRail = document.querySelector<HTMLElement>('[data-slot="literature-action-rail"]')
    expect(actionRail?.className).toContain('h-12')
    const selectionToolbar = document.querySelector<HTMLElement>(
      '[data-slot="literature-selection-toolbar"]'
    )
    expect(selectionToolbar).not.toBeNull()
    await openMenu(
      within(selectionToolbar as HTMLElement).getByRole('button', { name: 'More actions' })
    )
    expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'set-item-lifecycle',
        itemIds: [libraryItem.id],
        state: 'deleted'
      })
    )
  })

  it('updates a row selection without rerendering the Literature page', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const checkbox = await screen.findByLabelText(
      'Select Corrective Retrieval Augmented Generation'
    )
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    filePreviewRenderCount.value = 0

    fireEvent.click(checkbox)

    expect((checkbox as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('1 selected').className).toContain('whitespace-nowrap')
    expect(screen.getByRole('button', { name: 'Clear selection' }).textContent).toBe('')
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('exports selected references from the selection toolbar', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(
      await screen.findByLabelText('Select Corrective Retrieval Augmented Generation')
    )
    await openMenu(await selectionButton('Export'))
    fireEvent.click(await exportMenuItem('BibTeX'))

    await waitFor(() =>
      expect(formatReferences).toHaveBeenCalledWith({
        itemIds: [libraryItem.id],
        styleId: 'apa',
        locale: 'en-US'
      })
    )
    await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
    const request = saveBlobFile.mock.calls[0]?.[0] as {
      data: ArrayBuffer
      mimeType: string
      suggestedName: string
    }
    expect(request.suggestedName).toBe('selected-references.bib')
    expect(request.mimeType).toBe('application/x-bibtex;charset=utf-8')
    expect(new TextDecoder().decode(request.data)).toContain('@article{item-1')
  })

  it.each(['CSV', 'BibTeX', 'RIS'] as const)(
    'reports a failed cross-page export membership read and allows retry as %s',
    async (format) => {
      const entries = Array.from({ length: 26 }, (_, index) => createLibraryItem(index + 1))
      let failMembership = true
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope !== 'library') return { entries: [] }
        if (request.allItemIds) {
          if (failMembership) throw new Error('Membership read failed')
          return { entries: [], itemIds: entries.map(({ id }) => id) }
        }
        const matching = request.itemIds
          ? entries.filter(({ id }) => request.itemIds!.includes(id))
          : entries
        const offset = request.offset ?? 0
        const next = offset + (request.limit ?? 25)
        return {
          entries: matching.slice(offset, next),
          totalCount: matching.length,
          nextOffset: next < matching.length ? next : undefined
        }
      })
      formatReferences.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => ({
        references: itemIds.map((itemId) => ({ itemId, reference: itemId, inText: itemId })),
        exports: {
          bibtex: itemIds.map((id) => `@article{${id}, title={${id}}}`).join('\n'),
          ris: itemIds.map((id) => `TY  - JOUR\nTI  - ${id}\nER  -`).join('\n')
        }
      }))
      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText('Reference 1')
      fireEvent.click(screen.getByLabelText('Select all references'))
      fireEvent.click(allMatchingButton(26))
      await openMenu(await selectionButton('Export'))
      fireEvent.click(await exportMenuItem(format))
      await screen.findAllByText('References could not be exported.')
      expect(saveBlobFile).not.toHaveBeenCalled()
      expect(formatReferences).not.toHaveBeenCalled()
      expect(screen.getByText('26 selected')).not.toBeNull()

      failMembership = false
      await openMenu(await selectionButton('Export'))
      fireEvent.click(await exportMenuItem(format))
      await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
      expect(screen.queryAllByText('References could not be exported.')).toHaveLength(0)
      expect(screen.getByText('26 selected')).not.toBeNull()
    }
  )

  it('exports selected CSV metadata without citation formatting and keeps the selection', async () => {
    const second = createLibraryItem(2)
    const completeItems = [libraryItem, second].map((entry) => ({
      ...entry,
      item: { ...entry.item, abstract: `Complete metadata for ${entry.id}` }
    }))
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(
        request.scope === 'library'
          ? { entries: request.itemIds ? completeItems : [libraryItem, second], totalCount: 2 }
          : { entries: [] }
      )
    )
    let finishSaving!: (result: { saved: boolean }) => void
    saveBlobFile.mockImplementationOnce(() => new Promise((resolve) => (finishSaving = resolve)))

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.click(
      await screen.findByLabelText('Select Corrective Retrieval Augmented Generation')
    )
    fireEvent.click(screen.getByLabelText('Select Reference 2'))
    await openMenu(await selectionButton('Export'))
    fireEvent.click(await exportMenuItem('CSV'))

    await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
    const exporting = screen.getByRole('button', { name: 'Exporting…' })
    expect(exporting.getAttribute('aria-busy')).toBe('true')
    expect((exporting as HTMLButtonElement).disabled).toBe(true)
    expect(formatReferences).not.toHaveBeenCalled()
    expect(search).toHaveBeenCalledWith({
      scope: 'library',
      lifecycle: 'active',
      itemIds: [libraryItem.id, second.id],
      limit: 2,
      offset: 0
    })
    const file = saveBlobFile.mock.calls[0]?.[0] as {
      suggestedName: string
      mimeType: string
      data: ArrayBuffer
    }
    expect(file.suggestedName).toBe('selected-references.csv')
    expect(file.mimeType).toBe('text/csv;charset=utf-8')
    const csv = new TextDecoder().decode(file.data)
    expect(csv).toContain('Complete metadata for item-1')
    expect(csv).toContain('Complete metadata for item-2')
    await act(async () => finishSaving({ saved: true }))
    expect(await screen.findByRole('button', { name: 'Saved' })).not.toBeNull()
    expect((screen.getByLabelText('Select Reference 2') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('2 selected')).not.toBeNull()
  })

  it.each(['Project', 'Collection'] as const)(
    'exports the complete current %s as CSV across metadata transport pages',
    async (scope) => {
      const collection = {
        id: 'collection-csv',
        name: 'CSV review queue',
        description: '',
        itemCount: 101,
        createdAt: 1,
        updatedAt: 1
      }
      const entries = Array.from({ length: 101 }, (_, index) => createLibraryItem(index + 1))
      search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'collections')
          return Promise.resolve({ entries: [collection], totalCount: 1 })
        if (request.scope !== 'library') return Promise.resolve({ entries: [] })
        if (request.allItemIds)
          return Promise.resolve({ entries: [], itemIds: entries.map(({ id }) => id) })
        if (request.itemIds) {
          const matching = entries.filter(({ id }) => request.itemIds?.includes(id))
          const offset = request.offset ?? 0
          const next = offset + Math.min(request.limit ?? 100, 37)
          return Promise.resolve({
            entries: matching.slice(offset, next),
            totalCount: matching.length,
            nextOffset: next < matching.length ? next : undefined
          })
        }
        return Promise.resolve({ entries: [entries[0]], totalCount: entries.length })
      })
      useNavigationStore.setState(
        scope === 'Project'
          ? { pendingLiteratureProjectId: 'project-1' }
          : { pendingLiteratureCollectionId: collection.id }
      )

      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', {
        name: scope === 'Project' ? 'Retrieval research' : collection.name
      })
      await screen.findByText('Reference 1')
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      fireEvent.click(await exportMenuItem('CSV'))

      await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
      expect(formatReferences).not.toHaveBeenCalled()
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'library',
          ...(scope === 'Project' ? { projectId: 'project-1' } : { collectionId: collection.id }),
          lifecycle: 'active',
          allItemIds: true
        })
      )
      const metadataReads = search.mock.calls
        .map(([request]) => request as LiteratureCatalogSearchRequest)
        .filter((request) => request.itemIds)
      expect(metadataReads.map(({ itemIds, offset }) => [itemIds?.length, offset])).toEqual([
        [100, 0],
        [100, 37],
        [100, 74],
        [1, 0]
      ])
      const file = saveBlobFile.mock.calls[0]?.[0] as {
        suggestedName: string
        mimeType: string
        data: ArrayBuffer
      }
      expect(file.suggestedName).toBe(
        `${scope === 'Project' ? 'Retrieval research' : collection.name}-references.csv`
      )
      expect(file.mimeType).toBe('text/csv;charset=utf-8')
      const csv = new TextDecoder().decode(file.data)
      expect(csv.trim().split('\r\n')).toHaveLength(102)
      for (const entry of entries) expect(csv).toContain(entry.item.title)
    }
  )

  it.each([2, 201])(
    'rejects duplicate BibTeX keys among %s entries before saving a file',
    async (count) => {
      const entries = Array.from({ length: count }, (_, index) => createLibraryItem(index + 1))
      search.mockImplementation(
        (request: { scope: string; projectId?: string; offset?: number; limit?: number }) =>
          Promise.resolve(
            request.scope === 'library' && request.projectId === 'project-1'
              ? {
                  entries: entries.slice(
                    request.offset ?? 0,
                    (request.offset ?? 0) + (request.limit ?? 100)
                  ),
                  totalCount: entries.length,
                  nextOffset:
                    (request.offset ?? 0) + (request.limit ?? 100) < entries.length
                      ? (request.offset ?? 0) + (request.limit ?? 100)
                      : undefined
                }
              : { entries: [] }
          )
      )
      formatReferences.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => ({
        references: [],
        exports: {
          bibtex: itemIds
            .map((id) => `@article{${id === `item-${count}` ? 'item-1' : id}, title={Paper}}`)
            .join('\n'),
          ris: 'TY  - JOUR\nER  -'
        }
      }))
      useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', { name: 'Retrieval research' })
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      fireEvent.click(await exportMenuItem('BibTeX'))
      await waitFor(() => expect(formatReferences).toHaveBeenCalledTimes(Math.ceil(count / 200)))
      await waitFor(() =>
        expect(screen.queryAllByText('References could not be exported.')[0] ?? null).not.toBeNull()
      )
      expect(saveBlobFile).not.toHaveBeenCalled()
    }
  )

  it('exports every reference in the current Project', async () => {
    search.mockImplementation((request: { projectId?: string; scope: string; sortBy?: string }) =>
      Promise.resolve(
        request.scope === 'library' && request.projectId === 'project-1'
          ? { entries: [libraryItem], totalCount: 1 }
          : request.scope === 'inbox'
            ? inboxPage
            : { entries: [] }
      )
    )
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })

    render(<LiteratureLibraryPage />)
    expect(await screen.findByRole('heading', { name: 'Retrieval research' })).not.toBeNull()
    await screen.findByText('Corrective Retrieval Augmented Generation')
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
    await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(await exportMenuItem('RIS'))

    await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'library',
        projectId: 'project-1',
        sortBy: 'title',
        allItemIds: true
      })
    )
    expect(saveBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedName: 'Retrieval research-references.ris',
        mimeType: 'application/x-research-info-systems;charset=utf-8'
      })
    )
  })

  it('exports every reference in the current Collection', async () => {
    const collection = {
      id: 'collection-export',
      name: 'Review queue',
      description: '',
      itemCount: 1,
      createdAt: 1,
      updatedAt: 1
    }
    search.mockImplementation(
      (request: { collectionId?: string; scope: string; sortBy?: string }) =>
        Promise.resolve(
          request.scope === 'collections'
            ? { entries: [collection], totalCount: 1 }
            : request.scope === 'library' && request.collectionId === collection.id
              ? { entries: [libraryItem], totalCount: 1 }
              : request.scope === 'inbox'
                ? inboxPage
                : { entries: [] }
        )
    )
    useNavigationStore.setState({ pendingLiteratureCollectionId: collection.id })

    render(<LiteratureLibraryPage />)
    expect(await screen.findByRole('heading', { name: collection.name })).not.toBeNull()
    await screen.findByText('Corrective Retrieval Augmented Generation')
    await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(await exportMenuItem('BibTeX'))

    await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'library',
        collectionId: collection.id,
        sortBy: 'title',
        allItemIds: true
      })
    )
    expect(saveBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: 'Review queue-references.bib' })
    )
  })

  it('keeps scroll and selection when a hidden background indicator observes completion', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve({ entries: request.scope === 'library' ? [libraryItem] : [] })
    )
    const summary = {
      id: 'background-job',
      mode: 'metadata' as const,
      phase: 'apply' as const,
      state: 'running' as const,
      total: 1,
      checked: 1,
      ready: 0,
      done: 0,
      failed: 0,
      createdAt: 1,
      updatedAt: 1,
      completedItemIds: [] as string[]
    }
    vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const select = await screen.findByRole('checkbox', { name: `Select ${libraryItem.item.title}` })
    await screen.findByRole('button', { name: 'Background tasks' })
    const scroll = document.querySelector<HTMLDivElement>('[data-slot="literature-table-scroll"]')!
    scroll.scrollTop = 240
    fireEvent.click(select)
    expect(screen.queryByRole('button', { name: 'Background tasks' })).toBeNull()
    const listRequests = search.mock.calls.filter(
      ([request]) => request.scope === 'library' && !request.countOnly
    ).length
    get.mockResolvedValue({
      ...libraryItem,
      item: { ...libraryItem.item, title: 'Updated while reading' },
      metadataRevision: 2
    })
    vi.mocked(window.api.literature.jobs).mockResolvedValue({
      jobs: [],
      summaries: [{ ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }]
    })
    await act(async () => {
      window.dispatchEvent(new Event('literature-jobs-changed'))
    })
    await screen.findByText('Updated while reading')
    expect(scroll.scrollTop).toBe(240)
    expect(
      (screen.getByRole('checkbox', { name: 'Select Updated while reading' }) as HTMLInputElement)
        .checked
    ).toBe(true)
    expect(
      search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
    ).toHaveLength(listRequests)
  })

  describe('filtered pagination', () => {
    beforeEach(async () => {
      const yearOrderedItems = Array.from({ length: 51 }, (_, index) => createLibraryItem(index))
      const titleOrderedItem = {
        ...createLibraryItem(51),
        item: { ...createLibraryItem(51).item, title: 'Alphabetical result' }
      }
      search.mockImplementation(
        (request: {
          filter?: { yearFrom?: number }
          limit?: number
          offset?: number
          scope: string
          sortBy?: string
          sortDirection?: string
        }) => {
          if (request.scope !== 'library') return Promise.resolve({ entries: [] })
          if (request.sortBy === 'title') {
            return Promise.resolve({ entries: [titleOrderedItem], totalCount: 1 })
          }
          const offset = request.offset ?? 0
          const limit = request.limit ?? 50
          const entries = yearOrderedItems.slice(offset, offset + limit)
          return Promise.resolve({
            entries,
            ...(offset + entries.length < yearOrderedItems.length
              ? { nextOffset: offset + entries.length }
              : {}),
            totalCount: yearOrderedItems.length
          })
        }
      )

      renderLibraryWithColumn('year')
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Filters' }))
      fireEvent.change(screen.getByLabelText('From year'), { target: { value: '2020' } })
      expect(screen.getByLabelText('References per page').textContent).toContain('25')
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            limit: 25,
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )
      await waitFor(() => expect(screen.getAllByLabelText(/^Select Reference /)).toHaveLength(25))
      fireEvent.click(screen.getByLabelText('Sort references'))
      fireEvent.click(screen.getByRole('option', { name: 'Year: newest first' }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            offset: 0,
            limit: 25,
            sortBy: 'year',
            sortDirection: 'desc',
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )
      await screen.findByText('Reference 0')
    })

    it('clears selection when resizing and reuses filtered results when paging back', async () => {
      fireEvent.click(screen.getByLabelText('References per page'))
      fireEvent.click(screen.getByRole('option', { name: '50' }))

      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            offset: 0,
            limit: 50,
            sortBy: 'year',
            sortDirection: 'desc',
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )
      await screen.findByText('Reference 0')
      expect(screen.getAllByLabelText(/^Select Reference /)).toHaveLength(50)
      expect(screen.getByText('Reference 49')).not.toBeNull()
      expect(screen.queryByText('Reference 50')).toBeNull()
      const defaultRange = screen.getByText('1–50')
      expect(defaultRange.parentElement?.textContent).toContain('51')

      fireEvent.click(screen.getByLabelText('Select all references'))
      expect(screen.getByText('50 selected')).not.toBeNull()

      fireEvent.click(screen.getByLabelText('References per page'))
      fireEvent.click(screen.getByRole('option', { name: '25' }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            offset: 0,
            limit: 25,
            sortBy: 'year',
            sortDirection: 'desc',
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )
      await waitFor(() => expect(screen.getAllByLabelText(/^Select Reference /)).toHaveLength(25))
      expect(screen.queryByText(/ selected$/)).toBeNull()
      expect(screen.getByText('1–25')).not.toBeNull()

      fireEvent.click(screen.getByLabelText('Select all references'))
      expect(screen.getByText('25 selected')).not.toBeNull()
      fireEvent.click(
        within(screen.getByRole('navigation', { name: 'Page 1' })).getByRole('button', {
          name: 'Next page'
        })
      )
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            offset: 25,
            sortBy: 'year',
            sortDirection: 'desc',
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )

      expect(await screen.findByText('Reference 25')).not.toBeNull()
      expect(screen.getByText('Reference 49')).not.toBeNull()
      expect(screen.queryByText('Reference 50')).toBeNull()
      expect(screen.queryByText('Reference 0')).toBeNull()
      expect(document.querySelector('[data-row-number="26"]')?.textContent).toBe('26')
      const pagination = within(screen.getByRole('navigation', { name: 'Page 2' }))
      expect(pagination.getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe(
        'page'
      )
      expect(screen.getByText('26–50')).not.toBeNull()
      expect(
        (pagination.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled
      ).toBe(false)

      const firstPageRequestCount = search.mock.calls.filter(
        ([request]) =>
          request.scope === 'library' &&
          request.offset === 0 &&
          request.limit === 25 &&
          request.sortBy === 'year'
      ).length
      fireEvent.click(pagination.getByRole('button', { name: 'Previous page' }))
      expect(await screen.findByText('Reference 0')).not.toBeNull()
      expect(
        search.mock.calls.filter(
          ([request]) =>
            request.scope === 'library' &&
            request.offset === 0 &&
            request.limit === 25 &&
            request.sortBy === 'year'
        )
      ).toHaveLength(firstPageRequestCount)

      fireEvent.click(screen.getByLabelText('Sort references'))
      fireEvent.click(screen.getByRole('option', { name: 'Title: A–Z' }))
      await waitFor(() =>
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: 'library',
            offset: 0,
            sortBy: 'title',
            sortDirection: 'asc',
            filter: expect.objectContaining({ yearFrom: 2020 })
          })
        )
      )
      expect(await screen.findByText('Alphabetical result')).not.toBeNull()
      expect(screen.queryByRole('button', { name: 'Page 2' })).toBeNull()
      expect(screen.queryByText('Reference 25')).toBeNull()
    }, 30_000)
  })

  it('starts a page request and shows its loading state in the pagination click', async () => {
    const pagedItems = Array.from({ length: 51 }, (_, index) => createLibraryItem(index))
    search.mockImplementation((request: { limit?: number; offset?: number; scope: string }) => {
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 50
      const entries = pagedItems.slice(offset, offset + limit)
      return Promise.resolve({
        entries,
        totalCount: pagedItems.length,
        ...(offset + entries.length < pagedItems.length
          ? { nextOffset: offset + entries.length }
          : {})
      })
    })

    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 0')
    search.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }))

    expect(screen.getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('status').textContent).toContain('Loading…')
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'library', offset: 25, limit: 25 })
    )
    const previous = screen.getByLabelText<HTMLInputElement>('Select Reference 0')
    fireEvent.click(previous.closest('tr')!, { shiftKey: true })
    expect.soft(previous.checked).toBe(false)
    expect.soft(previous.disabled).toBe(true)
    expect
      .soft(within(previous.closest('tr')!).getByRole('button', { name: 'More actions' }))
      .toHaveProperty('disabled', true)
    expect.soft(screen.getByLabelText('Select all references')).toHaveProperty('disabled', true)
    const next = await screen.findByLabelText<HTMLInputElement>('Select Reference 25')
    expect(next.disabled).toBe(false)
    expect(
      within(next.closest('tr')!).getByRole('button', { name: 'More actions' })
    ).toHaveProperty('disabled', false)
    fireEvent.click(next, { shiftKey: true })
    expect(screen.getByText('1 selected')).not.toBeNull()
  })

  it('opens the detail from the full title cell', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const title = await screen.findByRole('button', {
      name: 'Corrective Retrieval Augmented Generation'
    })
    expect(title.className).toContain('w-full')
    expect(title.className).toContain('h-full')
    filePreviewRenderCount.value = 0

    fireEvent.click(title)

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Publication metadata')).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('loads publication checks only in the secondary view and restores the overview without checking', async () => {
    get.mockResolvedValue(libraryItem)
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    expect(within(dialog).queryByRole('region', { name: 'Retractions and corrections' })).toBeNull()
    await act(async () => {
      vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
        listener({ revision: 2, itemIds: [libraryItem.id] })
      )
    })
    expect(window.api.literature.publicationCheck).not.toHaveBeenCalled()

    await openMenu(within(dialog).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retractions and corrections' }))
    expect(within(dialog).queryByText('Publication metadata')).toBeNull()
    await within(dialog).findByText('Not checked')
    expect(window.api.literature.publicationCheck).toHaveBeenCalledWith({
      mode: 'get',
      itemId: libraryItem.id,
      expectedMetadataRevision: libraryItem.metadataRevision
    })
    expect(window.api.literature.publicationCheck).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'check' })
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }))
    expect(within(dialog).getByText('Publication metadata')).toBeTruthy()
    expect(within(dialog).queryByRole('region', { name: 'Retractions and corrections' })).toBeNull()
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'More actions' })
      )
    )
    vi.mocked(window.api.literature.publicationCheck).mockClear()
    await act(async () => {
      vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
        listener({ revision: 3, itemIds: [libraryItem.id] })
      )
    })
    expect(window.api.literature.publicationCheck).not.toHaveBeenCalled()

    await openMenu(within(dialog).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retractions and corrections' }))
    await within(dialog).findByText('Not checked')
    expect(window.api.literature.publicationCheck).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'get' })
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    vi.mocked(window.api.literature.publicationCheck).mockClear()
    const reopened = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    expect(within(reopened).getByText('Publication metadata')).toBeTruthy()
    expect(
      within(reopened).queryByRole('region', { name: 'Retractions and corrections' })
    ).toBeNull()
    expect(window.api.literature.publicationCheck).not.toHaveBeenCalled()
  })

  it('keeps manual publication checks and retry failures inside the secondary view', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
    await openMenu(within(dialog).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retractions and corrections' }))
    await within(dialog).findByText('Not checked')
    const check = vi.mocked(window.api.literature.publicationCheck)
    check.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check now' }))
    await within(dialog).findByText('Could not load the publication check. Try again.')
    expect(check).toHaveBeenLastCalledWith({
      mode: 'check',
      itemId: libraryItem.id,
      expectedMetadataRevision: libraryItem.metadataRevision
    })
    check.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(check).toHaveBeenCalledTimes(3))
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'check' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }))
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(within(dialog).getByText('Publication metadata')).toBeTruthy()
  })

  it('opens the Add menu only after an explicit click without rerendering the Literature page', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const add = await screen.findByRole('button', { name: 'Add' })
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    filePreviewRenderCount.value = 0

    fireEvent.pointerEnter(add)

    expect(screen.queryByRole('menuitem', { name: 'Add reference' })).toBeNull()

    fireEvent.pointerDown(add, { button: 0, ctrlKey: false })
    fireEvent.click(add)

    expect(screen.getByRole('menuitem', { name: 'Add reference' })).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('opens cached batch destinations without rerendering the Literature page', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(
        request.scope === 'library'
          ? { entries: [libraryItem] }
          : request.scope === 'collections'
            ? {
                entries: [
                  {
                    id: 'collection-1',
                    revision: 1,
                    name: 'Review queue',
                    description: '',
                    itemCount: 0,
                    createdAt: 1,
                    updatedAt: 1
                  }
                ]
              }
            : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
    fireEvent.click(screen.getByLabelText('Select all references'))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())

    const addToCollection = await selectionButton('Add to collection')
    filePreviewRenderCount.value = 0
    fireEvent.click(addToCollection)
    const collectionPopover = document.querySelector<HTMLElement>(
      '[data-slot="literature-batch-collection-popover"]'
    )
    expect(
      within(collectionPopover as HTMLElement).getByRole('button', { name: 'Review queue' })
    ).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)

    fireEvent.click(addToCollection)
    const addToProject = await selectionButton('Add to project')
    filePreviewRenderCount.value = 0
    fireEvent.click(addToProject)
    const projectPopover = document.querySelector<HTMLElement>(
      '[data-slot="literature-batch-project-popover"]'
    )
    expect(
      within(projectPopover as HTMLElement).getByRole('button', { name: 'Retrieval research' })
    ).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('opens a reference action menu without rerendering the Literature page', async () => {
    search.mockImplementation((request: { scope: string }) =>
      Promise.resolve(request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] })
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const referenceRow = (
      await screen.findByRole('button', { name: 'Corrective Retrieval Augmented Generation' })
    ).closest('tr')!
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    filePreviewRenderCount.value = 0

    await openMenu(within(referenceRow).getByRole('button', { name: 'More actions' }))

    expect(screen.getByRole('menuitem', { name: 'Edit' })).not.toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
  })

  it('retries a partially filled new collection without replaying writes or moving unavailable references', async () => {
    let items = Array.from({ length: 203 }, (_, index) => createLibraryItem(index))
    const ids = items.map((item) => item.id)
    const linked: string[] = []
    const collections = [{ id: 'source', name: 'Source' }]
    let rejectSecondBatch = true
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
      if (request.scope === 'collections')
        return {
          entries: collections.map((entry) => ({
            ...entry,
            itemCount: entry.id === 'source' ? items.length : linked.length,
            description: '',
            createdAt: 1,
            updatedAt: 1
          })),
          totalCount: collections.length
        }
      if (request.scope !== 'library') return { entries: [], totalCount: 0 }
      if (request.allItemIds)
        return { entries: [], itemIds: items.map((entry) => entry.id), totalCount: items.length }
      const offset = request.offset ?? 0
      const page = items.slice(offset, offset + (request.limit ?? 50))
      return {
        entries: page,
        totalCount: items.length,
        nextOffset: offset + page.length < items.length ? offset + page.length : undefined
      }
    })
    transact.mockImplementation(async (command) => {
      if (command.kind === 'create-collection') {
        collections.push({ id: 'target', name: command.name })
        return { kind: 'collection', id: 'target' }
      }
      if (command.kind !== 'move-collection-items') throw new Error('Unexpected command')
      if (linked.length && rejectSecondBatch) {
        rejectSecondBatch = false
        throw new Error('Batch failed')
      }
      linked.push(...command.itemIds)
      items = items.filter((entry) => !command.itemIds.includes(entry.id))
      return { kind: 'item', id: command.itemIds[0], state: 'linked' }
    })
    useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
    renderLibraryWithColumn('year')
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(allMatchingButton(203))
    fireEvent.click(await selectionButton('Move to collection'))
    const menu = within(
      document.querySelector<HTMLElement>('[data-slot="literature-batch-collection-popover"]')!
    )
    fireEvent.click(menu.getByRole('button', { name: 'New collection' }))
    fireEvent.change(menu.getByLabelText('Collection name'), { target: { value: 'Target' } })
    fireEvent.click(menu.getByRole('button', { name: 'Create collection' }))
    await screen.findByText('Updated: 200. Not updated: 3.')
    expect(screen.getByText('3 selected')).toBeTruthy()
    expect(screen.queryByText('Reference 0')).toBeNull()
    const target = screen.getByLabelText('Target', { selector: 'button' })
    expect(await within(target).findByText('200')).toBeTruthy()

    // One original is gone and another now resolves to a merged alias.
    items = items.filter((entry) => entry.id === ids[202])
    get.mockImplementation(async (id: string) => {
      if (id === ids[201]) return createLibraryItem(0)
      return items.find((entry) => entry.id === id)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Updated: 201. Not updated: 0. Unavailable: 2.')
    expect(screen.queryByText(/^\d+ selected$/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(await within(target).findByText('201')).toBeTruthy()
    const move = {
      kind: 'move-collection-items',
      sourceCollectionId: 'source',
      targetCollectionId: 'target'
    }
    expect(transact.mock.calls.map(([command]) => command)).toEqual([
      { kind: 'create-collection', name: 'Target' },
      { ...move, itemIds: ids.slice(0, 200) },
      { ...move, itemIds: ids.slice(200) },
      { ...move, itemIds: [ids[202]] }
    ])
  })

  it('ignores a failed collection request after navigating to a different scope', async () => {
    const sourceItem = createLibraryItem(0)
    const otherItem = createLibraryItem(1)
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(
        request.scope === 'collections'
          ? {
              entries: [
                {
                  id: 'source',
                  name: 'Source',
                  description: '',
                  itemCount: 1,
                  createdAt: 1,
                  updatedAt: 1
                },
                {
                  id: 'target',
                  name: 'Target',
                  description: '',
                  itemCount: 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          : request.scope === 'library'
            ? { entries: request.collectionId ? [sourceItem] : [otherItem], totalCount: 1 }
            : { entries: [] }
      )
    )
    let reject!: (error: Error) => void
    transact.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
    render(<LiteratureLibraryPage />)
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(await selectionButton('Move to collection'))
    fireEvent.click(
      within(
        document.querySelector<HTMLElement>('[data-slot="literature-batch-collection-popover"]')!
      ).getByRole('button', { name: 'Target' })
    )
    await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 1')
    await act(async () => {})
    fireEvent.click(screen.getByLabelText('Select all references'))
    await act(async () => reject(new Error('Unavailable')))
    expect(screen.queryByText('Collection link could not be updated.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect((screen.getByLabelText('Select Reference 1') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('1 selected')).not.toBeNull()
  })

  it('removes an unlinked reference from its current collection and selection', async () => {
    let included = true
    const entry = { ...libraryItem, collectionIds: ['source'] }
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(
        request.scope === 'collections'
          ? {
              entries: [
                {
                  id: 'source',
                  name: 'Source',
                  description: '',
                  itemCount: included ? 1 : 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          : request.scope === 'library'
            ? { entries: included ? [entry] : [], totalCount: included ? 1 : 0 }
            : { entries: [], totalCount: 0 }
      )
    )
    transact.mockImplementationOnce(async () => {
      included = false
      return { kind: 'item', id: entry.id, state: 'unlinked' }
    })
    useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
    render(<LiteratureLibraryPage />)
    await screen.findByText(entry.item.title)
    fireEvent.click(screen.getByLabelText('Select all references'))
    const title = screen.getByRole('button', { name: entry.item.title })
    title.focus()
    await openReferenceDetail(title)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Source' }))
    await act(async () => {})
    expect(included).toBe(false)
    expect(transact).toHaveBeenCalledWith({
      kind: 'set-collection-item',
      collectionId: 'source',
      itemId: entry.id,
      included: false
    })
    const detail = screen.queryByRole('dialog')
    if (detail) fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(title.isConnected).toBe(false))
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'All references' }))
    )
    expect.soft(screen.queryByRole('checkbox', { name: `Select ${entry.item.title}` })).toBeNull()
    expect.soft(screen.queryByText('1 selected')).toBeNull()
    expect(within(screen.getByRole('button', { name: 'Source' })).getByText('0')).not.toBeNull()
  })

  it('distinguishes nested collection paths in navigation, destinations and detail links', async () => {
    const collections = [
      { id: 'a', name: 'Parent A' },
      { id: 'b', name: 'Parent B' },
      { id: 'ar', name: 'Review', parentId: 'a' },
      { id: 'br', name: 'Review', parentId: 'b' },
      { id: 'extra1', name: 'Extra 1' },
      { id: 'extra2', name: 'Extra 2' }
    ].map((c) => ({ ...c, description: '', itemCount: 0, createdAt: 1, updatedAt: 1 }))
    search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
      Promise.resolve(
        request.scope === 'collections'
          ? { entries: collections, totalCount: 4 }
          : request.scope === 'library'
            ? { entries: [libraryItem], totalCount: 1 }
            : { entries: [] }
      )
    )
    render(<LiteratureLibraryPage />)
    await act(async () => {})
    expect.soft(screen.queryByRole('button', { name: 'Parent A / Review' })).not.toBeNull()
    expect.soft(screen.queryByRole('button', { name: 'Parent B / Review' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText(libraryItem.item.title)
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(await selectionButton('Add to collection'))
    const popover = document.querySelector<HTMLElement>(
      '[data-slot="literature-batch-collection-popover"]'
    )!
    expect.soft(within(popover).queryByRole('button', { name: 'Parent A / Review' })).not.toBeNull()
    expect.soft(within(popover).queryByRole('button', { name: 'Parent B / Review' })).not.toBeNull()
    const searchCollections = within(popover).queryByLabelText('Search collections')
    expect.soft(searchCollections).not.toBeNull()
    if (searchCollections) {
      fireEvent.change(searchCollections, { target: { value: 'Parent A / Review' } })
      expect
        .soft(within(popover).queryByRole('button', { name: 'Parent A / Review' }))
        .not.toBeNull()
      expect.soft(within(popover).queryByRole('button', { name: 'Parent B / Review' })).toBeNull()
    }
    fireEvent.keyDown(popover, { key: 'Escape' })
    await openReferenceDetail(screen.getByText(libraryItem.item.title))
    expect.soft(screen.queryByRole('checkbox', { name: 'Parent A / Review' })).not.toBeNull()
    expect.soft(screen.queryByRole('checkbox', { name: 'Parent B / Review' })).not.toBeNull()
    fireEvent.change(screen.getByLabelText('Search collections'), {
      target: { value: 'Parent B / Review' }
    })
    expect.soft(screen.queryByRole('checkbox', { name: 'Parent B / Review' })).not.toBeNull()
    expect.soft(screen.queryByRole('checkbox', { name: 'Parent A / Review' })).toBeNull()
  })

  it.each(['create', 'edit'] as const)(
    'locks collection drafts during a pending %s save',
    async (mode) => {
      search.mockImplementation((request: LiteratureCatalogSearchRequest) =>
        Promise.resolve(
          request.scope === 'collections'
            ? {
                entries: [
                  {
                    id: 'source',
                    name: 'Original',
                    description: '',
                    itemCount: 0,
                    createdAt: 1,
                    updatedAt: 1
                  }
                ]
              }
            : { entries: [] }
        )
      )
      let finish!: () => void
      transact.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ kind: 'collection', id: 'source' })
          })
      )
      if (mode === 'edit') useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
      render(<LiteratureLibraryPage />)
      if (mode === 'edit') {
        await screen.findByRole('heading', { name: 'Original' })
        await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
        fireEvent.click(screen.getByRole('menuitem', { name: 'Edit collection' }))
      } else fireEvent.click(screen.getByRole('button', { name: 'New collection' }))
      const dialog = await screen.findByRole('dialog')
      fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Original' } })
      fireEvent.click(
        within(dialog).getByRole('button', {
          name: mode === 'create' ? 'Create collection' : 'Save changes'
        })
      )
      await act(async () => {})
      expect.soft((within(dialog).getByLabelText('Name') as HTMLInputElement).disabled).toBe(true)
      expect
        .soft((within(dialog).getByLabelText('Description') as HTMLTextAreaElement).disabled)
        .toBe(true)
      await act(async () => finish())
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(transact).toHaveBeenCalledTimes(1)
      expect(transact.mock.calls[0][0]).toMatchObject({ name: 'Original', description: '' })
    }
  )

  it.each(['failure', 'success', 'return-to-source'] as const)(
    'keeps the current selection and recovery UI when an earlier lifecycle visit settles: %s',
    async (settlement) => {
      let sourceItems = Array.from({ length: 201 }, (_, index) => ({
        ...createLibraryItem(index),
        collectionIds: ['source']
      }))
      const targetItem = { ...createLibraryItem(202), collectionIds: ['target'] }
      search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'collections')
          return Promise.resolve({
            entries: [
              {
                id: 'source',
                name: 'Source',
                description: '',
                itemCount: sourceItems.length,
                createdAt: 1,
                updatedAt: 1
              },
              {
                id: 'target',
                name: 'Target',
                description: '',
                itemCount: 1,
                createdAt: 1,
                updatedAt: 1
              }
            ]
          })
        if (request.scope !== 'library') return Promise.resolve({ entries: [] })
        const items = request.collectionId === 'source' ? sourceItems : [targetItem]
        const offset = request.offset ?? 0
        const limit = request.limit ?? 100
        return Promise.resolve({
          entries: items.slice(offset, offset + limit),
          totalCount: items.length,
          nextOffset: offset + limit < items.length ? offset + limit : undefined
        })
      })
      let finish!: (receipt: LiteratureCatalogReceipt) => void
      let reject!: (error: Error) => void
      transact
        .mockImplementationOnce(async (command) => {
          sourceItems = sourceItems.filter(({ id }) => !command.itemIds.includes(id))
          return { kind: 'item', id: command.itemIds[0], state: 'deleted' }
        })
        .mockImplementationOnce(
          () =>
            new Promise<LiteratureCatalogReceipt>((resolve, fail) => {
              finish = resolve
              reject = fail
            })
        )
      useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
      renderLibraryWithColumn('year')
      await screen.findByText('Reference 0')
      fireEvent.click(screen.getByLabelText('Select all references'))
      fireEvent.click(allMatchingButton(201))
      await openMenu(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
      await waitFor(() => expect(transact).toHaveBeenCalledTimes(2))
      expect(sourceItems).toHaveLength(1)

      fireEvent.click(screen.getByRole('button', { name: 'Target' }))
      await screen.findByText('Reference 202')
      await act(async () => {})
      if (settlement === 'return-to-source') {
        fireEvent.click(screen.getByRole('button', { name: 'Source' }))
        // Returning can show the cached first page. Select a visible row in this new visit,
        // distinct from the failed remainder, rather than requiring an unrelated cache refresh.
        await screen.findByText('Reference 0')
        await act(async () => {})
      }
      const selectedTitle = settlement === 'return-to-source' ? 'Reference 0' : 'Reference 202'
      fireEvent.click(screen.getByLabelText(`Select ${selectedTitle}`))
      expect(screen.getByText('1 selected')).not.toBeNull()
      await act(async () => {
        if (settlement === 'success') {
          sourceItems = []
          finish({ kind: 'item', id: 'item-200', state: 'deleted' })
        } else reject(new Error('Second lifecycle batch unavailable'))
      })
      expect(transact).toHaveBeenCalledTimes(2)
      expect((screen.getByLabelText(`Select ${selectedTitle}`) as HTMLInputElement).checked).toBe(
        true
      )
      expect(screen.getByText('1 selected')).not.toBeNull()
      expect(screen.queryByText('Updated: 200. Not updated: 1.')).toBeNull()
      expect(screen.queryByText('Literature could not be updated.')).toBeNull()
      expect(screen.queryByText('Literature could not be loaded.')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    }
  )

  it('refreshes committed references when a later lifecycle batch fails', async () => {
    let items = Array.from({ length: 201 }, (_, index) => createLibraryItem(index))
    search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 100
      return Promise.resolve({
        entries: items.slice(offset, offset + limit),
        totalCount: items.length,
        nextOffset: offset + limit < items.length ? offset + limit : undefined
      })
    })
    transact
      .mockImplementationOnce(async (command) => {
        items = items.filter(({ id }) => !command.itemIds.includes(id))
        return { kind: 'item', id: command.itemIds[0], state: 'deleted' }
      })
      .mockRejectedValueOnce(new Error('One or more Literature Items are unavailable.'))
    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(allMatchingButton(201))
    await openMenu(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))
    await act(async () => {})
    expect(items).toHaveLength(1)
    expect(
      transact.mock.calls.filter(([command]) => command.kind === 'set-item-lifecycle')
    ).toHaveLength(2)
    expect(screen.queryByText('Reference 0')).toBeNull()
    expect(screen.queryByText('Reference 200')).not.toBeNull()
    expect(screen.getByText('Updated: 200. Not updated: 1.')).not.toBeNull()
    expect(screen.getByText('1 selected')).not.toBeNull()
    transact.mockImplementationOnce(async (command) => {
      items = items.filter(({ id }) => !command.itemIds.includes(id))
      return { kind: 'item', id: command.itemIds[0], state: 'deleted' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(async () => {})
    expect(transact).toHaveBeenLastCalledWith({
      kind: 'set-item-lifecycle',
      itemIds: ['item-200'],
      state: 'deleted'
    })
    expect(items).toHaveLength(0)
    expect(screen.queryByText('Updated: 200. Not updated: 1.')).toBeNull()
  })

  it('refreshes project and collection counts through delete and restore, including zero', async () => {
    let deleted = false
    search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
      if (request.scope === 'project-counts')
        return Promise.resolve({
          entries: deleted ? [] : [{ projectId: 'project-1', itemCount: 1 }]
        })
      if (request.scope === 'collections')
        return Promise.resolve({
          entries: [
            {
              id: 'c1',
              name: 'Reading',
              description: '',
              itemCount: deleted ? 0 : 1,
              createdAt: 1,
              updatedAt: 1
            }
          ]
        })
      if (request.scope === 'library') {
        const visible = (request.lifecycle === 'deleted') === deleted
        return Promise.resolve({
          entries: visible ? [libraryItem] : [],
          totalCount: visible ? 1 : 0
        })
      }
      return Promise.resolve({ entries: [] })
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    for (const [action, expectedCount] of [
      ['Move to Trash', '0'],
      ['Restore', '1']
    ] as const) {
      const row = (await screen.findByText(libraryItem.item.title)).closest('tr')!
      await openMenu(within(row).getByRole('button', { name: 'More actions' }))
      transact.mockImplementationOnce(async () => {
        deleted = !deleted
        return { kind: 'item', id: libraryItem.id, state: deleted ? 'deleted' : 'active' }
      })
      fireEvent.click(screen.getByRole('menuitem', { name: action }))
      await act(async () => {})
      expect(
        within(screen.getByRole('button', { name: 'Retrieval research' })).getByText(expectedCount)
      ).not.toBeNull()
      expect(
        within(screen.getByRole('button', { name: 'Reading' })).getByText(expectedCount)
      ).not.toBeNull()
      if (deleted) fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    }
  })

  it('does not publish a truncated collection navigation when a continuation fails and permits retry', async () => {
    const collections = Array.from({ length: 101 }, (_, index) => ({
      id: `c-${index}`,
      name: `Collection ${index}`,
      description: '',
      itemCount: 0,
      createdAt: 1,
      updatedAt: 1
    }))
    let fail = true
    search.mockImplementation((request: LiteratureCatalogSearchRequest) => {
      if (request.scope !== 'collections') return Promise.resolve({ entries: [] })
      if (request.offset === 100 && fail) return Promise.reject(new Error('Page unavailable'))
      return Promise.resolve({
        entries: collections.slice(request.offset ?? 0, (request.offset ?? 0) + 100),
        nextOffset: request.offset === 100 ? undefined : 100,
        totalCount: 101
      })
    })
    render(<LiteratureLibraryPage />)
    await act(async () => {})
    expect(screen.getByText('Literature could not be loaded.')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Collection 0' })).toBeNull()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show all collections' }))
    expect(screen.getByRole('button', { name: 'Collection 100' })).not.toBeNull()
  })

  it('applies a bulk action to every matching page in bounded command batches', async () => {
    const matchingItems = Array.from({ length: 201 }, (_, index) => createLibraryItem(index))
    search.mockImplementation((request: { limit?: number; offset?: number; scope: string }) => {
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 100
      const entries = matchingItems.slice(offset, offset + limit)
      return Promise.resolve({
        entries,
        totalCount: matchingItems.length,
        ...(offset + entries.length < matchingItems.length
          ? { nextOffset: offset + entries.length }
          : {})
      })
    })

    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    const selectAllMatching = allMatchingButton(201)
    expect(selectAllMatching.textContent).toBe('Select all201')
    fireEvent.click(selectAllMatching)
    expect(screen.getByText('201 selected')).not.toBeNull()

    await openMenu(getSelectionToolbar().getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }))

    await waitFor(() => {
      const lifecycleCommands = transact.mock.calls
        .map(([command]) => command)
        .filter((command) => command.kind === 'set-item-lifecycle')
      expect(lifecycleCommands).toEqual([
        {
          kind: 'set-item-lifecycle',
          itemIds: matchingItems.slice(0, 200).map(({ id }) => id),
          state: 'deleted'
        },
        {
          kind: 'set-item-lifecycle',
          itemIds: [matchingItems[200]!.id],
          state: 'deleted'
        }
      ])
    })
  })

  it('creates a Collection from the batch popover and adds every matching reference', async () => {
    const matchingItems = Array.from({ length: 201 }, (_, index) => createLibraryItem(index))
    search.mockImplementation((request: { limit?: number; offset?: number; scope: string }) => {
      if (request.scope === 'collections') return Promise.resolve({ entries: [] })
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 50
      const entries = matchingItems.slice(offset, offset + limit)
      return Promise.resolve({
        entries,
        totalCount: matchingItems.length,
        ...(offset + entries.length < matchingItems.length
          ? { nextOffset: offset + entries.length }
          : {})
      })
    })

    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(allMatchingButton(201))
    fireEvent.click(await selectionButton('Add to collection'))

    expect(screen.getByText('No collections')).not.toBeNull()
    expect(screen.getByText('Create a collection for the selected references.')).not.toBeNull()
    const collectionPopover = document.querySelector(
      '[data-slot="literature-batch-collection-popover"]'
    )
    expect(collectionPopover?.className).toContain('w-72')

    fireEvent.click(
      within(collectionPopover as HTMLElement).getByRole('button', { name: 'New collection' })
    )
    filePreviewRenderCount.value = 0
    fireEvent.change(within(collectionPopover as HTMLElement).getByLabelText('Collection name'), {
      target: { value: 'Review queue' }
    })
    expect(filePreviewRenderCount.value).toBe(0)
    transact.mockResolvedValueOnce({ kind: 'collection', id: 'collection-new' })
    fireEvent.click(
      within(collectionPopover as HTMLElement).getByRole('button', {
        name: 'Create collection'
      })
    )

    await waitFor(() => {
      expect(transact.mock.calls.map(([command]) => command)).toEqual(
        expect.arrayContaining([
          { kind: 'create-collection', name: 'Review queue' },
          {
            kind: 'move-collection-items',
            itemIds: matchingItems.slice(0, 200).map(({ id }) => id),
            targetCollectionId: 'collection-new'
          },
          {
            kind: 'move-collection-items',
            itemIds: [matchingItems[200]!.id],
            targetCollectionId: 'collection-new'
          }
        ])
      )
    })
  })

  it('searches Projects and adds every matching reference in bounded batches', async () => {
    const matchingItems = Array.from({ length: 201 }, (_, index) => createLibraryItem(index))
    useProjectStore.setState({
      projects: Array.from({ length: 6 }, (_, index) => ({
        id: `project-${index + 1}`,
        name: `Project ${index + 1}`,
        description: '',
        isExample: false,
        createdAt: index + 1,
        updatedAt: index + 1
      })),
      isLoaded: true
    })
    search.mockImplementation((request: { limit?: number; offset?: number; scope: string }) => {
      if (request.scope === 'collections') return Promise.resolve({ entries: [] })
      if (request.scope !== 'library') return Promise.resolve({ entries: [] })
      const offset = request.offset ?? 0
      const limit = request.limit ?? 50
      const entries = matchingItems.slice(offset, offset + limit)
      return Promise.resolve({
        entries,
        totalCount: matchingItems.length,
        ...(offset + entries.length < matchingItems.length
          ? { nextOffset: offset + entries.length }
          : {})
      })
    })

    renderLibraryWithColumn('year')
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('Reference 0')
    fireEvent.click(screen.getByLabelText('Select all references'))
    fireEvent.click(allMatchingButton(201))
    fireEvent.click(await selectionButton('Add to project'))

    const searchProjects = screen.getByLabelText('Search projects')
    const projectPopover = searchProjects.closest(
      '[data-slot="literature-batch-project-popover"]'
    ) as HTMLElement
    filePreviewRenderCount.value = 0
    fireEvent.change(searchProjects, { target: { value: 'Project 6' } })
    expect(within(projectPopover).queryByRole('button', { name: 'Project 1' })).toBeNull()
    expect(filePreviewRenderCount.value).toBe(0)
    fireEvent.click(within(projectPopover).getByRole('button', { name: 'Project 6' }))

    await waitFor(() => {
      const projectCommands = transact.mock.calls
        .map(([command]) => command)
        .filter((command) => command.kind === 'set-project-items')
      expect(projectCommands).toEqual([
        {
          kind: 'set-project-items',
          projectId: 'project-6',
          itemIds: matchingItems.slice(0, 200).map(({ id }) => id),
          included: true,
          source: 'library'
        },
        {
          kind: 'set-project-items',
          projectId: 'project-6',
          itemIds: [matchingItems[200]!.id],
          included: true,
          source: 'library'
        }
      ])
    })
  })

  it.each(['preview', 'edit', 'export', 'type', 'rating', 'notes', 'tags', 'detail'] as const)(
    'requires restore before Trash %s actions',
    async (action) => {
      localStorage.setItem(
        'open-science:literature-table-preferences',
        JSON.stringify({ visible: ['type', 'rating', 'notes', 'tags'] })
      )
      const entry = createLibraryItemWithPdf()
      search.mockImplementation((request) =>
        Promise.resolve({
          entries: request.scope === 'library' && request.lifecycle === 'deleted' ? [entry] : []
        })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      const row = (await screen.findByText(entry.item.title)).closest('tr')!
      if (action === 'edit') {
        await openMenu(within(row).getByRole('button', { name: 'More actions' }))
        expect(screen.getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-disabled')).toBe(
          'true'
        )
      } else if (action === 'export') {
        fireEvent.click(screen.getByLabelText('Select all references'))
        expect(((await selectionButton('Export')) as HTMLButtonElement).disabled).toBe(true)
      } else if (action === 'notes') {
        expect(
          (
            within(row).getByRole('textbox', {
              name: `Note for ${entry.item.title}`
            }) as HTMLInputElement
          ).readOnly
        ).toBe(true)
      } else if (action === 'detail') {
        expect(within(row).queryByRole('button', { name: entry.item.title })).toBeNull()
        fireEvent.click(within(row).getByText(entry.item.title))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(within(row).getByRole('checkbox')).toHaveProperty('checked', false)
      } else {
        const target =
          action === 'preview'
            ? within(row).getByRole('button', { name: 'Preview paper.pdf' })
            : action === 'type'
              ? within(row).getByRole('combobox', { name: `Reference type: ${entry.item.title}` })
              : action === 'rating'
                ? within(row).getByRole('button', { name: 'Set rating to 1' })
                : within(row).getByRole('button', { name: 'Manage Tags' })
        expect((target as HTMLButtonElement).disabled).toBe(true)
        fireEvent.click(target)
        expect(screen.queryByTestId('literature-pdf-preview')).toBeNull()
      }
      expect(transact).not.toHaveBeenCalled()
    }
  )

  it.each(['project-counts', 'collections', 'library', 'tags'] as const)(
    'retries only reads after permanent deletion and failed %s refresh',
    async (failedScope) => {
      let committed = false
      let failRefresh = true
      const tagSnapshot = window.api.tags.snapshot
      window.api.tags.snapshot = async () => {
        if (committed && failRefresh && failedScope === 'tags') throw new Error('Tags unavailable')
        return tagSnapshot()
      }
      search.mockImplementation((request) => {
        if (committed && failRefresh && request.scope === failedScope)
          return Promise.reject(new Error('Read unavailable'))
        return Promise.resolve({
          entries:
            request.scope === 'library' && request.lifecycle === 'deleted' && !committed
              ? [libraryItem]
              : []
        })
      })
      transact.mockImplementation(async () => {
        committed = true
        return { kind: 'item', id: libraryItem.id, state: 'deleted-permanently' }
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      const row = (await screen.findByText(libraryItem.item.title)).closest('tr')!
      await openMenu(within(row).getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }))
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete permanently' })
      )
      const message = await screen.findByText(
        'References were permanently deleted, but the view could not be refreshed.'
      )
      await waitFor(() =>
        expect(
          (
            within(message.closest('section')!).getByRole('button', {
              name: 'Retry'
            }) as HTMLButtonElement
          ).disabled
        ).toBe(false)
      )
      failRefresh = false
      fireEvent.click(within(message.closest('section')!).getByRole('button', { name: 'Retry' }))
      await waitFor(() =>
        expect(
          screen.queryByText(
            'References were permanently deleted, but the view could not be refreshed.'
          )
        ).toBeNull()
      )
      expect(transact).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['unfiltered', 'before receipt', 'after receipt'] as const)(
    'keeps only surviving Trash selections after permanent deletion with tag refresh %s',
    async (timing) => {
      const survivor = createLibraryItem(2)
      const alias = { ...createLibraryItem(1), mergedIntoItemId: survivor.id }
      const other = createLibraryItem(3)
      let entries = [alias, survivor, other]
      search.mockImplementation(async ({ scope, lifecycle }) =>
        scope === 'library' && lifecycle === 'deleted'
          ? { entries, totalCount: entries.length }
          : { entries: [] }
      )
      const refreshTags = (): void => {
        useTagStore.setState({ revision: 2 })
      }
      transact.mockImplementationOnce(async () => {
        entries = [other]
        if (timing === 'before receipt') refreshTags()
        return { kind: 'item', id: survivor.id, state: 'deleted-permanently' }
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      await screen.findByLabelText('Select Reference 1')
      if (timing !== 'unfiltered') {
        fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
        fireEvent.click(screen.getByLabelText('Filter by Tag'))
        fireEvent.click(screen.getByRole('option', { name: 'Favorites' }))
        fireEvent.keyDown(document.body, { key: 'Escape' })
        await waitFor(() =>
          expect(search).toHaveBeenCalledWith(
            expect.objectContaining({ lifecycle: 'deleted', tagId: 'tag-favorite' })
          )
        )
      }
      fireEvent.click(await screen.findByLabelText('Select Reference 1'))
      fireEvent.click(screen.getByLabelText('Select Reference 3'))
      expect(screen.getByText('2 selected')).not.toBeNull()
      fireEvent.contextMenu(screen.getByLabelText('Select Reference 2').closest('tr')!)
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }))
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete permanently' })
      )
      await waitFor(() => expect(screen.queryByLabelText('Select Reference 1')).toBeNull())
      if (timing === 'after receipt') await act(async () => refreshTags())
      expect(transact).toHaveBeenCalledExactlyOnceWith({
        kind: 'delete-items-permanently',
        itemIds: [survivor.id]
      })
      expect(screen.getByLabelText<HTMLInputElement>('Select Reference 3').checked).toBe(true)
      expect(screen.queryByText('1 selected')).not.toBeNull()
    }
  )

  it('reports pending files after a committed permanent deletion', async () => {
    search.mockImplementation((request) =>
      Promise.resolve({
        entries: request.scope === 'library' && request.lifecycle === 'deleted' ? [libraryItem] : []
      })
    )
    transact.mockResolvedValueOnce({
      kind: 'item',
      id: libraryItem.id,
      state: 'deleted-permanently',
      cleanupPending: true
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const row = (await screen.findByText(libraryItem.item.title)).closest('tr')!
    await openMenu(within(row).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete permanently' })
    )
    expect(
      await screen.findByText(
        'References were permanently deleted. Some files are awaiting cleanup.'
      )
    ).not.toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows a rejected permanent deletion inside its open confirmation dialog', async () => {
    search.mockImplementation((request) =>
      Promise.resolve(
        request.scope === 'library' && request.lifecycle === 'deleted'
          ? { entries: [libraryItem] }
          : { entries: [] }
      )
    )
    transact.mockRejectedValueOnce(
      new Error('Only Literature Items in Trash can be permanently deleted.')
    )
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const row = (await screen.findByText(libraryItem.item.title)).closest('tr')!
    await openMenu(within(row).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }))
    const confirmation = screen.getByRole('alertdialog')
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete permanently' }))
    const error = await screen.findByText('Literature could not be deleted permanently.')
    expect(screen.getByRole('alertdialog')).toBe(confirmation)
    expect(confirmation.contains(error)).toBe(true)
    expect(error.closest('[aria-hidden="true"]')).toBeNull()
    expect(
      within(confirmation).queryByText('Literature could not be deleted permanently.')
    ).not.toBeNull()
    expect(transact).toHaveBeenCalledTimes(1)
    expect(
      (
        within(confirmation).getByRole('button', {
          name: 'Delete permanently'
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true)
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(transact).toHaveBeenCalledTimes(1)
  })

  it('does not report permanent deletion failure after a committed deletion and failed count refresh', async () => {
    let committed = false
    search.mockImplementation((request) => {
      if (committed && request.scope === 'project-counts')
        return Promise.reject(new Error('Counts temporarily unavailable'))
      return Promise.resolve(
        request.scope === 'library' && request.lifecycle === 'deleted' && !committed
          ? { entries: [libraryItem] }
          : { entries: [] }
      )
    })
    transact.mockImplementation(async (command) => {
      if (command.kind === 'delete-items-permanently') committed = true
      return { kind: 'item', id: libraryItem.id, state: 'deleted-permanently' }
    })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const row = (await screen.findByText(libraryItem.item.title)).closest('tr')!
    await openMenu(within(row).getByRole('button', { name: 'More actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete permanently' })
    )
    await waitFor(() =>
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'project-counts' }))
    )
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.queryByText(libraryItem.item.title)).toBeNull())
    expect(screen.queryByText('Literature could not be deleted permanently.')).toBeNull()
    expect(committed).toBe(true)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByText(libraryItem.item.title)).toBeNull()
    expect(transact).toHaveBeenCalledTimes(1)
  })

  it('restores or permanently deletes references from Trash after confirmation', async () => {
    search.mockImplementation((request: { lifecycle?: string; scope: string }) =>
      Promise.resolve(
        request.scope === 'library' && request.lifecycle === 'deleted'
          ? { entries: [libraryItem] }
          : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const referenceRow = (
      await screen.findByText('Corrective Retrieval Augmented Generation')
    ).closest('tr')!
    await openMenu(within(referenceRow).getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitem', { name: 'Restore' })).not.toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }))

    const confirmation = screen.getByRole('alertdialog')
    expect(within(confirmation).getByText('Delete permanently?')).not.toBeNull()
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete permanently' }))

    await waitFor(() =>
      expect(transact).toHaveBeenCalledWith({
        kind: 'delete-items-permanently',
        itemIds: [libraryItem.id]
      })
    )
  })

  it('hides the previous section rows as soon as the library section changes', async () => {
    search.mockImplementation((request: { lifecycle?: string; scope: string }) =>
      Promise.resolve(
        request.scope === 'library' && request.lifecycle === 'active'
          ? { entries: [libraryItem] }
          : { entries: [] }
      )
    )

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    expect(await screen.findByText('Corrective Retrieval Augmented Generation')).not.toBeNull()

    expect(screen.queryByRole('button', { name: 'Archived' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))

    expect(screen.queryByText('Corrective Retrieval Augmented Generation')).toBeNull()
    expect(screen.getByRole('status')).not.toBeNull()
  })

  it.each(['success', 'failure'] as const)(
    'keeps a cancelled native preview closed after a late %s',
    async (outcome) => {
      let resolve!: (value: unknown) => void
      let reject!: (error: Error) => void
      importRecords.mockImplementationOnce(
        () =>
          new Promise((yes, no) => {
            resolve = yes
            reject = no
          })
      )
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await openMenu(screen.getByRole('button', { name: 'Add' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add from identifiers or links' }))
      fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
        target: { value: '10.1234/paper\nPMID:35486828' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Review references' }))
      await waitFor(() => expect(importRecords).toHaveBeenCalledTimes(1))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      await act(async () => {
        if (outcome === 'failure') reject(new Error('Late failure'))
        else
          resolve({
            format: 'items',
            items: [libraryItem.item],
            entries: [],
            errors: [],
            scannedEntries: 1,
            truncated: false
          })
      })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(importRecords.mock.calls.some(([request]) => request.mode === 'commit')).toBe(false)
    }
  )

  it('returns to Add without reloading the library after cancelling a read-only database search', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByText('No references yet')
    const add = screen.getByRole('button', { name: 'Add' })
    await openMenu(add)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Search databases and import' }))
    const cancel = within(await screen.findByRole('dialog')).getByText('Close', {
      selector: 'button'
    })
    // Sidebar counts can finish independently of the visible reference list.
    const libraryLoads = (): number =>
      search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
        .length
    const callsBeforeClose = libraryLoads()
    fireEvent.click(cancel)
    await waitFor(() => expect(document.activeElement).toBe(add))
    expect(libraryLoads()).toBe(callsBeforeClose)
  })

  it.each([
    { createdCount: 1, reusedCount: 0, notice: '1 reference imported' },
    {
      createdCount: 1,
      reusedCount: 0,
      target: 'Retrieval research',
      notice: '1 reference imported · Destination: Retrieval research'
    },
    {
      createdCount: 0,
      reusedCount: 1,
      notice: '0 references imported · 1 existing reference reused'
    }
  ])(
    'searches databases from Add and reports the write receipt: $notice',
    async ({ createdCount, reusedCount, notice, target }) => {
      const defaultImport = importRecords.getMockImplementation()!
      importRecords.mockImplementation(async (request) => {
        const result = await defaultImport(request)
        return request.mode === 'commit'
          ? { ...result, imported: { itemIds: [libraryItem.id], createdCount, reusedCount } }
          : result
      })
      window.api.literature.searchSource = vi.fn().mockResolvedValue({
        source: 'pubmed',
        query: 'retrieval',
        total: 1,
        searchableTotal: 1,
        offset: 0,
        nextOffset: null,
        items: [libraryItem.item],
        omittedPmids: []
      })
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      const add = screen.getByRole('button', { name: 'Add' })
      await openMenu(add)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Search databases and import' }))
      fireEvent.change(screen.getByLabelText('Search query'), { target: { value: 'retrieval' } })
      fireEvent.click(screen.getByRole('button', { name: 'Search' }))
      const checkbox = await screen.findByRole('checkbox', { name: libraryItem.item.title })
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      fireEvent.click(checkbox)
      if (target) {
        const dialog = screen.getByRole('dialog')
        await openMenu(within(dialog).getByRole('button', { name: /Import to/ }))
        fireEvent.click(await screen.findByRole('menuitemradio', { name: target }))
        expect(checkbox).toHaveProperty('checked', true)
        expect(importRecords.mock.calls.some(([request]) => request.mode === 'commit')).toBe(false)
      }
      const callsBeforeImport = search.mock.calls.length
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) =>
        request.scope === 'library' ? { entries: [libraryItem] } : { entries: [] }
      )
      fireEvent.click(screen.getByRole('button', { name: 'Import 1 reference' }))
      const dialog = screen.getByRole('dialog')
      await within(dialog).findByText(notice)
      expect(checkbox).toMatchObject({ disabled: true, checked: false })
      fireEvent.click(within(dialog).getByText('Close', { selector: 'button' }))
      if (target)
        expect(transact).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'set-project-items', itemIds: [libraryItem.id] })
        )
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(search.mock.calls.length).toBeGreaterThan(callsBeforeImport)
      expect(await screen.findByRole('button', { name: libraryItem.item.title })).not.toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(add))
      expect(
        importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
      ).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
      expect(screen.queryByText(notice)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      expect(screen.queryByText(notice)).toBeNull()
    }
  )

  it('previews pasted identifiers before committing the selected batch', async () => {
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    const addLink = screen.getByRole('menuitem', { name: 'Add from identifiers or links' })
    expect(
      within(addLink).getByText('Add from identifiers or links', { exact: true })
    ).not.toBeNull()
    expect(
      within(addLink).getByText('DOI, arXiv, PMID, PMCID or links', { exact: true })
    ).not.toBeNull()
    fireEvent.click(addLink)
    expect(screen.getByRole('dialog', { name: 'Add from identifiers or links' })).not.toBeNull()
    fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
      target: { value: '10.1234/paper\nPMID:35486828' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review references' }))
    await waitFor(() =>
      expect(importRecords).toHaveBeenCalledWith({ mode: 'preview', items: expect.any(Array) })
    )
    const items = importRecords.mock.calls[0][0].items
    expect(items).toHaveLength(2)
    expect(importRecords.mock.calls.some(([request]) => request.mode === 'commit')).toBe(false)
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected' }))
    await waitFor(() => expect(importRecords).toHaveBeenCalledWith({ mode: 'commit', items }))
  })

  it.each([
    {
      destination: 'library',
      policy: 'reuse',
      source: 'DOI',
      reference: 'https://doi.org/10.1234/linked-paper'
    },
    {
      destination: 'project',
      policy: 'separate',
      source: 'arXiv',
      reference: 'https://arxiv.org/abs/2401.12345v2'
    },
    {
      destination: 'collection',
      policy: 'fill-missing',
      source: 'DOI',
      reference: 'https://doi.org/10.1234/linked-paper'
    }
  ])(
    'reviews a linked reference before saving ($source, $destination, $policy)',
    async ({ destination, policy, source, reference }) => {
      if (destination === 'collection') {
        search.mockImplementation((request: { scope: string }) =>
          Promise.resolve(
            request.scope === 'collections'
              ? {
                  entries: [
                    {
                      id: 'collection-1',
                      revision: 1,
                      name: 'Link review',
                      description: '',
                      itemCount: 0,
                      createdAt: 1,
                      updatedAt: 1
                    }
                  ]
                }
              : request.scope === 'inbox'
                ? inboxPage
                : { entries: [] }
          )
        )
        useNavigationStore.setState({ pendingLiteratureCollectionId: 'collection-1' })
      }
      render(<LiteratureLibraryPage />)
      if (destination === 'collection') {
        await screen.findByRole('heading', { name: 'Link review' })
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        await screen.findByRole('heading', { name: 'All references' })
      }
      if (destination === 'project') {
        fireEvent.click(screen.getByRole('button', { name: /Retrieval research/ }))
        await screen.findByRole('heading', { name: 'Retrieval research' })
      }
      await openMenu(screen.getByRole('button', { name: 'Add' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add from identifiers or links' }))
      fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
        target: { value: reference }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
      await waitFor(() =>
        expect(window.api.literature.lookupMetadata).toHaveBeenCalledWith(
          source === 'DOI' ? '10.1234/linked-paper' : 'arxiv:2401.12345'
        )
      )
      expect(transact).not.toHaveBeenCalled()
      const dialog = await screen.findByRole('dialog', { name: 'Review reference details' })
      expect(within(dialog).getByText(`Retrieved via ${source}.`)).not.toBeNull()
      expect(within(dialog).queryByLabelText('Title')).toBeNull()
      expect(within(dialog).getByRole('heading', { name: libraryItem.item.title })).not.toBeNull()
      expect(
        within(dialog).getByText(
          'Keep existing metadata and add the reference to this destination.'
        )
      ).not.toBeNull()
      if (policy !== 'reuse') {
        await openMenu(within(dialog).getByRole('combobox', { name: 'When identifiers match' }))
        fireEvent.click(
          screen.getByRole('option', {
            name: policy === 'separate' ? 'Keep as separate reference' : 'Fill empty fields'
          })
        )
        expect(
          within(dialog).getByText(
            policy === 'separate'
              ? 'Create independent references. Review them later in Duplicates.'
              : 'Fill empty fields only. Existing values and conflicting fields are kept.'
          )
        ).not.toBeNull()
      }
      fireEvent.click(within(dialog).getByRole('button', { name: 'Edit details' }))
      expect(screen.getByRole('dialog', { name: 'Edit reference details' })).toBe(dialog)
      expect((within(dialog).getByLabelText('Title') as HTMLTextAreaElement).value).toBe(
        libraryItem.item.title
      )
      fireEvent.change(within(dialog).getByLabelText('Title'), {
        target: { value: 'Reviewed linked reference' }
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Back to review' }))
      expect(screen.getByRole('dialog', { name: 'Review reference details' })).toBe(dialog)
      expect(transact).not.toHaveBeenCalled()
      expect(
        within(dialog).getByRole('heading', { name: 'Reviewed linked reference' })
      ).not.toBeNull()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transact).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'create-item',
            ...(policy === 'reuse' ? {} : { duplicatePolicy: policy }),
            item: expect.objectContaining({
              title: 'Reviewed linked reference',
              identifiers: libraryItem.item.identifiers
            })
          })
        )
      )
      if (destination === 'project') {
        await waitFor(() =>
          expect(transact).toHaveBeenCalledWith(
            expect.objectContaining({
              kind: 'set-project-item',
              projectId: 'project-1',
              itemId: 'item-1',
              included: true
            })
          )
        )
      }
      if (destination === 'collection') {
        await waitFor(() =>
          expect(transact).toHaveBeenCalledWith(
            expect.objectContaining({
              kind: 'set-collection-item',
              collectionId: 'collection-1',
              itemId: 'item-1',
              included: true
            })
          )
        )
      }
      expect(importPdf).not.toHaveBeenCalled()
    }
  )

  it('preserves linked review edits across modes and confirms dismissal before starting a fresh lookup', async () => {
    const item = {
      ...libraryItem.item,
      title: 'A complete title with a long subtitle for metadata review',
      containerTitle: 'Journal of reproducible science',
      typeFields: { volume: '42', issue: '3', pages: '101–120' },
      creators: [
        ...libraryItem.item.creators,
        {
          nameMode: 'organization' as const,
          literalName: 'Research Council',
          creatorType: 'author'
        }
      ],
      identifiers: [
        ...libraryItem.item.identifiers,
        { scheme: 'arxiv' as const, value: '2401.12345', isPrimary: true }
      ]
    }
    vi.mocked(window.api.literature.lookupMetadata).mockImplementation(async () => ({ ...item }))
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    const lookup = async (): Promise<HTMLElement> => {
      await openMenu(screen.getByRole('button', { name: 'Add' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add from identifiers or links' }))
      fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
        target: { value: '10.1234/linked-paper' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
      return screen.findByRole('dialog', { name: 'Review reference details' })
    }
    const review = await lookup()
    expect(within(review).getByRole('heading', { name: item.title })).not.toBeNull()
    expect(within(review).getByText('Shi-Qi Yan, Research Council')).not.toBeNull()
    expect(within(review).getByText('2024')).not.toBeNull()
    expect(within(review).getByText(item.containerTitle)).not.toBeNull()
    for (const identifier of item.identifiers)
      expect(within(review).getByText(identifier.value)).not.toBeNull()
    expect(
      within(review).getAllByText(
        'Keep existing metadata and add the reference to this destination.'
      )
    ).toHaveLength(1)
    expect(within(review).queryByRole('button', { name: 'Advanced settings' })).toBeNull()

    fireEvent.click(within(review).getByRole('button', { name: 'Edit details' }))
    expect(screen.getByRole('dialog', { name: 'Edit reference details' })).toBe(review)
    fireEvent.change(within(review).getByLabelText('Title'), {
      target: { value: 'Kept review draft' }
    })
    fireEvent.click(within(review).getByRole('button', { name: 'Cancel' }))
    const editingConfirmation = await screen.findByRole('alertdialog')
    fireEvent.click(within(editingConfirmation).getByRole('button', { name: 'Keep editing' }))
    expect((within(review).getByLabelText('Title') as HTMLTextAreaElement).value).toBe(
      'Kept review draft'
    )
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: 'Back to review' }))
    expect(screen.getByRole('dialog', { name: 'Review reference details' })).toBe(review)
    expect(within(review).getByRole('heading', { name: 'Kept review draft' })).not.toBeNull()
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: 'Cancel' }))
    const confirm = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep editing' }))
    fireEvent.click(within(review).getByRole('button', { name: 'Edit details' }))
    expect(screen.getByRole('dialog', { name: 'Edit reference details' })).toBe(review)
    expect((within(review).getByLabelText('Title') as HTMLTextAreaElement).value).toBe(
      'Kept review draft'
    )
    expect((within(review).getByLabelText('Volume') as HTMLInputElement).value).toBe('42')
    expect((within(review).getByLabelText('ARXIV') as HTMLInputElement).value).toBe('2401.12345')
    fireEvent.click(within(review).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /^(Review|Edit) reference details$/ })).toBeNull()
    )
    const freshReview = await lookup()
    expect(within(freshReview).getByRole('heading', { name: item.title })).not.toBeNull()
    expect(within(freshReview).queryByLabelText('Title')).toBeNull()
    fireEvent.click(within(freshReview).getByRole('button', { name: 'Edit details' }))
    expect(screen.getByRole('dialog', { name: 'Edit reference details' })).toBe(freshReview)
    fireEvent.keyDown(freshReview, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /^(Review|Edit) reference details$/ })).toBeNull()
    )
    expect(screen.queryByRole('alertdialog')).toBeNull()
    const reopenedReview = await lookup()
    expect(within(reopenedReview).queryByLabelText('Title')).toBeNull()
    expect(within(reopenedReview).getByRole('heading', { name: item.title })).not.toBeNull()
    expect(transact).not.toHaveBeenCalled()
  })

  it('retries only readback for an acknowledged linked reference and keeps its metadata locked', async () => {
    get
      .mockRejectedValueOnce(new Error('Read unavailable'))
      .mockRejectedValueOnce(new Error('Still unavailable'))
      .mockResolvedValue(libraryItem)
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add from identifiers or links' }))
    fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
      target: { value: '10.1234/linked-paper' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
    const review = await screen.findByRole('dialog', { name: 'Review reference details' })
    fireEvent.click(within(review).getByRole('button', { name: 'Save' }))
    expect((await within(review).findByRole('alert')).textContent).toMatch(/created.*retry/i)
    expect(within(review).getByRole('button', { name: 'Edit details' }).matches(':disabled')).toBe(
      true
    )
    expect(
      within(review).getByRole('combobox', { name: 'When identifiers match' }).matches(':disabled')
    ).toBe(true)
    fireEvent.click(within(review).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(within(review).getByRole('button', { name: 'Retry' }).matches(':disabled')).toBe(false)
    )
    fireEvent.click(within(review).getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Review reference details' })).toBeNull()
    )
    expect(transact.mock.calls.map(([command]) => command.kind)).toEqual(['create-item'])
    expect(get).toHaveBeenCalledTimes(3)
  })

  it('recovers a linked reference through delayed creation and destination failures without creating it twice', async () => {
    let failCreate!: (error: Error) => void
    let failDestination!: (error: Error) => void
    let finishDestination!: (receipt: LiteratureCatalogReceipt) => void
    transact
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failCreate = reject
          })
      )
      .mockResolvedValueOnce({ kind: 'item', id: libraryItem.id, state: 'present' })
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failDestination = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishDestination = resolve
          })
      )
    const title = 'Reviewed pending link'
    get.mockResolvedValue({ ...libraryItem, item: { ...libraryItem.item, title } })
    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    await screen.findByRole('heading', { name: 'All references' })
    fireEvent.click(screen.getByRole('button', { name: /Retrieval research/ }))
    await screen.findByRole('heading', { name: 'Retrieval research' })
    await openMenu(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add from identifiers or links' }))
    fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
      target: { value: '10.1234/linked-paper' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
    const review = await screen.findByRole('dialog', { name: 'Review reference details' })
    expect(transact).not.toHaveBeenCalled()
    fireEvent.click(within(review).getByRole('button', { name: 'Edit details' }))
    expect(screen.getByRole('dialog', { name: 'Edit reference details' })).toBe(review)
    fireEvent.change(within(review).getByLabelText('Title'), { target: { value: title } })
    fireEvent.click(within(review).getByRole('button', { name: 'Back to review' }))
    expect(screen.getByRole('dialog', { name: 'Review reference details' })).toBe(review)
    fireEvent.click(within(review).getByRole('button', { name: 'Save' }))
    const saving = within(review).getByRole('button', { name: 'Saving…' })
    expect(saving.getAttribute('aria-busy')).toBe('true')
    expect(saving.matches(':disabled')).toBe(true)
    expect(within(review).getByRole('button', { name: 'Edit details' }).matches(':disabled')).toBe(
      true
    )
    expect(within(review).getByRole('button', { name: 'Close' }).matches(':disabled')).toBe(true)
    expect(
      within(review).getByRole('combobox', { name: 'When identifiers match' }).matches(':disabled')
    ).toBe(true)
    fireEvent.click(saving)
    expect(transact).toHaveBeenCalledTimes(1)
    await act(async () => failCreate(new Error('Create unavailable')))
    expect(await within(review).findByRole('alert')).not.toBeNull()
    expect(within(review).getByRole('heading', { name: title })).not.toBeNull()
    expect(within(review).getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(false)
    fireEvent.click(within(review).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(transact).toHaveBeenCalledTimes(3))
    await act(async () => failDestination(new Error('Destination unavailable')))
    expect((await within(review).findByRole('alert')).textContent).toContain(
      'linking it to the destination failed'
    )
    expect(within(review).getByRole('button', { name: 'Edit details' }).matches(':disabled')).toBe(
      true
    )
    expect(
      within(review).getByRole('combobox', { name: 'When identifiers match' }).matches(':disabled')
    ).toBe(true)
    fireEvent.click(within(review).getByRole('button', { name: 'Retry' }))
    const retrying = within(review).getByRole('button', { name: 'Retrying…' })
    expect(retrying.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(retrying)
    expect(transact).toHaveBeenCalledTimes(4)
    await act(async () => finishDestination({ kind: 'item', id: libraryItem.id, state: 'present' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Review reference details' })).toBeNull()
    )
    await screen.findByRole('heading', { name: title })
    const creates = transact.mock.calls
      .map(([command]) => command)
      .filter(({ kind }) => kind === 'create-item')
    expect(creates).toHaveLength(2) // One failed attempt, followed by exactly one acknowledged creation.
    expect(creates.every((command) => command.item.title === title)).toBe(true)
    expect(
      transact.mock.calls
        .map(([command]) => command)
        .filter(({ kind }) => kind === 'set-project-item')
    ).toEqual([
      expect.objectContaining({ projectId: 'project-1', itemId: libraryItem.id, included: true }),
      expect.objectContaining({ projectId: 'project-1', itemId: libraryItem.id, included: true })
    ])
  })

  it('keeps the created reference available when its PDF import fails', async () => {
    const staged = {
      id: 'upload-3',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/managed/failing.pdf',
      mimeType: 'application/pdf',
      size: 8
    }
    stageLocalFile.mockResolvedValue(staged)
    importPdf.mockRejectedValue(new Error('Invalid PDF'))
    get.mockResolvedValue({ ...libraryItem, item: { ...libraryItem.item, title: 'Paper' } })

    render(<LiteratureLibraryPage />)
    fireEvent.click(screen.getByRole('button', { name: 'All references' }))
    fireEvent.change(screen.getByLabelText('Import PDFs'), {
      target: { files: [new File(['broken'], staged.name, { type: 'application/pdf' })] }
    })
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Paper' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('heading', { name: 'Paper' })).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Add reference' })).toBeNull()
    expect((await screen.findByRole('alert')).textContent).toBe('PDF could not be added.')
    expect(transact).toHaveBeenCalledTimes(1)
  })
  it('reports a failed membership read without saving an incomplete project export', async () => {
    search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
      if (request.allItemIds) throw new Error('Membership read failed')
      return { entries: request.scope === 'library' ? [libraryItem] : [] }
    })
    useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
    render(<LiteratureLibraryPage />)
    await screen.findByRole('heading', { name: 'Retrieval research' })
    await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
    fireEvent.click(await exportMenuItem('RIS'))
    await screen.findAllByText('References could not be exported.')
    expect(formatReferences).not.toHaveBeenCalled()
    expect(saveBlobFile).not.toHaveBeenCalled()
  })

  it('exports every project member when a title moves during pagination', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { createProjectDbClient } = await import('../../../../main/projects/prisma-client')
    const { migrateApplicationDatabase } =
      await import('../../../../main/database/migration-service')
    const { LiteratureCatalog } = await import('../../../../main/literature/catalog')
    const { LiteratureCitationFormatter } = await import('@aipoch/literature-citations')
    const root = await mkdtemp(join(tmpdir(), 'literature-export-pagination-'))
    const client = createProjectDbClient(root)
    try {
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Retrieval research' } })
      const catalog = new LiteratureCatalog(async () => client)
      const formatter = new LiteratureCitationFormatter()
      const { itemIds: ids } = await catalog.importItems(
        Array.from({ length: 101 }, (_, index) => ({
          ...libraryItem.item,
          title: `Paper ${String(index + 1).padStart(3, '0')}`,
          identifiers: []
        }))
      )
      await catalog.transact({
        kind: 'set-project-items',
        projectId: 'project-1',
        itemIds: ids,
        included: true,
        source: 'library'
      })
      let moveOnSecondPage = true
      const seenPages: { offset?: number; ids: string[]; totalCount?: number }[] = []
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope !== 'library' || request.projectId !== 'project-1') return { entries: [] }
        if (request.sortBy === 'title' && request.offset === 100 && moveOnSecondPage) {
          moveOnSecondPage = false
          const view = (await catalog.get(ids[100]!))!
          await catalog.transact({
            kind: 'update-item',
            itemId: view.id,
            expectedMetadataRevision: view.metadataRevision,
            item: { ...view.item, title: 'A moved reference' }
          })
        }
        const page = await catalog.search(request)
        if (request.allItemIds && moveOnSecondPage) {
          moveOnSecondPage = false
          const view = (await catalog.get(ids[100]!))!
          await catalog.transact({
            kind: 'update-item',
            itemId: view.id,
            expectedMetadataRevision: view.metadataRevision,
            item: { ...view.item, title: 'A moved reference' }
          })
        }
        if (request.sortBy === 'title')
          seenPages.push({
            offset: request.offset,
            ids: page.entries.map((e) => ('id' in e ? e.id : '')),
            totalCount: page.totalCount
          })
        return page
      })
      formatReferences.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
        const refs = (await catalog.getMany(itemIds)).map(({ id, item }) => ({ id, item }))
        return {
          references: [],
          exports: {
            bibtex: await formatter.exportReferences(refs, 'bibtex'),
            ris: await formatter.exportReferences(refs, 'ris')
          }
        }
      })
      useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
      renderLibraryWithColumn('year')
      await screen.findByRole('heading', { name: 'Retrieval research' })
      // Menu capabilities are captured when opened; wait for the actual page first.
      await screen.findAllByRole('checkbox', { name: /^Select Paper / })
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      fireEvent.click(await exportMenuItem('RIS'))
      await waitFor(() => expect(saveBlobFile).toHaveBeenCalledTimes(1), { timeout: 15000 })
      const first = new TextDecoder().decode(
        (saveBlobFile.mock.calls[0]![0] as { data: ArrayBuffer }).data
      )
      expect.soft(first.match(/^TY {2}-/gm)).toHaveLength(101)
      expect.soft(first).toContain('A moved reference')
      expect(seenPages.every((p) => p.totalCount === 101)).toBe(true)
      expect.soft(formatReferences.mock.calls[0]![0].itemIds).toContain(ids[100])
      expect(screen.queryAllByText('References could not be exported.')[0] ?? null).toBeNull()
      await waitFor(() =>
        expect(
          screen.getAllByRole('button', { name: 'More actions' })[0].hasAttribute('disabled')
        ).toBe(false)
      )
      await openMenu(screen.getAllByRole('button', { name: 'More actions' })[0])
      fireEvent.click(await exportMenuItem('RIS'))
      await waitFor(() => expect(saveBlobFile).toHaveBeenCalledTimes(2), { timeout: 15000 })
      const control = new TextDecoder().decode(
        (saveBlobFile.mock.calls[1]![0] as { data: ArrayBuffer }).data
      )
      expect(control.match(/^TY {2}-/gm)).toHaveLength(101)
      expect(control).toContain('A moved reference')
    } finally {
      cleanup()
      await client.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  }, 120000)
  describe('detail request and snapshot consistency', () => {
    const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((done) => {
        resolve = done
      })
      return { promise, resolve }
    }
    const version = (revision: number, title: string): LiteratureItemView => ({
      ...libraryItem,
      metadataRevision: revision,
      item: { ...libraryItem.item, title }
    })
    const showLibrary = async (): Promise<void> => {
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
        entries: request.scope === 'library' ? [libraryItem] : []
      }))
      render(<LiteratureLibraryPage />)
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await screen.findByText(libraryItem.item.title)
    }
    const editDetail = async (): Promise<void> => {
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit metadata' }))
    }
    const closeDetail = (): void => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    }

    it.each(
      (['project', 'collection'] as const).flatMap((kind) =>
        (['broadcast first', 'receipt first'] as const).flatMap((order) =>
          [true, false].map((included) => ({ kind, order, included }))
        )
      )
    )(
      'reads authoritative $kind counts after linking=$included with $order',
      async ({ kind, order, included }) => {
        const gate = Promise.withResolvers<LiteratureCatalogReceipt>()
        const targetId = kind === 'project' ? 'project-1' : 'collection-1'
        const targetName = kind === 'project' ? 'Retrieval research' : 'Linked collection'
        const relation = kind === 'project' ? 'projectIds' : 'collectionIds'
        let serverItems: LiteratureItemView[] = [libraryItem, createLibraryItem(2)].map((item) => ({
          ...item,
          [relation]: included ? [] : [targetId]
        }))
        const count = (): number =>
          serverItems.filter((item) => item[relation].includes(targetId)).length
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
          if (request.scope === 'project-counts')
            return {
              entries: [{ projectId: 'project-1', itemCount: kind === 'project' ? count() : 0 }]
            }
          if (request.scope === 'collections')
            return {
              entries: [
                {
                  id: 'collection-1',
                  name: 'Linked collection',
                  description: '',
                  itemCount: kind === 'collection' ? count() : 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          if (request.scope !== 'library') return { entries: [], totalCount: 0 }
          const entries = serverItems.filter(
            (item) =>
              (!request.projectId || item.projectIds.includes(request.projectId)) &&
              (!request.collectionId || item.collectionIds.includes(request.collectionId))
          )
          return { entries: request.countOnly ? [] : entries, totalCount: entries.length }
        })
        get.mockImplementation(async () => serverItems[0])
        const broadcast = (): void => {
          vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
            listener({
              revision: 1,
              itemIds: [libraryItem.id],
              ...(kind === 'collection' ? { collectionIds: [targetId] } : {})
            })
          )
        }
        transact.mockImplementationOnce(() => {
          serverItems = serverItems.map((item) =>
            item.id === libraryItem.id ? { ...item, [relation]: included ? [targetId] : [] } : item
          )
          if (order === 'broadcast first') broadcast()
          return gate.promise
        })
        try {
          render(<LiteratureLibraryPage />)
          fireEvent.click(screen.getByRole('button', { name: 'All references' }))
          const targetButton = await screen.findByRole('button', { name: targetName })
          await within(targetButton).findByText(included ? '0' : '2')
          const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
          fireEvent.click(within(dialog).getByRole('checkbox', { name: targetName }))
          await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
          expect(transact).toHaveBeenCalledWith(
            kind === 'project'
              ? {
                  kind: 'set-project-item',
                  projectId: targetId,
                  itemId: libraryItem.id,
                  included,
                  source: 'library'
                }
              : {
                  kind: 'set-collection-item',
                  collectionId: targetId,
                  itemId: libraryItem.id,
                  included
                }
          )
          if (order === 'broadcast first') await within(targetButton).findByText('1')
          await act(async () =>
            gate.resolve({
              kind: 'item',
              id: libraryItem.id,
              state: included ? 'linked' : 'unlinked'
            })
          )
          await waitFor(() =>
            expect(within(dialog).getByRole('checkbox', { name: targetName })).toHaveProperty(
              'disabled',
              false
            )
          )
          expect(count()).toBe(1)
          expect(within(targetButton).getByText('1')).not.toBeNull()
          if (order === 'receipt first') await act(async () => broadcast())
          await waitFor(() => expect(within(targetButton).getByText('1')).not.toBeNull())
          expect(
            within(dialog).getByRole('checkbox', { name: targetName }).getAttribute('aria-checked')
          ).toBe(String(included))
          expect(transact).toHaveBeenCalledTimes(1)
        } finally {
          await act(async () => gate.resolve({ kind: 'item', id: libraryItem.id }))
        }
      }
    )

    it.each(['project', 'collection'] as const)(
      'keeps a same-scope $kind link failure after changing locale',
      async (kind) => {
        const originalLanguage = i18next.language || 'en'
        const gate = Promise.withResolvers<LiteratureCatalogReceipt>()
        void gate.promise.catch(() => undefined)
        const targetName = kind === 'project' ? 'Retrieval research' : 'Linked collection'
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
          if (request.scope === 'collections')
            return {
              entries: [
                {
                  id: 'collection-1',
                  name: 'Linked collection',
                  description: '',
                  itemCount: 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          return request.scope === 'library'
            ? { entries: [libraryItem], totalCount: 1 }
            : { entries: [], totalCount: 0 }
        })
        get.mockResolvedValue(libraryItem)
        transact.mockImplementationOnce(() => gate.promise)
        try {
          render(<LiteratureLibraryPage />)
          fireEvent.click(screen.getByRole('button', { name: 'All references' }))
          await screen.findByRole('button', { name: targetName })
          const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
          fireEvent.click(within(dialog).getByRole('checkbox', { name: targetName }))
          await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
          await act(async () => {
            await i18next.changeLanguage('zh-Hans')
          })
          await act(async () => gate.reject(new Error('Link unavailable')))
          await waitFor(() =>
            expect(within(dialog).getByRole('checkbox', { name: targetName })).toHaveProperty(
              'disabled',
              false
            )
          )
          expect(
            within(dialog).getByText(
              i18next.t(
                kind === 'project'
                  ? 'Project link could not be updated.'
                  : 'Collection link could not be updated.'
              )
            )
          ).not.toBeNull()
          expect(screen.getByRole('dialog')).toBe(dialog)
        } finally {
          await act(async () => {
            gate.reject(new Error('Test cleanup'))
            await i18next.changeLanguage(originalLanguage)
          })
        }
      }
    )

    it.each(['project', 'collection'] as const)(
      'rejects an older $kind link failure after leaving and returning to the same query',
      async (kind) => {
        const gate = Promise.withResolvers<LiteratureCatalogReceipt>()
        void gate.promise.catch(() => undefined)
        const targetName = kind === 'project' ? 'Retrieval research' : 'Linked collection'
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
          if (request.scope === 'collections')
            return {
              entries: [
                {
                  id: 'collection-1',
                  name: 'Linked collection',
                  description: '',
                  itemCount: 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          return request.scope === 'library'
            ? { entries: [libraryItem], totalCount: 1 }
            : { entries: [], totalCount: 0 }
        })
        transact.mockImplementationOnce(() => gate.promise)
        try {
          render(<LiteratureLibraryPage />)
          fireEvent.click(screen.getByRole('button', { name: 'All references' }))
          await screen.findByRole('button', { name: targetName })
          const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
          fireEvent.click(within(dialog).getByRole('checkbox', { name: targetName }))
          await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
          await act(async () =>
            useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
          )
          await screen.findByText('Retrieval research', { selector: 'h2' })
          await act(async () =>
            useNavigationStore.setState({ pendingLiteratureLibrarySection: 'library' })
          )
          await screen.findByText('All references', { selector: 'h2' })
          await act(async () => gate.reject(new Error('Old visit unavailable')))
          await waitFor(() =>
            expect(within(dialog).getByRole('checkbox', { name: targetName })).toHaveProperty(
              'disabled',
              false
            )
          )
          expect(
            within(dialog).queryByText(
              kind === 'project'
                ? 'Project link could not be updated.'
                : 'Collection link could not be updated.'
            )
          ).toBeNull()
          expect(screen.getByRole('dialog')).toBe(dialog)
        } finally {
          await act(async () => gate.reject(new Error('Test cleanup')))
        }
      }
    )

    it.each(['project', 'collection'] as const)(
      'keeps a committed $kind link when its authoritative count read fails',
      async (kind) => {
        const targetName = kind === 'project' ? 'Retrieval research' : 'Linked collection'
        let committed = false
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
          if (
            committed &&
            request.scope === (kind === 'project' ? 'project-counts' : 'collections')
          )
            throw new Error('Count read unavailable')
          if (request.scope === 'collections')
            return {
              entries: [
                {
                  id: 'collection-1',
                  name: 'Linked collection',
                  description: '',
                  itemCount: 0,
                  createdAt: 1,
                  updatedAt: 1
                }
              ]
            }
          return request.scope === 'library'
            ? { entries: [libraryItem], totalCount: 1 }
            : { entries: [], totalCount: 0 }
        })
        transact.mockImplementationOnce(async () => {
          committed = true
          return { kind: 'item', id: libraryItem.id, state: 'linked' }
        })
        render(<LiteratureLibraryPage />)
        fireEvent.click(screen.getByRole('button', { name: 'All references' }))
        await screen.findByRole('button', { name: targetName })
        const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        fireEvent.click(within(dialog).getByRole('checkbox', { name: targetName }))
        await waitFor(() =>
          expect(within(dialog).getByRole('checkbox', { name: targetName })).toHaveProperty(
            'disabled',
            false
          )
        )
        expect(committed).toBe(true)
        expect(
          within(dialog).getByRole('checkbox', { name: targetName }).getAttribute('aria-checked')
        ).toBe('true')
        expect(
          within(dialog).queryByText(
            kind === 'project'
              ? 'Project link could not be updated.'
              : 'Collection link could not be updated.'
          )
        ).toBeNull()
        expect(screen.getByText('Literature could not be loaded.')).not.toBeNull()
        expect(transact).toHaveBeenCalledTimes(1)
      }
    )

    it('refreshes the same project after a no-op filter reset changes reload callbacks', async () => {
      const gate = Promise.withResolvers<LiteratureCatalogReceipt>()
      let linked = true
      const other = { ...createLibraryItem(2), projectIds: ['project-1'] }
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'project-counts')
          return { entries: [{ projectId: 'project-1', itemCount: linked ? 2 : 1 }] }
        if (request.scope !== 'library') return { entries: [], totalCount: 0 }
        const entries = [...(linked ? [{ ...libraryItem, projectIds: ['project-1'] }] : []), other]
        return { entries: request.countOnly ? [] : entries, totalCount: entries.length }
      })
      transact.mockImplementationOnce(() => gate.promise)
      useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
      try {
        render(<LiteratureLibraryPage />)
        const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Retrieval research' }))
        await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
        closeDetail()
        fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
        fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
        await act(async () => {})
        linked = false
        await act(async () => gate.resolve({ kind: 'item', id: libraryItem.id, state: 'unlinked' }))
        // The receipt's own read must succeed before its delayed transport notification arrives.
        await waitFor(() =>
          expect(
            screen.queryByRole('checkbox', { name: `Select ${libraryItem.item.title}` })
          ).toBeNull()
        )
        expect(screen.getByRole('checkbox', { name: `Select ${other.item.title}` })).not.toBeNull()
        expect(
          within(screen.getByRole('button', { name: 'Retrieval research' })).getByText('1')
        ).not.toBeNull()
        await act(async () => {
          vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
            listener({ revision: 1, itemIds: [libraryItem.id] })
          )
        })
      } finally {
        await act(async () => gate.resolve({ kind: 'item', id: libraryItem.id }))
      }
    })

    it('keeps active collection rows and totals consistent when its unlink broadcast precedes the receipt', async () => {
      const receipt = Promise.withResolvers<LiteratureCatalogReceipt>()
      let linked = true
      const other = { ...createLibraryItem(2), collectionIds: ['source'] }
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'collections')
          return {
            entries: [
              {
                id: 'source',
                name: 'Source',
                description: '',
                itemCount: linked ? 2 : 1,
                createdAt: 1,
                updatedAt: 1
              }
            ]
          }
        if (request.scope !== 'library') return { entries: [], totalCount: 0 }
        const entries =
          request.collectionId === 'source'
            ? [...(linked ? [{ ...libraryItem, collectionIds: ['source'] }] : []), other]
            : [{ ...libraryItem, collectionIds: linked ? ['source'] : [] }, other]
        return { entries: request.countOnly ? [] : entries, totalCount: entries.length }
      })
      get.mockImplementation(async () => ({
        ...libraryItem,
        collectionIds: linked ? ['source'] : []
      }))
      transact.mockImplementationOnce(() => receipt.promise)
      useNavigationStore.setState({ pendingLiteratureCollectionId: 'source' })
      try {
        render(<LiteratureLibraryPage />)
        const sourceButton = await screen.findByRole('button', { name: 'Source' })
        const dialog = await openReferenceDetail(await screen.findByText(libraryItem.item.title))
        fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Source' }))
        await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
        linked = false
        await act(async () => {
          vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
            listener({ revision: 1, itemIds: [libraryItem.id], collectionIds: ['source'] })
          )
        })
        await within(sourceButton).findByText('1')
        await waitFor(() => expect(screen.getByText(/1 reference$/)).not.toBeNull())
        await act(async () =>
          receipt.resolve({ kind: 'item', id: libraryItem.id, state: 'unlinked' })
        )
        await waitFor(() =>
          expect(within(dialog).getByRole('checkbox', { name: 'Source' })).toHaveProperty(
            'disabled',
            false
          )
        )
        closeDetail()
        expect(screen.getByText(/1 reference$/)).not.toBeNull()
        expect(within(sourceButton).getByText('1')).not.toBeNull()
        expect(screen.getByRole('checkbox', { name: `Select ${other.item.title}` })).not.toBeNull()
        expect(
          screen.queryByRole('checkbox', { name: `Select ${libraryItem.item.title}` })
        ).toBeNull()
      } finally {
        await act(async () => {
          receipt.resolve({ kind: 'item', id: libraryItem.id })
        })
      }
    })

    it('keeps the refreshed collection and selection when an older unlink receipt arrives', async () => {
      const collections = ['Alpha', 'Beta'].map((name) => ({
        id: name,
        revision: 1,
        name,
        description: '',
        itemCount: name === 'Alpha' ? 1 : 2,
        createdAt: 1,
        updatedAt: 1
      }))
      const shared = { ...libraryItem, collectionIds: ['Alpha', 'Beta'] }
      const other = { ...createLibraryItem(2), collectionIds: ['Beta'] }
      let committed = false
      const pending = deferred<LiteratureCatalogReceipt>()
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'collections') return { entries: collections, totalCount: 2 }
        if (request.scope !== 'library') return { entries: [] }
        const entries =
          request.collectionId === 'Alpha'
            ? committed
              ? []
              : [shared]
            : [{ ...shared, collectionIds: committed ? ['Beta'] : shared.collectionIds }, other]
        return { entries, totalCount: entries.length }
      })
      transact.mockImplementationOnce(() => pending.promise)
      useNavigationStore.setState({ pendingLiteratureCollectionId: 'Alpha' })
      render(<LiteratureLibraryPage />)
      await openReferenceDetail(await screen.findByText(shared.item.title))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Alpha' }))
      await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
      closeDetail()
      fireEvent.click(screen.getByRole('button', { name: 'Beta' }))
      await screen.findByRole('heading', { name: 'Beta' })
      await screen.findByText(other.item.title)
      fireEvent.click(screen.getByRole('checkbox', { name: `Select ${shared.item.title}` }))
      committed = true
      get.mockResolvedValue({ ...shared, collectionIds: ['Beta'] })
      await act(async () => {
        vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
          listener({ revision: 1, itemIds: [shared.id], collectionIds: ['Alpha'] })
        )
      })
      await waitFor(() => expect(screen.getByText('1 selected')).not.toBeNull())
      const reads = search.mock.calls.filter(
        ([request]) => request.scope === 'library' && !request.countOnly
      ).length
      await act(async () => pending.resolve({ kind: 'item', id: shared.id, state: 'unlinked' }))
      expect(screen.getByRole('heading', { name: 'Beta' })).not.toBeNull()
      expect(screen.getByRole('checkbox', { name: `Select ${shared.item.title}` })).toHaveProperty(
        'checked',
        true
      )
      expect(screen.getByRole('checkbox', { name: `Select ${other.item.title}` })).not.toBeNull()
      expect(screen.getByText(/2 references/)).not.toBeNull()
      expect(screen.getByText('1 selected')).not.toBeNull()
      expect(
        search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
      ).toHaveLength(reads)
    })

    it.each(['different item', 'same item reopened'] as const)(
      'keeps the current detail after an older project unlink receipt: %s',
      async (nextDetail) => {
        const first = { ...libraryItem, projectIds: ['project-1'] }
        const second = { ...createLibraryItem(2), projectIds: ['project-1'] }
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
          entries: request.scope === 'library' ? [first, second] : [],
          totalCount: request.scope === 'library' ? 2 : 0
        }))
        const pending = deferred<LiteratureCatalogReceipt>()
        transact.mockImplementationOnce(() => pending.promise)
        useNavigationStore.setState({ pendingLiteratureProjectId: 'project-1' })
        render(<LiteratureLibraryPage />)
        await openReferenceDetail(await screen.findByText(first.item.title))
        fireEvent.click(screen.getByRole('checkbox', { name: 'Retrieval research' }))
        await waitFor(() => expect(transact).toHaveBeenCalledTimes(1))
        closeDetail()
        const current = nextDetail === 'different item' ? second : first
        await openReferenceDetail(screen.getByText(current.item.title))
        const dialog = screen.getByRole('dialog')
        await act(async () => pending.resolve({ kind: 'item', id: first.id, state: 'unlinked' }))
        expect(screen.getByRole('dialog')).toBe(dialog)
        expect(within(dialog).getByRole('heading', { name: current.item.title })).not.toBeNull()
      }
    )

    it('returns to all references after the active collection is deleted externally', async () => {
      let removed = false
      const collection = {
        id: 'collection-1',
        revision: 1,
        name: 'Remote collection',
        description: '',
        itemCount: 1,
        createdAt: 1,
        updatedAt: 1
      }
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
        entries:
          request.scope === 'collections'
            ? removed
              ? []
              : [collection]
            : request.scope === 'library' && (!removed || !request.collectionId)
              ? [libraryItem]
              : [],
        totalCount: request.scope === 'library' && (!removed || !request.collectionId) ? 1 : 0
      }))
      useNavigationStore.setState({ pendingLiteratureCollectionId: collection.id })
      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', { name: collection.name })
      await screen.findByText(libraryItem.item.title)
      fireEvent.click(screen.getByRole('checkbox', { name: `Select ${libraryItem.item.title}` }))
      removed = true
      search.mockClear()
      await act(async () => {
        vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
          listener({ revision: 1, collectionIds: [collection.id] })
        )
      })
      await screen.findByRole('heading', { name: 'All references' })
      await waitFor(() =>
        expect(
          search.mock.calls.some(
            ([request]) =>
              request.scope === 'library' &&
              !request.countOnly &&
              request.collectionId === undefined
          )
        ).toBe(true)
      )
      expect(await screen.findByText(libraryItem.item.title)).not.toBeNull()
      expect(
        screen.getByRole('checkbox', { name: `Select ${libraryItem.item.title}` })
      ).toHaveProperty('checked', false)
    })

    it('keeps a newly selected collection when an older navigation refresh completes', async () => {
      const first = {
        id: 'first',
        revision: 1,
        name: 'First collection',
        description: '',
        itemCount: 1,
        createdAt: 1,
        updatedAt: 1
      }
      const second = { ...first, id: 'second', name: 'Second collection' }
      const delayed = Promise.withResolvers<{ entries: (typeof first)[] }>()
      let refreshing = false
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => {
        if (request.scope === 'collections')
          return refreshing ? delayed.promise : { entries: [first, second] }
        return { entries: request.scope === 'library' ? [libraryItem] : [], totalCount: 1 }
      })
      useNavigationStore.setState({ pendingLiteratureCollectionId: first.id })
      render(<LiteratureLibraryPage />)
      await screen.findByRole('heading', { name: first.name })
      refreshing = true
      await act(async () => {
        vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
          listener({ revision: 1, collectionIds: [first.id] })
        )
      })
      await act(async () => {
        useNavigationStore.setState({ pendingLiteratureCollectionId: second.id })
      })
      await screen.findByRole('heading', { name: second.name })
      await act(async () => {
        delayed.resolve({ entries: [second] })
      })
      expect(screen.getByRole('heading', { name: second.name })).not.toBeNull()
      expect(screen.queryByRole('heading', { name: 'All references' })).toBeNull()
    })

    it.each(['notification', 'reconnect'] as const)(
      'refreshes external metadata after %s while retaining an open draft',
      async (trigger) => {
        await showLibrary()
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        await editDetail()
        fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'My unsaved title' } })
        const latest = version(2, 'Externally saved title')
        get.mockResolvedValue(latest)
        search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
          entries: request.scope === 'library' ? [latest] : [],
          totalCount: request.scope === 'library' ? 1 : 0
        }))
        await act(async () => {
          if (trigger === 'reconnect')
            window.dispatchEvent(new Event('open-science:web-events-open'))
          else
            vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
              listener({ revision: 1, itemIds: [latest.id] })
            )
        })
        await waitFor(() =>
          expect(
            document.querySelector('[data-slot="literature-table-scroll"]')!.textContent
          ).toContain(latest.item.title)
        )
        expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('My unsaved title')
        expect(transact).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: 'Load latest version' })).not.toBeNull()
      }
    )

    it.each(
      ['notification', 'focus', 'reconnect'].flatMap((trigger) =>
        [false, true].map((editing) => ({ trigger, editing }))
      )
    )(
      'handles an externally removed reference after $trigger without discarding a draft (editing: $editing)',
      async ({ trigger, editing }) => {
        await showLibrary()
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        if (editing) {
          await editDetail()
          fireEvent.change(screen.getByLabelText('Title'), {
            target: { value: 'Keep this unsaved title' }
          })
        }
        get.mockResolvedValue(undefined)
        search.mockResolvedValue({ entries: [], totalCount: 0 })
        await act(async () => {
          if (trigger === 'notification')
            vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
              listener({ revision: 1, itemIds: [libraryItem.id] })
            )
          else
            window.dispatchEvent(
              new Event(trigger === 'focus' ? 'focus' : 'open-science:web-events-open')
            )
        })
        await (editing ? within(screen.getByRole('dialog')) : screen).findByText(
          'This reference is no longer in your Library.'
        )
        if (editing) {
          expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
            true
          )
          expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
            'Keep this unsaved title'
          )
        } else {
          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        }
        expect(transact).not.toHaveBeenCalled()
      }
    )

    it('keeps a removed reference unsaveable after switching locale without losing its draft', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      fireEvent.change(screen.getByLabelText('Title'), {
        target: { value: 'Keep this unsaved title' }
      })
      get.mockResolvedValue(undefined)
      search.mockResolvedValue({ entries: [], totalCount: 0 })
      await act(async () => {
        vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
          listener({ revision: 1, itemIds: [libraryItem.id] })
        )
      })
      await within(screen.getByRole('dialog')).findByText(
        'This reference is no longer in your Library.'
      )
      try {
        await act(async () => {
          await i18next.changeLanguage('zh-Hans')
        })
        const save = screen.getByRole('button', { name: i18next.t('Save') }) as HTMLButtonElement
        expect.soft(save.disabled).toBe(true)
        expect
          .soft(
            within(screen.getByRole('dialog')).queryByText(
              i18next.t('This reference is no longer in your Library.')
            )
          )
          .not.toBeNull()
        expect((screen.getByLabelText(i18next.t('Title')) as HTMLInputElement).value).toBe(
          'Keep this unsaved title'
        )
        fireEvent.click(save)
        expect(transact).not.toHaveBeenCalled()
      } finally {
        await act(async () => {
          await i18next.changeLanguage('en')
        })
      }
    })

    it.each(['edit', 'reopen'] as const)(
      'does not let a pending removal read discard a later %s',
      async (interaction) => {
        await showLibrary()
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        const removal = deferred<LiteratureItemView | undefined>()
        get.mockReturnValueOnce(removal.promise)
        await act(async () => {
          vi.mocked(window.api.literature.onChanged).mock.calls.forEach(([listener]) =>
            listener({ revision: 1, itemIds: [libraryItem.id] })
          )
        })
        if (interaction === 'edit') {
          await editDetail()
          fireEvent.change(screen.getByLabelText('Title'), {
            target: { value: 'Started editing during refresh' }
          })
        } else {
          closeDetail()
          get.mockResolvedValue({
            ...version(1, 'Different reference'),
            id: 'different-reference'
          })
          act(() => useNavigationStore.getState().openLiteratureItem('different-reference', 'user'))
          await screen.findByRole('heading', { name: 'Different reference' })
        }
        await act(async () => removal.resolve(undefined))
        if (interaction === 'edit') {
          expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
            'Started editing during refresh'
          )
        } else {
          expect(screen.getByRole('heading', { name: 'Different reference' })).not.toBeNull()
          expect(screen.queryByText('This reference is no longer in your Library.')).toBeNull()
        }
      }
    )

    it('keeps a reopened reference newer than an earlier save readback', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      const oldRead = deferred<LiteratureItemView>()
      get.mockReturnValueOnce(oldRead.promise)
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saved version two' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
      closeDetail()
      get.mockResolvedValueOnce(version(3, 'Latest version three'))
      act(() => useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user'))
      await screen.findByRole('heading', { name: 'Latest version three' })
      await act(async () => oldRead.resolve(version(2, 'Saved version two')))
      expect(
        within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
      ).toBe('Latest version three')
      await editDetail()
      get.mockResolvedValue(version(4, 'Latest version three'))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transact).toHaveBeenLastCalledWith(
          expect.objectContaining({
            expectedMetadataRevision: 3
          })
        )
      )
    })

    it('does not restore an old preview after reopening metadata lookup', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      const reply = await completeMetadata.getMockImplementation()!({ mode: 'preview' })
      const pending = deferred<typeof reply>()
      completeMetadata.mockReturnValueOnce(pending.promise)
      const callsBefore = completeMetadata.mock.calls.length
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Search' }))
      await waitFor(() => expect(completeMetadata).toHaveBeenCalledTimes(callsBefore + 1))
      closeDetail()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
      await act(async () => pending.resolve(reply))
      const staleApply = screen.queryByRole('button', { name: 'Apply metadata' })
      if (staleApply) {
        fireEvent.click(staleApply)
        await act(async () => {})
      }
      expect(completeMetadata).toHaveBeenCalledTimes(callsBefore + 1)
      expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
    })

    it('hides a completed preview when its identifier is edited', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Search' }))
      await screen.findByRole('button', { name: 'Apply metadata' })
      fireEvent.change(screen.getByRole('textbox', { name: 'DOI' }), {
        target: { value: '10.1234/new-identifier' }
      })
      expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
    })

    it('recovers a committed detail save by reading without a second transaction', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      let actualRevision = 1
      transact.mockImplementation(async (command) => {
        if (command.expectedMetadataRevision !== actualRevision) throw new Error('Metadata changed')
        actualRevision += 1
        return { kind: 'item', id: libraryItem.id, state: 'present' }
      })
      get.mockRejectedValueOnce(new Error('Read temporarily unavailable'))
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Committed draft' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => {
        expect(actualRevision).toBe(2)
        expect(get).toHaveBeenCalledTimes(1)
        expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Committed draft')
        expect(screen.getByRole('alert')).not.toBeNull()
      })
      get.mockResolvedValue(version(2, 'Committed draft'))
      // Prefer the dedicated recovery action when present; the existing UI offers only Save.
      fireEvent.click(
        screen.queryByRole('button', { name: /retry|reload/i }) ??
          screen.getByRole('button', { name: 'Save' })
      )
      await act(async () => {})
      expect(transact).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      expect(await screen.findByRole('heading', { name: 'Committed draft' })).not.toBeNull()
    })

    it('publishes background metadata completion to the open detail', async () => {
      const summary = {
        id: 'detail-background-job',
        mode: 'metadata' as const,
        phase: 'apply' as const,
        state: 'running' as const,
        total: 1,
        checked: 1,
        ready: 0,
        done: 0,
        failed: 0,
        createdAt: 1,
        updatedAt: 1,
        completedItemIds: [] as string[]
      }
      vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
      await showLibrary()
      await screen.findByRole('button', { name: 'Background tasks' })
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      get.mockResolvedValue(version(2, 'Background updated title'))
      vi.mocked(window.api.literature.jobs).mockResolvedValue({
        jobs: [],
        summaries: [{ ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }]
      })
      await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
      await waitFor(() =>
        expect(
          document.querySelector('[data-slot="literature-table-scroll"]')!.textContent
        ).toContain('Background updated title')
      )
      expect(
        within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
      ).toBe('Background updated title')
      await editDetail()
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transact).toHaveBeenCalledWith(
          expect.objectContaining({
            expectedMetadataRevision: 2
          })
        )
      )
    })

    it('honors a row opened after a pending linked reference request', async () => {
      const second = { ...version(1, 'Manually selected reference'), id: 'item-2' }
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
        entries: request.scope === 'library' ? [libraryItem, second] : []
      }))
      const pending = deferred<LiteratureItemView>()
      get.mockReturnValueOnce(pending.promise)
      useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user')
      render(<LiteratureLibraryPage />)
      await waitFor(() => expect(get).toHaveBeenCalledWith(libraryItem.id))
      await openReferenceDetail(await screen.findByText(second.item.title))
      expect(screen.getByRole('heading', { name: second.item.title })).not.toBeNull()
      await act(async () => pending.resolve(libraryItem))
      expect(
        within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
      ).toBe(second.item.title)
    })

    it('retains a detail save when returning to the cached library page', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      const updated = version(2, 'Saved cache title')
      get.mockResolvedValue(updated)
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: updated.item.title } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByRole('heading', { name: updated.item.title })
      closeDetail()
      expect(screen.getByText(updated.item.title)).not.toBeNull()
      search.mockImplementation(async (request: LiteratureCatalogSearchRequest) => ({
        entries: request.scope === 'library' ? [updated] : []
      }))
      const listReads = (): number =>
        search.mock.calls.filter(([request]) => request.scope === 'library' && !request.countOnly)
          .length
      const before = listReads()
      fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
      await act(async () => {})
      fireEvent.click(screen.getByRole('button', { name: 'All references' }))
      await act(async () => {})
      // The original bug restores a cached old title without an authoritative list read.
      expect(
        document.querySelector('[data-slot="literature-table-scroll"]')!.textContent,
        `Main library requests before/after returning: ${before}/${listReads()}`
      ).toContain(updated.item.title)
    })
    it('keeps a newer editor and its draft when an earlier save finishes', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      const pending = deferred<LiteratureItemView>()
      get.mockReturnValueOnce(pending.promise)
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
      closeDetail()
      get.mockResolvedValueOnce(version(3, 'Newest title'))
      act(() => useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user'))
      await screen.findByRole('heading', { name: 'Newest title' })
      await editDetail()
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'New opening draft' } })
      await act(async () => pending.resolve(version(2, 'Old response')))
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('New opening draft')
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('keeps retrying only the read after an acknowledged save', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      get.mockRejectedValue(new Error('Read unavailable'))
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Acknowledged title' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText('The reference was saved, but could not be reloaded.')
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(
          false
        )
      )
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Acknowledged title')
      expect(transact).toHaveBeenCalledTimes(1)
      get.mockResolvedValue(version(2, 'Acknowledged title'))
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByRole('heading', { name: 'Acknowledged title' })
      expect(transact).toHaveBeenCalledTimes(1)
    })

    it('preserves a conflicting draft until the latest version is explicitly loaded', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      const latest = version(2, 'Other writer title')
      transact.mockRejectedValueOnce(
        new Error('Literature metadata revision conflict: expected 1, actual 2')
      )
      get.mockResolvedValue(latest)
      fireEvent.change(screen.getByLabelText('Title'), {
        target: { value: 'My conflicting draft' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText(
        'This reference changed while you were editing. Your draft has been kept.'
      )
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
        'My conflicting draft'
      )
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      expect(transact).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Load latest version' }))
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(latest.item.title)
      expect(transact).toHaveBeenCalledTimes(1)
      get.mockResolvedValue(version(3, 'Reviewed draft'))
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Reviewed draft' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transact).toHaveBeenLastCalledWith(
          expect.objectContaining({ expectedMetadataRevision: 2 })
        )
      )
    })

    it('keeps an editable draft when a transaction fails without committing', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      transact.mockRejectedValueOnce(new Error('Write unavailable'))
      get.mockResolvedValue(libraryItem)
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Unsaved draft' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText('Literature could not be updated.')
      await waitFor(() =>
        expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
          false
        )
      )
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Unsaved draft')
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it('keeps the draft when background metadata arrives during editing', async () => {
      const summary = {
        id: 'edit-job',
        mode: 'metadata' as const,
        phase: 'apply' as const,
        state: 'running' as const,
        total: 1,
        checked: 1,
        ready: 0,
        done: 0,
        failed: 0,
        createdAt: 1,
        updatedAt: 1,
        completedItemIds: [] as string[]
      }
      vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
      await showLibrary()
      await screen.findByRole('button', { name: 'Background tasks' })
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await editDetail()
      const title = screen.getByLabelText('Title')
      fireEvent.change(title, { target: { value: 'Work in progress' } })
      get.mockResolvedValue(version(2, 'Background result'))
      vi.mocked(window.api.literature.jobs).mockResolvedValue({
        jobs: [],
        summaries: [{ ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }]
      })
      await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
      await screen.findByText(
        'This reference changed while you were editing. Your draft has been kept.'
      )
      expect(screen.getByLabelText('Title')).toBe(title)
      expect((title as HTMLInputElement).value).toBe('Work in progress')
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      expect(transact).not.toHaveBeenCalled()
    })

    it('rejects a preview after leaving and reentering lookup without closing detail', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      const reply = await completeMetadata.getMockImplementation()!({ mode: 'preview' })
      const pending = deferred<typeof reply>()
      completeMetadata.mockReturnValueOnce(pending.promise)
      fireEvent.click(screen.getByRole('button', { name: 'Search' }))
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      await act(async () => pending.resolve(reply))
      expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
    })
    it('publishes an inline save to a detail opened during its readback', async () => {
      await showLibrary()
      const pending = deferred<LiteratureItemView>()
      get.mockReturnValueOnce(pending.promise)
      fireEvent.click(
        screen.getByRole('combobox', { name: `Reference type: ${libraryItem.item.title}` })
      )
      fireEvent.click(screen.getByRole('option', { name: 'Preprint' }))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await act(async () =>
        pending.resolve({
          ...libraryItem,
          metadataRevision: 2,
          item: { ...libraryItem.item, itemType: 'preprint' }
        })
      )
      expect(within(screen.getByRole('dialog')).queryAllByText('Preprint').length).toBeGreaterThan(
        0
      )
      await editDetail()
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(transact).toHaveBeenLastCalledWith(
          expect.objectContaining({ expectedMetadataRevision: 2 })
        )
      )
    })

    it.each(['view', 'edit'] as const)(
      'publishes a pending background read to a subsequently opened %s detail',
      async (mode) => {
        const summary = {
          id: 'opening-job',
          mode: 'metadata' as const,
          phase: 'apply' as const,
          state: 'running' as const,
          total: 1,
          checked: 1,
          ready: 0,
          done: 0,
          failed: 0,
          createdAt: 1,
          updatedAt: 1,
          completedItemIds: [] as string[]
        }
        vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
        await showLibrary()
        await screen.findByRole('button', { name: 'Background tasks' })
        const pending = deferred<LiteratureItemView>()
        get.mockReturnValueOnce(pending.promise)
        vi.mocked(window.api.literature.jobs).mockResolvedValue({
          jobs: [],
          summaries: [
            { ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }
          ]
        })
        await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
        await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        if (mode === 'edit') {
          await editDetail()
          fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Keep my draft' } })
        }
        await act(async () => pending.resolve(version(2, 'Fresh background title')))
        expect(
          document.querySelector('[data-slot="literature-table-scroll"]')!.textContent
        ).toContain('Fresh background title')
        if (mode === 'view') {
          expect(
            within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
          ).toBe('Fresh background title')
        } else {
          expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Keep my draft')
          expect(
            within(screen.getByRole('dialog')).queryByText(
              'This reference changed while you were editing. Your draft has been kept.'
            )
          ).not.toBeNull()
          expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
            true
          )
        }
      }
    )

    it.each(['pending', 'visible'] as const)(
      'invalidates a %s metadata preview when the background publishes a newer revision',
      async (previewState) => {
        const summary = {
          id: 'preview-update-job',
          mode: 'metadata' as const,
          phase: 'apply' as const,
          state: 'running' as const,
          total: 1,
          checked: 1,
          ready: 0,
          done: 0,
          failed: 0,
          createdAt: 1,
          updatedAt: 1,
          completedItemIds: [] as string[]
        }
        vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
        await showLibrary()
        await screen.findByRole('button', { name: 'Background tasks' })
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        await openMenu(screen.getByRole('button', { name: 'More actions' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
        const reply = await completeMetadata.getMockImplementation()!({ mode: 'preview' })
        const pending = deferred<typeof reply>()
        completeMetadata.mockReturnValueOnce(pending.promise)
        fireEvent.click(screen.getByRole('button', { name: 'Search' }))
        await waitFor(() => expect(completeMetadata).toHaveBeenCalledTimes(1))
        if (previewState === 'visible') {
          await act(async () => pending.resolve(reply))
          expect(screen.getByRole('button', { name: 'Apply metadata' })).not.toBeNull()
        }
        get.mockResolvedValue(version(2, 'Background revision two'))
        vi.mocked(window.api.literature.jobs).mockResolvedValue({
          jobs: [],
          summaries: [
            { ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }
          ]
        })
        await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
        await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
        if (previewState === 'pending') await act(async () => pending.resolve(reply))
        expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
        expect(screen.queryByText('Journal of Retrieval')).toBeNull()
        expect(screen.getByRole('button', { name: 'Search' })).toHaveProperty('disabled', false)
        expect(completeMetadata).toHaveBeenCalledTimes(1)
        completeMetadata.mockResolvedValueOnce({
          ...reply,
          item: version(2, 'Background revision two'),
          reviewToken: 'fresh-review'
        })
        fireEvent.click(screen.getByRole('button', { name: 'Search' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Apply metadata' }))
        await waitFor(() =>
          expect(completeMetadata).toHaveBeenLastCalledWith(
            expect.objectContaining({
              mode: 'commit',
              expectedMetadataRevision: 2,
              reviewToken: 'fresh-review'
            })
          )
        )
      }
    )

    it('keeps a metadata preview when background attachments change at the same revision', async () => {
      const summary = {
        id: 'attachment-preview-job',
        mode: 'full-text' as const,
        phase: 'apply' as const,
        state: 'running' as const,
        total: 1,
        checked: 1,
        ready: 0,
        done: 0,
        failed: 0,
        createdAt: 1,
        updatedAt: 1,
        completedItemIds: [] as string[]
      }
      vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
      await showLibrary()
      await screen.findByRole('button', { name: 'Background tasks' })
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      await openMenu(screen.getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
      fireEvent.click(screen.getByRole('button', { name: 'Search' }))
      await screen.findByRole('button', { name: 'Apply metadata' })
      get.mockResolvedValue(createLibraryItemWithPdf())
      vi.mocked(window.api.literature.jobs).mockResolvedValue({
        jobs: [],
        summaries: [{ ...summary, state: 'completed', done: 1, completedItemIds: [libraryItem.id] }]
      })
      await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('button', { name: 'Apply metadata' })).toHaveProperty(
        'disabled',
        false
      )
      expect(screen.getByText('Journal of Retrieval')).not.toBeNull()
    })

    it('publishes successful background reads when another completed item cannot be read', async () => {
      const summary = {
        id: 'partial-read-job',
        mode: 'metadata' as const,
        phase: 'apply' as const,
        state: 'running' as const,
        total: 2,
        checked: 2,
        ready: 0,
        done: 0,
        failed: 0,
        createdAt: 1,
        updatedAt: 1,
        completedItemIds: [] as string[]
      }
      vi.mocked(window.api.literature.jobs).mockResolvedValue({ jobs: [], summaries: [summary] })
      await showLibrary()
      await screen.findByRole('button', { name: 'Background tasks' })
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      get.mockImplementation(async (id: string) => {
        if (id === libraryItem.id) return version(2, 'Successful background update')
        throw new Error('The other reference cannot be read')
      })
      vi.mocked(window.api.literature.jobs).mockResolvedValue({
        jobs: [],
        summaries: [
          {
            ...summary,
            state: 'completed',
            done: 2,
            completedItemIds: [libraryItem.id, 'unavailable-item']
          }
        ]
      })
      await act(async () => window.dispatchEvent(new Event('literature-jobs-changed')))
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      expect(
        within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
      ).toBe('Successful background update')
      expect(
        document.querySelector('[data-slot="literature-table-scroll"]')!.textContent
      ).toContain('Successful background update')
      closeDetail()
      expect(screen.queryByText('Literature could not be loaded.')).not.toBeNull()
    })

    it('reloads a completed PDF import into a reopened newer detail', async () => {
      await showLibrary()
      await openReferenceDetail(screen.getByText(libraryItem.item.title))
      stageLocalFile.mockResolvedValue({
        id: 'upload-1',
        sessionId: '.pending',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/managed/paper.pdf',
        mimeType: 'application/pdf',
        size: 8
      })
      const pending = deferred<{ item: LiteratureItemView }>()
      importPdf.mockReturnValueOnce(pending.promise)
      fireEvent.change(screen.getByLabelText('Add files'), {
        target: { files: [new File(['%PDF-1.7'], 'paper.pdf', { type: 'application/pdf' })] }
      })
      await waitFor(() => expect(importPdf).toHaveBeenCalledTimes(1))
      closeDetail()
      const latest = version(3, 'Latest metadata before attachment')
      get.mockResolvedValueOnce(latest)
      act(() => useNavigationStore.getState().openLiteratureItem(libraryItem.id, 'user'))
      await screen.findByRole('heading', { name: latest.item.title })
      const withPdf = createLibraryItemWithPdf()
      get.mockResolvedValue({ ...latest, attachments: withPdf.attachments })
      await act(async () => pending.resolve({ item: withPdf }))
      await waitFor(() =>
        expect(
          within(screen.getByRole('dialog')).queryByRole('button', { name: 'Preview paper.pdf' })
        ).not.toBeNull()
      )
      expect(
        within(screen.getByRole('dialog')).getByRole('heading', { level: 2 }).textContent
      ).toBe(latest.item.title)
      expect(importPdf).toHaveBeenCalledTimes(1)
      expect(get).toHaveBeenCalledTimes(2)
    })
    it.each(['save', 'completion'] as const)(
      'protects a reopened editor draft across %s completion',
      async (operation) => {
        await showLibrary()
        await openReferenceDetail(screen.getByText(libraryItem.item.title))
        const updated = version(2, 'Committed before reopening')
        const pending = deferred<LiteratureItemView>()
        if (operation === 'save') {
          await editDetail()
          get.mockReturnValueOnce(pending.promise)
          fireEvent.click(screen.getByRole('button', { name: 'Save' }))
          await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
        } else {
          await openMenu(screen.getByRole('button', { name: 'More actions' }))
          fireEvent.click(screen.getByRole('menuitem', { name: 'Complete metadata' }))
          fireEvent.click(screen.getByRole('button', { name: 'Search' }))
          await screen.findByRole('button', { name: 'Apply metadata' })
          completeMetadata.mockImplementationOnce(async () => ({
            mode: 'commit',
            provider: 'crossref',
            sourceUrl: 'https://example.test',
            item: await pending.promise,
            filled: [],
            conflicts: []
          }))
          fireEvent.click(screen.getByRole('button', { name: 'Apply metadata' }))
          await waitFor(() =>
            expect(completeMetadata).toHaveBeenLastCalledWith(
              expect.objectContaining({ mode: 'commit' })
            )
          )
        }
        if (operation === 'save') {
          closeDetail()
          expect(screen.queryByLabelText('Title')).not.toBeNull()
          await act(async () => pending.resolve(updated))
          await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull())
        }
        closeDetail()
        await openReferenceDetail(
          screen.getByText(operation === 'save' ? updated.item.title : libraryItem.item.title)
        )
        await editDetail()
        fireEvent.change(screen.getByLabelText('Title'), {
          target: { value: 'Keep this newer draft' }
        })
        if (operation === 'completion') get.mockResolvedValue(updated)
        await act(async () => pending.resolve(updated))
        expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
          'Keep this newer draft'
        )
        if (operation === 'completion')
          expect(
            within(screen.getByRole('dialog')).queryByText(
              'This reference changed while you were editing. Your draft has been kept.'
            )
          ).not.toBeNull()
        expect(screen.queryByRole('button', { name: 'Apply metadata' })).toBeNull()
      }
    )
  })
})

configureTestRuntimeMetadata()
