// @vitest-environment jsdom
import { OverlayLayerProvider } from '@/components/ui/overlay-layer'
import { act, createRef, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createInitialPreviewWorkbenchState,
  createPendingPdfContext,
  pendingPdfContextSelections,
  type PreviewFileItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { previewLeaveGuards } from '@/stores/preview-leave-guard'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSearchMessageFocusStore } from '@/stores/search-message-focus-store'
import { useProjectStore } from '@/stores/project-store'
import { i18next } from '@/i18n'
import { installWebRendererContracts } from '../../../web/api-installer'
import { createNotebookInputPreviewKey } from '../../../../shared/notebook'
import { packageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { createPreviewFileItemFromUpload } from './preview-file-item'
import { registerPackageAttachmentReceiver } from './project-file-mention-transfer'
import { PreviewPdfOwnerContext, type PreviewPdfOwner } from './use-pdf-context-action'
import {
  createInitialSessionState,
  type ChatSession,
  useSessionStore
} from '@/stores/session-store'

const provenancePanelSpy = vi.hoisted(() => vi.fn())
const previewContentSpy = vi.hoisted(() => vi.fn())
const pdfPageReport = vi.hoisted(() => ({ enabled: true }))
const diffContentSpy = vi.hoisted(() => vi.fn())
const downloadButtonSpy = vi.hoisted(() => vi.fn())

vi.mock('./ArtifactProvenancePanel', () => ({
  ArtifactProvenancePanel: (props: {
    item: PreviewFileItem
    onClose: () => void
    onVersionChange?: (item: PreviewFileItem) => boolean
    preserveVersionSelection?: boolean
    initialTab?: 'sources'
    tooltipClassName?: string
  }) => {
    provenancePanelSpy(props)
    return (
      <div data-testid="provenance-panel">
        <button type="button" onClick={props.onClose}>
          Close Provenance
        </button>
      </div>
    )
  }
}))

vi.mock('./ManagedFileDownloadButton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ManagedFileDownloadButton')>()
  return {
    ManagedFileDownloadButton: (
      props: React.ComponentProps<typeof actual.ManagedFileDownloadButton>
    ) => {
      downloadButtonSpy(props)
      return <actual.ManagedFileDownloadButton {...props} />
    }
  }
})

vi.mock('./previews/PreviewFileContent', () => ({
  PreviewFileContent: (props: {
    item: PreviewFileItem
    annotationVersionId?: string
    annotationBlockedByHistoricalVersion?: boolean
    annotationVersionPending?: boolean
    onRetry?: () => Promise<void>
    onPdfReadingPositionChange?: (position: { pageNumber: number; pageCount: number }) => void
  }) => {
    previewContentSpy(props)
    const { onPdfReadingPositionChange } = props
    useEffect(() => {
      if (pdfPageReport.enabled) {
        onPdfReadingPositionChange?.({ pageNumber: 1, pageCount: 2 })
      }
    }, [onPdfReadingPositionChange])
    return (
      <div data-testid="preview-content" data-path={props.item.path}>
        Preview content
        {props.onRetry ? (
          <button type="button" onClick={() => void props.onRetry?.()}>
            Retry managed preview
          </button>
        ) : null}
      </div>
    )
  }
}))

vi.mock('./ManagedVersionDiffContent', () => ({
  ManagedVersionDiffContent: (props: { result: unknown; format: string; name: string }) => {
    diffContentSpy(props)
    return <div data-testid="managed-version-diff-content" />
  }
}))

import { PreviewFileSurface } from './PreviewFileSurface'
import { PreviewPanelSurface } from './PreviewPanel'
import { createPreviewFileItemFromPdfContext } from './preview-file-item'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-events'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? ((): void => {})
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => {}
  Element.prototype.releasePointerCapture = (): void => {}
}
if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {
      /* no-op shim for Radix layout measurement in jsdom */
    }
    unobserve(): void {
      /* no-op */
    }
    disconnect(): void {
      /* no-op */
    }
  }
}

const item: PreviewFileItem = {
  id: 'artifact-1',
  artifactId: 'artifact-1',
  selectedVersionId: 'version-1',
  sessionId: 'session-1',
  type: 'file',
  title: 'sin.png',
  name: 'sin.png',
  path: '/data/sin.png',
  format: 'image',
  source: 'artifact'
}

const descriptor = {
  id: 'version-1',
  artifactId: 'artifact-1',
  versionId: 'version-1',
  versionNumber: 1,
  checksum: 'checksum-1',
  createdAt: '2026-07-27T20:00:00.000Z',
  state: 'finalized' as const,
  projectId: 'project-1',
  sessionId: 'session-1',
  runId: 'artifact-run-1',
  name: 'sin.png',
  size: 12,
  mtimeMs: 1
}

const secondDescriptor = {
  ...descriptor,
  id: 'version-2',
  versionId: 'version-2',
  versionNumber: 2,
  checksum: 'checksum-2',
  size: 18,
  mtimeMs: 2
}

const thirdDescriptor = {
  ...descriptor,
  id: 'version-3',
  versionId: 'version-3',
  versionNumber: 3,
  checksum: 'checksum-3',
  size: 24,
  mtimeMs: 3
}

let container: HTMLDivElement
let root: Root

const click = async (element: HTMLElement | null): Promise<void> => {
  if (!element) throw new Error('element not found')
  await act(async () => element.click())
}

const discardConfirmation = (): HTMLElement | null =>
  document.body.querySelector('[data-testid="discard-preview-changes-confirmation"]')

const confirmDiscard = async (): Promise<void> => {
  await click(
    discardConfirmation()?.querySelector<HTMLButtonElement>('button:last-of-type') ?? null
  )
}

const cancelDiscard = async (): Promise<void> => {
  await click(
    discardConfirmation()?.querySelector<HTMLButtonElement>('button:first-of-type') ?? null
  )
}

const changeTextarea = async (textarea: HTMLTextAreaElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const openMenu = async (trigger: Element | null): Promise<void> => {
  if (!trigger) throw new Error('menu trigger not found')
  act(() => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await act(async () => {
    await Promise.resolve()
  })
}

const overlayZIndex = (element: Element): number => {
  if (element instanceof HTMLElement && element.style.zIndex) return Number(element.style.zIndex)
  const match = element.className.match(/(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/)
  return Number(match?.[1] ?? match?.[2] ?? Number.NaN)
}

const installPdfContextApi = (): {
  linkPdfContext: ReturnType<typeof vi.fn>
  unlinkPdfContext: ReturnType<typeof vi.fn>
} => {
  const linkPdfContext = vi.fn().mockResolvedValue({ version: 1, revision: 4 })
  const unlinkPdfContext = vi.fn().mockResolvedValue({ version: 1, revision: 4 })
  window.api.sessions = {
    ...window.api.sessions,
    linkPdfContext,
    unlinkPdfContext
  } as typeof window.api.sessions
  return { linkPdfContext, unlinkPdfContext }
}

const selectPdfContextSession = (
  pdfContext?: NonNullable<NonNullable<ChatSession['runtimeContext']>['pdfContext']>
): void => {
  useSessionStore.setState({
    selectedSessionId: 'active-session',
    sessions: [
      {
        id: 'active-session',
        projectId: 'project-1',
        title: 'Active',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        runtimeContext: {
          version: 1,
          revision: 3,
          ...(pdfContext ? { pdfContext } : {})
        },
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })
}

beforeEach(() => {
  pdfPageReport.enabled = true
  previewLeaveGuards.clear()
  provenancePanelSpy.mockClear()
  previewContentSpy.mockClear()
  diffContentSpy.mockClear()
  downloadButtonSpy.mockClear()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  usePreviewWorkbenchStore.getState().activateProject('project-1')
  useSessionStore.setState(createInitialSessionState())
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      saveManagedFile: vi.fn().mockResolvedValue({ saved: true }),
      artifacts: {
        openFile: vi.fn().mockResolvedValue(undefined),
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        getLineage: vi.fn().mockResolvedValue({
          artifactId: 'artifact-1',
          filename: 'sin.png',
          originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
          versions: [descriptor, secondDescriptor]
        })
      },
      managedFileVersions: {
        inspect: vi.fn().mockResolvedValue({
          ok: false,
          error: { code: 'VERSION_NOT_FOUND', message: 'not managed' }
        }),
        diffText: vi.fn(),
        cancelDiff: vi.fn().mockResolvedValue({ ok: true, value: { cancelled: true } }),
        saveTextEdit: vi.fn()
      }
    }
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

const managedUploadItem: PreviewFileItem = {
  id: 'upload:upload-file-1',
  managedFileId: 'upload-file-1',
  selectedVersionId: 'upload-v2',
  projectId: 'project-1',
  sessionId: 'session-1',
  type: 'file',
  title: 'README.md',
  name: 'README.md',
  path: 'upload-version:project-1/session-1/upload-v2',
  format: 'markdown',
  source: 'upload'
}

const managedInspect = {
  source: 'upload' as const,
  projectId: 'project-1',
  fileId: 'upload-file-1',
  sessionId: 'session-1',
  displayName: 'README.md',
  headVersionId: 'upload-v2',
  selectedVersionId: 'upload-v2',
  versions: [
    {
      id: 'upload-v1',
      source: 'upload' as const,
      fileId: 'upload-file-1',
      versionNumber: 1,
      displayName: 'README.md',
      originKind: 'user_upload' as const,
      basedOnVersionId: null,
      contentType: 'text/markdown',
      sizeBytes: 8,
      checksum: '1',
      createdAt: '2026-08-11T00:00:00.000Z'
    },
    {
      id: 'upload-v2',
      source: 'upload' as const,
      fileId: 'upload-file-1',
      versionNumber: 2,
      displayName: 'README.md',
      originKind: 'user_edit' as const,
      basedOnVersionId: 'upload-v1',
      contentType: 'text/markdown',
      sizeBytes: 9,
      checksum: '2',
      createdAt: '2026-08-12T00:00:00.000Z'
    }
  ],
  canEdit: true,
  canDiff: true,
  text: '# Current\n',
  textFormat: { hasUtf8Bom: false, newline: 'lf' as const, hasTrailingNewline: true }
}

describe('PreviewFileSurface header', () => {
  it('shows the file type icon before the file name', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
    })

    const fileName = container.querySelector('[data-testid="file-name-root"]')
    expect(
      fileName?.parentElement?.previousElementSibling?.querySelector('svg.lucide-file-image')
    ).not.toBeNull()
  })
})

describe('PreviewFileSurface image draft provenance', () => {
  it('keeps draft content while allowing Provenance to inspect another version', async () => {
    const startingItem = {
      ...item,
      selectedVersionId: 'version-2',
      versionNumber: 2,
      path: 'artifact-version:project-1/session-1/artifact-1/version-2'
    }
    await act(async () => {
      root.render(
        <PreviewFileSurface item={startingItem} provenanceEntry="leading" onClose={vi.fn()} />
      )
    })
    await click(container.querySelector('[aria-label="Open Provenance for sin.png"]'))

    const draftVersion = {
      ...startingItem,
      selectedVersionId: 'version-2',
      versionNumber: 2,
      path: 'artifact-version:project-1/session-1/artifact-1/version-2'
    }
    await act(async () => {
      previewContentSpy.mock.lastCall?.[0].onImageEditorVersionChange?.(draftVersion)
    })

    expect(provenancePanelSpy.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        item: expect.objectContaining({ selectedVersionId: 'version-2' }),
        preserveVersionSelection: true
      })
    )
    expect(provenancePanelSpy.mock.lastCall?.[0]).not.toHaveProperty('lockVersion')
    expect(previewContentSpy.mock.lastCall?.[0].item.selectedVersionId).toBe('version-2')
    const selectedVersion = {
      ...draftVersion,
      selectedVersionId: 'version-1',
      versionNumber: 1,
      path: 'artifact-version:project-1/session-1/artifact-1/version-1'
    }
    await act(async () => {
      expect(provenancePanelSpy.mock.lastCall?.[0].onVersionChange?.(selectedVersion)).toBe(true)
    })

    expect(previewContentSpy.mock.lastCall?.[0].item.selectedVersionId).toBe('version-2')
  })
})

describe('PreviewFileSurface file mentions', () => {
  let previousNavigation: ReturnType<typeof useNavigationStore.getState>
  beforeEach(() => {
    previousNavigation = useNavigationStore.getState()
    useNavigationStore.setState({
      view: 'workspace',
      activeProjectId: 'project-1',
      pendingArtifactMention: undefined,
      artifactMentionAvailability: { projectId: 'project-1', canMention: true }
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'session-1'
    })
  })
  afterEach(() => useNavigationStore.setState(previousNavigation))

  it('keeps the preview open and displays an error when mention inspection fails', async () => {
    const close = vi.fn()
    await act(async () =>
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={close} />)
    )
    await click(container.querySelector('[aria-label="Mention README.md"]'))
    expect(container.textContent).toContain('Could not resolve file version.')
    expect(close).not.toHaveBeenCalled()
    expect(useNavigationStore.getState().pendingArtifactMention).toBeUndefined()
  })

  it('disables the preview mention when Web has no inspection API', async () => {
    window.api.managedFileVersions = undefined as unknown as Window['api']['managedFileVersions']
    await act(async () =>
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
    )
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Mention README.md"]')?.disabled
    ).toBe(true)
  })
})

describe('PreviewFileSurface staged upload publication', () => {
  const stagedPath = '/managed/uploads/default-project/.pending/staged-file-1/notes.md'
  const stagedItem: PreviewFileItem = {
    id: 'upload:staged-file-1',
    managedFileId: 'staged-file-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    type: 'file',
    title: 'notes.md',
    name: 'notes.md',
    path: stagedPath,
    format: 'markdown',
    source: 'upload'
  }
  const stagedUpload = {
    id: 'staged-file-1',
    sessionId: '.pending',
    name: 'notes.md',
    originalName: 'notes.md',
    mimeType: 'text/markdown',
    size: 6,
    path: stagedPath
  }

  const setSessionUpload = (upload: typeof stagedUpload | Record<string, unknown>): void => {
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'running',
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'Review this file',
              status: 'complete',
              eventIds: [],
              sortIndex: 0,
              uploads: [upload as never],
              createdAt: 1,
              updatedAt: 1
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'session-1'
    })
  }

  it('waits for send-time publication instead of reporting a missing upload', async () => {
    setSessionUpload(stagedUpload)
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    inspect.mockClear()
    inspect.mockResolvedValue({
      ok: false,
      error: { code: 'FILE_NOT_FOUND', message: 'Managed Upload was not found.' }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={stagedItem} onClose={vi.fn()} />)
    })

    // The probe runs, but its not-found result is the expected staging window.
    expect(inspect).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'staged-file-1'
    })
    expect(container.textContent).not.toContain('Version check failed.')
    expect(container.textContent).not.toContain('Managed Upload was not found.')
    expect(container.textContent).toContain('Preparing document')
    expect(previewContentSpy).not.toHaveBeenCalled()

    inspect.mockResolvedValue({ ok: true, value: managedInspect })
    await act(async () => {
      setSessionUpload({
        ...stagedUpload,
        sessionId: 'session-1',
        versionId: 'upload-v2',
        versionNumber: 2
      })
      await Promise.resolve()
    })

    expect(inspect).toHaveBeenLastCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'staged-file-1'
    })
    expect(container.textContent).not.toContain('Preparing document')
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('waits for a staged draft attachment that has not been sent', async () => {
    usePreviewWorkbenchStore.setState({ draftStagedUploadIds: ['staged-file-1'] })
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    inspect.mockClear()
    inspect.mockResolvedValue({
      ok: false,
      error: { code: 'VERSION_NOT_FOUND', message: 'Managed file has no published version.' }
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface item={{ ...stagedItem, sessionId: '.pending' }} onClose={vi.fn()} />
      )
    })

    expect(container.textContent).not.toContain('Version check failed.')
    expect(container.textContent).toContain('Preparing document')
  })

  it('waits for publication using the staged uploads from the preview owner', async () => {
    const pdf: PreviewFileItem = {
      ...stagedItem,
      sessionId: '.pending',
      title: 'notes.pdf',
      name: 'notes.pdf',
      path: stagedPath.replace('notes.md', 'notes.pdf'),
      format: 'pdf'
    }
    const owner: PreviewPdfOwner = {
      projectId: 'project-1',
      draftKey: 'new:project-1:right',
      stagedUploadIds: ['staged-file-1'],
      annotationsWritable: true,
      isCurrent: () => true
    }
    vi.mocked(window.api.managedFileVersions.inspect).mockResolvedValue({
      ok: false,
      error: { code: 'VERSION_NOT_FOUND', message: 'Managed file has no published version.' }
    })
    const render = async (
      previewOwner: PreviewPdfOwner,
      draftStagedUploadIds: string[]
    ): Promise<void> => {
      await act(async () => {
        usePreviewWorkbenchStore.setState({ draftStagedUploadIds })
        root.render(
          <PreviewPdfOwnerContext.Provider value={previewOwner}>
            <PreviewFileSurface item={pdf} onClose={vi.fn()} />
          </PreviewPdfOwnerContext.Provider>
        )
      })
    }

    await render(owner, ['left-draft-upload'])
    expect(container.textContent).toContain('Preparing document')
    expect(container.textContent).not.toContain('Version check failed.')

    await render({ ...owner, stagedUploadIds: [] }, ['staged-file-1'])
    expect(container.textContent).not.toContain('Preparing document')
    expect(container.textContent).toContain('Version check failed.')
  })

  it('waits when a draft-origin preview outlives its attachment into the optimistic send', async () => {
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    inspect.mockClear()
    inspect.mockResolvedValue({
      ok: false,
      error: { code: 'FILE_NOT_FOUND', message: 'Managed Upload was not found.' }
    })
    // The composer clears its draft ids as soon as the optimistic send owns the attachment, while
    // the already-open tab still carries `.pending` as its session id.
    useSessionStore.setState({
      sessions: [
        {
          id: 'optimistic-session',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'running',
          isPending: true,
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'Review this file',
              status: 'complete',
              eventIds: [],
              sortIndex: 0,
              uploads: [stagedUpload as never],
              createdAt: 1,
              updatedAt: 1
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'optimistic-session'
    })
    expect(usePreviewWorkbenchStore.getState().draftStagedUploadIds).toEqual([])

    await act(async () => {
      root.render(
        <PreviewFileSurface item={{ ...stagedItem, sessionId: '.pending' }} onClose={vi.fn()} />
      )
    })

    expect(inspect).toHaveBeenCalled()
    expect(container.textContent).not.toContain('Version check failed.')
    expect(container.textContent).toContain('Preparing document')

    // Binding replaces the optimistic session with its durable id while the tab stays `.pending`.
    await act(async () => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({ ...session, id: 'durable-session' })),
        selectedSessionId: 'durable-session'
      }))
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Version check failed.')
    expect(container.textContent).toContain('Preparing document')

    inspect.mockResolvedValue({ ok: true, value: managedInspect })
    await act(async () => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          messages: session.messages.map((message) => ({
            ...message,
            uploads: [
              {
                ...stagedUpload,
                sessionId: 'durable-session',
                versionId: 'upload-v2',
                versionNumber: 2
              } as never
            ]
          }))
        }))
      }))
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('Preparing document')
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('waits for an existing-session send before its uploaded message is appended', async () => {
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    inspect.mockClear()
    inspect.mockResolvedValue({
      ok: false,
      error: { code: 'FILE_NOT_FOUND', message: 'Managed Upload was not found.' }
    })
    // Existing Sessions keep no composer draft ids, and the prompt is appended only after
    // finalization. The send attempt itself owns the publication window.
    usePreviewWorkbenchStore.getState().markUploadsPublishing(['staged-file-1'])

    await act(async () => {
      root.render(<PreviewFileSurface item={stagedItem} onClose={vi.fn()} />)
    })
    expect(container.textContent).not.toContain('Version check failed.')
    expect(container.textContent).toContain('Preparing document')

    inspect.mockResolvedValue({ ok: true, value: managedInspect })
    await act(async () => {
      usePreviewWorkbenchStore.getState().settleUploadsPublishing(['staged-file-1'])
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Preparing document')
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })
})

describe('PreviewFileSurface managed text versions', () => {
  beforeEach(() => {
    window.api.managedFileVersions.inspect = vi
      .fn()
      .mockResolvedValue({ ok: true, value: managedInspect })
  })

  it('shows package omission separately from a failed version check', async () => {
    const resolveMetadata = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect.versions[1], storageKey: 'excluded-storage-key' }
    })
    window.api.managedFileVersions.resolveMetadata = resolveMetadata
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'CONTENT_INTEGRITY_FAILED', message: 'The selected version is corrupt.' }
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Imported session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          packageOrigin: {
            importId: 'import-1',
            sourceProjectId: 'source-project',
            sourceSessionId: 'source-session',
            importedAt: 1,
            manifestChecksum: 'a'.repeat(64),
            excludedFiles: [
              { storageKey: 'excluded-storage-key', filename: 'README.md', sizeBytes: 9 }
            ]
          },
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'session-1'
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(resolveMetadata).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'upload-file-1',
      versionId: 'upload-v2'
    })
    expect(container.textContent).toContain('Preview unavailable')
    expect(container.textContent).toContain(
      'To access this file’s contents, export a new session package with the file included.'
    )
    expect(container.textContent).not.toContain('Version check failed.')
  })

  it('keeps the version check error when the selected version is not excluded', async () => {
    window.api.managedFileVersions.resolveMetadata = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect.versions[1], storageKey: 'included-storage-key' }
    })
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'CONTENT_INTEGRITY_FAILED', message: 'The selected version is corrupt.' }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toContain('Version check failed.')
    expect(container.textContent).not.toContain(
      'To access this file’s contents, export a new session package with the file included.'
    )
  })

  it('keeps the omitted-file state after an imported session is forked', async () => {
    window.api.managedFileVersions.resolveMetadata = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect.versions[1], storageKey: 'excluded-storage-key' }
    })
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'CONTENT_INTEGRITY_FAILED', message: 'The selected version is corrupt.' }
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Forked session',
          cwd: '',
          status: 'idle',
          messages: [],
          forkOrigin: {
            importId: 'import-1',
            sourceProjectId: 'source-project',
            sourceSessionId: 'source-session',
            importedAt: 1,
            manifestChecksum: 'a'.repeat(64),
            excludedFiles: [
              { storageKey: 'excluded-storage-key', filename: 'README.md', sizeBytes: 9 }
            ]
          },
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'session-1'
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toContain('Preview unavailable')
    expect(container.textContent).toContain(
      'To access this file’s contents, export a new session package with the file included.'
    )
    expect(container.textContent).not.toContain('Version check failed.')
  })

  it.each([false, true])(
    'preserves input accepted while saving (workbenchConnected=%s)',
    async (workbenchConnected) => {
      type SaveResult = Awaited<ReturnType<typeof window.api.managedFileVersions.saveTextEdit>>
      let complete!: (result: SaveResult) => void
      const save = vi.fn(() => new Promise<SaveResult>((resolve) => (complete = resolve)))
      window.api.managedFileVersions.saveTextEdit = save
      if (workbenchConnected) {
        usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
      }
      await act(async () =>
        root.render(
          <PreviewFileSurface
            item={managedUploadItem}
            onClose={vi.fn()}
            workbenchConnected={workbenchConnected}
          />
        )
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      const submitted = '# Submitted A\n'
      await changeTextarea(container.querySelector('textarea')!, submitted)
      await click(container.querySelector('[aria-label="Save changes"]'))
      const editor = container.querySelector('textarea')!
      const acceptsInput = !editor.readOnly && !editor.disabled
      const newerDraft = `${submitted}New unsaved B\n`
      if (acceptsInput) await changeTextarea(editor, newerDraft)
      expect(save).toHaveBeenCalledTimes(1)
      expect(save.mock.calls[0]).toEqual([expect.objectContaining({ content: submitted })])
      await act(async () => {
        complete({
          ok: true,
          value: {
            kind: 'created',
            replayed: false,
            version: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 },
            headVersionId: 'upload-v3'
          }
        })
      })
      if (acceptsInput) {
        expect(container.querySelector('textarea')?.value).toBe(newerDraft)
      } else {
        expect(container.querySelector('textarea')).toBeNull()
      }
      expect(save).toHaveBeenCalledTimes(1)
      expect(discardConfirmation()).toBeNull()
    }
  )

  it.each([
    ['initial', 'result'],
    ['initial', 'rejection'],
    ['version change', 'result'],
    ['version change', 'rejection']
  ])('reports and retries inspect failure on %s via %s', async (stage, failure) => {
    type Result = Awaited<ReturnType<typeof window.api.managedFileVersions.inspect>>
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    if (stage === 'version change') {
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
    }
    const error = { code: 'STORAGE_UNAVAILABLE' as const, message: 'Version storage is offline.' }
    if (failure === 'result') inspect.mockResolvedValueOnce({ ok: false, error })
    else inspect.mockRejectedValueOnce(new Error('Version transport disconnected.'))
    if (stage === 'initial') {
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
    } else {
      await click(container.querySelector('[aria-label="Previous file version"]'))
    }

    const alert = container.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('Version check failed.')
    expect(alert?.textContent).toContain(
      failure === 'result' ? error.message : 'Version transport disconnected.'
    )
    const notice = alert!.closest('section')!
    const diagnostics = notice.querySelector('details')
    if (failure === 'result') {
      expect(diagnostics!.open).toBe(false)
      expect(diagnostics!.closest('[role="alert"]')).toBeNull()
      expect(diagnostics!.textContent).toContain(error.code)
    } else {
      expect(diagnostics).toBeNull()
    }
    expect(container.querySelector('[aria-label="Edit README.md"]')).toBeNull()
    const failedRequest = inspect.mock.calls.at(-1)![0]
    let finish!: (result: Result) => void
    inspect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await click(notice.querySelector('button'))
    expect(inspect).toHaveBeenLastCalledWith(failedRequest)
    const header = container.querySelector('[data-testid="preview-card-header"]')!
    expect(header.querySelector('[role="status"]')?.textContent).toContain('Checking version…')
    await act(async () =>
      finish({
        ok: true,
        value: { ...managedInspect, selectedVersionId: failedRequest.versionId! }
      })
    )
    expect(header.textContent).not.toContain('Checking version…')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[aria-label="Edit README.md"]')).not.toBeNull()
  })

  it.each(['rejection', 'storage error', 'integrity error'])(
    'replays the same save after a committed response is lost via %s',
    async (failure) => {
      type Request = Parameters<typeof window.api.managedFileVersions.saveTextEdit>[0]
      const version = { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 }
      let committed: Request | undefined
      const save = vi.fn<typeof window.api.managedFileVersions.saveTextEdit>(async (request) => {
        if (!committed) {
          committed = request
          if (failure === 'rejection') throw new Error('Response lost after commit')
          return {
            ok: false,
            error: {
              code:
                failure === 'integrity error' ? 'CONTENT_INTEGRITY_FAILED' : 'STORAGE_UNAVAILABLE',
              message: 'Result unavailable'
            }
          }
        }
        return {
          ok: true,
          value:
            request.operationId === committed.operationId
              ? { kind: 'created', version, headVersionId: version.id, replayed: true }
              : {
                  kind: 'conflict',
                  expectedHeadVersionId: request.expectedHeadVersionId,
                  actualHead: version
                }
        }
      })
      window.api.managedFileVersions.saveTextEdit = save
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Revised\n')
      await click(container.querySelector('[aria-label="Save changes"]'))
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Revised\n')
      await click(container.querySelector('[aria-label="Save changes"]'))
      expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
      expect(container.querySelector('textarea')).toBeNull()
      expect(container.textContent).not.toContain('This file has a newer version.')
    }
  )

  it.each(['reported', 'response lost'])(
    'starts a fresh save after a terminal storage collision: %s',
    async (outcome) => {
      type Request = Parameters<typeof window.api.managedFileVersions.saveTextEdit>[0]
      const version = { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 }
      let failed: Request | undefined
      const save = vi.fn<typeof window.api.managedFileVersions.saveTextEdit>(async (request) => {
        if (!failed) {
          failed = request
          if (outcome === 'response lost') throw new Error('Terminal collision response lost')
          return {
            ok: false,
            error: { code: 'STORAGE_COLLISION', message: 'All destinations collided' }
          }
        }
        if (request.operationId === failed.operationId) {
          return {
            ok: false,
            error: { code: 'OPERATION_FAILED', message: 'Operation failed recovery' }
          }
        }
        return {
          ok: true,
          value: { kind: 'created', version, headVersionId: version.id, replayed: false }
        }
      })
      window.api.managedFileVersions.saveTextEdit = save
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Revised\n')
      await click(container.querySelector('[aria-label="Save changes"]'))
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Revised\n')
      await click(container.querySelector('[aria-label="Save changes"]'))
      if (outcome === 'response lost') {
        expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
        expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Revised\n')
        await click(container.querySelector('[aria-label="Save changes"]'))
      }
      expect(save).toHaveBeenCalledTimes(outcome === 'response lost' ? 3 : 2)
      const retry = save.mock.calls.at(-1)![0]
      expect(retry.operationId).not.toBe(save.mock.calls[0][0].operationId)
      expect(retry).toEqual({
        ...save.mock.calls[0][0],
        operationId: retry.operationId
      })
      expect(container.querySelector('textarea')).toBeNull()
      expect(container.querySelector('[role="alert"]')).toBeNull()
    }
  )

  it.each(['content', 'baseline', 'edit session'])(
    'starts a new save operation after the %s changes',
    async (change) => {
      const save = vi.fn().mockRejectedValue(new Error('Save result unavailable'))
      window.api.managedFileVersions.saveTextEdit = save
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
      await click(container.querySelector('[aria-label="Save changes"]'))
      if (change === 'content') {
        await changeTextarea(
          container.querySelector<HTMLTextAreaElement>('textarea')!,
          '# Changed\n'
        )
      } else {
        await click(
          [...container.querySelectorAll('button')].find(
            (button) => button.textContent === 'Cancel'
          )!
        )
        await confirmDiscard()
        if (change === 'baseline') {
          vi.mocked(window.api.managedFileVersions.inspect).mockResolvedValue({
            ok: true,
            value: { ...managedInspect, selectedVersionId: 'upload-v1' }
          })
          await click(container.querySelector('[aria-label="Previous file version"]'))
        }
        await click(container.querySelector('[aria-label="Edit README.md"]'))
        await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
      }
      await click(container.querySelector('[aria-label="Save changes"]'))
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls[1][0].operationId).not.toBe(save.mock.calls[0][0].operationId)
      if (change === 'baseline') expect(save.mock.calls[1][0].basedOnVersionId).toBe('upload-v1')
    }
  )
  it.each(['upload', 'artifact'] as const)(
    'links the confirmed %s PDF version after a head-only refresh',
    async (source) => {
      selectPdfContextSession()
      const { linkPdfContext } = installPdfContextApi()
      let notify!: Parameters<typeof window.api.projectFiles.onChanged>[0]
      window.api.projectFiles = {
        ...window.api.projectFiles,
        onChanged: vi.fn((listener) => {
          notify = listener
          return vi.fn()
        })
      }
      let head = 'upload-v2'
      window.api.managedFileVersions.inspect = vi.fn(async () => ({
        ok: true as const,
        value: {
          ...managedInspect,
          source,
          headVersionId: head,
          selectedVersionId: head,
          versions: managedInspect.versions.map((version, index) => ({
            ...version,
            source,
            id: index === 1 ? head : version.id,
            versionNumber: index === 1 && head === 'upload-v3' ? 3 : version.versionNumber,
            displayName: 'paper.pdf'
          }))
        }
      }))
      const pdfItem: PreviewFileItem = {
        ...managedUploadItem,
        source,
        format: 'pdf',
        name: 'paper.pdf',
        title: 'paper.pdf',
        selectedVersionId: undefined,
        artifactId: source === 'artifact' ? 'upload-file-1' : undefined,
        path: `${source === 'upload' ? 'upload-version' : 'artifact-version'}:project-1/session-1/upload-file-1/upload-v2`
      }
      await act(async () => root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />))
      head = 'upload-v3'
      await act(async () => notify({ projectId: 'project-1', sources: [source], kind: 'upsert' }))
      await clickHeaderAction('Read with agent')
      expect(linkPdfContext).toHaveBeenCalledWith(
        expect.objectContaining({
          sources: [
            {
              sourceKind: `${source}-version`,
              sourceFileId: 'upload-file-1',
              sourceVersionId: 'upload-v3'
            }
          ]
        })
      )
    }
  )

  it('uses the refreshed head for editing and downloads after same-file metadata changes', async () => {
    const latestVersion = { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 }
    const currentItem = { ...managedUploadItem, selectedVersionId: undefined }
    await act(async () => root.render(<PreviewFileSurface item={currentItem} onClose={vi.fn()} />))
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        headVersionId: 'upload-v3',
        selectedVersionId: 'upload-v3',
        versions: [...managedInspect.versions, latestVersion],
        text: '# New head\n'
      }
    })
    await act(async () =>
      root.render(
        <PreviewFileSurface
          item={{ ...currentItem, size: 100, mtimeMs: 3, versionNumber: 3 }}
          onClose={vi.fn()}
        />
      )
    )
    expect(downloadButtonSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        versionId: 'upload-v3',
        latestVersionId: 'upload-v3'
      })
    )
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# New head\n')
  })

  it('refreshes the head from parent metadata while keeping a locally selected historical version', async () => {
    let head = 'upload-v2'
    window.api.managedFileVersions.inspect = vi.fn<typeof window.api.managedFileVersions.inspect>(
      async (request) => ({
        ok: true,
        value: {
          ...managedInspect,
          headVersionId: head,
          headVersion: {
            ...managedInspect.versions[1],
            id: head,
            versionNumber: head === 'upload-v2' ? 2 : 3
          },
          selectedVersionId: request.versionId ?? head
        }
      })
    )
    const currentItem = { ...managedUploadItem, selectedVersionId: undefined }
    await act(async () => root.render(<PreviewFileSurface item={currentItem} onClose={vi.fn()} />))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    expect(window.api.managedFileVersions.inspect).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'upload-v1' })
    )
    head = 'upload-v3'
    await act(async () =>
      root.render(
        <PreviewFileSurface
          item={{ ...currentItem, mtimeMs: 3, versionNumber: 3 }}
          onClose={vi.fn()}
        />
      )
    )
    expect(downloadButtonSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        versionId: 'upload-v1',
        latestVersionId: 'upload-v3'
      })
    )
  })

  it('preserves a draft and its original version baseline when the default file path advances', async () => {
    const currentItem = { ...managedUploadItem, selectedVersionId: undefined }
    await act(async () => root.render(<PreviewFileSurface item={currentItem} onClose={vi.fn()} />))
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        headVersionId: 'upload-v3',
        selectedVersionId: 'upload-v3',
        text: '# New head\n'
      }
    })
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: { kind: 'conflict', actualHead: managedInspect.versions[1] }
    })
    await act(async () =>
      root.render(
        <PreviewFileSurface
          item={{
            ...currentItem,
            path: 'upload-version:project-1/session-1/upload-v3',
            versionNumber: 3
          }}
          onClose={vi.fn()}
        />
      )
    )
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))
    expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        basedOnVersionId: 'upload-v2',
        expectedHeadVersionId: 'upload-v2',
        content: '# Draft\n'
      })
    )
  })

  it.each([true, false])(
    'retains draft controls during reinspection and after deletion (text available: %s)',
    async (hasText) => {
      let notify!: Parameters<typeof window.api.projectFiles.onChanged>[0]
      window.api.projectFiles = {
        ...window.api.projectFiles,
        onChanged: vi.fn((listener) => {
          notify = listener
          return vi.fn()
        })
      }
      await act(async () =>
        root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
      type Result = Awaited<ReturnType<typeof window.api.managedFileVersions.inspect>>
      let resolveInspect!: (value: Result) => void
      window.api.managedFileVersions.inspect = vi.fn(
        () =>
          new Promise<Result>((resolve) => {
            resolveInspect = resolve
          })
      )
      await act(async () =>
        notify?.({ projectId: 'project-1', sources: ['upload'], kind: 'delete' })
      )
      const saveButton = (): HTMLButtonElement | null =>
        container.querySelector<HTMLButtonElement>('[aria-label="Save changes"]')
      expect(saveButton()?.disabled).toBe(true)
      expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Draft\n')
      await act(async () =>
        resolveInspect({
          ok: true,
          value: {
            ...managedInspect,
            canEdit: false,
            canDiff: false,
            text: hasText ? managedInspect.text : undefined,
            unavailableReason: 'FILE_DELETED'
          }
        })
      )
      expect(saveButton()?.disabled).toBe(true)
      await click(saveButton())
      expect(window.api.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
      const cancel = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Cancel'
      )
      await click(cancel ?? null)
      expect(
        document.body.querySelector('[data-testid="discard-preview-changes-confirmation"]')
      ).not.toBeNull()
    }
  )

  it.each(['plot.png', 'report.pdf', 'README.md'])(
    'offers older history for %s only alongside a version navigator',
    async (name) => {
      const isText = name.endsWith('.md')
      window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
        ok: true,
        value: {
          ...managedInspect,
          displayName: name,
          nextCursor: '1',
          text: isText ? managedInspect.text : undefined,
          canEdit: isText,
          canDiff: isText,
          ...(isText ? {} : { unavailableReason: 'NOT_EDITABLE_EXTENSION' as const })
        }
      })
      await act(async () =>
        root.render(<PreviewFileSurface item={{ ...managedUploadItem, name }} onClose={vi.fn()} />)
      )
      expect(
        container.querySelector('[data-testid="managed-preview-version-navigation"] > span') !==
          null
      ).toBe(isText)
      expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(container.textContent).not.toContain('Checking version…')
      const loader = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Load earlier versions'
      )
      expect(loader !== undefined).toBe(isText)
    }
  )

  it('keeps the selected download target while inspection is pending and after failure', async () => {
    type Result = Awaited<ReturnType<typeof window.api.managedFileVersions.inspect>>
    let rejectInspect!: (error: Error) => void
    window.api.managedFileVersions.inspect = vi.fn((request) =>
      request.versionId === 'upload-v1'
        ? new Promise<Result>((_resolve, reject) => {
            rejectInspect = reject
          })
        : Promise.resolve({
            ok: true as const,
            value: {
              ...managedInspect,
              selectedVersion: managedInspect.versions[1],
              headVersion: managedInspect.versions[1]
            }
          })
    )
    await act(async () =>
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
    )
    await click(container.querySelector('[aria-label="Previous file version"]'))
    const expectSelectedDownload = (): void => {
      expect(downloadButtonSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          versionId: 'upload-v1',
          versionNumber: 1,
          latestVersionId: 'upload-v2'
        })
      )
      expect(
        container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
          ?.textContent
      ).toContain('v1')
    }
    expectSelectedDownload()
    await act(async () => rejectInspect(new Error('inspection temporarily unavailable')))
    expectSelectedDownload()
  })

  it('navigates to the previous managed version outside the loaded history page', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        versions: [],
        selectedVersion: managedInspect.versions[1],
        headVersion: managedInspect.versions[1],
        previousVersion: managedInspect.versions[0]
      }
    })
    await act(async () =>
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
    )
    const previous = container.querySelector<HTMLButtonElement>(
      '[aria-label="Previous file version"]'
    )
    expect(previous?.disabled).toBe(false)
    await click(previous)
    expect(window.api.managedFileVersions.inspect).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'upload-v1' })
    )
  })

  it('stays read-only when the Web runtime omits the managed-file namespace', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        artifacts: window.api.artifacts
      }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Edit README.md"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Compare README.md with its source version"]')
    ).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it.each(['Task version', 'missing Task version', 'ordinary upload'] as const)(
    'opens a message attachment as a %s',
    async (mode) => {
      const inspect = vi.fn(async (request: { versionId?: string }) => {
        if (request.versionId === 'upload-v1' && mode === 'missing Task version') {
          return {
            ok: false as const,
            error: { code: 'VERSION_NOT_FOUND' as const, message: 'Version not found.' }
          }
        }
        return {
          ok: true as const,
          value: { ...managedInspect, selectedVersionId: request.versionId ?? 'upload-v2' }
        }
      })
      window.api.managedFileVersions.inspect = inspect
      const item = createPreviewFileItemFromUpload(
        {
          id: managedInspect.fileId,
          sessionId: 'source-session',
          versionId: 'upload-v1',
          versionNumber: 1,
          name: 'README.md',
          originalName: 'README.md',
          mimeType: 'text/markdown',
          size: 10,
          ...(mode === 'ordinary upload' ? {} : { taskInput: true as const })
        },
        'task-session',
        'project-1'
      )

      await act(async () => {
        root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
        await Promise.resolve()
      })

      expect(inspect).toHaveBeenCalled()
      for (const [request] of inspect.mock.calls) {
        expect(request.versionId).toBe(mode === 'ordinary upload' ? undefined : 'upload-v1')
      }
      if (mode === 'missing Task version') {
        expect(container.textContent).toContain('Version check failed.')
        expect(previewContentSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            item: expect.objectContaining({ selectedVersionId: 'upload-v1' })
          })
        )
      } else {
        expect(container.textContent).not.toContain('Version check failed.')
        expect(previewContentSpy).toHaveBeenCalled()
      }
    }
  )

  it('blocks annotation when an editable managed file is not on its head Version', async () => {
    const historicalItem = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v1',
      versionNumber: 1,
      path: 'upload-version:project-1/session-1/upload-v1'
    }
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect, selectedVersionId: 'upload-v1', text: '# Original\n' }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={historicalItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        annotationBlockedByHistoricalVersion: true,
        annotationVersionPending: false
      })
    )
  })

  it('keeps managed annotation blocked until Version inspection confirms the head', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockReturnValue(new Promise(() => undefined))

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ annotationVersionPending: true })
    )
  })

  it('blocks historical managed files independently of text editing eligibility', async () => {
    const historicalItem = {
      ...managedUploadItem,
      name: 'alignment.fasta',
      title: 'alignment.fasta',
      format: 'fasta' as const,
      selectedVersionId: 'upload-v1',
      versionNumber: 1,
      path: 'upload-version:project-1/session-1/upload-v1'
    }
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        displayName: 'alignment.fasta',
        selectedVersionId: 'upload-v1',
        canEdit: false,
        canDiff: false,
        text: undefined,
        textFormat: undefined,
        unavailableReason: 'NOT_EDITABLE_EXTENSION' as const
      }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={historicalItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ annotationBlockedByHistoricalVersion: true })
    )
  })

  it.each(['publish', 'save', 'history', 'draft', 'pending'] as const)(
    'keeps open provenance bound to the confirmed content during %s',
    async (action) => {
      const artifactItem: PreviewFileItem = {
        ...managedUploadItem,
        id: 'artifact-1',
        artifactId: 'artifact-1',
        managedFileId: 'artifact-1',
        selectedVersionId: undefined,
        source: 'artifact'
      }
      const versions = [1, 2, 3].map((n) => ({
        ...managedInspect.versions[1],
        id: `artifact-v${n}`,
        versionNumber: n,
        source: 'artifact' as const,
        fileId: 'artifact-1'
      }))
      let head = versions[1]
      let notify!: Parameters<typeof window.api.projectFiles.onChanged>[0]
      window.api.projectFiles = {
        ...window.api.projectFiles,
        onChanged: vi.fn((listener) => {
          notify = listener
          return vi.fn()
        })
      }
      window.api.managedFileVersions.inspect = vi.fn(async (request) => {
        const selected = versions.find((v) => v.id === request.versionId) ?? head
        return {
          ok: true as const,
          value: {
            ...managedInspect,
            source: 'artifact' as const,
            fileId: 'artifact-1',
            versions,
            headVersionId: head.id,
            selectedVersionId: selected.id,
            selectedVersion: selected,
            text: `# Version ${selected.versionNumber}\n`
          }
        }
      })
      window.api.managedFileVersions.saveTextEdit = vi.fn(async () => {
        head = versions[2]
        return {
          ok: true as const,
          value: {
            kind: 'created' as const,
            replayed: false,
            version: head,
            headVersionId: head.id
          }
        }
      })
      await act(async () =>
        root.render(
          <PreviewFileSurface item={artifactItem} provenanceEntry="leading" onClose={vi.fn()} />
        )
      )
      await click(container.querySelector('[aria-label="Open Provenance for README.md"]'))
      const panelVersion = (): string =>
        provenancePanelSpy.mock.lastCall?.[0].item.selectedVersionId
      expect(panelVersion()).toBe('artifact-v2')
      if (action === 'history') {
        await act(async () =>
          provenancePanelSpy.mock.lastCall?.[0].onVersionChange({
            ...artifactItem,
            selectedVersionId: 'artifact-v1',
            versionNumber: 1,
            path: 'artifact-version:project-1/session-1/artifact-1/artifact-v1'
          })
        )
      }
      if (action === 'save' || action === 'draft') {
        await click(container.querySelector('[aria-label="Edit README.md"]'))
        await changeTextarea(
          container.querySelector<HTMLTextAreaElement>('textarea')!,
          '# Unsaved draft\n'
        )
      }
      if (action === 'save') await click(container.querySelector('[aria-label="Save changes"]'))
      else {
        head = versions[2]
        const nextInspect = await window.api.managedFileVersions.inspect({
          source: 'artifact',
          projectId: 'project-1',
          fileId: 'artifact-1'
        })
        let confirm!: (value: typeof nextInspect) => void
        if (action === 'pending')
          vi.mocked(window.api.managedFileVersions.inspect).mockReturnValueOnce(
            new Promise((resolve) => {
              confirm = resolve
            })
          )
        await act(async () =>
          notify({ projectId: 'project-1', sources: ['artifact'], kind: 'upsert' })
        )
        if (action === 'pending') {
          expect(panelVersion()).toBe('artifact-v2')
          expect(previewContentSpy.mock.lastCall?.[0].item.selectedVersionId).toBe('artifact-v2')
          await act(async () => confirm(nextInspect))
        }
      }
      expect(panelVersion()).toBe(
        action === 'history' ? 'artifact-v1' : action === 'draft' ? 'artifact-v2' : 'artifact-v3'
      )
      if (action === 'draft')
        expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
          '# Unsaved draft\n'
        )
      else expect(previewContentSpy.mock.lastCall?.[0].item.selectedVersionId).toBe(panelVersion())
    }
  )

  it('supplies the exact head Version when annotating a default managed Artifact', async () => {
    const managedArtifactItem: PreviewFileItem = {
      ...managedUploadItem,
      id: 'artifact-1',
      artifactId: 'artifact-1',
      managedFileId: 'artifact-1',
      selectedVersionId: undefined,
      source: 'artifact',
      path: '/stale/managed-file-projection.md'
    }
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        source: 'artifact',
        fileId: 'artifact-1',
        headVersionId: 'artifact-v2',
        selectedVersionId: 'artifact-v2',
        versions: managedInspect.versions.map((version, index) => ({
          ...version,
          id: `artifact-v${index + 1}`,
          source: 'artifact' as const,
          fileId: 'artifact-1'
        }))
      }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedArtifactItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        annotationVersionId: 'artifact-v2',
        item: expect.objectContaining({
          path: 'artifact-version:project-1/session-1/artifact-1/artifact-v2',
          selectedVersionId: 'artifact-v2'
        })
      })
    )
  })

  it('retains the last confirmed annotation Version while its managed inspect refreshes', async () => {
    const managedArtifactItem: PreviewFileItem = {
      ...managedUploadItem,
      id: 'artifact-1',
      artifactId: 'artifact-1',
      managedFileId: 'artifact-1',
      selectedVersionId: undefined,
      source: 'artifact',
      path: '/stale/managed-file-projection.md'
    }
    const artifactInspect = {
      ...managedInspect,
      source: 'artifact' as const,
      fileId: 'artifact-1',
      headVersionId: 'artifact-v2',
      selectedVersionId: 'artifact-v2',
      versions: managedInspect.versions.map((version, index) => ({
        ...version,
        id: `artifact-v${index + 1}`,
        source: 'artifact' as const,
        fileId: 'artifact-1'
      }))
    }
    window.api.managedFileVersions.inspect = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: artifactInspect })
      .mockReturnValueOnce(new Promise(() => undefined))
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        kind: 'noop',
        version: artifactInspect.versions[1],
        headVersionId: 'artifact-v2'
      }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedArtifactItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Revised\n')
    await click(container.querySelector('[aria-label="Save changes"]'))

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        annotationVersionId: 'artifact-v2',
        annotationVersionPending: true
      })
    )
  })

  it('uses the exact item passed to an independent surface instead of a same-id workbench tab', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      ...managedUploadItem,
      projectId: 'project-1',
      managedFileId: 'workbench-file',
      selectedVersionId: 'workbench-v2',
      path: 'upload-version:project-1/session-1/workbench-v2'
    })
    const dialogItem = {
      ...managedUploadItem,
      projectId: 'project-2',
      managedFileId: 'dialog-file',
      selectedVersionId: 'dialog-v3',
      path: 'upload-version:project-2/session-2/dialog-v3'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={dialogItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    expect(window.api.managedFileVersions.inspect).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-2',
      fileId: 'dialog-file',
      versionId: 'dialog-v3'
    })
  })

  it('preserves fullscreen editor focus on updates and guards Escape until discard is approved', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
    await act(async () => root.render(<PreviewPanelSurface activeAnnotations={[]} />))
    await click(container.querySelector('[aria-label="Open full screen preview of README.md"]'))
    const fullscreen = container.querySelector<HTMLElement>('[role="dialog"]')!
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await changeTextarea(textarea, '# Unsaved draft\n')
    textarea.focus()
    await act(async () => root.render(<PreviewPanelSurface activeAnnotations={[]} />))
    expect(container.querySelector('textarea')).toBe(textarea)
    expect(document.activeElement).toBe(textarea)
    expect(textarea.value).toBe('# Unsaved draft\n')

    const escape = async (): Promise<void> => {
      await act(async () =>
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      )
    }
    await escape()
    expect(discardConfirmation()).not.toBeNull()
    expect(fullscreen.getAttribute('role')).toBe('dialog')
    await cancelDiscard()
    expect(discardConfirmation()).toBeNull()
    expect(fullscreen.getAttribute('role')).toBe('dialog')
    expect(textarea.value).toBe('# Unsaved draft\n')
    textarea.focus()
    await escape()
    await confirmDiscard()
    expect(discardConfirmation()).toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(container.querySelector('[role="tab"]'))
    expect(usePreviewWorkbenchStore.getState().items).toHaveLength(1)
  })

  it('inspects uploads with the database file id and edits raw Markdown in a plain textarea', async () => {
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: { kind: 'noop', version: managedInspect.versions[1], headVersionId: 'upload-v2' }
    })
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    expect(window.api.managedFileVersions.inspect).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'upload-file-1',
      versionId: 'upload-v2'
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit README.md source"]'
    )
    expect(textarea?.value).toBe('# Current\n')
    expect(container.querySelector('[data-testid="preview-content"]')).toBeNull()
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Save changes"]')?.disabled
    ).toBe(true)
  })

  it('gives the download control both the viewed and latest managed versions', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect, selectedVersionId: 'upload-v1', text: '# Original\n' }
    })
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...managedUploadItem, selectedVersionId: 'upload-v1', versionNumber: 1 }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
    })

    expect(downloadButtonSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        versionId: 'upload-v1',
        versionNumber: 1,
        latestVersionId: 'upload-v2',
        latestVersionNumber: 2
      })
    )
  })

  it('replaces preview actions with text-only Cancel and Save controls while editing', async () => {
    const managedArtifactItem: PreviewFileItem = {
      ...managedUploadItem,
      id: 'artifact-1',
      artifactId: 'artifact-1',
      managedFileId: 'artifact-file-1',
      source: 'artifact'
    }
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={managedArtifactItem}
          onClose={vi.fn()}
          onOpenFullScreen={vi.fn()}
        />
      )
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="File actions for README.md"]')).not.toBeNull()
    await click(container.querySelector('[aria-label="Edit README.md"]'))

    const saveButton = container.querySelector<HTMLButtonElement>('[aria-label="Save changes"]')
    expect(saveButton?.textContent).toBe('Save')
    expect(saveButton?.querySelector('svg')).toBeNull()
    expect(container.textContent).toContain('Cancel')
    expect(container.textContent).not.toContain('Download file')
    expect(container.querySelector('[aria-label="Close preview of README.md"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Open full screen preview of README.md"]')
    ).toBeNull()
    expect(container.querySelector('[aria-label="File actions for README.md"]')).toBeNull()
  })

  it('uses stronger header action colors and keeps disabled actions only slightly lighter', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: { ...managedInspect, canDiff: false }
    })
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    const editButton = container.querySelector<HTMLButtonElement>('[aria-label="Edit README.md"]')
    const diffButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Compare README.md with its source version"]'
    )
    expect(editButton?.className).toContain('text-text-000')
    expect(diffButton?.getAttribute('aria-disabled')).toBe('true')
    expect(diffButton?.className).toContain('aria-disabled:opacity-50')
    await act(async () => diffButton?.click())
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(diffButton?.className).not.toContain('disabled:opacity-100')
  })

  it('keeps read-only diff and version navigation for eligible text when writes are unavailable', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        canEdit: false,
        canDiff: true,
        unavailableReason: 'PROJECT_NOT_WRITABLE' as const
      }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Edit README.md"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Compare README.md with its source version"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
    ).not.toBeNull()
  })

  it('localizes the dirty-draft confirmation', async () => {
    const leaveAction = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={managedUploadItem}
          leaveGuardScope="localized-dirty-draft"
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    await act(async () => i18next.changeLanguage('zh-Hans'))

    await act(async () => {
      expect(previewLeaveGuards.request('localized-dirty-draft', leaveAction)).toBe(false)
    })
    expect(discardConfirmation()?.textContent).toContain('要放弃未保存的更改吗？')
    expect(discardConfirmation()?.textContent).toContain('对此文件的未保存编辑将丢失。')
    expect(leaveAction).not.toHaveBeenCalled()
    await cancelDiscard()

    await act(async () => i18next.changeLanguage('en'))
  })

  it('localizes a managed edit save failure', async () => {
    window.api.managedFileVersions.saveTextEdit = vi
      .fn()
      .mockRejectedValue(new Error('save unavailable'))

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    const saveButton = container.querySelector<HTMLButtonElement>('[aria-label="Save changes"]')
    await act(async () => i18next.changeLanguage('zh-Hans'))
    await click(saveButton)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法保存更改。')

    await act(async () => i18next.changeLanguage('en'))
  })

  it.each([
    {
      code: 'STORAGE_UNAVAILABLE' as const,
      message: 'File storage is unavailable. Check the storage location and try again.'
    },
    {
      code: 'PERMISSION_DENIED' as const,
      message: 'Open-Science does not have permission to save this file.'
    },
    {
      code: 'OUT_OF_SPACE' as const,
      message: 'There is not enough storage space to save this file.'
    },
    {
      code: 'INTEGRITY_FAILED' as const,
      message: 'The file could not be verified after saving. Reopen it and try again.'
    },
    {
      code: 'CONTENT_INTEGRITY_FAILED' as const,
      message: 'The file could not be verified after saving. Reopen it and try again.'
    },
    {
      code: 'VERSION_CONFLICT' as const,
      message: 'The file changed before your edit could be saved. Reopen it and try again.'
    }
  ])('explains a $code save failure and preserves the draft', async ({ code, message }) => {
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: false,
      error: { code, message: 'Internal storage detail.' }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await changeTextarea(textarea, '# Unsaved draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain(
      'Internal storage detail.'
    )
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
      '# Unsaved draft\n'
    )
  })

  it('uses the generic save failure for an unknown error code and preserves the draft', async () => {
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'Unexpected backend detail.' }
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await changeTextarea(textarea, '# Unsaved draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Changes could not be saved.'
    )
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain(
      'Unexpected backend detail.'
    )
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
      '# Unsaved draft\n'
    )
  })

  it('preserves a dirty draft on conflict and offers the latest version', async () => {
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        kind: 'conflict',
        expectedHeadVersionId: 'upload-v2',
        actualHead: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 }
      }
    })
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await changeTextarea(textarea, '# Draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Draft\n')
    expect(container.textContent).toContain('View latest version')
    expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: 'upload-file-1',
        basedOnVersionId: 'upload-v2',
        expectedHeadVersionId: 'upload-v2',
        content: '# Draft\n',
        operationId: expect.any(String)
      })
    )
  })

  it.each([false, true])(
    'copies the complete conflict draft without changing its baseline (clipboard failure: %s)',
    async (failure) => {
      const clipboard = vi.fn()
      if (failure) clipboard.mockRejectedValue(new Error('denied'))
      else clipboard.mockResolvedValue(undefined)
      const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: clipboard }
      })
      try {
        window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
          ok: true,
          value: {
            kind: 'conflict',
            actualHead: { ...managedInspect.versions[1], id: 'upload-v3' }
          }
        })
        await act(async () => {
          root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
        })
        await click(container.querySelector('[aria-label="Edit README.md"]'))
        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
        const draft = '# Draft\nαβ 中文\r\n' + 'data '.repeat(5000)
        await changeTextarea(textarea, draft)
        const normalized = textarea.value
        await click(container.querySelector('[aria-label="Save changes"]'))
        const request = vi.mocked(window.api.managedFileVersions.saveTextEdit).mock.calls[0][0]
        await click(
          Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Copy draft'
          )!
        )
        expect(clipboard).toHaveBeenCalledExactlyOnceWith(normalized)
        expect(container.querySelector('textarea')).toBe(textarea)
        expect(textarea.value).toBe(normalized)
        expect(container.textContent).toContain(
          failure ? 'Could not copy the draft. Select the text and copy it manually.' : 'Copied!'
        )
        await click(container.querySelector('[aria-label="Save changes"]'))
        expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenLastCalledWith(request)
      } finally {
        if (original) Object.defineProperty(navigator, 'clipboard', original)
        else Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  )

  it('ignores a save result that arrives after the surface moves to another file', async () => {
    let resolveSave!: (value: unknown) => void
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve
      })
    )
    const otherItem: PreviewFileItem = {
      ...managedUploadItem,
      id: 'upload:upload-file-2',
      managedFileId: 'upload-file-2',
      selectedVersionId: 'other-v1',
      name: 'OTHER.md',
      title: 'OTHER.md',
      path: 'upload-version:project-1/session-1/other-v1'
    }
    const otherInspect = {
      ...managedInspect,
      fileId: 'upload-file-2',
      displayName: 'OTHER.md',
      headVersionId: 'other-v1',
      selectedVersionId: 'other-v1',
      versions: [
        {
          ...managedInspect.versions[0],
          id: 'other-v1',
          fileId: 'upload-file-2',
          displayName: 'OTHER.md',
          basedOnVersionId: null
        }
      ],
      canDiff: false,
      text: '# Other\n'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value: request.fileId === 'upload-file-2' ? otherInspect : managedInspect
    }))

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# A draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))

    await act(async () => {
      root.render(<PreviewFileSurface item={otherItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit OTHER.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# B draft\n')

    await act(async () => {
      resolveSave({
        ok: true,
        value: {
          kind: 'created',
          replayed: false,
          version: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 },
          headVersionId: 'upload-v3'
        }
      })
      await Promise.resolve()
    })

    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# B draft\n')
  })

  it('ignores a save result that arrives after the surface unmounts', async () => {
    let resolveSave!: (value: unknown) => void
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve
      })
    )
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
    const upsertItem = vi.spyOn(usePreviewWorkbenchStore.getState(), 'upsertItem')

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))
    await act(async () => root.unmount())

    await act(async () => {
      resolveSave({
        ok: true,
        value: {
          kind: 'created',
          replayed: false,
          version: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 },
          headVersionId: 'upload-v3'
        }
      })
      await Promise.resolve()
    })

    expect(upsertItem).not.toHaveBeenCalled()
    root = createRoot(container)
  })

  it('does not let a late save replace the Version selected while that save was pending', async () => {
    let resolveSave!: (value: unknown) => void
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve
      })
    )
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    await click(container.querySelector('[aria-label="Save changes"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    expect(discardConfirmation()).not.toBeNull()
    await confirmDiscard()

    await act(async () => {
      resolveSave({
        ok: true,
        value: {
          kind: 'created',
          replayed: false,
          version: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 },
          headVersionId: 'upload-v3'
        }
      })
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({ selectedVersionId: 'upload-v1' })
      })
    )
  })

  it('renders diff through restricted Markdown and cancels the task when toggled off', async () => {
    let resolveDiff!: (value: unknown) => void
    window.api.managedFileVersions.diffText = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveDiff = resolve
      })
    )
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    expect(window.api.managedFileVersions.diffText).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: 'upload-file-1',
        versionId: 'upload-v2',
        requestId: expect.any(String)
      })
    )
    await click(container.querySelector('[aria-label="Stop comparing README.md"]'))
    expect(window.api.managedFileVersions.cancelDiff).toHaveBeenCalledWith({
      requestId: expect.any(String)
    })
    await act(async () => {
      resolveDiff({
        ok: true,
        value: { baseVersionId: 'upload-v1', selectedVersionId: 'upload-v2', lines: [] }
      })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Compare README.md with its source version"]')
    ).not.toBeNull()
  })

  it('keeps diff mode active on the source version without requesting an unavailable diff', async () => {
    let resolveDiff!: (value: unknown) => void
    window.api.managedFileVersions.diffText = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveDiff = resolve
      })
    )
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v1'
          ? {
              ...managedInspect,
              headVersionId: 'upload-v2',
              selectedVersionId: 'upload-v1',
              canDiff: false,
              text: '# Original\n'
            }
          : managedInspect
    }))
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
    })

    expect(window.api.managedFileVersions.cancelDiff).toHaveBeenCalledWith({
      requestId: expect.any(String)
    })
    expect(container.textContent).not.toContain('Comparing versions...')
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    const stopComparing = container.querySelector<HTMLButtonElement>(
      '[aria-label="Stop comparing README.md"]'
    )
    expect(stopComparing).not.toBeNull()
    expect(stopComparing?.disabled).toBe(false)
    expect(window.api.managedFileVersions.diffText).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveDiff({
        ok: true,
        value: { baseVersionId: 'upload-v1', selectedVersionId: 'upload-v2', lines: [] }
      })
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).not.toBeNull()
  })

  it('keeps Stop comparing available while the source version inspect is pending', async () => {
    type InspectResult = Awaited<ReturnType<typeof window.api.managedFileVersions.inspect>>
    let resolveSourceInspect!: (value: InspectResult) => void
    window.api.managedFileVersions.inspect = vi.fn((request) =>
      request.versionId === 'upload-v1'
        ? new Promise<InspectResult>((resolve) => {
            resolveSourceInspect = resolve
          })
        : Promise.resolve({ ok: true as const, value: managedInspect })
    )
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          () => undefined
        )
    )

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))

    const stopComparing = container.querySelector<HTMLButtonElement>(
      '[aria-label="Stop comparing README.md"]'
    )
    expect(stopComparing).not.toBeNull()
    expect(stopComparing?.disabled).toBe(false)
    await click(stopComparing)

    await act(async () => {
      resolveSourceInspect({
        ok: true,
        value: {
          ...managedInspect,
          selectedVersionId: 'upload-v1',
          canDiff: false,
          text: '# Original\n'
        }
      })
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('leaves diff mode when the source version itself has no text preview', async () => {
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v1'
          ? {
              ...managedInspect,
              headVersionId: 'upload-v2',
              selectedVersionId: 'upload-v1',
              canEdit: false,
              canDiff: false,
              text: undefined,
              textFormat: undefined,
              unavailableReason: 'INVALID_UTF8' as const
            }
          : managedInspect
    }))
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          () => undefined
        )
    )

    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(container.textContent).not.toContain('Comparing versions...')
  })

  it('leaves diff mode when the selected historical version has a base but is not diff-eligible', async () => {
    const thirdVersion = {
      ...managedInspect.versions[1],
      id: 'upload-v3',
      versionNumber: 3,
      basedOnVersionId: 'upload-v2'
    }
    const inspectV3 = {
      ...managedInspect,
      headVersionId: 'upload-v3',
      selectedVersionId: 'upload-v3',
      versions: [...managedInspect.versions, thirdVersion],
      text: '# Third\n'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v2'
          ? {
              ...inspectV3,
              selectedVersionId: 'upload-v2',
              canEdit: false,
              canDiff: false,
              text: undefined,
              textFormat: undefined,
              unavailableReason: 'INVALID_UTF8' as const
            }
          : inspectV3
    }))
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          () => undefined
        )
    )
    const versionThreeItem = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v3',
      versionNumber: 3,
      path: 'upload-version:project-1/session-1/upload-v3'
    }
    await act(async () => {
      root.render(<PreviewFileSurface item={versionThreeItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('Comparing versions...')
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it.each([
    {
      label: 'returns an error result',
      inspectFailure: () =>
        Promise.resolve({
          ok: false as const,
          error: { code: 'VERSION_NOT_FOUND' as const, message: 'Version not found.' }
        })
    },
    {
      label: 'rejects',
      inspectFailure: () => Promise.reject(new Error('inspect failed'))
    }
  ])('leaves diff mode when the selected version inspect $label', async ({ inspectFailure }) => {
    const thirdVersion = {
      ...managedInspect.versions[1],
      id: 'upload-v3',
      versionNumber: 3,
      basedOnVersionId: 'upload-v2'
    }
    const inspectV3 = {
      ...managedInspect,
      headVersionId: 'upload-v3',
      selectedVersionId: 'upload-v3',
      versions: [...managedInspect.versions, thirdVersion],
      text: '# Third\n'
    }
    window.api.managedFileVersions.inspect = vi.fn((request) =>
      request.versionId === 'upload-v2'
        ? inspectFailure()
        : Promise.resolve({
            ok: true as const,
            value:
              request.versionId === 'upload-v1'
                ? {
                    ...inspectV3,
                    selectedVersionId: 'upload-v1',
                    canDiff: false,
                    text: '# Original\n'
                  }
                : inspectV3
          })
    )
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          () => undefined
        )
    )
    const versionThreeItem = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v3',
      versionNumber: 3,
      path: 'upload-version:project-1/session-1/upload-v3'
    }
    await act(async () => {
      root.render(<PreviewFileSurface item={versionThreeItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('Comparing versions...')
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
        ?.textContent
    ).toBe('v2')

    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(
      container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
        ?.textContent
    ).toBe('v1')
  })

  it('keeps diff mode and reloads it when switching to another version with a base', async () => {
    const thirdVersion = {
      ...managedInspect.versions[1],
      id: 'upload-v3',
      versionNumber: 3,
      basedOnVersionId: 'upload-v2'
    }
    const inspectV3 = {
      ...managedInspect,
      headVersionId: 'upload-v3',
      selectedVersionId: 'upload-v3',
      versions: [...managedInspect.versions, thirdVersion],
      text: '# Third\n'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v2'
          ? { ...inspectV3, selectedVersionId: 'upload-v2', text: '# Current\n' }
          : inspectV3
    }))
    type DiffResult = Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>
    const pending: Array<(value: DiffResult) => void> = []
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          (resolve) => {
            pending.push(resolve)
          }
        )
    )
    const versionThreeItem = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v3',
      versionNumber: 3,
      path: 'upload-version:project-1/session-1/upload-v3'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={versionThreeItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.api.managedFileVersions.cancelDiff).toHaveBeenCalledWith({
      requestId: expect.any(String)
    })
    expect(window.api.managedFileVersions.diffText).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'upload-v2' })
    )
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).not.toBeNull()
    expect(pending).toHaveLength(2)
    const currentDiff = {
      baseVersionId: 'upload-v1',
      selectedVersionId: 'upload-v2',
      lines: [
        {
          kind: 'added' as const,
          newLineNumber: 1,
          segments: [{ kind: 'added' as const, text: 'Current v2 diff' }]
        }
      ]
    }
    await act(async () => {
      pending[1]?.({ ok: true, value: currentDiff })
      await Promise.resolve()
    })
    expect(diffContentSpy).toHaveBeenLastCalledWith({
      result: currentDiff,
      format: 'markdown',
      name: 'README.md'
    })
    await act(async () => {
      pending[0]?.({
        ok: true,
        value: {
          baseVersionId: 'upload-v2',
          selectedVersionId: 'upload-v3',
          lines: [
            {
              kind: 'added',
              newLineNumber: 1,
              segments: [{ kind: 'added', text: 'Stale v3 diff' }]
            }
          ]
        }
      })
      await Promise.resolve()
    })
    expect(diffContentSpy).toHaveBeenLastCalledWith({
      result: currentDiff,
      format: 'markdown',
      name: 'README.md'
    })
  })

  it('keeps diff mode through a connected store switch to another version with a base', async () => {
    const thirdVersion = {
      ...managedInspect.versions[1],
      id: 'upload-v3',
      versionNumber: 3,
      basedOnVersionId: 'upload-v2'
    }
    const inspectV3 = {
      ...managedInspect,
      headVersionId: 'upload-v3',
      selectedVersionId: 'upload-v3',
      versions: [...managedInspect.versions, thirdVersion],
      text: '# Third\n'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v2'
          ? { ...inspectV3, selectedVersionId: 'upload-v2', text: '# Current\n' }
          : inspectV3
    }))
    type DiffResult = Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>
    const pending: Array<(value: DiffResult) => void> = []
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<DiffResult>((resolve) => {
          pending.push(resolve)
        })
    )
    const versionThreeItem: PreviewFileItem = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v3',
      versionNumber: 3,
      path: 'upload-version:project-1/session-1/upload-v3'
    }
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(versionThreeItem)

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={versionThreeItem}
          onClose={vi.fn()}
          leaveGuardScope="workbench:project-1:upload:upload-file-1"
          workbenchConnected
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: 'upload-v2'
    })
    expect(window.api.managedFileVersions.cancelDiff).toHaveBeenCalledWith({
      requestId: expect.any(String)
    })
    expect(window.api.managedFileVersions.diffText).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'upload-v2' })
    )
    expect(container.querySelector('[aria-label="Stop comparing README.md"]')).not.toBeNull()
    expect(pending).toHaveLength(2)
    const currentDiff = {
      baseVersionId: 'upload-v1',
      selectedVersionId: 'upload-v2',
      lines: [
        {
          kind: 'added' as const,
          newLineNumber: 1,
          segments: [{ kind: 'added' as const, text: 'Connected v2 diff' }]
        }
      ]
    }
    await act(async () => {
      pending[1]?.({ ok: true, value: currentDiff })
      await Promise.resolve()
    })
    expect(diffContentSpy).toHaveBeenLastCalledWith({
      result: currentDiff,
      format: 'markdown',
      name: 'README.md'
    })
    await act(async () => {
      pending[0]?.({
        ok: true,
        value: {
          baseVersionId: 'upload-v2',
          selectedVersionId: 'upload-v3',
          lines: [
            {
              kind: 'added',
              newLineNumber: 1,
              segments: [{ kind: 'added', text: 'Stale connected v3 diff' }]
            }
          ]
        }
      })
      await Promise.resolve()
    })
    expect(diffContentSpy).toHaveBeenLastCalledWith({
      result: currentDiff,
      format: 'markdown',
      name: 'README.md'
    })
  })

  it('keeps diff mode through a connected store switch to the source version', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v1'
          ? {
              ...managedInspect,
              selectedVersionId: 'upload-v1',
              canDiff: false,
              text: '# Original\n'
            }
          : managedInspect
    }))
    window.api.managedFileVersions.diffText = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.api.managedFileVersions.diffText>>>(
          () => undefined
        )
    )
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={managedUploadItem}
          onClose={vi.fn()}
          leaveGuardScope="workbench:project-1:upload:upload-file-1"
          workbenchConnected
        />
      )
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="Compare README.md with its source version"]'))
    await click(container.querySelector('[aria-label="Previous file version"]'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: 'upload-v1'
    })
    expect(window.api.managedFileVersions.cancelDiff).toHaveBeenCalledWith({
      requestId: expect.any(String)
    })
    const stopComparing = container.querySelector<HTMLButtonElement>(
      '[aria-label="Stop comparing README.md"]'
    )
    expect(stopComparing).not.toBeNull()
    expect(stopComparing?.disabled).toBe(false)
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('uses one workbench guard for an atomic connected version switch', async () => {
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={managedUploadItem}
          onClose={vi.fn()}
          leaveGuardScope="workbench:project-1:upload:upload-file-1"
          workbenchConnected
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')
    await click(container.querySelector('[aria-label="Previous file version"]'))
    expect(discardConfirmation()).not.toBeNull()
    await confirmDiscard()

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: 'upload-v1'
    })
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('guards a running PDF translation, retains progress on dismissal, and cancels only on confirmation', async () => {
    const surfaceRef = createRef<{ requestLeave: (action: () => boolean | void) => boolean }>()
    const scope = 'dialog:project-1:translation'
    const cancel = vi.fn()
    const close = vi.fn()
    await act(async () => {
      root.render(
        <PreviewFileSurface ref={surfaceRef} item={item} onClose={close} leaveGuardScope={scope} />
      )
    })
    const report = previewContentSpy.mock.lastCall![0].onPdfTranslationChange
    const confirmation = (): HTMLElement | null =>
      document.body.querySelector('[data-testid="stop-pdf-translation-confirmation"]')
    await act(async () => report({ done: 3, total: 16, cancel }))
    for (const dismiss of ['button', 'escape', 'outside']) {
      await act(async () => {
        expect(surfaceRef.current!.requestLeave(close)).toBe(false)
      })
      expect(confirmation()?.textContent).toContain('3 / 16')
      if (dismiss === 'button') {
        await click(confirmation()!.querySelector('button'))
      } else if (dismiss === 'escape') {
        await act(async () => {
          confirmation()!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
          )
        })
      } else {
        await act(async () => {
          confirmation()!.previousElementSibling!.dispatchEvent(
            new Event('pointerdown', { bubbles: true })
          )
        })
      }
      expect(confirmation()).toBeNull()
      expect(cancel).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
    }
    await act(async () => {
      surfaceRef.current!.requestLeave(() => previewLeaveGuards.request(scope, close))
    })
    await act(async () => report({ done: 4, total: 16, cancel }))
    expect(confirmation()?.textContent).toContain('4 / 16')
    await click(confirmation()!.querySelectorAll('button')[1])
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(confirmation()).toBeNull()
  })

  it('dismisses an obsolete translation warning on completion and allows closing directly', async () => {
    const surfaceRef = createRef<{ requestLeave: (action: () => boolean | void) => boolean }>()
    const cancel = vi.fn()
    const close = vi.fn()
    await act(async () =>
      root.render(<PreviewFileSurface ref={surfaceRef} item={item} onClose={close} />)
    )
    const report = previewContentSpy.mock.lastCall![0].onPdfTranslationChange
    await act(async () => report({ done: 15, total: 16, cancel }))
    await act(async () => {
      surfaceRef.current!.requestLeave(close)
    })
    expect(
      document.body.querySelector('[data-testid="stop-pdf-translation-confirmation"]')
    ).not.toBeNull()
    await act(async () => report(undefined))
    expect(
      document.body.querySelector('[data-testid="stop-pdf-translation-confirmation"]')
    ).toBeNull()
    expect(close).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    await act(async () => {
      expect(surfaceRef.current!.requestLeave(close)).toBe(true)
    })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('runs an approved deferred workbench mutation without a second confirmation', async () => {
    const store = usePreviewWorkbenchStore.getState()
    store.activateProject('project-1')
    store.upsertAndActivateItem(managedUploadItem)
    const surfaceRef = createRef<{
      requestLeave: (action: () => boolean | void) => boolean
    }>()
    await act(async () => {
      root.render(
        <PreviewFileSurface
          ref={surfaceRef}
          item={managedUploadItem}
          onClose={vi.fn()}
          leaveGuardScope="workbench:project-1:upload:upload-file-1"
          workbenchConnected
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')

    await act(async () => {
      surfaceRef.current?.requestLeave(() =>
        usePreviewWorkbenchStore.getState().removeItem(managedUploadItem.id)
      )
    })
    expect(discardConfirmation()).not.toBeNull()
    expect(usePreviewWorkbenchStore.getState().items).toHaveLength(1)

    await confirmDiscard()

    expect(usePreviewWorkbenchStore.getState().items).toHaveLength(0)
    expect(discardConfirmation()).toBeNull()
  })

  it('keeps a dirty draft when a version switch is rejected', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')

    await click(container.querySelector('[aria-label="Previous file version"]'))
    expect(discardConfirmation()).not.toBeNull()
    await cancelDiscard()

    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Draft\n')
    expect(
      container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
        ?.textContent
    ).toBe('v2')
  })

  it.each([false, true])(
    'moves to the next version without retaining an obsolete editor (dirty=%s)',
    async (dirty) => {
      const historicalItem = { ...managedUploadItem, selectedVersionId: 'upload-v1' }
      window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
        ok: true,
        value: {
          ...managedInspect,
          selectedVersionId: 'upload-v1',
          text: '# Historical\n'
        }
      })
      usePreviewWorkbenchStore.getState().activateProject('project-1')
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(historicalItem)
      await act(async () =>
        root.render(
          <PreviewFileSurface item={historicalItem} onClose={vi.fn()} workbenchConnected />
        )
      )
      await click(container.querySelector('[aria-label="Edit README.md"]'))
      const editor = container.querySelector<HTMLTextAreaElement>('textarea')!
      if (dirty) await changeTextarea(editor, '# Keep draft\n')
      const next = container.querySelector<HTMLButtonElement>('[aria-label="Next file version"]')
      await click(next)
      if (dirty) {
        expect(discardConfirmation()).not.toBeNull()
        await cancelDiscard()
        expect(editor.value).toBe('# Keep draft\n')
        await click(next)
        await confirmDiscard()
      }
      expect(container.querySelector('textarea')).toBeNull()
      expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
        selectedVersionId: 'upload-v2'
      })
    }
  )

  it('offers an explicit restoration of unchanged historical text', async () => {
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        selectedVersionId: 'upload-v1',
        text: '# Historical\n'
      }
    })
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        kind: 'created',
        replayed: false,
        version: { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 },
        headVersionId: 'upload-v3'
      }
    })
    await act(async () =>
      root.render(
        <PreviewFileSurface
          item={{ ...managedUploadItem, selectedVersionId: 'upload-v1' }}
          onClose={vi.fn()}
        />
      )
    )
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    const save = container.querySelector<HTMLButtonElement>('[aria-label="Save changes"]')!
    expect(save.disabled).toBe(false)
    expect(save.textContent).toBe('Restore as new version')
    await click(save)
    expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        restore: true,
        basedOnVersionId: 'upload-v1',
        expectedHeadVersionId: 'upload-v2',
        content: '# Historical\n'
      })
    )
  })

  it('does not guard again when a connected save publishes its new version', async () => {
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(managedUploadItem)
    const version = { ...managedInspect.versions[1], id: 'upload-v3', versionNumber: 3 }
    window.api.managedFileVersions.saveTextEdit = vi.fn().mockResolvedValue({
      ok: true,
      value: { kind: 'created', replayed: false, version, headVersionId: version.id }
    })
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={managedUploadItem}
          onClose={vi.fn()}
          leaveGuardScope="workbench:project-1:upload:upload-file-1"
          workbenchConnected
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Saved\n')
    await click(container.querySelector('[aria-label="Save changes"]'))

    expect(discardConfirmation()).toBeNull()
    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: undefined
    })
  })

  it('clears a dirty baseline when the same logical item is externally replaced by another locator', async () => {
    const replacement = {
      ...managedUploadItem,
      selectedVersionId: 'upload-v1',
      path: 'upload-version:project-1/session-1/upload-v1'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value:
        request.versionId === 'upload-v1'
          ? {
              ...managedInspect,
              selectedVersionId: 'upload-v1',
              canDiff: false,
              text: '# Original\n'
            }
          : managedInspect
    }))
    await act(async () => {
      root.render(<PreviewFileSurface item={managedUploadItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await click(container.querySelector('[aria-label="Edit README.md"]'))
    await changeTextarea(container.querySelector<HTMLTextAreaElement>('textarea')!, '# Draft\n')

    await act(async () => {
      root.render(<PreviewFileSurface item={replacement} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('textarea')).toBeNull()
    expect(window.api.managedFileVersions.inspect).toHaveBeenLastCalledWith({
      source: 'upload',
      projectId: 'project-1',
      fileId: 'upload-file-1',
      versionId: 'upload-v1'
    })
  })

  it.each([
    { name: 'README.md', format: 'markdown' as const },
    { name: 'notes.txt', format: 'text' as const },
    { name: 'analysis.sh', format: 'code' as const }
  ])('forwards the managed diff DTO and $format file metadata', async ({ name, format }) => {
    const result = {
      baseVersionId: 'upload-v1',
      selectedVersionId: 'upload-v2',
      lines: [
        {
          kind: 'removed' as const,
          oldLineNumber: 1,
          segments: [
            { kind: 'context' as const, text: 'Sub title ' },
            { kind: 'removed' as const, text: 'two' }
          ]
        },
        {
          kind: 'added' as const,
          newLineNumber: 1,
          segments: [
            { kind: 'context' as const, text: 'Sub title ' },
            { kind: 'added' as const, text: 'three' }
          ]
        }
      ]
    }
    window.api.managedFileVersions.diffText = vi.fn().mockResolvedValue({ ok: true, value: result })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...managedUploadItem, name, title: name, format }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
    })
    await click(container.querySelector(`[aria-label="Compare ${name} with its source version"]`))
    await act(async () => {
      await Promise.resolve()
    })

    expect(diffContentSpy).toHaveBeenLastCalledWith({ result, format, name })
  })
})

afterEach(() => {
  act(() => root.unmount())
  previewLeaveGuards.clear()
  container.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('PreviewFileSurface Provenance entry', () => {
  it('refreshes a restored path-only Artifact identity before retrying its preview', async () => {
    const legacyPath = String.raw`C:\stale\report.md`
    const legacyItem: PreviewFileItem = {
      id: 'legacy-artifact-id',
      projectId: 'project-1',
      sessionId: 'session-1',
      type: 'file',
      title: legacyPath,
      name: legacyPath,
      path: legacyPath,
      format: 'markdown',
      source: 'artifact'
    }
    const resolveFile = vi.fn().mockResolvedValue({
      id: 'canonical-artifact-id',
      source: 'artifact',
      sourceFileId: 'canonical-artifact-id',
      sourceVersionId: 'version-3',
      projectId: 'project-1',
      sessionId: 'session-1',
      name: 'report.md',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3',
      mimeType: 'text/markdown',
      size: 42,
      mtimeMs: 3,
      sortAtMs: 3
    })
    window.api.projectFiles = { resolveFile } as unknown as typeof window.api.projectFiles
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)

    await act(async () => {
      root.render(<PreviewFileSurface item={legacyItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
    })

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry managed preview'
      ) ?? null
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(resolveFile).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'session-1',
      source: 'artifact',
      fileIdHint: 'legacy-artifact-id',
      identityHint: 'legacy',
      name: 'report.md'
    })
    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      id: 'legacy-artifact-id',
      artifactId: 'canonical-artifact-id',
      managedFileId: 'canonical-artifact-id',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3'
    })
  })

  it('does not pin a lineage-derived head while refreshing an unpinned Artifact', async () => {
    const legacyItem: PreviewFileItem = {
      ...item,
      id: 'legacy-preview-id',
      projectId: 'project-1',
      managedFileId: undefined,
      selectedVersionId: undefined,
      versionNumber: undefined
    }
    const resolveFile = vi.fn().mockResolvedValue({
      id: 'artifact-1',
      source: 'artifact',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-3',
      projectId: 'project-1',
      sessionId: 'session-1',
      name: 'sin.png',
      path: 'artifact-version:project-1/session-1/artifact-1/version-3',
      mimeType: 'image/png',
      size: 24,
      mtimeMs: 3,
      sortAtMs: 3
    })
    window.api.projectFiles = { resolveFile } as unknown as typeof window.api.projectFiles
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)

    await act(async () => {
      root.render(<PreviewFileSurface item={legacyItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await vi.waitFor(() =>
      expect(previewContentSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          item: expect.objectContaining({ selectedVersionId: 'version-2' })
        })
      )
    )

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry managed preview'
      ) ?? null
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      id: 'legacy-preview-id',
      managedFileId: 'artifact-1',
      path: 'artifact-version:project-1/session-1/artifact-1/version-3'
    })
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('selectedVersionId')
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('versionNumber')
  })

  it('ignores a stale retry lookup after the user selects another Artifact version', async () => {
    const legacyItem: PreviewFileItem = {
      id: 'legacy-artifact-id',
      projectId: 'project-1',
      sessionId: 'session-1',
      type: 'file',
      title: 'report.md',
      name: 'report.md',
      path: '/stale/report.md',
      format: 'markdown',
      source: 'artifact'
    }
    const resolvedFile = {
      id: 'canonical-artifact-id',
      source: 'artifact' as const,
      sourceFileId: 'canonical-artifact-id',
      sourceVersionId: 'version-3',
      projectId: 'project-1',
      sessionId: 'session-1',
      name: 'report.md',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3',
      mimeType: 'text/markdown',
      size: 42,
      mtimeMs: 3,
      sortAtMs: 3
    }
    let finishResolve: ((value: typeof resolvedFile) => void) | undefined
    const resolveFile = vi.fn(
      () =>
        new Promise<typeof resolvedFile>((resolve) => {
          finishResolve = resolve
        })
    )
    window.api.projectFiles = { resolveFile } as unknown as typeof window.api.projectFiles
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)

    await act(async () => {
      root.render(<PreviewFileSurface item={legacyItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
    })
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry managed preview'
      ) ?? null
    )
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertItem(
        {
          ...legacyItem,
          artifactId: 'canonical-artifact-id',
          managedFileId: 'canonical-artifact-id',
          selectedVersionId: 'version-2',
          versionNumber: 2,
          path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-2'
        },
        true
      )
      await Promise.resolve()
    })
    await act(async () => {
      finishResolve?.(resolvedFile)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: 'version-2',
      versionNumber: 2,
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-2'
    })
  })

  it('ignores a stale retry lookup after the preview identity changes and returns', async () => {
    const legacyItem: PreviewFileItem = {
      id: 'legacy-artifact-id',
      projectId: 'project-1',
      sessionId: 'session-1',
      type: 'file',
      title: 'report.md',
      name: 'report.md',
      path: '/stale/report.md',
      format: 'markdown',
      source: 'artifact'
    }
    const resolvedFile = {
      id: 'canonical-artifact-id',
      source: 'artifact' as const,
      sourceFileId: 'canonical-artifact-id',
      sourceVersionId: 'version-3',
      projectId: 'project-1',
      sessionId: 'session-1',
      name: 'report.md',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3',
      size: 42,
      sortAtMs: 3
    }
    let finishResolve: ((value: typeof resolvedFile) => void) | undefined
    const resolveFile = vi.fn(
      () =>
        new Promise<typeof resolvedFile>((resolve) => {
          finishResolve = resolve
        })
    )
    window.api.projectFiles = { resolveFile } as unknown as typeof window.api.projectFiles
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)

    await act(async () => {
      root.render(<PreviewFileSurface item={legacyItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
    })
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry managed preview'
      ) ?? null
    )
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertItem(
        {
          ...legacyItem,
          artifactId: 'canonical-artifact-id',
          managedFileId: 'canonical-artifact-id',
          selectedVersionId: 'version-2',
          versionNumber: 2,
          path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-2'
        },
        true
      )
      await Promise.resolve()
    })
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertItem(legacyItem, true)
      await Promise.resolve()
    })
    await act(async () => {
      finishResolve?.(resolvedFile)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject(legacyItem)
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('artifactId')
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('managedFileId')
  })

  it('ignores a retry lookup started before a retained preview closes and reopens', async () => {
    const legacyItem: PreviewFileItem = {
      id: 'legacy-artifact-id',
      projectId: 'project-1',
      sessionId: 'session-1',
      type: 'file',
      title: 'report.md',
      name: 'report.md',
      path: '/stale/report.md',
      format: 'markdown',
      source: 'artifact'
    }
    const resolvedFile = {
      id: 'canonical-artifact-id',
      source: 'artifact' as const,
      sourceFileId: 'canonical-artifact-id',
      sourceVersionId: 'version-3',
      projectId: 'project-1',
      sessionId: 'session-1',
      name: 'report.md',
      path: 'artifact-version:project-1/session-1/canonical-artifact-id/version-3',
      size: 42,
      sortAtMs: 3
    }
    let finishResolve: ((value: typeof resolvedFile) => void) | undefined
    const resolveFile = vi.fn(
      () =>
        new Promise<typeof resolvedFile>((resolve) => {
          finishResolve = resolve
        })
    )
    window.api.projectFiles = { resolveFile } as unknown as typeof window.api.projectFiles
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)

    await act(async () => {
      root.render(<PreviewFileSurface item={legacyItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
    })
    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry managed preview'
      ) ?? null
    )
    await act(async () => {
      usePreviewWorkbenchStore.getState().removeItem(legacyItem.id)
      root.render(
        <PreviewFileSurface
          item={legacyItem}
          onClose={vi.fn()}
          workbenchConnected
          retryResolutionEnabled={false}
        />
      )
      await Promise.resolve()
    })
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(legacyItem)
      root.render(
        <PreviewFileSurface
          item={legacyItem}
          onClose={vi.fn()}
          workbenchConnected
          retryResolutionEnabled
        />
      )
      await Promise.resolve()
    })
    await act(async () => {
      finishResolve?.(resolvedFile)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject(legacyItem)
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('artifactId')
    expect(usePreviewWorkbenchStore.getState().items[0]).not.toHaveProperty('managedFileId')
  })

  it('keeps a default managed Artifact preview on its logical DB head', async () => {
    const managedArtifact = {
      ...item,
      managedFileId: 'artifact-1',
      projectId: 'project-1',
      selectedVersionId: undefined,
      versionNumber: undefined,
      path: '/stale/managed-file-projection.png'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={managedArtifact} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({
          managedFileId: 'artifact-1',
          path: '/stale/managed-file-projection.png',
          selectedVersionId: undefined
        })
      })
    )
    expect(container.querySelector('[aria-label="Next Artifact version"]')).toBeNull()
  })

  it('opens and closes Provenance from the full-screen preview header', async () => {
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={item}
          provenanceEntry="leading"
          tooltipClassName="z-[70]"
          onClose={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    await click(container.querySelector('[aria-label="Open Provenance for sin.png"]'))

    expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.classList.contains('hidden')
    ).toBe(true)
    expect(provenancePanelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'artifact-1',
          selectedVersionId: 'version-1',
          versionNumber: 1
        }),
        projectId: 'project-1',
        tooltipClassName: 'z-[70]'
      })
    )

    await click(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Close Provenance'
      ) ?? null
    )

    expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('does not open the Provenance tooltip on programmatic focus', async () => {
    // The preview dialog auto-focuses this first header button on open; the tooltip must stay
    // closed unless real keyboard focus (":focus-visible") lands on the trigger.
    await act(async () => {
      root.render(<PreviewFileSurface item={item} provenanceEntry="trailing" onClose={vi.fn()} />)
    })
    const trigger = container.querySelector<HTMLElement>(
      '[aria-label="Open Provenance for sin.png"]'
    )
    if (!trigger) throw new Error('Provenance trigger did not render')

    await act(async () => trigger.focus())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350))
    })

    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
  })

  it('opens Literature directly from an Artifact Version that cites references', async () => {
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [{ ...descriptor, hasLiterature: true }, secondDescriptor]
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="artifact-literature-entry"]'
    )
    expect(entry).not.toBeNull()
    await click(entry)

    expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
    expect(provenancePanelSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ initialTab: 'sources' })
    )
  })

  it('docks Provenance by preview width, preserves the document, and respects dismissal', async () => {
    let resizePreview: (width: number) => void = () => undefined
    const OriginalResizeObserver = globalThis.ResizeObserver
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element): void {
          if (target.getAttribute('data-testid') === 'preview-file-root') {
            resizePreview = (width) =>
              this.callback(
                [{ target, contentRect: { width } } as ResizeObserverEntry],
                this as unknown as ResizeObserver
              )
          }
        }
        unobserve(): void {
          /* no-op measurement stub */
        }
        disconnect(): void {
          /* no-op measurement stub */
        }
      }
    )
    try {
      await act(async () =>
        root.render(<PreviewFileSurface item={item} onClose={vi.fn()} provenanceEntry="leading" />)
      )
      const content = container.querySelector('[data-testid="preview-content"]')
      expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
      await act(async () => resizePreview(900))
      expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="preview-content"]')).toBe(content)
      const separator = container.querySelector<HTMLElement>(
        '[aria-label="Resize provenance panel"]'
      )!
      expect(separator.getAttribute('aria-hidden')).toBe('false')
      const capturePointer = vi.spyOn(separator, 'setPointerCapture')
      const pointerDown = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
      Object.defineProperty(pointerDown, 'pointerId', { value: 17 })
      await act(async () => separator.dispatchEvent(pointerDown))
      expect(capturePointer).toHaveBeenCalledWith(17)
      await act(async () =>
        separator.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
      )
      capturePointer.mockRestore()
      await act(async () => resizePreview(600))
      expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
      expect(container.querySelector('[data-testid="preview-content"]')).toBe(content)
      await act(async () => resizePreview(900))
      await click(container.querySelector('[data-testid="provenance-panel"] button'))
      await act(async () => {
        resizePreview(600)
      })
      await act(async () => {
        resizePreview(900)
      })
      expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
      await click(container.querySelector('[aria-label="Open Provenance for sin.png"]'))
      expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
    } finally {
      vi.stubGlobal('ResizeObserver', OriginalResizeObserver)
    }
  })

  it('shows Literature for a managed projection of an Artifact Version', async () => {
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [{ ...descriptor, hasLiterature: true }]
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, managedFileId: 'artifact-1', selectedVersionId: undefined }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="artifact-literature-entry"]')).not.toBeNull()
  })

  it('does not show the Literature entry when the selected Version has no manifest', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="artifact-literature-entry"]')).toBeNull()
  })

  it('restores each workbench tab view after its file surface unmounts', async () => {
    const store = usePreviewWorkbenchStore.getState()
    store.upsertAndActivateItem(item)
    const other = { ...item, id: 'artifact-2', artifactId: 'artifact-2', title: 'other.png' }
    const show = async (next: PreviewFileItem): Promise<void> => {
      await act(async () => {
        store.upsertAndActivateItem(next)
        root.render(
          <PreviewFileSurface
            key={next.id}
            item={next}
            workbenchConnected
            provenanceEntry="leading"
            onClose={vi.fn()}
          />
        )
      })
    }
    await show(item)
    await click(container.querySelector('[aria-label="Open Provenance for sin.png"]'))
    await act(async () => {
      provenancePanelSpy.mock.lastCall?.[0].onTabChange('reproducibility')
    })
    await show(other)
    expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
    await click(container.querySelector('[aria-label^="Open Provenance for "]'))
    await act(async () => {
      provenancePanelSpy.mock.lastCall?.[0].onTabChange('environment')
    })
    await show(item)
    expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
    expect(provenancePanelSpy.mock.lastCall?.[0].selectedTab).toBe('reproducibility')
    await click(container.querySelector('[data-testid="provenance-panel"] button'))
    await show(other)
    expect(provenancePanelSpy.mock.lastCall?.[0].selectedTab).toBe('environment')
    await show(item)
    expect(container.querySelector('[data-testid="provenance-panel"]')).toBeNull()
  })

  it('does not offer Provenance for uploaded inputs', async () => {
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, id: 'upload-1', artifactId: undefined, source: 'upload' }}
          provenanceEntry="leading"
          onClose={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[aria-label^="Open Provenance"]')).toBeNull()
  })

  it('keeps Provenance open when the selected Artifact version changes', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={item} provenanceEntry="leading" onClose={vi.fn()} />)
    })
    await click(container.querySelector('[aria-label="Open Provenance for sin.png"]'))

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, selectedVersionId: 'version-2', versionNumber: 2 }}
          provenanceEntry="leading"
          onClose={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.classList.contains('hidden')
    ).toBe(true)
  })

  it('hides managed text actions and version navigation for a non-editable image', async () => {
    const managedArtifact = {
      ...item,
      managedFileId: 'artifact-1',
      projectId: 'project-1',
      path: 'artifact-version:project-1/session-1/artifact-1/version-1'
    }
    window.api.managedFileVersions.inspect = vi.fn(async (request) => ({
      ok: true as const,
      value: {
        source: 'artifact' as const,
        projectId: 'project-1',
        fileId: 'artifact-1',
        sessionId: 'session-1',
        displayName: 'sin.png',
        headVersionId: 'version-2',
        selectedVersionId: request.versionId ?? 'version-1',
        versions: [
          {
            id: 'version-1',
            source: 'artifact' as const,
            fileId: 'artifact-1',
            versionNumber: 1,
            displayName: 'sin.png',
            originKind: 'agent_generated' as const,
            basedOnVersionId: null,
            contentType: 'image/png',
            sizeBytes: 12,
            checksum: 'checksum-1',
            createdAt: descriptor.createdAt
          },
          {
            id: 'version-2',
            source: 'artifact' as const,
            fileId: 'artifact-1',
            versionNumber: 2,
            displayName: 'sin.png',
            originKind: 'user_edit' as const,
            basedOnVersionId: 'version-1',
            contentType: 'image/png',
            sizeBytes: 18,
            checksum: 'checksum-2',
            createdAt: secondDescriptor.createdAt
          }
        ],
        canEdit: false,
        canDiff: true
      }
    }))

    await act(async () => {
      root.render(<PreviewFileSurface item={managedArtifact} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Edit sin.png"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Compare sin.png with its source version"]')
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="managed-preview-version-navigation"] > span')
    ).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Download options for sin.png"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Close preview of sin.png"]')).not.toBeNull()
  })

  it('hides legacy Artifact version navigation for a non-editable image', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Download sin.png"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Close preview of sin.png"]')).not.toBeNull()
  })

  it('keeps legacy Artifact version navigation for an editable Markdown file', async () => {
    const markdownDescriptor = { ...descriptor, name: 'report.md' }
    window.api.artifacts.getLineage = vi.fn().mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'report.md',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Report' },
      versions: [markdownDescriptor, { ...secondDescriptor, name: 'report.md' }]
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, title: 'report.md', name: 'report.md', format: 'markdown' }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).not.toBeNull()
    expect(container.querySelector('[aria-label="Edit report.md"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('keeps a failed lineage load visible and retryable without hiding the preview', async () => {
    const markdownItem = {
      ...item,
      title: 'report.md',
      name: 'report.md',
      format: 'markdown' as const
    }
    window.api.artifacts.getLineage = vi
      .fn()
      .mockRejectedValueOnce(new Error('lineage unavailable'))
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'report.md',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [
          { ...descriptor, name: 'report.md' },
          { ...secondDescriptor, name: 'report.md' }
        ]
      })

    await act(async () => {
      root.render(<PreviewFileSurface item={markdownItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const alert = container.querySelector<HTMLElement>('[role="alert"]')
    const retry = [...(alert?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Retry'
    )
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Next Artifact version"]')).toBeNull()
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('Could not load version history.')
    expect(retry).not.toBeUndefined()

    await click(retry ?? null)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Next Artifact version"]')).not.toBeNull()
  })

  it('refreshes a stale lineage when a GENERATED click selects a newly finalized version', async () => {
    const getLineage = vi
      .fn()
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'sin.png',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [descriptor, secondDescriptor]
      })
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'sin.png',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [descriptor, secondDescriptor, thirdDescriptor]
      })
    window.api.artifacts.getLineage = getLineage
    const versionTwoItem = {
      ...item,
      selectedVersionId: 'version-2',
      versionNumber: 2,
      path: 'artifact-version:project-1/session-1/artifact-1/version-2'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={versionTwoItem} onClose={vi.fn()} workbenchConnected />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).toBeNull()

    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem({
        ...versionTwoItem,
        selectedVersionId: 'version-3',
        versionNumber: 3,
        path: 'artifact-version:project-1/session-1/artifact-1/version-3'
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedVersionId: 'version-3',
      versionNumber: 3
    })
    expect(getLineage).toHaveBeenCalledTimes(2)
    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).toBeNull()
    expect(previewContentSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        item: expect.objectContaining({
          selectedVersionId: 'version-3',
          versionNumber: 3,
          path: 'artifact-version:project-1/session-1/artifact-1/version-3'
        })
      })
    )
  })

  it('refreshes image lineage without exposing non-editable version navigation', async () => {
    const getLineage = vi
      .fn()
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'sin.png',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [descriptor, secondDescriptor]
      })
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'sin.png',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [descriptor, secondDescriptor, thirdDescriptor]
      })
    window.api.artifacts.getLineage = getLineage
    const session: ChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Sine',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      artifacts: [],
      filesRevision: 1,
      createdAt: 1,
      updatedAt: 1
    }
    useSessionStore.setState({ sessions: [session], selectedSessionId: session.id })
    const versionTwoItem = {
      ...item,
      selectedVersionId: 'version-2',
      versionNumber: 2,
      path: 'artifact-version:project-1/session-1/artifact-1/version-2'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={versionTwoItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).toBeNull()

    await act(async () => {
      useSessionStore.setState({
        sessions: [{ ...session, filesRevision: 2, updatedAt: 2 }]
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getLineage).toHaveBeenCalledTimes(2)
    expect(
      container.querySelector('[data-testid="artifact-preview-version-navigation"]')
    ).toBeNull()
    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
  })

  it('opens its menu above an expanded preview modal', async () => {
    await act(async () => {
      root.render(
        <OverlayLayerProvider value={80}>
          <section role="dialog" style={{ zIndex: 80 }}>
            <PreviewFileSurface item={item} onClose={vi.fn()} />
          </section>
        </OverlayLayerProvider>
      )
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    const dialog = container.querySelector('[role="dialog"]')
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu).not.toBeNull()
    expect(menu?.textContent).toContain('Provenance')
    expect(overlayZIndex(menu!)).toBeGreaterThan(overlayZIndex(dialog!))
  })
})

describe('PreviewFileSurface PDF context action matrix', () => {
  const pdfItem: PreviewFileItem = {
    ...item,
    projectId: 'project-1',
    managedFileId: 'artifact-1',
    title: 'paper.pdf',
    name: 'paper.pdf',
    path: 'artifact-version:project-1/session-1/artifact-1/version-1',
    format: 'pdf'
  }

  const linkedPdfContext = {
    version: 1 as const,
    bindings: [
      {
        version: 1 as const,
        bindingId: 'binding-1',
        sourceKind: 'artifact-version' as const,
        sourceFileId: 'artifact-1',
        sourceVersionId: 'version-1',
        sourceSessionId: 'session-1',
        name: 'paper.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 12,
        checksum: 'checksum-1',
        linkedAt: 1
      }
    ]
  }

  it.each([false, true])(
    'hides PDF context actions in imported history (already linked: %s)',
    async (linked) => {
      selectPdfContextSession(linked ? linkedPdfContext : undefined)
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          packageOrigin: {
            importId: 'import-1',
            sourceProjectId: 'source-project',
            sourceSessionId: 'source-session',
            importedAt: 1,
            manifestChecksum: 'a'.repeat(64)
          }
        }))
      }))
      const { linkPdfContext, unlinkPdfContext } = installPdfContextApi()
      await act(async () => {
        root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
        await Promise.resolve()
      })
      expect(container.textContent).not.toContain('Read with agent')
      expect(container.textContent).not.toContain('Remove PDF from context')
      expect(linkPdfContext).not.toHaveBeenCalled()
      expect(unlinkPdfContext).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions[0].runtimeContext?.pdfContext).toEqual(
        linked ? linkedPdfContext : undefined
      )
    }
  )

  it('adds an Artifact PDF Version to the active Session context from the header action', async () => {
    selectPdfContextSession()
    const { linkPdfContext } = installPdfContextApi()
    const focusListener = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusListener)

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    expect(container.querySelector('[data-testid="pdf-context-status"]')).toBeNull()
    await clickHeaderAction('Read with agent')

    expect(linkPdfContext).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'active-session',
      expectedRevision: 3,
      sources: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1'
        }
      ]
    })
    // Linking is "Read with agent": the composer takes focus so the user can ask immediately.
    expect(focusListener).toHaveBeenCalled()
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focusListener)
  })

  it('opens a Reading Literature PDF without an Artifact version error', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'FILE_NOT_FOUND', message: 'Managed Artifact was not found.' }
    })
    const readingItem = createPreviewFileItemFromPdfContext(
      {
        version: 1,
        bindingId: 'literature-binding',
        sourceKind: 'literature-attachment-version',
        sourceFileId: 'attachment-1',
        sourceVersionId: 'attachment-version-1',
        name: 'paper.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4096,
        checksum: 'pdf-checksum',
        linkedAt: 1
      },
      'project-1'
    )
    await act(async () => {
      root.render(<PreviewFileSurface item={readingItem} onClose={vi.fn()} />)
    })

    expect(container.querySelector('[data-testid="preview-content"]')).not.toBeNull()
    const download = container.querySelector<HTMLButtonElement>('[aria-label="Download paper.pdf"]')
    expect.soft(download?.disabled).toBe(false)
    expect.soft(container.textContent).not.toContain('Managed Artifact was not found.')
    expect.soft(window.api.managedFileVersions.inspect).not.toHaveBeenCalled()
    await click(download)
    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'literature',
      path: readingItem.path,
      suggestedName: 'paper.pdf'
    })
  })

  it.each([undefined, 'literature-attachment-1'])(
    'adds an immutable Literature PDF Version to the active Session context (file identity: %s)',
    async (managedFileId) => {
      selectPdfContextSession()
      const { linkPdfContext } = installPdfContextApi()
      const literaturePdf: PreviewFileItem = {
        ...pdfItem,
        id: 'literature-version:attachment-version-1',
        managedFileId,
        sessionId: '__literature__',
        path: 'literature-attachment-version:attachment-version-1',
        source: 'literature',
        artifactId: undefined,
        selectedVersionId: undefined
      }

      await act(async () => {
        root.render(<PreviewFileSurface item={literaturePdf} onClose={vi.fn()} />)
        await Promise.resolve()
      })
      await clickHeaderAction('Read with agent')

      expect(linkPdfContext).toHaveBeenCalledWith({
        projectId: 'project-1',
        sessionId: 'active-session',
        expectedRevision: 3,
        sources: [
          {
            sourceKind: 'literature-attachment-version',
            ...(managedFileId ? { sourceFileId: managedFileId } : {}),
            sourceVersionId: 'attachment-version-1'
          }
        ]
      })
    }
  )

  it('hides Reading context controls when the preview owner disables them', async () => {
    selectPdfContextSession()
    installPdfContextApi()

    await act(async () => {
      root.render(
        <PreviewFileSurface item={pdfItem} allowReadingContext={false} onClose={vi.fn()} />
      )
      await Promise.resolve()
    })

    expect(container.querySelector('[data-testid="pdf-context-action"]')).toBeNull()
    act(() => {
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    await act(async () => Promise.resolve())
    expect(document.body.querySelector('[data-testid="pdf-preview-context-menu"]')).toBeNull()
  })

  it.each([false, true])(
    'hides the single-page PDF header entry (Library: %s)',
    async (library) => {
      pdfPageReport.enabled = false
      selectPdfContextSession()
      installPdfContextApi()
      const render = async (item: PreviewFileItem): Promise<void> => {
        await act(async () => {
          root.render(
            <PreviewFileSurface
              item={item}
              onReadWithAgent={library ? vi.fn() : undefined}
              onClose={vi.fn()}
            />
          )
        })
      }
      const reportPages = (pageCount: number): void => {
        const props = previewContentSpy.mock.calls.at(-1)?.[0]
        expect(props.onPdfReadingPositionChange).toBeTypeOf('function')
        act(() => props.onPdfReadingPositionChange({ pageNumber: 1, pageCount }))
      }
      const headerAction = (): Element | null =>
        container.querySelector('[data-testid="pdf-context-action"]')

      await render(pdfItem)
      expect(headerAction()).toBeNull()
      reportPages(1)
      expect(headerAction()).toBeNull()
      expect(usePreviewWorkbenchStore.getState().pdfReadingPositionByBindingId).toEqual({})

      await render({ ...pdfItem, selectedVersionId: 'another-version' })
      expect(headerAction()).toBeNull()
      reportPages(2)
      expect(headerAction()?.textContent).toContain('Read with agent')

      await render({ ...pdfItem, id: 'another-pdf', path: 'another.pdf' })
      expect(headerAction()).toBeNull()
      reportPages(1)
      expect(headerAction()).toBeNull()
    }
  )

  it.each([false, true])('gates Add to Literature for package PDFs (%s)', async (packageOrigin) => {
    selectPdfContextSession()
    installPdfContextApi()
    vi.mocked(window.api.managedFileVersions.inspect).mockResolvedValue({
      ok: true,
      value: {
        ...managedInspect,
        displayName: 'paper.pdf',
        versions: managedInspect.versions.map((version) => ({
          ...version,
          displayName: 'paper.pdf',
          contentType: 'application/pdf'
        }))
      }
    })
    useSessionStore.setState((state) => ({
      sessions: [
        ...state.sessions,
        {
          ...state.sessions[0],
          id: 'session-1',
          ...(packageOrigin ? { packageOrigin: {} } : {})
        } as ChatSession
      ]
    }))
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...managedUploadItem, name: 'paper.pdf', title: 'paper.pdf', format: 'pdf' }}
          onClose={vi.fn()}
        />
      )
    })
    act(() => {
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    await act(async () => Promise.resolve())
    const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
    expect(menu).not.toBeNull()
    expect(menu?.textContent?.includes('Add to Literature')).toBe(!packageOrigin)
    expect(menu?.textContent).toContain('Download')
  })

  it.each([undefined, 1, 2])(
    'gates the PDF content-menu reading entry for %s pages',
    async (pageCount) => {
      pdfPageReport.enabled = false
      selectPdfContextSession()
      installPdfContextApi()
      await act(async () => {
        root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      })
      if (pageCount !== undefined) {
        act(() => {
          previewContentSpy.mock.calls.at(-1)?.[0].onPdfReadingPositionChange({
            pageNumber: 1,
            pageCount
          })
        })
      }
      act(() => {
        container
          .querySelector('[data-testid="preview-file-content-surface"]')
          ?.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 })
          )
      })
      await act(async () => Promise.resolve())
      const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
      expect(menu).not.toBeNull()
      expect(menu?.textContent?.includes('Read with agent')).toBe(pageCount === 2)
      expect(menu?.textContent).toContain('Download')
    }
  )

  it('keeps the content-menu removal action for a linked single-page PDF', async () => {
    selectPdfContextSession(linkedPdfContext)
    const { unlinkPdfContext } = installPdfContextApi()
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })
    act(() => {
      previewContentSpy.mock.calls
        .at(-1)?.[0]
        .onPdfReadingPositionChange({ pageNumber: 1, pageCount: 1 })
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    await act(async () => Promise.resolve())
    await clickMenuItem('Remove PDF from context')
    expect(unlinkPdfContext).toHaveBeenCalledWith(
      expect.objectContaining({ bindingId: 'binding-1' })
    )
  })

  it('retains the removal control for an already linked single-page PDF', async () => {
    selectPdfContextSession(linkedPdfContext)
    const { unlinkPdfContext } = installPdfContextApi()
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })
    act(() => {
      previewContentSpy.mock.calls.at(-1)?.[0].onPdfReadingPositionChange({
        pageNumber: 1,
        pageCount: 1
      })
    })
    await openMenu(container.querySelector('[data-testid="pdf-context-status"]'))
    await clickMenuItem('Remove PDF from context')
    expect(unlinkPdfContext).toHaveBeenCalled()
  })

  it('lets a Library preview supply its own Read with agent action without linking a Session', async () => {
    selectPdfContextSession()
    const direct = installPdfContextApi()
    const onReadWithAgent = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={pdfItem}
          allowReadingContext={false}
          onReadWithAgent={onReadWithAgent}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
    })
    await clickHeaderAction('Read with agent')

    expect(onReadWithAgent).toHaveBeenCalledWith(expect.objectContaining({ id: pdfItem.id }))
    expect(direct.linkPdfContext).not.toHaveBeenCalled()
  })

  it('routes active-Session link and unlink actions through the Composer Reading history port', async () => {
    selectPdfContextSession()
    const direct = installPdfContextApi()
    const onLinkReadingContext = vi.fn().mockResolvedValue(undefined)
    const onUnlinkReadingContext = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={pdfItem}
          onClose={vi.fn()}
          onLinkReadingContext={onLinkReadingContext}
          onUnlinkReadingContext={onUnlinkReadingContext}
        />
      )
      await Promise.resolve()
    })
    await clickHeaderAction('Read with agent')

    expect(onLinkReadingContext).toHaveBeenCalledWith({
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1'
    })
    expect(direct.linkPdfContext).not.toHaveBeenCalled()

    selectPdfContextSession(linkedPdfContext)
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={pdfItem}
          onClose={vi.fn()}
          onLinkReadingContext={onLinkReadingContext}
          onUnlinkReadingContext={onUnlinkReadingContext}
        />
      )
      await Promise.resolve()
    })
    await openMenu(container.querySelector('[data-testid="pdf-context-status"]'))
    await clickMenuItem('Remove PDF from context')

    expect(onUnlinkReadingContext).toHaveBeenCalledWith('binding-1')
    expect(direct.unlinkPdfContext).not.toHaveBeenCalled()
  })

  it('puts the PDF-only action above the ordered shared preview actions', async () => {
    selectPdfContextSession()
    const { linkPdfContext } = installPdfContextApi()
    const onOpenFullScreen = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface item={pdfItem} onClose={vi.fn()} onOpenFullScreen={onOpenFullScreen} />
      )
      await Promise.resolve()
    })
    const surface = container.querySelector('[data-testid="preview-file-content-surface"]')
    act(() => {
      surface?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 })
      )
    })
    await act(async () => Promise.resolve())

    const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
    const labels = [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].map(
      (entry) => entry.textContent
    )
    expect(labels).toEqual([
      'Read with agent',
      'Provenance',
      'View in context',
      'Open full screen preview',
      'Download',
      'Close'
    ])
    expect(menu?.querySelectorAll('[role="separator"]')).toHaveLength(1)
    expect(menu?.className).toContain('min-w-[9.5rem]')
    expect(menu?.querySelector('[role="menuitem"]')?.className).toContain('h-6')
    await clickMenuItem('Read with agent')

    expect(linkPdfContext).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'active-session',
      expectedRevision: 3,
      sources: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1'
        }
      ]
    })
  })

  it('does not restore preview focus after linking a PDF from the content menu', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    const previousFocusTarget = document.createElement('button')
    document.body.appendChild(previousFocusTarget)
    const focusComposer = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusComposer)

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    previousFocusTarget.focus()
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await clickMenuItem('Read with agent')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const activeElement = document.activeElement
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focusComposer)
    previousFocusTarget.remove()
    expect(focusComposer).toHaveBeenCalledOnce()
    expect(activeElement).not.toBe(previousFocusTarget)
  })

  it('opens the large preview and closes the surface from the PDF context menu', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    const onOpenFullScreen = vi.fn()
    const onClose = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface item={pdfItem} onClose={onClose} onOpenFullScreen={onOpenFullScreen} />
      )
      await Promise.resolve()
    })
    const surface = container.querySelector('[data-testid="preview-file-content-surface"]')
    const openContextMenu = async (): Promise<void> => {
      act(() => {
        surface?.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 })
        )
      })
      await act(async () => Promise.resolve())
    }

    await openContextMenu()
    await clickMenuItem('Open full screen preview')
    expect(onOpenFullScreen).toHaveBeenCalledOnce()

    await openContextMenu()
    await clickMenuItem('Close')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('downloads the PDF from its preview context menu', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    window.api.saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
    window.api.artifacts.getLineage = vi.fn().mockResolvedValue(undefined)

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    act(() => {
      container
        .querySelector('[data-testid="preview-file-content-surface"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 120 }))
    })
    await act(async () => Promise.resolve())
    await clickMenuItem('Download')

    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'artifact-1',
      versionId: 'version-1',
      suggestedName: 'paper.pdf'
    })
  })

  it('keeps the overflow menu for provenance, without the PDF context entry', async () => {
    selectPdfContextSession()
    installPdfContextApi()

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await openMenu(container.querySelector('[aria-label^="File actions for"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(
      [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="separator"]') ?? [])].map(
        (entry) => (entry.getAttribute('role') === 'separator' ? 'separator' : entry.textContent)
      )
    ).toEqual(['Provenance', 'separator', 'View in context'])
  })

  it('keeps the Session context action visible but disabled when an Upload PDF has no immutable Version', async () => {
    selectPdfContextSession()
    installPdfContextApi()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{
            ...pdfItem,
            id: 'upload:legacy-upload-1',
            source: 'upload',
            path: 'legacy/uploads/paper.pdf',
            selectedVersionId: undefined
          }}
          onClose={vi.fn()}
        />
      )
    })

    const action = container.querySelector<HTMLButtonElement>('[data-testid="pdf-context-action"]')
    expect(action?.textContent).toContain('Read with agent')
    expect(action?.disabled).toBe(true)
  })

  it('offers an immutable PDF Version as context before a new Session is created', async () => {
    installPdfContextApi()

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })
    await clickHeaderAction('Read with agent')

    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual({
      kind: 'version',
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      previewItemId: 'artifact-1'
    })
  })

  it('routes removal of draft Reading through the composer owner', async () => {
    installPdfContextApi()
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', {
      kind: 'version',
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      previewItemId: 'artifact-1'
    })
    const onUnlinkReadingContext = vi.fn()
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={pdfItem}
          onClose={vi.fn()}
          onUnlinkReadingContext={onUnlinkReadingContext}
        />
      )
    })
    await openMenu(container.querySelector('[data-testid="pdf-context-status"]'))
    await clickMenuItem('Remove PDF from context')
    expect(onUnlinkReadingContext).toHaveBeenCalledWith('version:artifact-version:version-1')
  })

  it('preserves other draft PDFs when removing one and enforces the three PDF limit', async () => {
    installPdfContextApi()
    const selections = ['1', '2', '3'].map((id) => ({
      kind: 'version' as const,
      sourceKind: 'artifact-version' as const,
      sourceFileId: `artifact-${id}`,
      sourceVersionId: `version-${id}`,
      previewItemId: `artifact-${id}`
    }))
    usePreviewWorkbenchStore
      .getState()
      .setPendingPdfContext('project-1', createPendingPdfContext(selections))
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[data-testid="pdf-context-status"]'))
    await clickMenuItem('Remove PDF from context')
    expect(
      pendingPdfContextSelections(
        usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']
      )
    ).toEqual(selections.slice(1))

    await clickHeaderAction('Read with agent')
    expect(
      pendingPdfContextSelections(
        usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']
      )
    ).toHaveLength(3)
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{
            ...pdfItem,
            id: 'artifact-4',
            managedFileId: 'artifact-4',
            selectedVersionId: 'version-4',
            path: 'artifact-version:project-1/session-1/artifact-4/version-4'
          }}
          onClose={vi.fn()}
        />
      )
    })
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="pdf-context-action"]')?.disabled
    ).toBe(true)
  })

  it('links from the modal to the visible project instead of a stale selected Session', async () => {
    installPdfContextApi()
    useSessionStore.setState({
      selectedSessionId: 'stale-session',
      sessions: [
        {
          id: 'stale-session',
          projectId: 'project-2',
          title: 'Other project',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          runtimeContext: { version: 1, revision: 3, pdfContext: linkedPdfContext },
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })

    expect(container.querySelector('[data-testid="pdf-context-status"]')).toBeNull()
    await clickHeaderAction('Read with agent')
    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual({
      kind: 'version',
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      previewItemId: 'artifact-1'
    })
  })

  it('adds another uploaded PDF Version to the reading context', async () => {
    selectPdfContextSession(linkedPdfContext)
    const { linkPdfContext } = installPdfContextApi()
    const uploadPdf: PreviewFileItem = {
      ...pdfItem,
      id: 'upload-1',
      artifactId: undefined,
      managedFileId: 'upload-1',
      selectedVersionId: undefined,
      source: 'upload',
      path: 'upload-version:project-1/source-session/upload-version-1'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={uploadPdf} onClose={vi.fn()} />)
    })
    await clickHeaderAction('Read with agent')

    expect(linkPdfContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: [
          {
            sourceKind: 'upload-version',
            sourceFileId: 'upload-1',
            sourceVersionId: 'upload-version-1'
          }
        ]
      })
    )
  })

  it('offers a PDF context action for a staged upload in a new Session', async () => {
    installPdfContextApi()
    // The composer's new-conversation draft currently holds this attachment.
    usePreviewWorkbenchStore.setState({ draftStagedUploadIds: ['staged-pdf'] })
    const stagedPdf: PreviewFileItem = {
      ...pdfItem,
      id: 'upload:staged-pdf',
      artifactId: undefined,
      selectedVersionId: undefined,
      sessionId: '.pending',
      source: 'upload',
      path: '/managed/.pending/staged-pdf/paper.pdf'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={stagedPdf} onClose={vi.fn()} />)
    })

    expect(container.querySelector('[data-testid="pdf-context-action"]')?.textContent).toContain(
      'Read with agent'
    )
    await clickHeaderAction('Read with agent')
    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual({
      kind: 'staged-upload',
      attachmentId: 'staged-pdf',
      previewItemId: 'upload:staged-pdf'
    })
    expect(container.querySelector('[data-testid="pdf-context-status"]')?.textContent).toContain(
      'In session context'
    )
  })

  it('refuses a staged upload whose attachment is no longer in the draft', async () => {
    installPdfContextApi()
    // The preview tab outlived its composer attachment: the draft's staged id list stays empty,
    // so a pending selection would point at an upload no send could finalize.
    const stagedPdf: PreviewFileItem = {
      ...pdfItem,
      id: 'upload:staged-pdf',
      artifactId: undefined,
      selectedVersionId: undefined,
      sessionId: '.pending',
      source: 'upload',
      path: '/managed/.pending/staged-pdf/paper.pdf'
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={stagedPdf} onClose={vi.fn()} />)
    })

    const action = container.querySelector<HTMLButtonElement>('[data-testid="pdf-context-action"]')
    expect(action?.textContent).toContain('Read with agent')
    expect(action?.disabled).toBe(true)
    await click(action ?? null)
    expect(
      usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']
    ).toBeUndefined()
  })

  it('removes the PDF context from the linked status pill menu', async () => {
    selectPdfContextSession(linkedPdfContext)
    const { unlinkPdfContext } = installPdfContextApi()
    const focusListener = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusListener)

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    const statusPill = container.querySelector('[data-testid="pdf-context-status"]')
    expect(statusPill?.textContent).toContain('In session context')
    await openMenu(statusPill)
    await clickMenuItem('Remove PDF from context')

    expect(unlinkPdfContext).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'active-session',
      expectedRevision: 3,
      bindingId: 'binding-1'
    })
    // Removing the context is not a reading entry point, so the composer is not focused.
    expect(focusListener).not.toHaveBeenCalled()
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focusListener)
  })

  it('keeps the linked PDF viewport position in transient renderer state', async () => {
    selectPdfContextSession(linkedPdfContext)

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    const props = previewContentSpy.mock.calls.at(-1)?.[0] as {
      onPdfReadingPositionChange?: (position: { pageNumber: number; pageCount: number }) => void
    }
    act(() => props.onPdfReadingPositionChange?.({ pageNumber: 7, pageCount: 14 }))

    expect(usePreviewWorkbenchStore.getState().pdfReadingPositionByBindingId).toEqual({
      'binding-1': { pageNumber: 7, pageCount: 14 }
    })
  })

  it('routes confirmed body areas by binding and rejects callbacks from an earlier scope', async () => {
    selectPdfContextSession(linkedPdfContext)
    usePreviewWorkbenchStore.getState().setPdfProseRegionsScope('branch-a')
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    const oldProps = previewContentSpy.mock.calls.at(-1)![0]
    const regions = [{ page: 1, left: 0.1, top: 0.1, right: 0.9, bottom: 0.9, split: 0.5 }]
    expect(oldProps.onPdfProseRegionsChange).toBeTypeOf('function')
    act(() => oldProps.onPdfProseRegionsChange(regions))
    expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toEqual({
      'binding-1': regions
    })
    expect(previewContentSpy.mock.calls.at(-1)![0].pdfProseRegions).toEqual(regions)
    act(() => usePreviewWorkbenchStore.getState().setPdfProseRegionsScope('branch-b'))
    const nextProps = previewContentSpy.mock.calls.at(-1)![0]
    expect(nextProps.pdfProseRegions).toBeUndefined()
    expect(nextProps.pdfProseRegionIdentityKey).not.toBe(oldProps.pdfProseRegionIdentityKey)
    act(() => oldProps.onPdfProseRegionsChange(regions))
    expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toEqual({})
    act(() => nextProps.onPdfProseRegionsChange([]))
    expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toEqual({
      'binding-1': []
    })
  })

  it('does not offer body configuration before linking or for a single-page PDF', async () => {
    selectPdfContextSession()
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    expect(previewContentSpy.mock.calls.at(-1)![0].onPdfProseRegionsChange).toBeUndefined()
    selectPdfContextSession(linkedPdfContext)
    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
    })
    act(() =>
      previewContentSpy.mock.calls
        .at(-1)![0]
        .onPdfReadingPositionChange({ pageNumber: 1, pageCount: 1 })
    )
    expect(previewContentSpy.mock.calls.at(-1)![0].onPdfProseRegionsChange).toBeUndefined()
  })

  it('disables the PDF context action while its command is pending', async () => {
    selectPdfContextSession()
    let resolveLink: ((value: { version: 1; revision: number }) => void) | undefined
    const { linkPdfContext } = installPdfContextApi()
    linkPdfContext.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLink = resolve
      })
    )

    await act(async () => {
      root.render(<PreviewFileSurface item={pdfItem} onClose={vi.fn()} />)
      await Promise.resolve()
    })
    await clickHeaderAction('Read with agent')

    const pendingButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="pdf-context-action"]'
    )
    expect(pendingButton?.disabled).toBe(true)
    expect(linkPdfContext).toHaveBeenCalledOnce()

    await act(async () => {
      resolveLink?.({ version: 1, revision: 4 })
      await Promise.resolve()
    })
  })

  it('uses a Notebook input only when its immutable Version identity parses', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    const notebookPdf: PreviewFileItem = {
      ...pdfItem,
      id: 'notebook-input-1',
      artifactId: undefined,
      selectedVersionId: undefined,
      source: 'notebook-input',
      path: createNotebookInputPreviewKey({
        projectId: 'project-1',
        sourceKind: 'upload-version',
        sourceFileId: 'upload-1',
        inputFileVersionId: 'notebook-upload-version-1'
      })
    }

    await act(async () => {
      root.render(<PreviewFileSurface item={notebookPdf} onClose={vi.fn()} />)
    })
    await clickHeaderAction('Read with agent')
    expect(window.api.sessions.linkPdfContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: [
          {
            sourceKind: 'upload-version',
            sourceFileId: 'upload-1',
            sourceVersionId: 'notebook-upload-version-1'
          }
        ]
      })
    )

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...notebookPdf, path: 'notebook-input:invalid' }}
          onClose={vi.fn()}
        />
      )
    })
    const unavailableAction = container.querySelector<HTMLButtonElement>(
      '[data-testid="pdf-context-action"]'
    )
    expect(unavailableAction?.textContent).toContain('Read with agent')
    expect(unavailableAction?.disabled).toBe(true)
  })

  it('does not offer PDF context actions for local files', async () => {
    selectPdfContextSession()
    installPdfContextApi()
    setupLocalApi()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...pdfItem, id: 'local-pdf', source: 'local', path: '/tmp/paper.pdf' }}
          onClose={vi.fn()}
        />
      )
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))

    expect(document.body.querySelector('[role="menu"]')?.textContent).not.toContain('PDF context')
  })

  it('reports command failures through the workspace error callback', async () => {
    selectPdfContextSession()
    const { linkPdfContext } = installPdfContextApi()
    const onPdfContextError = vi.fn()
    linkPdfContext.mockRejectedValueOnce(new Error('revision conflict'))

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={pdfItem}
          onClose={vi.fn()}
          onPdfContextError={onPdfContextError}
        />
      )
    })
    await clickHeaderAction('Read with agent')

    expect(onPdfContextError).toHaveBeenNthCalledWith(1, null)
    expect(onPdfContextError).toHaveBeenLastCalledWith('revision conflict')
  })
})

const localItem: PreviewFileItem = {
  id: 'local:/Users/example/logs/proxy.log',
  sessionId: '__local_files__',
  type: 'file',
  title: 'proxy.log',
  name: 'proxy.log',
  path: '/Users/example/logs/proxy.log',
  format: 'text',
  source: 'local'
}

const localHtmlItem: PreviewFileItem = {
  ...localItem,
  id: 'local:/Users/example/reports/report.html',
  title: 'report.html',
  name: 'report.html',
  path: '/Users/example/reports/report.html',
  format: 'html'
}

const managedHtmlItem: PreviewFileItem = {
  ...item,
  id: 'artifact-html-1',
  artifactId: undefined,
  managedFileId: 'artifact-html-1',
  projectId: 'project-1',
  versionNumber: 1,
  title: 'immersive-showcase.html',
  name: 'immersive-showcase.html',
  path: 'artifact-version:project-1/session-1/artifact-html-1/version-1',
  format: 'html',
  source: 'artifact'
}

const managedExtensionlessHtmlItem: PreviewFileItem = {
  ...managedHtmlItem,
  title: 'report',
  name: 'report',
  path: 'artifact-version:project-1/session-1/artifact-html-1/version-1',
  format: 'html',
  mimeType: 'text/html; charset=UTF-8'
}

const setupLocalApi = (): void => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) }
  })
  window.api.localFs = {
    reveal: vi.fn(),
    openPath: vi.fn(),
    openInBrowser: vi.fn()
  } as unknown as typeof window.api.localFs
  window.api.saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
  window.api.uploads = {
    stageLocalPath: vi
      .fn()
      .mockResolvedValue({ id: 'attachment-1', path: '/managed/.pending/proxy.log' })
  } as unknown as typeof window.api.uploads
}

const clickMenuItem = async (label: string): Promise<void> => {
  const menuItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.includes(label)
  )
  if (!menuItem) throw new Error(`menu item not found: ${label}`)
  await click(menuItem)
}

const clickHeaderAction = async (label: string): Promise<void> => {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
    element.textContent?.includes(label)
  )
  if (!button) throw new Error(`header action not found: ${label}`)
  await click(button)
}

describe('PreviewFileSurface file header actions', () => {
  beforeEach(() => {
    setupLocalApi()
  })

  it('shows a This computer pill before the file path in a light style', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })

    const pathLine = container.querySelector('[data-testid="local-file-path"]')
    expect(pathLine?.textContent).toBe('This computer/Users/example/logs/proxy.log')
    expect(pathLine?.className).toContain('text-text-100')
    expect(pathLine?.querySelector('span')?.className).toContain('rounded-full')
  })

  it('offers a reload button instead of a standalone reveal button', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })

    expect(container.querySelector('[aria-label="Reveal in Finder"]')).toBeNull()
    previewContentSpy.mockClear()

    await click(container.querySelector('[aria-label="Reload file"]'))

    // Reload remounts the content tree so the preview is re-read from disk.
    expect(previewContentSpy).toHaveBeenCalled()
  })

  it('uses the stronger preview-header tone for local file actions', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })

    expect(container.querySelector('[aria-label="Reload file"]')?.className.split(/\s+/)).toContain(
      'text-text-000'
    )
    expect(
      container.querySelector('[aria-label="More actions"]')?.className.split(/\s+/)
    ).toContain('text-text-000')
  })

  it('groups the menu per the local-file design: identity header, Copy path, On this machine', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))

    const menu = document.body.querySelector('[role="menu"]')
    // The menu opens with the file identity: name above the full path in a light tone.
    expect(menu?.textContent).toContain('proxy.log')
    expect(menu?.textContent).toContain('/Users/example/logs/proxy.log')
    expect(menu?.textContent).toContain('Copy path')
    expect(menu?.textContent).toContain('On this machine')
    expect(menu?.textContent).toContain('Download')
    expect(menu?.textContent).toContain('Save as artifact')
    expect(menu?.textContent).not.toContain('Reveal in Finder')
    expect(menu?.textContent).not.toContain('Open with default app')
    expect(menu?.textContent).not.toContain('Annotate')
    expect(menu?.textContent).not.toContain('Delete')
    expect(
      [...(menu?.querySelectorAll<HTMLElement>('[data-action-id]') ?? [])].map(
        (item) => item.dataset.actionId
      )
    ).toEqual(['copy-path', 'download', 'save-as-artifact'])

    await clickMenuItem('Download')

    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'local',
      path: '/Users/example/logs/proxy.log',
      suggestedName: 'proxy.log'
    })
  })

  it.each([
    ['research-video-saved-player', { compactResearchFilm: true }],
    [localHtmlItem.id, {}]
  ] as const)(
    'requests lossless compression only for local Film downloads (%s)',
    async (id, options) => {
      await act(async () => {
        root.render(<PreviewFileSurface item={{ ...localHtmlItem, id }} onClose={vi.fn()} />)
      })
      await openMenu(container.querySelector('[aria-label="More actions"]'))
      await clickMenuItem('Download')

      expect(window.api.saveManagedFile).toHaveBeenCalledExactlyOnceWith({
        source: 'local',
        path: localHtmlItem.path,
        suggestedName: localHtmlItem.name,
        ...options
      })
    }
  )

  it('offers browser and containing-folder actions only for local HTML files', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localHtmlItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.textContent).toContain('Open in browser')
    expect(menu?.textContent).toContain('Reveal in folder')
    expect(
      [...(menu?.querySelectorAll<HTMLElement>('[data-action-id]') ?? [])].map(
        (item) => item.dataset.actionId
      )
    ).toEqual(['copy-path', 'open-in-browser', 'reveal-in-folder', 'download', 'save-as-artifact'])

    await clickMenuItem('Open in browser')
    expect(window.api.localFs.openInBrowser).toHaveBeenCalledWith(localHtmlItem.path)

    await openMenu(container.querySelector('[aria-label="More actions"]'))
    await clickMenuItem('Reveal in folder')
    expect(window.api.localFs.reveal).toHaveBeenCalledWith(localHtmlItem.path)
  })

  it('opens the local file capabilities from the preview content context menu', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 96
    })

    await act(async () => {
      container.querySelector('[data-testid="preview-content"]')?.dispatchEvent(event)
      await Promise.resolve()
    })

    expect(event.defaultPrevented).toBe(true)
    const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
    expect(menu?.textContent).toContain('Copy path')
    expect(menu?.textContent).toContain('Download')
    expect(menu?.textContent).toContain('Save as artifact')
    expect(menu?.textContent).not.toContain('On this machine')
  })

  it('shows the browser action before download for managed HTML previews', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={managedHtmlItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const browserButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open in browser"]'
    )
    const downloadButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Download immersive-showcase.html"]'
    )
    expect(browserButton).not.toBeNull()
    expect(downloadButton).not.toBeNull()
    expect(
      browserButton!.compareDocumentPosition(downloadButton!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    await click(browserButton)
    expect(window.api.artifacts.openInBrowser).toHaveBeenCalledWith({
      artifactId: 'artifact-html-1',
      projectId: 'project-1',
      versionNumber: 1
    })

    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(
      document.body.querySelector('[data-testid="preview-content-context-menu"]')?.textContent
    ).toContain('Open in browser')
    await clickMenuItem('Open in browser')
    expect(window.api.artifacts.openInBrowser).toHaveBeenLastCalledWith({
      artifactId: 'artifact-html-1',
      projectId: 'project-1',
      versionNumber: 1
    })
  })

  it.each(['local', 'remote'] as const)(
    'hides unavailable browser actions on %s Web while keeping downloads usable',
    async (location) => {
      // Older or partial Web adapters must not expose an action they cannot execute.
      const webApi: Record<string, unknown> = {}
      const saveManagedFile = vi.fn().mockResolvedValue({ saved: true })
      installWebRendererContracts(webApi, {
        availableRpcChannels: new Set(location === 'local' ? ['artifacts:open-file'] : []),
        restrictedRpcChannels: new Set(location === 'remote' ? ['artifacts:open-file'] : []),
        invoke: vi.fn(),
        subscribe: () => () => undefined,
        nativeAdapters: { saveManagedFile }
      })
      window.api.artifacts = webApi.artifacts as typeof window.api.artifacts
      window.api.saveManagedFile = webApi.saveManagedFile as typeof window.api.saveManagedFile
      window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
        ok: true,
        value: {
          ...managedInspect,
          source: 'artifact',
          fileId: 'artifact-html-1',
          headVersionId: 'html-v1',
          selectedVersionId: 'html-v1',
          canEdit: false,
          versions: [
            {
              ...managedInspect.versions[0],
              id: 'html-v1',
              source: 'artifact',
              fileId: 'artifact-html-1',
              displayName: 'immersive-showcase.html',
              contentType: 'text/html'
            }
          ]
        }
      })
      await act(async () => {
        root.render(<PreviewFileSurface item={managedHtmlItem} onClose={vi.fn()} />)
      })

      expect(container.querySelector('[aria-label="Open in browser"]')).toBeNull()
      await click(container.querySelector('[aria-label="Download immersive-showcase.html"]'))
      expect(saveManagedFile).toHaveBeenCalledTimes(1)

      await act(async () => {
        container
          .querySelector('[data-testid="preview-content"]')
          ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
      expect(menu).not.toBeNull()
      expect(menu?.textContent).not.toContain('Open in browser')
      await clickMenuItem('Download')
      expect(saveManagedFile).toHaveBeenCalledTimes(2)
      expect(saveManagedFile).toHaveBeenLastCalledWith({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-html-1',
        versionId: 'html-v1',
        suggestedName: 'immersive-showcase.html'
      })
      expect(container.querySelector('[aria-label="Saved immersive-showcase.html"]')).not.toBeNull()
      expect(
        document.body.querySelector('[data-testid="local-file-action-error-toast"]')
      ).toBeNull()
    }
  )

  it.each(['local', 'remote'] as const)(
    'opens managed HTML from the %s Web header and menu',
    async (location) => {
      const webApi: Record<string, unknown> = {}
      const openInBrowser = vi.fn().mockResolvedValue(undefined)
      installWebRendererContracts(webApi, {
        availableRpcChannels: new Set(location === 'local' ? ['artifacts:open-file'] : []),
        restrictedRpcChannels: new Set(location === 'remote' ? ['artifacts:open-file'] : []),
        invoke: vi.fn(),
        subscribe: () => () => undefined,
        nativeAdapters: { 'artifacts.openInBrowser': openInBrowser }
      })
      window.api.artifacts = webApi.artifacts as typeof window.api.artifacts
      await act(async () => {
        root.render(<PreviewFileSurface item={managedHtmlItem} onClose={vi.fn()} />)
      })
      await click(container.querySelector('[aria-label="Open in browser"]'))
      await act(async () => {
        container
          .querySelector('[data-testid="preview-content"]')
          ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      })
      await clickMenuItem('Open in browser')
      expect(openInBrowser).toHaveBeenCalledTimes(2)
      expect(openInBrowser).toHaveBeenLastCalledWith({
        projectId: 'project-1',
        artifactId: 'artifact-html-1',
        versionNumber: 1
      })
    }
  )

  it('shows the browser action for extensionless managed HTML MIME previews', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={managedExtensionlessHtmlItem} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label="Open in browser"]')).not.toBeNull()
    await click(container.querySelector('[aria-label="Open in browser"]'))
    expect(window.api.artifacts.openInBrowser).toHaveBeenCalledWith({
      artifactId: 'artifact-html-1',
      projectId: 'project-1',
      versionNumber: 1
    })
  })

  it('opens the latest managed HTML version when no version is selected', async () => {
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{
            ...managedExtensionlessHtmlItem,
            selectedVersionId: undefined,
            versionNumber: undefined
          }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="Open in browser"]'))
    expect(window.api.artifacts.openInBrowser).toHaveBeenCalledWith({
      artifactId: 'artifact-html-1',
      projectId: 'project-1'
    })
  })

  it.each([undefined, 'html-v1'])(
    'opens the rendered managed HTML Version with selection %s',
    async (selection) => {
      const versions = managedInspect.versions.map((version, index) => ({
        ...version,
        id: `html-v${index + 1}`,
        fileId: 'artifact-html-1',
        source: 'artifact' as const,
        displayName: 'immersive-showcase.html',
        contentType: 'text/html'
      }))
      window.api.managedFileVersions.inspect = vi.fn().mockResolvedValue({
        ok: true,
        value: {
          ...managedInspect,
          source: 'artifact',
          fileId: 'artifact-html-1',
          headVersionId: 'html-v2',
          selectedVersionId: selection ?? 'html-v2',
          versions
        }
      })
      await act(async () => {
        root.render(
          <PreviewFileSurface
            item={{ ...managedHtmlItem, selectedVersionId: selection, path: '/stale/report.html' }}
            onClose={vi.fn()}
          />
        )
      })
      const renderedVersion = previewContentSpy.mock.lastCall?.[0].item.selectedVersionId
      expect(renderedVersion).toBe(selection ?? 'html-v2')
      await click(container.querySelector('[aria-label="Open in browser"]'))
      expect(window.api.artifacts.openInBrowser).toHaveBeenCalledWith({
        projectId: 'project-1',
        artifactId: 'artifact-html-1',
        versionNumber: selection ? 1 : 2
      })
    }
  )

  it('leaves context-menu events outside the preview content region untouched', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 96
    })

    await act(async () => {
      container.querySelector('[data-testid="preview-card-header"]')?.dispatchEvent(event)
      await Promise.resolve()
    })

    expect(event.defaultPrevented).toBe(false)
    expect(document.body.querySelector('[data-testid="preview-content-context-menu"]')).toBeNull()
  })

  it('shares Save as artifact execution and state between the context menu and header', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await clickMenuItem('Save as artifact')

    expect(window.api.uploads.stageLocalPath).toHaveBeenCalledWith({
      transferId: expect.any(String),
      name: 'proxy.log',
      sourcePath: '/Users/example/logs/proxy.log'
    })
    expect(container.querySelector('[data-testid="saved-as-artifact"]')).not.toBeNull()
  })

  it('shares Copy path execution and transient presentation with the header menu', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await clickMenuItem('Copy path')

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/Users/example/logs/proxy.log')
    await openMenu(container.querySelector('[aria-label="More actions"]'))
    expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('Copied')
  })

  it('restores focus after dismissing the content context menu', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    const closeButton = container.querySelector<HTMLButtonElement>('[aria-label^="Close preview"]')!
    closeButton.focus()
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await act(async () => {
      document.body
        .querySelector('[role="menu"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await Promise.resolve()
    })

    expect(document.activeElement).toBe(closeButton)
  })

  it('opens its menu above an expanded preview modal', async () => {
    await act(async () => {
      root.render(
        <OverlayLayerProvider value={80}>
          <section role="dialog" style={{ zIndex: 80 }}>
            <PreviewFileSurface item={localItem} onClose={vi.fn()} />
          </section>
        </OverlayLayerProvider>
      )
    })

    await openMenu(container.querySelector('[aria-label="More actions"]'))

    const dialog = container.querySelector('[role="dialog"]')
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu).not.toBeNull()
    expect(menu?.textContent).toContain('Save as artifact')
    expect(overlayZIndex(menu!)).toBeGreaterThan(overlayZIndex(dialog!))
  })

  it('shows no tooltip for the More actions trigger', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    const trigger = container.querySelector('[aria-label="More actions"]')!

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 300))
    })

    // Tooltip content carries bg-text-000; the dropdown menu content (bg-popover) must not match.
    expect(
      document.body.querySelector('[data-radix-popper-content-wrapper] .bg-text-000')
    ).toBeNull()
  })

  it('saves as artifact, then swaps the menu item for a saved chip', async () => {
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))
    await clickMenuItem('Save as artifact')

    expect(window.api.uploads.stageLocalPath).toHaveBeenCalledWith({
      transferId: expect.any(String),
      name: 'proxy.log',
      sourcePath: '/Users/example/logs/proxy.log'
    })
    const chip = container.querySelector('[data-testid="saved-as-artifact"]')
    expect(chip).not.toBeNull()
    // The Saved chip leads the local action cluster, ahead of the reload button.
    const reload = container.querySelector('[aria-label="Reload file"]')
    expect(chip!.compareDocumentPosition(reload!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    await openMenu(container.querySelector('[aria-label="More actions"]'))
    expect(document.body.querySelector('[role="menu"]')?.textContent).not.toContain(
      'Save as artifact'
    )
  })

  it('retries browser opening with the same immutable Version after a launch failure', async () => {
    vi.mocked(window.api.artifacts.openInBrowser).mockRejectedValueOnce(
      new Error('browser unavailable')
    )
    await act(async () => {
      root.render(<PreviewFileSurface item={managedHtmlItem} onClose={vi.fn()} />)
    })
    await click(container.querySelector('[aria-label="Open in browser"]'))
    const toast = document.body.querySelector('[data-testid="local-file-action-error-toast"]')
    expect(toast?.textContent).toContain('Could not open this file.')
    expect(toast?.textContent).toContain('browser unavailable')
    await click(
      [...(toast?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (button) => button.textContent === 'Retry'
      ) ?? null
    )
    expect(window.api.artifacts.openInBrowser).toHaveBeenCalledTimes(2)
    expect(window.api.artifacts.openInBrowser).toHaveBeenLastCalledWith({
      projectId: 'project-1',
      artifactId: 'artifact-html-1',
      versionNumber: 1
    })
  })

  it('shows a retryable toast when a local file download fails', async () => {
    const saveManagedFile = vi.mocked(window.api.saveManagedFile)
    saveManagedFile.mockRejectedValueOnce(new Error('destination denied'))
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))
    await clickMenuItem('Download')

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="local-file-action-error-toast"]')
      ).not.toBeNull()
    })
    const toast = document.body.querySelector('[data-testid="local-file-action-error-toast"]')
    expect(toast?.textContent).toContain('Could not download this file.')
    expect(toast?.textContent).toContain('destination denied')

    await click(
      [...(toast?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (button) => button.textContent === 'Retry'
      ) ?? null
    )
    expect(saveManagedFile).toHaveBeenCalledTimes(2)
  })

  it('shows a retryable toast when saving a local file as an artifact fails', async () => {
    const stageLocalPath = vi.mocked(window.api.uploads.stageLocalPath!)
    stageLocalPath.mockRejectedValueOnce(new Error('source disappeared'))
    await act(async () => {
      root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
    })
    await openMenu(container.querySelector('[aria-label="More actions"]'))
    await clickMenuItem('Save as artifact')

    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[data-testid="local-file-action-error-toast"]')
      ).not.toBeNull()
    })
    const toast = document.body.querySelector('[data-testid="local-file-action-error-toast"]')
    expect(toast?.textContent).toContain('Could not save this file as an artifact.')
    expect(toast?.textContent).toContain('source disappeared')

    await click(
      [...(toast?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        (button) => button.textContent === 'Retry'
      ) ?? null
    )
    expect(stageLocalPath).toHaveBeenCalledTimes(2)
  })

  it('shows a retryable toast when copying a local file path fails', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('clipboard unavailable'))
      .mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })

    try {
      await act(async () => {
        root.render(<PreviewFileSurface item={localItem} onClose={vi.fn()} />)
      })
      await openMenu(container.querySelector('[aria-label="More actions"]'))
      await clickMenuItem('Copy path')

      await vi.waitFor(() => {
        expect(
          document.body.querySelector('[data-testid="local-file-action-error-toast"]')
        ).not.toBeNull()
      })
      const toast = document.body.querySelector('[data-testid="local-file-action-error-toast"]')
      expect(toast?.textContent).toContain('Could not copy the file path.')
      expect(toast?.textContent).toContain('clipboard unavailable')

      await click(
        [...(toast?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
          (button) => button.textContent === 'Retry'
        ) ?? null
      )
      expect(writeText).toHaveBeenCalledTimes(2)
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard)
      } else {
        Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  })
})

const originSession: ChatSession = {
  id: 'session-1',
  projectId: 'project-1',
  title: 'Sine',
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  artifacts: [],
  filesRevision: 1,
  createdAt: 1,
  updatedAt: 1
}

const otherSession: ChatSession = {
  ...originSession,
  id: 'session-2',
  title: 'Other',
  updatedAt: 2
}

const seedWorkspaceStores = (): void => {
  useProjectStore.setState({
    projects: [
      {
        id: 'project-1',
        name: 'Project One',
        description: '',
        isExample: false,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    isLoaded: true
  })
  useSessionStore.setState({
    sessions: [originSession, otherSession],
    selectedSessionId: 'session-2'
  })
  useNavigationStore.setState({ view: 'workspace', activeProjectId: 'project-1' })
}

describe('PreviewFileSurface View in context entry', () => {
  it('stages a package attachment by ID and shows a failed staging action', async () => {
    seedWorkspaceStores()
    const receive = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('failed'))
    const unregister = registerPackageAttachmentReceiver(receive)
    try {
      const item: PreviewFileItem = {
        id: 'package-note',
        type: 'file',
        format: 'markdown',
        projectId: 'project-1',
        sessionId: 'session-1',
        source: 'packageAttachment',
        name: 'introduction.md',
        title: 'introduction.md',
        path: packageAttachmentPreviewPath('att_note', 'a'.repeat(64))
      }
      await act(async () => root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />))
      const add = async (): Promise<void> => {
        await act(async () => {
          container
            .querySelector('[data-testid="preview-content"]')
            ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        })
        const menu = document.querySelector('[data-testid="preview-content-context-menu"]')
        const action = [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find(
          (row) => row.textContent === 'Add to chat'
        )
        expect(action).toBeDefined()
        await act(async () => action?.click())
      }
      await add()
      expect(receive).toHaveBeenCalledExactlyOnceWith({
        projectId: 'project-1',
        sessionId: 'session-1',
        attachmentId: 'att_note'
      })
      await add()
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not attach the file. Try again.'
      )
    } finally {
      unregister()
    }
  })

  it('locates the source message of the selected artifact version after navigation', async () => {
    seedWorkspaceStores()
    useSearchMessageFocusStore.setState({ pending: undefined })
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active' },
      versions: [
        { ...descriptor, messageId: 'version-one-message' },
        { ...secondDescriptor, messageId: 'version-two-message' }
      ]
    })
    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, selectedVersionId: descriptor.versionId }}
          provenanceEntry="trailing"
          onClose={vi.fn()}
        />
      )
    })
    await click(container.querySelector('[aria-label="View in context for sin.png"]'))
    expect(useSearchMessageFocusStore.getState().pending).toMatchObject({
      projectId: 'project-1',
      sessionId: 'session-1',
      messageId: 'version-one-message',
      navigationRevision: useNavigationStore.getState().userNavigationRevision
    })
    useSearchMessageFocusStore.setState({ pending: undefined })
  })
  it('opens managed Artifact capabilities from the preview content context menu', async () => {
    seedWorkspaceStores()
    const onOpenFullScreen = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface item={item} onClose={vi.fn()} onOpenFullScreen={onOpenFullScreen} />
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 48,
      clientY: 64
    })
    await act(async () => {
      container.querySelector('[data-testid="preview-content"]')?.dispatchEvent(event)
      await Promise.resolve()
    })

    expect(event.defaultPrevented).toBe(true)
    const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
    expect(
      [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].map(
        (entry) => entry.textContent
      )
    ).toEqual(['Provenance', 'View in context', 'Open full screen preview', 'Download', 'Close'])
  })

  it('shares managed download execution, pending protection, and failure state across actions', async () => {
    seedWorkspaceStores()
    let rejectSave: ((error: Error) => void) | undefined
    const error = new Error('destination denied')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const saveManagedFile = vi.fn(
      () =>
        new Promise<{ saved: boolean }>((_resolve, reject) => {
          rejectSave = reject
        })
    )
    window.api.saveManagedFile = saveManagedFile

    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await clickMenuItem('Download')

    const headerDownload = container.querySelector<HTMLButtonElement>(
      '[aria-label="Saving sin.png"]'
    )
    expect(headerDownload?.disabled).toBe(true)

    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await clickMenuItem('Download')
    expect(saveManagedFile).toHaveBeenCalledOnce()

    await act(async () => rejectSave?.(error))
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Download failed for sin.png"]')).not.toBeNull()
    })
    expect(consoleError).toHaveBeenCalledWith('Failed to download managed file: sin.png', error)
  })

  it('opens Provenance from the preview content context menu', async () => {
    seedWorkspaceStores()
    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await clickMenuItem('Provenance')

    expect(container.querySelector('[data-testid="provenance-panel"]')).not.toBeNull()
  })

  it('switches conversation from View in context in the preview content context menu', async () => {
    seedWorkspaceStores()
    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      container
        .querySelector('[data-testid="preview-content"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    await clickMenuItem('View in context')

    expect(useSessionStore.getState().selectedSessionId).toBe('session-1')
  })

  it('switches the conversation to the artifact origin session from the panel menu', async () => {
    seedWorkspaceStores()

    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))
    await clickMenuItem('View in context')

    expect(useSessionStore.getState().selectedSessionId).toBe('session-1')
  })

  it('keeps shared actions but does not offer View in context for uploaded inputs', async () => {
    seedWorkspaceStores()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, id: 'upload-1', artifactId: undefined, source: 'upload' }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[aria-label^="File actions for"]')).toBeNull()
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    await act(async () => {
      container.querySelector('[data-testid="preview-content"]')?.dispatchEvent(event)
      await Promise.resolve()
    })
    expect(event.defaultPrevented).toBe(true)
    const menu = document.body.querySelector('[data-testid="preview-content-context-menu"]')
    expect(menu?.textContent).toContain('Download')
    expect(menu?.textContent).toContain('Close')
    expect(menu?.textContent).not.toContain('Provenance')
    expect(menu?.textContent).not.toContain('View in context')
  })

  it('hides View in context but keeps Provenance when the origin session is deleted', async () => {
    seedWorkspaceStores()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'deleted', deletedAt: '2026-08-01' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.textContent).toContain('Provenance')
    expect(menu?.textContent).not.toContain('View in context')
  })

  it('hides View in context while the origin session is deleting', async () => {
    seedWorkspaceStores()
    // Until a newer lineage projection resolves, the item snapshot is the only lifecycle signal.
    window.api.artifacts.getLineage = vi.fn().mockRejectedValue(new Error('lineage unavailable'))

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'deleting' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.textContent).toContain('Provenance')
    expect(menu?.textContent).not.toContain('View in context')
  })

  it('lets the lineage report of a deleted origin session override the stale item snapshot', async () => {
    seedWorkspaceStores()
    // The preview tab still carries its creation-time snapshot; the refetched lineage is the
    // authority once it resolves with the post-deletion state.
    window.api.artifacts.getLineage = vi.fn().mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'deleted', title: 'Sine' },
      versions: [descriptor, secondDescriptor]
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'active' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.textContent).toContain('Provenance')
    expect(menu?.textContent).not.toContain('View in context')
  })

  it('lets the lineage report of a deleting origin session override the stale item snapshot', async () => {
    seedWorkspaceStores()
    window.api.artifacts.getLineage = vi.fn().mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'deleting', title: 'Sine' },
      versions: [descriptor, secondDescriptor]
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'active' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.textContent).toContain('Provenance')
    expect(menu?.textContent).not.toContain('View in context')
  })

  it('lets active lineage restore View in context after a deleting item snapshot is compensated', async () => {
    seedWorkspaceStores()
    window.api.artifacts.getLineage = vi.fn().mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [descriptor, secondDescriptor]
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'deleting' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('View in context')
  })

  it('stops using active lineage while a newer deleting item snapshot is refreshing', async () => {
    seedWorkspaceStores()
    const getLineage = vi
      .fn()
      .mockResolvedValueOnce({
        artifactId: 'artifact-1',
        filename: 'sin.png',
        originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
        versions: [descriptor, secondDescriptor]
      })
      .mockImplementationOnce(() => new Promise(() => undefined))
    window.api.artifacts.getLineage = getLineage

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'active' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={{ ...item, originSession: { state: 'deleting' } }}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))

    expect(getLineage).toHaveBeenCalledTimes(2)
    expect(document.body.querySelector('[role="menu"]')?.textContent).not.toContain(
      'View in context'
    )
  })

  it('does not notify View in context consumers when the guard rejects the navigation', async () => {
    seedWorkspaceStores()
    // The origin session vanished after render (deleted mid-flight): the guard must reject the
    // open, and the full-screen dialog must stay open on the un-navigated surface.
    useSessionStore.setState({ sessions: [otherSession], selectedSessionId: 'session-2' })
    const onViewInContextNavigate = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={item}
          provenanceEntry="trailing"
          onViewInContextNavigate={onViewInContextNavigate}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="View in context for sin.png"]'))

    expect(useSessionStore.getState().selectedSessionId).toBe('session-2')
    expect(onViewInContextNavigate).not.toHaveBeenCalled()
  })

  it('keeps View in context visible but inert when the origin session is archived', async () => {
    seedWorkspaceStores()
    useSessionStore.setState({
      sessions: [{ ...originSession, archivedAt: 5 }, otherSession],
      selectedSessionId: 'session-2'
    })

    await act(async () => {
      root.render(<PreviewFileSurface item={item} onClose={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await openMenu(container.querySelector('[aria-label="File actions for sin.png"]'))
    const menuItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (element) => element.textContent?.includes('View in context')
    )
    expect(menuItem?.getAttribute('aria-disabled')).toBe('true')
    // The reason reads inline, matching the disabled-item precedent in AgentInstallSourceMenu.
    expect(menuItem?.textContent).toContain('Source conversation is archived')

    await click(menuItem ?? null)

    expect(useSessionStore.getState().selectedSessionId).toBe('session-2')
  })

  it('navigates and notifies from the full-screen trailing entry', async () => {
    seedWorkspaceStores()
    const onViewInContextNavigate = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={item}
          provenanceEntry="trailing"
          onViewInContextNavigate={onViewInContextNavigate}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="View in context for sin.png"]'))

    expect(useSessionStore.getState().selectedSessionId).toBe('session-1')
    expect(onViewInContextNavigate).toHaveBeenCalledOnce()
  })

  it('passes the View in context notification as a navigation continuation', async () => {
    seedWorkspaceStores()
    const openSession = vi
      .spyOn(useNavigationStore.getState(), 'openSession')
      .mockReturnValue(false)
    const onViewInContextNavigate = vi.fn()

    await act(async () => {
      root.render(
        <PreviewFileSurface
          item={item}
          provenanceEntry="trailing"
          onViewInContextNavigate={onViewInContextNavigate}
          onClose={vi.fn()}
        />
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await click(container.querySelector('[aria-label="View in context for sin.png"]'))

    expect(openSession).toHaveBeenCalledWith(
      'project-1',
      'session-1',
      'user',
      onViewInContextNavigate
    )
    expect(onViewInContextNavigate).not.toHaveBeenCalled()
    openSession.mock.calls[0]?.[3]?.()
    expect(onViewInContextNavigate).toHaveBeenCalledOnce()
  })
})
