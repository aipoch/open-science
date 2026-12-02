import { ANNOTATION_DRAG_TYPE, annotationTransfers } from './annotations/annotation-transfer'
import { SideChatProvider, useSideChatController } from './use-side-chat-controller'
// @vitest-environment jsdom
import { act, StrictMode, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useNavigationStore } from '@/stores/navigation-store'
import {
  createInitialPreviewWorkbenchState,
  createSessionArtifactsPreviewItem,
  usePreviewWorkbenchStore,
  type PreviewFileItem,
  type PreviewSourceItem,
  type PreviewToolItem
} from '@/stores/preview-workbench-store'
import { useProjectStore } from '@/stores/project-store'
import { useSessionStore, type ChatSession } from '@/stores/session-store'
import type { LiteratureItemView } from '@aipoch/literature-library/contracts'
import type { Annotation } from '../../../../shared/annotations'
import type { ManuscriptProposal } from '../../../../shared/manuscript-proposal'
import { SOURCE_PREVIEW_PARTITION } from '../../../../shared/source-preview'
import { literatureReadingDocument } from '../literature/workflows/literature-reading'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-events'
import { createPreviewFileItemFromPdfContext } from './preview-file-item'

// jsdom does not implement layout scrolling; real visibility is covered in keyboard-focus.spec.ts.
Element.prototype.scrollIntoView ??= () => undefined

vi.mock('@/components/ui/resizable', () => ({
  ResizablePanel: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizableHandle: (): React.JSX.Element => <div data-testid="resize-handle" />
}))

const pdfPreviewReport = vi.hoisted(() => ({ pageCount: 2 as number | undefined, props: vi.fn() }))

vi.mock('./previews/PreviewFileContent', () => ({
  PreviewFileContent: ({
    item,
    activeAnnotations,
    onAddAnnotation,
    onPdfReadingPositionChange
  }: {
    item: PreviewFileItem
    activeAnnotations?: readonly Annotation[]
    onAddAnnotation?: (annotation: Annotation) => void
    onPdfReadingPositionChange?: (position: { pageNumber: number; pageCount: number }) => void
  }): React.JSX.Element => {
    pdfPreviewReport.props({ item, onPdfReadingPositionChange })
    useEffect(() => {
      if (item.format === 'pdf' && pdfPreviewReport.pageCount !== undefined) {
        onPdfReadingPositionChange?.({ pageNumber: 1, pageCount: pdfPreviewReport.pageCount })
      }
    }, [item.format, onPdfReadingPositionChange])
    return (
      <button
        type="button"
        data-testid="file-content"
        data-annotation-count={activeAnnotations?.length ?? 0}
        onClick={() => activeAnnotations?.[0] && onAddAnnotation?.(activeAnnotations[0])}
      >
        file:{item.format}:{item.source ?? 'artifact'}:{item.name}:{item.path}
      </button>
    )
  }
}))

vi.mock('./previews/PreviewToolContent', () => ({
  PreviewToolContent: ({
    item,
    isActive
  }: {
    item: PreviewToolItem
    isActive?: boolean
  }): React.JSX.Element => (
    <div data-testid="tool-content" data-active={isActive}>
      tool:{item.toolKind ?? 'unknown'}
    </div>
  )
}))

const { PreviewPanel } = await import('./PreviewPanel')

const createFileItem = (overrides: Partial<PreviewFileItem>): PreviewFileItem => ({
  id: 'item-1',
  sessionId: 'session-1',
  projectId: 'default',
  managedFileId: 'item-1',
  title: 'file-1.png',
  type: 'file',
  path: '/workspace/file-1.png',
  name: 'file-1.png',
  format: 'image',
  source: 'artifact',
  ...overrides
})

const createToolItem = (overrides: Partial<PreviewToolItem>): PreviewToolItem => ({
  id: 'tool-1',
  sessionId: 'session-1',
  title: 'Tool preview',
  type: 'tool',
  toolKind: 'notebook',
  ...overrides
})

const createSourceItem = (overrides: Partial<PreviewSourceItem> = {}): PreviewSourceItem => ({
  id: 'source:https://example.com/paper',
  sessionId: '__sources__',
  title: 'Genome study',
  type: 'source',
  url: 'https://example.com/paper',
  ...overrides
})

describe('PreviewPanel', () => {
  const getRetryButton = (): HTMLButtonElement => {
    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="preview-tab-action-error"] button'
      )
    ).find((button) => button.textContent === 'Retry')
    if (!button) throw new Error('Retry button not found')
    return button
  }
  let container: HTMLDivElement
  let root: Root
  let sourcePreviewListener: ((state: Record<string, unknown>) => void) | undefined
  beforeEach(() => {
    pdfPreviewReport.pageCount = 2
    pdfPreviewReport.props.mockClear()
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    window.api = {
      saveManagedFile: vi.fn().mockResolvedValue({ saved: true }),
      managedFileVersions: {},
      artifacts: { getLineage: vi.fn().mockResolvedValue(undefined) },
      getRuntimeVersions: () => ({ electron: '39.8.10' }),
      sourcePreview: { onContextMenu: () => () => {} },
      uploads: { stageLocalPath: vi.fn().mockResolvedValue({ id: 'attachment-1' }) }
    } as unknown as Window['api']
    sourcePreviewListener = (state) => {
      const frame = container.querySelector('[data-source-preview-frame]')!
      const details =
        state.phase === 'loading'
          ? {
              name: 'did-start-navigation',
              url: state.currentUrl,
              isMainFrame: true,
              isInPlace: false
            }
          : state.phase === 'loaded' || state.failure === 'http'
            ? {
                name: 'did-frame-navigate',
                url: state.currentUrl,
                isMainFrame: true,
                httpResponseCode: state.httpStatusCode,
                httpStatusText: state.httpStatusText
              }
            : {
                name: 'did-fail-load',
                validatedURL: state.currentUrl,
                isMainFrame: true,
                errorCode: state.errorCode,
                errorDescription: state.errorDescription
              }
      frame.dispatchEvent(Object.assign(new Event(details.name), details))
    }
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  // Radix dropdown interactions under jsdom need pointer-capture stubs.
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = (): boolean => false
    Element.prototype.setPointerCapture = (): void => {}
    Element.prototype.releasePointerCapture = (): void => {}
  }

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    container.remove()
  })

  const renderPanel = async (
    annotationProps: Partial<React.ComponentProps<typeof PreviewPanel>> = {},
    strict = false
  ): Promise<void> => {
    root = createRoot(container)
    await act(async () => {
      const panel = (
        <PreviewPanel
          panelRef={{ current: null }}
          defaultSize="40%"
          minSize="30%"
          onResize={vi.fn()}
          {...annotationProps}
        />
      )
      root.render(strict ? <StrictMode>{panel}</StrictMode> : panel)
    })
  }

  it('labels artifact tabs by their source session and follows renames', async () => {
    const sessions: ChatSession[] = ['RNA analysis', 'Sample QC'].map((title, index) => ({
      id: 'session-' + index,
      projectId: 'default',
      title,
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }))
    const previous = useSessionStore.getState()
    useSessionStore.setState({ sessions, selectedSessionId: sessions[1].id })
    try {
      const workbench = usePreviewWorkbenchStore.getState()
      for (const session of sessions) {
        workbench.upsertAndActivateItem(
          createSessionArtifactsPreviewItem(session.id, session.projectId)
        )
      }
      await renderPanel()
      const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      expect(tabs.map((tab) => tab.textContent)).toEqual([
        'Artifacts · RNA analysis',
        'Artifacts · Sample QC'
      ])
      await act(async () => {
        useSessionStore.setState({
          sessions: [{ ...sessions[0], title: 'RNA follow-up' }, sessions[1]]
        })
      })
      expect(tabs.map((tab) => tab.title)).toEqual([
        'Artifacts · RNA follow-up',
        'Artifacts · Sample QC'
      ])
      expect(tabs[0].textContent).toBe(tabs[0].title)
    } finally {
      await act(async () => {
        useSessionStore.setState({
          sessions: previous.sessions,
          selectedSessionId: previous.selectedSessionId
        })
      })
    }
  })

  it('renders the selected session manuscript proposal in its matching preview', async () => {
    const item = createFileItem({
      projectId: 'project-1',
      sessionId: 'session-1',
      source: 'artifact',
      managedFileId: 'file-1',
      artifactId: 'file-1',
      fromThreadArtifact: true,
      path: 'artifact-version:project-1/session-1/file-1/version-1',
      name: 'Draft.md',
      title: 'Draft.md',
      format: 'markdown'
    })
    const proposal: ManuscriptProposal = {
      id: 'proposal-1',
      target: {
        projectId: 'project-1',
        sessionId: 'session-1',
        source: 'artifact',
        fileId: 'file-1',
        path: item.path,
        name: item.name
      },
      origin: { kind: 'agent', messageId: 'message-1' },
      base: { content: '# Source\\n', versionId: 'version-1' },
      proposedContent: '# Proposed\\n',
      createdAt: 1
    }
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [
            {
              id: 'message-1',
              eventIds: [],
              role: 'agent',
              content: '',
              status: 'complete',
              createdAt: 1,
              updatedAt: 1,
              manuscriptProposal: proposal
            }
          ],
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'session-1'
    })
    window.api.managedFileVersions = {
      inspect: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          source: 'artifact',
          projectId: 'project-1',
          fileId: 'file-1',
          sessionId: 'session-1',
          displayName: 'Draft.md',
          headVersionId: 'version-1',
          selectedVersionId: 'version-1',
          versions: [],
          canEdit: true,
          canDiff: true,
          text: '# Source\\n'
        }
      }),
      saveTextEdit: vi.fn()
    } as unknown as Window['api']['managedFileVersions']
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
    await renderPanel()

    expect(container.querySelector('[data-manuscript-proposal]')).not.toBeNull()
    expect(container.querySelector('[data-manuscript-proposal]')?.textContent).toContain('Proposed')
  })

  it('does not show a proposal for a different file', async () => {
    const item = createFileItem({
      projectId: 'project-1',
      sessionId: 'session-1',
      source: 'artifact',
      managedFileId: 'file-1',
      fromThreadArtifact: true,
      path: 'artifact-version:project-1/session-1/file-1/version-1',
      name: 'Draft.md',
      title: 'Draft.md',
      format: 'markdown'
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [
            {
              id: 'message-1',
              eventIds: [],
              role: 'agent',
              content: '',
              status: 'complete',
              createdAt: 1,
              updatedAt: 1,
              manuscriptProposal: {
                id: 'proposal-1',
                target: {
                  projectId: 'project-1',
                  sessionId: 'session-1',
                  source: 'artifact',
                  fileId: 'other-file',
                  path: item.path,
                  name: item.name
                },
                origin: { kind: 'agent', messageId: 'message-1' },
                base: { content: '# Source\\n', versionId: 'version-1' },
                proposedContent: '# Proposed\\n',
                createdAt: 1
              }
            }
          ],
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'session-1'
    })
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
    await renderPanel()

    expect(container.querySelector('[data-manuscript-proposal]')).toBeNull()
  })

  it('forwards one annotation port through the desktop and fullscreen file surface', async () => {
    const annotation: Annotation = {
      id: 'annotation-1',
      kind: 'text',
      target: 'agent',
      quote: 'Selected text',
      source: { kind: 'agent-message', sessionId: 'session-1', messageId: 'message-1' }
    }
    const onAddAnnotation = vi.fn()
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    await renderPanel({ activeAnnotations: [annotation], onAddAnnotation })

    const content = container.querySelector<HTMLButtonElement>('[data-testid="file-content"]')!
    expect(content.dataset.annotationCount).toBe('1')
    await act(async () => content.click())
    expect(onAddAnnotation).toHaveBeenCalledWith(annotation)

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Open full screen preview of file-1.png"]')
        ?.click()
    )
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="file-content"]')).toBe(content)
    expect(content.dataset.annotationCount).toBe('1')
  })

  const openFullscreenFile = async (): Promise<HTMLElement> => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    await renderPanel({ activeAnnotations: [] })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Open full screen preview of file-1.png"]')!
        .click()
    })
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(document.activeElement).toBe(dialog)
    return dialog
  }

  it('preserves fullscreen content focus when annotation props change', async () => {
    const dialog = await openFullscreenFile()
    const content = dialog.querySelector<HTMLButtonElement>('[data-testid="file-content"]')!
    content.focus()
    expect(document.activeElement).toBe(content)
    await act(async () => {
      root.render(
        <PreviewPanel
          panelRef={{ current: null }}
          defaultSize="40%"
          minSize="30%"
          onResize={vi.fn()}
          activeAnnotations={[]}
        />
      )
    })
    expect(container.querySelector('[role="dialog"]')).toBe(dialog)
    expect(dialog.querySelector('[data-testid="file-content"]')).toBe(content)
    expect(document.activeElement).toBe(content)
  })

  it('keeps fullscreen open for Escape during composition', async () => {
    const dialog = await openFullscreenFile()
    const content = dialog.querySelector<HTMLButtonElement>('[data-testid="file-content"]')!
    content.focus()
    await act(async () => {
      content.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: true
        })
      )
    })
    expect(container.querySelector('[role="dialog"]')).toBe(dialog)
    expect(document.activeElement).toBe(content)
  })

  it.each(['preventDefault', 'stopPropagation'] as const)(
    'keeps fullscreen open when content consumes Escape with %s',
    async (consume) => {
      const dialog = await openFullscreenFile()
      const content = dialog.querySelector<HTMLButtonElement>('[data-testid="file-content"]')!
      content.focus()
      const handler = vi.fn((event: KeyboardEvent) => event[consume]())
      content.addEventListener('keydown', handler)
      try {
        await act(async () => {
          content.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
          )
        })
        expect(handler).toHaveBeenCalledOnce()
        expect(container.querySelector('[role="dialog"]')).toBe(dialog)
      } finally {
        content.removeEventListener('keydown', handler)
      }
    }
  )

  it('wraps backward tab navigation from the initial fullscreen surface', async () => {
    const dialog = await openFullscreenFile()
    const buttons = dialog.querySelectorAll<HTMLButtonElement>('button:not([disabled])')
    expect(buttons.length).toBeGreaterThan(0)
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true
    })
    await act(async () => {
      dialog.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(buttons[buttons.length - 1])
  })

  it.each(['file', 'tool'] as const)(
    'keeps %s fullscreen Tab boundaries local and restores its tab after Escape',
    async (kind) => {
      let dialog: HTMLElement
      if (kind === 'file') dialog = await openFullscreenFile()
      else {
        usePreviewWorkbenchStore.getState().upsertAndActivateItem(createToolItem({}))
        await renderPanel()
        await act(async () => usePreviewWorkbenchStore.getState().setToolItemExpanded('tool-1'))
        dialog = container.querySelector<HTMLElement>('[role="dialog"]')!
      }
      // Tool content may supply its own controls; no private hook export is needed.
      const first = document.createElement('input')
      const last = document.createElement('button')
      dialog.prepend(first)
      dialog.append(last)
      const tab = async (start: HTMLElement, shiftKey: boolean): Promise<void> => {
        start.focus()
        const event = new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey,
          bubbles: true,
          cancelable: true
        })
        await act(async () => {
          start.dispatchEvent(event)
        })
        expect(event.defaultPrevented).toBe(true)
      }
      await tab(dialog, true)
      expect(document.activeElement).toBe(last)
      await tab(last, false)
      expect(document.activeElement).toBe(first)
      await tab(first, true)
      expect(document.activeElement).toBe(last)

      const upper = document.createElement('button')
      document.body.append(upper)
      try {
        upper.focus()
        const upperTab = new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true
        })
        upper.dispatchEvent(upperTab)
        expect(upperTab.defaultPrevented).toBe(false)
        expect(document.activeElement).toBe(upper)
        upper.addEventListener('keydown', () => first.focus(), { once: true })
        await act(async () =>
          upper.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
          )
        )
        expect(dialog.getAttribute('role')).toBe('dialog')
        expect(document.activeElement).toBe(first)
      } finally {
        upper.remove()
      }
      await act(async () =>
        first.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      )
      expect(container.querySelector('[role="dialog"]')).toBeNull()
      expect(document.activeElement).toBe(container.querySelector('[role="tab"]'))
      first.remove()
      last.remove()
    }
  )

  const renderTwoFileTabs = async (): Promise<void> => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )
    await renderPanel()
  }

  const openTabContextMenu = async (tabIndex: number): Promise<void> => {
    const tab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[tabIndex]
    if (!tab) throw new Error(`tab not found at index ${tabIndex}`)
    await act(async () => {
      tab.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 90 })
      )
    })
  }

  const menuCommands = (): string[] =>
    Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
      (item) => item.dataset.actionId ?? ''
    )

  const clickMenuCommand = async (command: string): Promise<void> => {
    const menuItem = document.body.querySelector<HTMLElement>(
      `[role="menuitem"][data-action-id="${command}"]`
    )
    if (!menuItem) throw new Error(`menu item not found: ${command}`)
    await act(async () => {
      menuItem.click()
    })
  }

  const mockTabScrollGeometry = ({
    tabIndex,
    listBounds,
    tabBounds,
    scrollLeft = 0
  }: {
    tabIndex: number
    listBounds: [number, number]
    tabBounds: [number, number]
    scrollLeft?: number
  }): { tabBar: HTMLElement; scrollTo: ReturnType<typeof vi.fn> } => {
    const tabBar = container.querySelector<HTMLElement>('[data-testid="preview-tab-strip"]')
    const tabContainer = container.querySelectorAll<HTMLElement>('[role="presentation"]')[tabIndex]
    if (!tabBar || !tabContainer) throw new Error('Expected preview tab geometry targets')

    const scrollTo = vi.fn()
    const rect = ([left, right]: [number, number]): DOMRect =>
      ({ left, right, width: right - left }) as DOMRect
    Object.defineProperty(tabBar, 'scrollTo', { configurable: true, value: scrollTo })
    Object.defineProperty(tabBar, 'scrollLeft', {
      configurable: true,
      value: scrollLeft,
      writable: true
    })
    vi.spyOn(tabBar, 'getBoundingClientRect').mockReturnValue(rect(listBounds))
    vi.spyOn(tabContainer, 'getBoundingClientRect').mockReturnValue(rect(tabBounds))

    return { tabBar, scrollTo }
  }

  it('shows an empty state without rendering preview header chrome', async () => {
    await renderPanel()

    expect(container.textContent).toContain('No preview content')
    expect(container.querySelector('[data-testid="preview-tab-strip"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-panel-top-bar"]')).toBeNull()
  })

  it('reserves stable header padding for the external preview toggle', async () => {
    await renderTwoFileTabs()

    const chromeRow = container.querySelector('[data-testid="preview-panel-top-bar"]')
    const tabBar = container.querySelector('[data-testid="preview-tab-strip"]')

    expect(chromeRow).not.toBeNull()
    expect(chromeRow?.contains(tabBar)).toBe(true)
    expect(tabBar?.parentElement).toBe(chromeRow)
    expect(chromeRow?.className).toContain('pl-2')
    expect(chromeRow?.className).toContain('pr-14')
    expect(tabBar?.className).toContain('flex-1')
    expect(container.querySelector('[data-testid="preview-panel-toggle-slot"]')).toBeNull()
    expect(container.querySelector('[data-testid="workspace-preview-toggle"]')).toBeNull()
  })

  it('renders a tab per item, highlights the active one, and routes file items to PreviewFileContent', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )

    await renderPanel()

    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs.length).toBe(2)
    const previewTabs = container.querySelectorAll<HTMLElement>('[role="tab"]')
    for (const tab of previewTabs) {
      const panelId = tab.getAttribute('aria-controls')
      expect(panelId).not.toBeNull()
      expect(container.querySelector(`#${panelId}`)?.getAttribute('role')).toBe('tabpanel')
    }
    expect(
      container.querySelector('[role="tab"][title="file-1.png"] .lucide-file-image')
    ).not.toBeNull()

    const activeContent = container.querySelector('[data-testid="file-content"]')
    expect(activeContent?.textContent).toBe('file:image:artifact:file-1.png:/workspace/file-1.png')
  })

  it.each([
    ['compute', 'Compute', 'cpu'],
    ['library', 'Library', 'book-open'],
    ['replay', 'Research replay', 'play']
  ] as const)('shows the matching icon on the %s preview tab', async (toolKind, title, icon) => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createToolItem({ toolKind, title }))

    await renderPanel()

    const tab = container.querySelector(`[role="tab"][title="${title}"]`)
    expect(tab?.querySelector(`.lucide-${icon}`)?.getAttribute('aria-hidden')).toBe('true')
    expect(container.querySelector('[data-testid="tool-content"]')?.textContent).toBe(
      `tool:${toolKind}`
    )
  })

  it('keeps an HTTPS source webview mounted while its tab is inactive', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())
    usePreviewWorkbenchStore.getState().upsertItem(createFileItem({}))

    await renderPanel()

    const sourceTab = container.querySelector('[role="tab"][title="Genome study"]')
    const sourceHeader = container.querySelector('[data-source-preview-header]')
    const iframe = container.querySelector<HTMLIFrameElement>('[data-source-preview-frame]')
    expect(sourceTab?.querySelector('[data-source-preview-tab-icon]')).not.toBeNull()
    expect(sourceTab?.textContent).toContain('Genome study')
    expect(sourceHeader?.textContent).toContain('Genome study')
    expect(sourceHeader?.textContent).toContain('https://example.com/paper')
    expect(sourceHeader?.textContent).not.toContain('Cited URL:')
    expect(sourceHeader?.querySelector('.lucide-link-2')).toBeNull()
    const sourceHeaderTitle = sourceHeader?.querySelector<HTMLElement>(
      '[data-source-preview-header-title]'
    )
    expect(sourceHeaderTitle?.className).toContain('text-text-000')
    const sourceHeaderUrl = sourceHeader?.querySelector<HTMLElement>(
      '[data-source-preview-header-url]'
    )
    expect(sourceHeaderUrl?.className).toContain('text-text-000/70')
    const sourceHeaderExternal = sourceHeader?.querySelector<HTMLButtonElement>(
      '[data-source-preview-header-external]'
    )
    const sourceHeaderClose = sourceHeader?.querySelector<HTMLButtonElement>(
      '[data-source-preview-header-close]'
    )
    expect(sourceHeader?.className).toContain('items-start')
    expect(sourceHeader?.className).not.toContain('items-center')
    expect(sourceHeader?.className).toContain('px-2')
    expect(sourceHeader?.className).toContain('py-1')
    expect(sourceHeaderExternal?.dataset.size).toBe('icon-xs')
    expect(sourceHeaderExternal?.className).toContain('text-text-100')
    expect(sourceHeaderExternal?.className).toContain('hover:text-text-000')
    expect(sourceHeaderClose?.dataset.size).toBe('icon-xs')
    expect(sourceHeaderClose?.className).toContain('text-text-100')
    expect(sourceHeaderClose?.className).toContain('hover:text-text-000')
    expect(sourceHeaderExternal?.nextElementSibling).toBe(sourceHeaderClose)
    expect(iframe?.getAttribute('src')).toBe('https://example.com/paper')
    expect(iframe?.getAttribute('title')).toBe('Source preview: Genome study')
    expect(container.querySelector('[aria-label="Open source in browser"]')).not.toBeNull()
    const sourcePanel = iframe?.closest<HTMLElement>('[role="tabpanel"]')
    expect(sourcePanel?.className).toContain('rounded-md')
    expect(sourcePanel?.className).toContain('bg-bg-000')
    expect(sourcePanel?.className).toContain('shadow-card')
    expect(sourcePanel?.parentElement?.className).toContain('pl-2')
    expect(sourcePanel?.parentElement?.className).toContain('pr-1')

    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem('item-1')
    })

    expect(container.querySelector('[data-source-preview-frame]')).toBe(iframe)
    expect(iframe?.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(true)
    expect(container.querySelector('[data-testid="file-content"]')).not.toBeNull()

    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem(createSourceItem().id)
    })

    expect(container.querySelector('[data-source-preview-frame]')).toBe(iframe)
    expect(iframe?.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(false)
  })

  it.each([
    ['loaded', '[data-source-preview-header-external]'],
    ['failed', '[data-source-preview-header-external]'],
    ['failed', '[data-source-preview-error] button']
  ] as const)(
    'opens the displayed source URL after a %s navigation via %s',
    async (phase, selector) => {
      const sourceItem = createSourceItem()
      const currentUrl = 'https://example.com/supplement'
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(sourceItem)
      await renderPanel()
      const iframe = container.querySelector('[data-source-preview-frame]')
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      try {
        await act(async () => {
          sourcePreviewListener!({
            sourceUrl: sourceItem.url,
            currentUrl,
            navigationId: 2,
            phase,
            httpStatusCode: phase === 'failed' ? 404 : 200,
            httpStatusText: phase === 'failed' ? 'Not Found' : 'OK',
            ...(phase === 'failed' ? { failure: 'http' } : {})
          })
        })
        expect(container.querySelector('[data-source-preview-header-url]')?.textContent).toBe(
          currentUrl
        )
        const button = [...container.querySelectorAll<HTMLButtonElement>(selector)].find(
          (candidate) =>
            candidate.getAttribute('aria-label') === 'Open source in browser' ||
            candidate.textContent === 'Open source in browser'
        )
        expect(button).toBeDefined()
        await act(async () => button!.click())
        expect(open).toHaveBeenLastCalledWith(currentUrl, '_blank', 'noreferrer')
        expect(container.querySelector('[data-source-preview-frame]')).toBe(iframe)
        expect(iframe?.getAttribute('src')).toBe(sourceItem.url)
        await act(async () => {
          container.querySelector<HTMLButtonElement>('[data-source-preview-header-close]')!.click()
        })
      } finally {
        open.mockRestore()
      }
    }
  )

  it.each(['http://example.com/paper', 'javascript:alert(1)', 'invalid'])(
    'keeps the HTTPS fallback for an invalid current source URL: %s',
    async (currentUrl) => {
      const sourceItem = createSourceItem()
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(sourceItem)
      await renderPanel()
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      try {
        await act(async () => {
          sourcePreviewListener!({
            sourceUrl: sourceItem.url,
            currentUrl,
            navigationId: 1,
            phase: 'loaded',
            httpStatusCode: 200,
            httpStatusText: 'OK'
          })
        })
        expect(container.querySelector('[data-source-preview-header-url]')?.textContent).toBe(
          sourceItem.url
        )
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-source-preview-header-external]')!
            .click()
        })
        expect(open).toHaveBeenCalledWith(sourceItem.url, '_blank', 'noreferrer')
      } finally {
        open.mockRestore()
      }
    }
  )

  it('does not grant remote source previews permission to open popup windows', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())

    await renderPanel()

    const iframe = container.querySelector<HTMLIFrameElement>('[data-source-preview-frame]')
    expect(iframe?.tagName).toBe('WEBVIEW')
    expect(iframe?.hasAttribute('allowpopups')).toBe(false)
    expect(iframe?.hasAttribute('preload')).toBe(false)
    expect(iframe?.getAttribute('partition')).toBe(SOURCE_PREVIEW_PARTITION)
  })

  it('closes a source preview from the header action', async () => {
    const sourceItem = createSourceItem()
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(sourceItem)

    await renderPanel({}, true)

    const closeButton = container.querySelector<HTMLButtonElement>(
      '[data-source-preview-header-close]'
    )
    expect(closeButton?.getAttribute('aria-label')).toBe('Close preview of Genome study')

    await act(async () => closeButton?.click())

    expect(usePreviewWorkbenchStore.getState().items).not.toContainEqual(sourceItem)
    expect(container.querySelector('[data-source-preview-frame]')).toBeNull()
  })

  it('keeps an HTTPS source webview mounted while the preview panel is collapsed', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())

    await renderPanel()

    const iframe = container.querySelector<HTMLIFrameElement>('[data-source-preview-frame]')
    await act(async () => usePreviewWorkbenchStore.getState().collapsePanel())

    expect(container.querySelector('[data-source-preview-frame]')).toBe(iframe)
    expect(iframe?.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(true)

    await act(async () => usePreviewWorkbenchStore.getState().togglePanel())

    expect(container.querySelector('[data-source-preview-frame]')).toBe(iframe)
    expect(iframe?.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(false)
  })

  it('shows a two-pixel simulated loading bar until the source frame loads', async () => {
    vi.useFakeTimers()
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())

    await renderPanel()

    const progress = container.querySelector<HTMLElement>('[data-source-preview-progress]')
    const progressFill = progress?.querySelector<HTMLElement>('[data-source-preview-progress-fill]')
    const skeleton = container.querySelector<HTMLElement>('[data-source-preview-skeleton]')
    expect(progress).not.toBeNull()
    expect(skeleton).not.toBeNull()
    expect(progress?.className).toContain('h-0.5')
    expect(progress?.getAttribute('role')).toBe('progressbar')
    expect(progress?.getAttribute('aria-valuenow')).toBeNull()
    expect(progressFill?.style.transform).toBe('scaleX(0.08)')

    await act(async () => vi.advanceTimersByTimeAsync(700))

    const advancedProgress = Number(progressFill?.style.transform.match(/scaleX\(([^)]+)\)/u)?.[1])
    expect(advancedProgress).toBeGreaterThan(0.08)
    expect(advancedProgress).toBeLessThanOrEqual(0.9)

    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(progressFill?.style.transform).toBe('scaleX(0.9)')
    expect(vi.getTimerCount()).toBe(0)

    await act(async () => {
      // A fast navigation can finish before React commits the loading update.
      sourcePreviewListener?.({ phase: 'loading', currentUrl: 'https://example.com/paper' })
      sourcePreviewListener?.({
        navigationId: 1,
        sourceUrl: 'https://example.com/paper',
        currentUrl: 'https://example.com/paper',
        phase: 'loaded',
        httpStatusCode: 200,
        httpStatusText: 'OK'
      })
    })

    expect(progressFill?.style.transform).toBe('scaleX(1)')
    await act(async () => vi.advanceTimersByTimeAsync(250))
    expect(container.querySelector('[data-source-preview-progress]')).toBeNull()
    expect(container.querySelector('[data-source-preview-skeleton]')).toBeNull()

    await act(async () => {
      container.querySelector('[data-source-preview-frame]')!.dispatchEvent(
        Object.assign(new Event('did-navigate-in-page'), {
          isMainFrame: true,
          url: 'https://example.com/paper#results'
        })
      )
    })
    expect(container.querySelector('[data-source-preview-progress]')).toBeNull()
  })

  it('shows a retryable ErrorNotice with the blocked-frame failure reason', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())

    await renderPanel()
    const firstIframe = container.querySelector<HTMLIFrameElement>('[data-source-preview-frame]')

    await act(async () => {
      sourcePreviewListener?.({
        navigationId: 1,
        sourceUrl: 'https://example.com/paper',
        currentUrl: 'https://example.com/paper',
        phase: 'failed',
        failure: 'blocked',
        errorCode: -27,
        errorDescription: 'ERR_BLOCKED_BY_RESPONSE'
      })
    })

    const alert = container.querySelector<HTMLElement>('[data-source-preview-error]')
    expect(alert?.textContent).toContain('Could not load this source')
    expect(alert?.textContent).toContain('A security policy blocked this page in the sidebar.')
    const diagnostics = alert!.querySelector('details')!
    expect(diagnostics.open).toBe(false)
    expect(diagnostics.textContent).toContain('ERR_BLOCKED_BY_RESPONSE (-27)')
    expect(diagnostics.closest('[role="alert"]')).toBeNull()
    expect(container.querySelector('[data-source-preview-progress]')).toBeNull()

    Object.assign(firstIframe!, { reload: vi.fn() })
    const retryButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Try again'
    )
    await act(async () => retryButton?.click())

    expect(container.querySelector('[data-source-preview-skeleton]')).not.toBeNull()
    expect(container.querySelector('[data-source-preview-frame]')).toBe(firstIframe)
  })

  it('preserves a failed source state while its tab is inactive', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())
    usePreviewWorkbenchStore.getState().upsertItem(createFileItem({}))

    await renderPanel()

    await act(async () => {
      sourcePreviewListener?.({
        navigationId: 1,
        sourceUrl: 'https://example.com/paper',
        currentUrl: 'https://example.com/paper',
        phase: 'failed',
        failure: 'network',
        errorCode: -102,
        errorDescription: 'ERR_CONNECTION_REFUSED'
      })
    })

    const error = container.querySelector('[data-source-preview-error]')
    expect(error?.textContent).toContain('ERR_CONNECTION_REFUSED (-102)')

    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem('item-1')
    })
    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem(createSourceItem().id)
    })

    expect(container.querySelector('[data-source-preview-error]')).toBe(error)
    expect(container.querySelector('[data-source-preview-skeleton]')).toBeNull()
  })

  it('releases a source webview and its cached state only when the tab closes', async () => {
    const sourceItem = createSourceItem()
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(sourceItem)
    usePreviewWorkbenchStore.getState().upsertItem(createFileItem({}))

    await renderPanel({}, true)

    const firstIframe = container.querySelector('[data-source-preview-frame]')
    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem('item-1')
    })

    await act(async () => {
      usePreviewWorkbenchStore.getState().removeItem(sourceItem.id)
    })
    expect(container.querySelector('[data-source-preview-frame]')).toBeNull()

    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(sourceItem)
    })
    expect(container.querySelector('[data-source-preview-frame]')).not.toBe(firstIframe)
    expect(container.querySelector('[data-source-preview-skeleton]')).not.toBeNull()
  })

  it('restarts source loading progress when the active URL changes', async () => {
    vi.useFakeTimers()
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createSourceItem())

    await renderPanel()
    await act(async () => vi.advanceTimersByTimeAsync(700))

    const firstIframe = container.querySelector<HTMLIFrameElement>('[data-source-preview-frame]')
    const firstFill = container.querySelector<HTMLElement>('[data-source-preview-progress-fill]')
    expect(firstFill?.style.transform).not.toBe('scaleX(0.08)')

    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createSourceItem({
          title: 'Second study',
          url: 'https://example.com/second'
        })
      )
    })

    const restartedFill = container.querySelector<HTMLElement>(
      '[data-source-preview-progress-fill]'
    )
    expect(restartedFill?.style.transform).toBe('scaleX(0.08)')

    await act(async () => {
      firstIframe?.dispatchEvent(new Event('load'))
    })
    expect(restartedFill?.style.transform).toBe('scaleX(0.08)')
    expect(container.querySelector('[data-source-preview-progress]')).not.toBeNull()
  })

  it('wraps an active file in a compact card with middle-ellipsis title and header actions', async () => {
    const name = 'global_climate_anomaly_analysis_1850-2025.csv'
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        title: name,
        name,
        path: `/workspace/${name}`,
        format: 'csv'
      })
    )

    await renderPanel()

    const card = container.querySelector('[data-testid="preview-card"]')
    const header = card?.querySelector('[data-testid="preview-card-header"]')
    const headerFileName = header?.querySelector('[data-testid="file-name-root"]')
    const tabBar = container.querySelector('[data-testid="preview-tab-strip"]')
    const fileTab = tabBar?.querySelector(`[role="tab"][title="${name}"]`)
    const fileTabContainer = fileTab?.parentElement

    expect(card?.className).toContain('rounded-md')
    expect(card?.className).toContain('shadow-card')
    expect(card?.className).not.toContain('border-[0.5px]')
    expect(card?.className).not.toContain('border-border-300/35')
    expect(card?.parentElement?.className).toContain('pl-2')
    expect(card?.parentElement?.className).toContain('pr-1')
    expect(card?.parentElement?.className).not.toContain('px-2')
    expect(header?.className).toContain('h-8')
    expect(headerFileName?.querySelector('[data-testid="file-name-head"]')?.textContent).toBe(
      'global_climate_anomaly_analysis_1850'
    )
    expect(headerFileName?.querySelector('[data-testid="file-name-tail"]')?.textContent).toBe(
      '-2025'
    )
    expect(headerFileName?.querySelector('[data-testid="file-name-extension"]')?.textContent).toBe(
      '.csv'
    )
    expect(header?.querySelector(`[aria-label="Download ${name}"]`)).not.toBeNull()
    expect(
      header?.querySelector(`[aria-label="Open full screen preview of ${name}"]`)
    ).not.toBeNull()
    expect(header?.querySelector(`[aria-label="Close preview of ${name}"]`)).not.toBeNull()
    expect(tabBar?.querySelector('[role="tablist"]')).not.toBeNull()
    expect(tabBar?.className).toContain('min-w-0')
    expect(tabBar?.className).toContain('flex-1')
    expect(fileTabContainer?.className).toContain('max-w-[160px]')
    expect(fileTabContainer?.className.split(' ')).not.toContain('w-[160px]')
    expect(fileTab?.className.split(' ')).not.toContain('flex-1')
    expect(tabBar?.querySelector('[role="tab"][aria-selected="true"]')).not.toBeNull()
    const tabFileName = fileTab?.querySelector('[data-testid="file-name-root"]')
    expect(tabFileName?.className.split(' ')).not.toContain('flex-1')
    expect(tabFileName?.querySelector('[data-testid="file-name-head"]')?.textContent).toBe(
      'global_climate_anomaly_analysis_1850'
    )
    expect(fileTab?.querySelector('[data-testid="file-name-ellipsis"]')).toBeNull()
    expect(fileTab?.querySelector('[data-testid="file-name-tail"]')?.textContent).toBe('-2025')
    const tabExtension = fileTab?.querySelector('[data-testid="file-name-extension"]')
    expect(tabExtension?.textContent).toBe('.csv')
    expect(tabExtension?.className).toContain('shrink-0')
    expect(container.querySelector('[role="tabpanel"]')).not.toBeNull()
    expect(tabBar?.querySelector(`[data-preview-close="${name}"]`)).not.toBeNull()
  })

  it('opens and closes a large file preview without removing the workbench tab', async () => {
    const name = 'report.pdf'
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        title: name,
        name,
        path: `/workspace/${name}`,
        format: 'pdf'
      })
    )

    await renderPanel()
    const compactContent = container.querySelector('[data-testid="file-content"]')

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[aria-label="Open full screen preview of ${name}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
    const overlay = Array.from(document.body.querySelectorAll<HTMLElement>('div')).find((element) =>
      element.className.includes('bg-black/50')
    )
    expect(dialog).not.toBeNull()
    expect(overlay?.className).toContain('data-[state=open]:fade-in-0')
    expect(dialog?.className).toContain('h-[90vh]')
    expect(dialog?.className).toContain('w-[90vw]')
    expect(dialog?.className).toContain('max-w-[calc(100vw-2rem)]')
    expect(dialog?.className).toContain('min-w-0')
    expect(dialog?.className).toContain('overscroll-contain')
    expect(dialog?.className).toContain('rounded-xl')
    expect(dialog?.className).toContain('border-border')
    expect(dialog?.className).toContain('bg-card')
    expect(dialog?.className).toContain('shadow-dialog')
    expect(dialog?.className).toContain('data-[state=open]:zoom-in-95')
    expect(dialog?.querySelector('[data-testid="file-content"]')?.textContent).toContain(name)
    expect(dialog?.querySelector('[data-testid="file-content"]')).toBe(compactContent)
    expect(dialog?.querySelector(`[aria-label="Open full screen preview of ${name}"]`)).toBeNull()

    await act(async () => {
      dialog
        ?.querySelector<HTMLButtonElement>(`[aria-label="Close preview of ${name}"]`)
        ?.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    // The full-screen dialog floats at z-[61]; header tooltips must layer above it. Radix puts
    // role="tooltip" on a visually-hidden span, so assert on the styled content div instead.
    expect(
      document.body.querySelector('[data-radix-popper-content-wrapper] [data-state]')?.className
    ).toContain('z-[70]')

    const contextMenuEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 96
    })
    await act(async () => {
      dialog
        ?.querySelector('[data-testid="preview-file-content-surface"]')
        ?.dispatchEvent(contextMenuEvent)
      await Promise.resolve()
    })
    expect(contextMenuEvent.defaultPrevented).toBe(true)
    expect(
      document.body.querySelector('[data-testid="preview-content-context-menu"]')?.classList
    ).toContain('z-[70]')

    await act(async () => {
      dialog
        ?.querySelector<HTMLButtonElement>(`[aria-label="Close preview of ${name}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(usePreviewWorkbenchStore.getState()).toMatchObject({
      activeItemId: 'item-1',
      panelState: 'open'
    })
    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-1'])
  })

  it('supports keyboard navigation between preview tabs', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )
    await renderPanel()

    const firstTab = container.querySelector<HTMLButtonElement>('[role="tab"]')
    await act(async () => {
      firstTab?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      'file-2.pdf'
    )
  })

  it('scrolls a clipped active preview tab inside the tab list', async () => {
    await renderTwoFileTabs()
    const { scrollTo } = mockTabScrollGeometry({
      tabIndex: 1,
      listBounds: [100, 300],
      tabBounds: [260, 360],
      scrollLeft: 40
    })

    await act(async () => {
      container
        .querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(scrollTo).toHaveBeenCalledOnce()
    expect(scrollTo).toHaveBeenCalledWith({
      behavior: 'smooth',
      left: 108
    })
  })

  it('avoids smooth tab scrolling when the user prefers reduced motion', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true }))
    )
    await renderTwoFileTabs()
    const { scrollTo } = mockTabScrollGeometry({
      tabIndex: 1,
      listBounds: [100, 300],
      tabBounds: [260, 360]
    })

    await act(async () => {
      container
        .querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(scrollTo).toHaveBeenCalledWith({
      behavior: 'auto',
      left: 68
    })
  })

  it('does not scroll when the active preview tab is already fully visible', async () => {
    await renderTwoFileTabs()
    const { scrollTo } = mockTabScrollGeometry({
      tabIndex: 1,
      listBounds: [100, 300],
      tabBounds: [160, 260]
    })

    await act(async () => {
      container
        .querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('rechecks active tab visibility when the preview panel width changes', async () => {
    let notifyResize: (() => void) | undefined
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = () => callback([], this as unknown as ResizeObserver)
        }

        observe = observe
        disconnect = disconnect
      }
    )
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    await renderPanel()
    const { tabBar, scrollTo } = mockTabScrollGeometry({
      tabIndex: 0,
      listBounds: [100, 260],
      tabBounds: [220, 300]
    })

    await act(async () => {
      notifyResize?.()
    })

    expect(observe).toHaveBeenCalledWith(tabBar)
    expect(scrollTo).toHaveBeenCalledWith({ behavior: 'auto', left: 48 })
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('leaves vertical arrows available to the page for a horizontal tab list', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )
    await renderPanel()

    const firstTab = container.querySelector<HTMLButtonElement>('[role="tab"]')
    await act(async () => {
      firstTab?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
  })

  it('exposes the active tab close button and preserves Delete navigation', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )
    await renderPanel()

    const closeAffordances = container.querySelectorAll<HTMLElement>(
      '[data-testid="preview-tab-strip"] [data-preview-close]'
    )
    const tabList = container.querySelector('[role="tablist"][aria-label="Open previews"]')!
    const ownedTabs = tabList
      .getAttribute('aria-owns')!
      .split(' ')
      .map((id) => document.getElementById(id))
    expect(ownedTabs).toEqual(Array.from(container.querySelectorAll('[role="tab"]')))
    expect(ownedTabs).toHaveLength(2)
    expect(tabList.querySelector('button')).toBeNull()
    expect(Array.from(closeAffordances).map((element) => element.tabIndex)).toEqual([0, -1])
    expect(
      Array.from(closeAffordances).every(
        (element) =>
          element.tagName === 'BUTTON' &&
          element.hasAttribute('aria-label') &&
          !element.closest('[role="tab"]')
      )
    ).toBe(true)

    const firstTab = container.querySelector<HTMLButtonElement>('[role="tab"]')!
    firstTab.focus()
    await act(async () => {
      firstTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-2'])
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
    expect(document.activeElement?.textContent).toContain('file-2.pdf')
  })

  it('passes upload file sources through to the active preview content', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        id: 'upload:upload-1',
        title: 'upload.png',
        name: 'upload.png',
        path: '/Users/example/.open-science/uploads/default-project/session-1/upload.png',
        source: 'upload',
        managedFileId: 'upload-1'
      })
    )

    await renderPanel()

    expect(container.querySelector('[data-testid="file-content"]')?.textContent).toBe(
      'file:image:upload:upload.png:/Users/example/.open-science/uploads/default-project/session-1/upload.png'
    )

    const downloadButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Download upload.png"]'
    )
    await act(async () => {
      downloadButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'upload',
      projectId: 'default',
      fileId: 'upload-1',
      suggestedName: 'upload.png'
    })
  })

  it('routes tool preview items to PreviewToolContent', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createToolItem({}))

    await renderPanel()

    expect(container.querySelector('[data-testid="tool-content"]')?.textContent).toBe(
      'tool:notebook'
    )
    expect(container.querySelector('[aria-label^="Download "]')).toBeNull()
    expect(container.querySelector('[data-preview-close="Tool preview"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="preview-card"]')).toBeNull()
    expect(container.querySelector('[data-testid="preview-card-header"]')).toBeNull()
    const toolTab = container.querySelector<HTMLElement>('[role="tab"]')
    expect(toolTab?.querySelector('.lucide-book-open')).not.toBeNull()
    expect(toolTab?.querySelector('.lucide-file, .lucide-folder-open')).toBeNull()
    expect(
      container.querySelector(`#${toolTab?.getAttribute('aria-controls')}`)?.getAttribute('role')
    ).toBe('tabpanel')
  })

  it('renders the Files project tool tab when it is active', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      id: 'tool:project:files',
      sessionId: '__project_files__',
      title: 'Files',
      type: 'tool',
      toolKind: 'files'
    } as never)

    await renderPanel()

    expect(container.querySelector('button[title="Files"]')).not.toBeNull()
    expect(container.querySelector('button[title="Files"] .lucide-folder-open')).not.toBeNull()
    expect(container.querySelector('button[title="Files"] .lucide-file')).toBeNull()
    expect(container.querySelector('[data-testid="tool-content"]')?.textContent).toBe('tool:files')
    expect(container.querySelector('[data-testid="preview-card"]')).toBeNull()
  })

  it('expands a tool tab into a modal surface without remounting its content', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      id: 'tool:project:files',
      sessionId: '__project_files__',
      title: 'Files',
      type: 'tool',
      toolKind: 'files'
    } as never)

    await renderPanel()

    const inlineContent = container.querySelector('[data-testid="tool-content"]')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('[role="tabpanel"]')?.className).toContain('overflow-y-auto')

    await act(async () => {
      usePreviewWorkbenchStore.getState().setToolItemExpanded('tool:project:files')
    })

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
    const overlay = Array.from(document.body.querySelectorAll<HTMLElement>('div')).find((element) =>
      element.className.includes('bg-black/50')
    )
    expect(dialog).not.toBeNull()
    expect(overlay).not.toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.getAttribute('aria-label')).toBe('Files')
    expect(dialog?.className).toContain('h-[90vh]')
    expect(dialog?.className).toContain('w-[90vw]')
    expect(dialog?.className).toContain('max-w-[calc(100vw-2rem)]')
    expect(dialog?.className).toContain('min-w-0')
    expect(dialog?.querySelector('[data-testid="tool-content"]')).toBe(inlineContent)

    await act(async () => {
      dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().expandedToolItemId).toBeNull()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('[data-testid="tool-content"]')).toBe(inlineContent)
  })

  const panelId = (itemId: string): string => `preview-panel-${encodeURIComponent(itemId)}`

  it('keeps a tool panel mounted while a file tab is active', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createToolItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(createFileItem({}))

    await renderPanel()

    // Node identity is the signal: a remount replaces the DOM node and loses component state such
    // as the local file browser's current directory.
    const toolContent = container.querySelector('[data-testid="tool-content"]')
    expect(toolContent).not.toBeNull()
    expect(toolContent?.getAttribute('data-active')).toBe('true')
    const toolPanel = container.querySelector(`#${panelId('tool-1')}`)
    expect(toolPanel?.hasAttribute('hidden')).toBe(false)

    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem('item-1')
    })

    expect(container.querySelector('[data-testid="file-content"]')).not.toBeNull()
    expect(container.querySelector(`#${panelId('tool-1')}`)?.hasAttribute('hidden')).toBe(true)
    expect(toolContent?.getAttribute('data-active')).toBe('false')
    expect(container.querySelector('[data-testid="tool-content"]')).toBe(toolContent)

    await act(async () => {
      usePreviewWorkbenchStore.getState().activateItem('tool-1')
    })

    expect(container.querySelector(`#${panelId('tool-1')}`)?.hasAttribute('hidden')).toBe(false)
    expect(toolContent?.getAttribute('data-active')).toBe('true')
    expect(container.querySelector('[data-testid="tool-content"]')).toBe(toolContent)
    await act(async () => usePreviewWorkbenchStore.getState().collapsePanel())
    expect(toolContent?.getAttribute('data-active')).toBe('false')
  })

  it('activates a different tab on click and swaps the rendered content', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )

    await renderPanel()

    const secondTabButton = container.querySelector<HTMLButtonElement>('button[title="file-2.pdf"]')
    await act(async () => {
      secondTabButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
    expect(container.querySelector('[data-testid="file-content"]')?.textContent).toBe(
      'file:pdf:artifact:file-2.pdf:/workspace/file-2.pdf'
    )
  })

  it('closes an inactive tab without activating or mounting its content', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )
    await renderPanel()

    const closeInactiveTab = container.querySelector<HTMLElement>(
      '[data-testid="preview-tab-strip"] [data-preview-close="file-2.pdf"]'
    )
    await act(async () => {
      closeInactiveTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-1'])
    expect(container.querySelector('[data-testid="file-content"]')?.textContent).toContain(
      'file-1.png'
    )
  })

  it('closes a tab, removes it from the store, and repairs the active tab', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'file-2.pdf',
        format: 'pdf',
        path: '/workspace/file-2.pdf',
        name: 'file-2.pdf'
      })
    )

    await renderPanel()

    const closeButton = container.querySelector<HTMLElement>('[data-preview-close="file-1.png"]')
    await act(async () => {
      closeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-2'])
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
  })

  it('unmounts active preview content while the panel is collapsed', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))

    await renderPanel()
    expect(container.querySelector('[data-testid="file-content"]')).not.toBeNull()

    await act(async () => usePreviewWorkbenchStore.getState().collapsePanel())
    expect(container.querySelector('[data-testid="file-content"]')).toBeNull()

    await act(async () => usePreviewWorkbenchStore.getState().togglePanel())
    expect(container.querySelector('[data-testid="file-content"]')).not.toBeNull()
  })

  it('collapses the panel full-screen preview after View in context navigates', async () => {
    const name = 'figure.png'
    // The managed-artifact identity and a live origin session make View in context actionable.
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        title: name,
        name,
        path: `/workspace/${name}`,
        artifactId: 'artifact-1',
        projectId: 'project-1',
        sessionId: 'session-1'
      })
    )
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
    const session = (id: string, updatedAt: number): ChatSession => ({
      id,
      projectId: 'project-1',
      title: id,
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      artifacts: [],
      filesRevision: 1,
      createdAt: 1,
      updatedAt
    })
    useSessionStore.setState({
      sessions: [session('session-1', 1), session('session-2', 2)],
      selectedSessionId: 'session-2'
    })
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'project-1' })
    window.api = {
      saveManagedFile: vi.fn().mockResolvedValue({ saved: true }),
      managedFileVersions: {},
      artifacts: {
        getLineage: vi.fn().mockResolvedValue({
          artifactId: 'artifact-1',
          filename: name,
          originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
          versions: []
        })
      }
    } as unknown as Window['api']

    await renderPanel()
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[aria-label="Open full screen preview of ${name}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`[aria-label="View in context for ${name}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(useSessionStore.getState().selectedSessionId).toBe('session-1')
    // The floating preview must step aside so the switched conversation is visible.
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('[role="tabpanel"]')).not.toBeNull()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
  })

  it.each(['before', 'after'] as const)(
    'shows a restored Side chat when preview persistence finishes %s hydration',
    async (order) => {
      const store = usePreviewWorkbenchStore.getState()
      store.activateProject('default')
      const restorePreview = (): void => {
        usePreviewWorkbenchStore
          .getState()
          .activateProject('default', { items: [], panelState: 'collapsed' })
      }
      if (order === 'before') restorePreview()
      window.api.sideChat = {
        list: vi.fn(async () => ({
          revision: 1,
          chats: [
            {
              revision: 1,
              sideSessionId: 'saved-side',
              parentSessionId: 'saved-parent',
              projectId: 'default',
              running: false,
              entries: [
                {
                  id: 'saved-answer',
                  kind: 'message',
                  role: 'assistant',
                  text: 'Answer retained across restart'
                }
              ]
            }
          ]
        })),
        close: vi.fn(),
        onEvent: vi.fn(() => () => undefined)
      } as unknown as Window['api']['sideChat']
      root = createRoot(container)
      await act(async () =>
        root.render(
          <SideChatProvider>
            <PreviewPanel
              panelRef={{ current: null }}
              defaultSize="40%"
              minSize="30%"
              onResize={vi.fn()}
            />
          </SideChatProvider>
        )
      )
      if (order === 'after') act(restorePreview)
      expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
        'Side chat'
      )
      const panel = container.querySelector('[data-testid="side-chat-panel"]')
      expect(panel?.textContent).toContain('Answer retained across restart')
      expect(panel?.querySelector('textarea')).not.toBeNull()
      expect(window.api.sideChat.close).not.toHaveBeenCalled()
      act(() => usePreviewWorkbenchStore.getState().collapsePanel())
      expect(usePreviewWorkbenchStore.getState().panelState).toBe('collapsed')
    }
  )

  it('keeps sibling Side chat tab names fixed when conversations differ', async () => {
    usePreviewWorkbenchStore.getState().activateProject('default')
    window.api.sideChat = {
      list: vi.fn(async () => ({
        revision: 2,
        chats: ['Compare cohorts', 'Check confidence intervals'].map((text, index) => ({
          revision: index + 1,
          sideSessionId: `side-${index + 1}`,
          parentSessionId: 'parent-session',
          projectId: 'default',
          running: false,
          entries: [
            {
              id: `user-${index + 1}`,
              kind: 'message' as const,
              role: 'user' as const,
              text
            }
          ]
        }))
      })),
      close: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    } as unknown as Window['api']['sideChat']
    root = createRoot(container)
    await act(async () =>
      root.render(
        <SideChatProvider>
          <PreviewPanel
            panelRef={{ current: null }}
            defaultSize="40%"
            minSize="30%"
            onResize={vi.fn()}
          />
        </SideChatProvider>
      )
    )

    const labels = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(labels).toEqual(['Side chat', 'Side chat'])
  })

  it('renders a live Side chat and its independent composer inside the right panel', async () => {
    useProjectStore.setState({
      projects: [
        {
          id: 'default',
          name: 'Default',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      isLoaded: true
    })
    useSessionStore.setState({
      sessions: [
        {
          id: 'right-parent',
          projectId: 'default',
          title: 'Main analysis',
          description: 'Compare the two cohorts',
          cwd: '/workspace',
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          messages: [
            {
              id: 'right-user',
              eventIds: [],
              role: 'user',
              content: 'Compare the two cohorts',
              status: 'complete',
              createdAt: 1,
              updatedAt: 1
            }
          ]
        } satisfies ChatSession
      ]
    })
    const openSession = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
    usePreviewWorkbenchStore.getState().activateProject('default')
    window.api.sideChat = {
      start: vi.fn(async () => ({
        sideSessionId: 'right-side',
        frameworkId: 'claude-code' as const
      })),
      send: vi.fn(),
      close: vi.fn(),
      cancel: vi.fn(),
      onEvent: vi.fn(() => () => undefined)
    } as unknown as Window['api']['sideChat']
    let chat!: ReturnType<typeof useSideChatController>
    const Harness = (): null => {
      chat = useSideChatController({ sessionId: 'right-parent', projectId: 'default' })
      return null
    }
    root = createRoot(container)
    await act(async () =>
      root.render(
        <SideChatProvider>
          <Harness />
          <PreviewPanel
            panelRef={{ current: null }}
            defaultSize="40%"
            minSize="30%"
            onResize={vi.fn()}
          />
        </SideChatProvider>
      )
    )
    await act(async () => {
      await chat.start('Question in the right panel')
    })
    const panel = container.querySelector('#right-panel [data-testid="side-chat-panel"]')
    expect(panel).not.toBeNull()
    expect(panel?.textContent).toContain('Question in the right panel')
    expect(panel?.querySelector('textarea')).not.toBeNull()
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      'Side chat'
    )
    expect(container.querySelector('[role="tab"]')?.textContent).not.toContain('Main analysis')
    expect(container.querySelector('[role="tab"] svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(
      container
        .querySelector('[data-testid="preview-tab-strip"]')
        ?.classList.contains('scrollbar-auto-hide')
    ).toBe(true)
    const information = panel!.querySelector<HTMLButtonElement>(
      '[aria-label="Session information: Side chat"]'
    )!
    await act(async () => information.click())
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Main analysis')
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
      'Compare the two cohorts'
    )
    await act(async () => information.click())
    await act(async () => chat.setDraft('Keep this unfinished question'))
    const textarea = panel!.querySelector('textarea')!
    const enterFullScreen = (): void =>
      panel!.querySelector<HTMLButtonElement>('[aria-label="Enter full screen"]')!.click()
    await act(async () => enterFullScreen())
    expect(panel!.closest('[role="dialog"]')).not.toBeNull()
    expect(panel!.querySelector('textarea')).toBe(textarea)
    expect(textarea.value).toBe('Keep this unfinished question')
    expect(panel!.textContent).toContain('Question in the right panel')
    await act(async () =>
      panel!.querySelector<HTMLButtonElement>('[aria-label="Exit full screen"]')!.click()
    )
    expect(panel!.closest('[role="dialog"]')).toBeNull()
    expect(panel!.querySelector('textarea')).toBe(textarea)
    await act(async () => enterFullScreen())
    const viewMain = panel!.querySelector<HTMLButtonElement>('[aria-label="View main session"]')!
    expect(viewMain.querySelector('svg.lucide-locate-fixed[aria-hidden="true"]')).not.toBeNull()
    await act(async () => viewMain.click())
    expect(openSession).toHaveBeenCalledWith('default', 'right-parent', 'user')
    expect(usePreviewWorkbenchStore.getState().expandedToolItemId).toBeNull()
    expect(panel!.querySelector('textarea')).toBe(textarea)
    expect(window.api.sideChat.cancel).not.toHaveBeenCalled()
    expect(window.api.sideChat.close).not.toHaveBeenCalled()
    openSession.mockRestore()
  })

  it('switches to a matching Side chat after a drag hover and cancels a departed hover', async () => {
    const store = usePreviewWorkbenchStore.getState()
    store.upsertAndActivateItem(
      createToolItem({
        id: 'side-one',
        sideChatId: 'one',
        toolKind: 'side-chat',
        projectId: 'default',
        title: 'Side chat'
      })
    )
    store.upsertAndActivateItem(
      createToolItem({
        id: 'side-two',
        sideChatId: 'two',
        toolKind: 'side-chat',
        projectId: 'default',
        title: 'Side chat'
      })
    )
    await renderPanel()
    const unregister = annotationTransfers.register('hover-source', {
      read: () => ({
        projectId: 'default',
        parentSessionId: 'session-1',
        annotation: {
          id: 'quote',
          kind: 'text',
          target: 'agent',
          quote: 'Evidence',
          source: { kind: 'agent-message', sessionId: 'session-1', messageId: 'message' }
        }
      }),
      remove: vi.fn()
    })
    annotationTransfers.begin('hover-source')
    vi.useFakeTimers()
    const tab = container.querySelector('[role="tab"][aria-selected="false"]')!
    const hover = (): void => {
      const event = new Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: { types: [ANNOTATION_DRAG_TYPE] } })
      tab.dispatchEvent(event)
    }
    act(() => {
      hover()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('side-two')
    act(() => {
      tab.dispatchEvent(new Event('dragleave', { bubbles: true }))
      vi.runOnlyPendingTimers()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('side-two')
    act(() => {
      hover()
      vi.runOnlyPendingTimers()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('side-one')
    annotationTransfers.cancel()
    unregister()
  })

  it('navigates to a Side chat parent from its shared context menu', async () => {
    const openSession = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createToolItem({
        id: 'side-chat-tab',
        projectId: 'default',
        sessionId: 'side-parent',
        toolKind: 'side-chat',
        title: 'Side chat'
      })
    )
    await renderPanel()
    expect(container.querySelector('[role="tab"] [aria-label="View main session"]')).toBeNull()
    await openTabContextMenu(0)
    await clickMenuCommand('view-session')
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenLastCalledWith('default', 'side-parent', 'user')
    openSession.mockRestore()
  })

  it('opens a tab menu on right-click without activating the tab', async () => {
    await renderTwoFileTabs()

    await openTabContextMenu(1)

    expect(document.body.querySelector('[data-testid="preview-tab-context-menu"]')).not.toBeNull()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      'file-1.png'
    )
  })

  it('shows managed-file actions for an artifact tab and shared-only for a tool tab', async () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(createToolItem({}))
    await renderPanel()

    await openTabContextMenu(0)
    expect(menuCommands()).toEqual(['close', 'close-others', 'download'])
    // Every entry renders its icon (×, ⊗, ↓) ahead of the label.
    for (const menuItem of document.body.querySelectorAll('[role="menuitem"]')) {
      expect(menuItem.querySelector('svg')).not.toBeNull()
    }

    await openTabContextMenu(1)
    expect(menuCommands()).toEqual(['close', 'close-others'])
    expect(
      document.body.querySelector('[data-testid="preview-tab-context-menu"] [role="separator"]')
    ).toBeNull()
  })

  it.each([undefined, 1, 2])(
    'gates the PDF tab reading entry for %s confirmed pages',
    async (pageCount) => {
      pdfPreviewReport.pageCount = pageCount
      useSessionStore.setState({ sessions: [], selectedSessionId: undefined })
      usePreviewWorkbenchStore.getState().activateProject('project-1')
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createFileItem({
          projectId: 'project-1',
          format: 'pdf',
          name: 'paper.pdf',
          title: 'paper.pdf',
          selectedVersionId: 'version-1'
        })
      )
      await renderPanel()
      await openTabContextMenu(0)
      expect(menuCommands().includes('toggle-pdf-context')).toBe(pageCount === 2)
      expect(menuCommands()).toContain('download')
    }
  )

  it('keeps confirmed inactive PDF counts and invalidates replaced or reopened tabs', async () => {
    useSessionStore.setState({ sessions: [], selectedSessionId: undefined })
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    const pdf = createFileItem({
      projectId: 'project-1',
      format: 'pdf',
      name: 'paper.pdf',
      title: 'paper.pdf',
      selectedVersionId: 'version-1'
    })
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(pdf)
    await renderPanel()
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(createToolItem({}))
    })
    await openTabContextMenu(0)
    expect(menuCommands()).toContain('toggle-pdf-context')

    pdfPreviewReport.pageCount = undefined
    await act(async () => {
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem({ ...pdf, selectedVersionId: 'version-2' })
    })
    await openTabContextMenu(0)
    expect(menuCommands()).not.toContain('toggle-pdf-context')
    await act(async () => {
      pdfPreviewReport.props.mock.calls
        .at(-1)?.[0]
        .onPdfReadingPositionChange({ pageNumber: 1, pageCount: 2 })
    })
    await openTabContextMenu(0)
    expect(menuCommands()).toContain('toggle-pdf-context')

    const current = usePreviewWorkbenchStore.getState().items.find((entry) => entry.id === pdf.id)!
    await act(async () => {
      usePreviewWorkbenchStore.getState().removeItem(pdf.id)
    })
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(current)
    })
    await openTabContextMenu(1)
    expect(menuCommands()).not.toContain('toggle-pdf-context')
  })

  it('keeps a Literature PDF renderer mounted when its first-send binding is materialized', async () => {
    const entry = {
      id: 'literature-item-1',
      item: { title: 'Exact sources' },
      attachments: [
        {
          id: 'attachment-1',
          kind: 'fullText',
          versions: [
            {
              id: 'literature-version-1',
              versionNumber: 1,
              filename: 'exact.pdf',
              contentType: 'application/pdf',
              sizeBytes: 1024,
              pageCount: 2
            }
          ]
        }
      ]
    } as unknown as LiteratureItemView
    const reading = literatureReadingDocument(entry)!
    const durable = createPreviewFileItemFromPdfContext(
      {
        version: 1,
        bindingId: 'binding-1',
        sourceKind: 'literature-attachment-version',
        sourceFileId: 'attachment-1',
        sourceVersionId: 'literature-version-1',
        name: 'exact.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        checksum: 'a'.repeat(64),
        linkedAt: 2
      },
      'project-1'
    )
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      ...reading.item,
      projectId: 'project-1'
    })
    await renderPanel()
    const initialContent = container.querySelector('[data-testid="file-content"]')
    expect(initialContent).not.toBeNull()

    await act(async () => usePreviewWorkbenchStore.getState().upsertAndActivateItem(durable))

    expect(container.querySelector('[data-testid="file-content"]')).toBe(initialContent)
  })

  it('does not reuse a previous project PDF count', async () => {
    useSessionStore.setState({ sessions: [], selectedSessionId: undefined })
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    const pdf = createFileItem({
      projectId: 'project-1',
      format: 'pdf',
      name: 'paper.pdf',
      title: 'paper.pdf',
      selectedVersionId: 'version-1'
    })
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(pdf)
    await renderPanel()
    await openTabContextMenu(0)
    expect(menuCommands()).toContain('toggle-pdf-context')

    pdfPreviewReport.pageCount = undefined
    await act(async () => {
      usePreviewWorkbenchStore.getState().activateProject('project-2')
    })
    await act(async () => {
      usePreviewWorkbenchStore.getState().upsertAndActivateItem({ ...pdf, projectId: 'project-2' })
    })
    await openTabContextMenu(0)
    expect(menuCommands()).not.toContain('toggle-pdf-context')
  })

  it('leads a linkable PDF tab menu with Read with agent and links through it', async () => {
    const linkPdfContext = vi.fn().mockResolvedValue({ version: 1, revision: 2 })
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    window.api.sessions = {
      linkPdfContext,
      unlinkPdfContext: vi.fn()
    } as unknown as Window['api']['sessions']
    window.api.artifacts = {
      getLineage: vi.fn().mockResolvedValue(undefined)
    } as unknown as Window['api']['artifacts']
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          runtimeContext: { version: 1, revision: 1 },
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'session-1'
    })
    const focusListener = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusListener)
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        format: 'pdf',
        title: 'paper.pdf',
        name: 'paper.pdf',
        artifactId: 'artifact-1',
        selectedVersionId: 'version-1',
        path: 'artifact-version:project-1/session-1/artifact-1/version-1'
      })
    )
    await renderPanel()

    await openTabContextMenu(0)
    expect(menuCommands()[0]).toBe('toggle-pdf-context')
    expect(
      document.body.querySelector('[data-action-id="toggle-pdf-context"]')?.textContent
    ).toContain('Read with agent')

    await clickMenuCommand('toggle-pdf-context')

    // The command activates the tab, links the PDF, and hands focus to the composer.
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
    expect(linkPdfContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: [
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'item-1',
            sourceVersionId: 'version-1'
          }
        ]
      })
    )
    expect(focusListener).toHaveBeenCalled()
    // The menu's focus return must not override the composer's focus request — even after
    // Radix's scheduled close handling lands.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(document.activeElement).not.toBe(document.getElementById('preview-tab-item-1'))
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focusListener)
  })

  it('disables the PDF tab command while linking is pending', async () => {
    let finish!: () => void
    const linkPdfContext = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    window.api.sessions = {
      linkPdfContext,
      unlinkPdfContext: vi.fn()
    } as unknown as Window['api']['sessions']
    window.api.artifacts = {
      getLineage: vi.fn().mockResolvedValue(undefined)
    } as unknown as Window['api']['artifacts']
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          runtimeContext: { version: 1, revision: 1 },
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'session-1'
    })
    const focusListener = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusListener)
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        format: 'pdf',
        title: 'paper.pdf',
        name: 'paper.pdf',
        artifactId: 'artifact-1',
        selectedVersionId: 'version-1',
        path: 'artifact-version:project-1/session-1/artifact-1/version-1'
      })
    )
    await renderPanel()

    await openTabContextMenu(0)
    expect(menuCommands()[0]).toBe('toggle-pdf-context')
    expect(
      document.body.querySelector('[data-action-id="toggle-pdf-context"]')?.textContent
    ).toContain('Read with agent')

    await clickMenuCommand('toggle-pdf-context')

    try {
      expect(linkPdfContext).toHaveBeenCalledTimes(1)
      await openTabContextMenu(0)
      const command = document.body.querySelector('[data-action-id="toggle-pdf-context"]')
      expect(command).not.toBeNull()
      expect(command?.getAttribute('aria-disabled')).toBe('true')
      await clickMenuCommand('toggle-pdf-context')
      expect(linkPdfContext).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => finish())
      window.removeEventListener(FOCUS_COMPOSER_EVENT, focusListener)
    }
    await openTabContextMenu(0)
    expect(
      document.body
        .querySelector('[data-action-id="toggle-pdf-context"]')
        ?.getAttribute('aria-disabled')
    ).not.toBe('true')
  })

  it('routes the PDF tab command through the Composer Reading history port when provided', async () => {
    const linkPdfContext = vi.fn()
    const onLinkReadingContext = vi.fn().mockResolvedValue(undefined)
    usePreviewWorkbenchStore.getState().activateProject('project-1')
    window.api.sessions = {
      linkPdfContext,
      unlinkPdfContext: vi.fn()
    } as unknown as Window['api']['sessions']
    window.api.artifacts = {
      getLineage: vi.fn().mockResolvedValue(undefined)
    } as unknown as Window['api']['artifacts']
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          runtimeContext: { version: 1, revision: 1 },
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'session-1'
    })
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        format: 'pdf',
        title: 'paper.pdf',
        name: 'paper.pdf',
        artifactId: 'artifact-1',
        selectedVersionId: 'version-1',
        path: 'artifact-version:project-1/session-1/artifact-1/version-1'
      })
    )
    await renderPanel({ onLinkReadingContext })

    await openTabContextMenu(0)
    await clickMenuCommand('toggle-pdf-context')

    await vi.waitFor(() =>
      expect(onLinkReadingContext).toHaveBeenCalledWith({
        sourceKind: 'artifact-version',
        sourceFileId: 'item-1',
        sourceVersionId: 'version-1'
      })
    )
    expect(linkPdfContext).not.toHaveBeenCalled()
  })

  it('returns focus to the tab after a menu command that does not target the composer', async () => {
    await renderTwoFileTabs()

    await openTabContextMenu(0)
    await clickMenuCommand('download')
    // Radix returns focus on close; let its scheduled focus restoration land.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(document.activeElement).toBe(document.getElementById('preview-tab-item-1'))
  })

  it.each([undefined, 1])(
    'keeps the linked PDF tab removal command with %s confirmed pages',
    async (pageCount) => {
      pdfPreviewReport.pageCount = pageCount
      const unlinkPdfContext = vi.fn().mockResolvedValue(undefined)
      window.api.sessions = { unlinkPdfContext } as unknown as Window['api']['sessions']
      usePreviewWorkbenchStore.getState().activateProject('project-1')
      window.api.artifacts = {
        getLineage: vi.fn().mockResolvedValue(undefined)
      } as unknown as Window['api']['artifacts']
      useSessionStore.setState({
        sessions: [
          {
            id: 'session-1',
            projectId: 'project-1',
            title: 'Session',
            cwd: '/workspace',
            status: 'idle',
            messages: [],
            runtimeContext: {
              version: 1,
              revision: 1,
              pdfContext: {
                version: 1,
                bindings: [
                  {
                    version: 1,
                    bindingId: 'binding-1',
                    sourceKind: 'artifact-version',
                    sourceFileId: 'artifact-1',
                    sourceVersionId: 'version-1',
                    sourceSessionId: 'session-1',
                    name: 'paper.pdf',
                    mimeType: 'application/pdf',
                    sizeBytes: 12,
                    checksum: 'checksum-1',
                    linkedAt: 1
                  }
                ]
              }
            },
            createdAt: 1,
            updatedAt: 1
          } as ChatSession
        ],
        selectedSessionId: 'session-1'
      })
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createFileItem({
          format: 'pdf',
          title: 'paper.pdf',
          name: 'paper.pdf',
          artifactId: 'artifact-1',
          selectedVersionId: 'version-1',
          path: 'artifact-version:project-1/session-1/artifact-1/version-1'
        })
      )
      await renderPanel()

      await openTabContextMenu(0)

      const command = document.body.querySelector('[data-action-id="toggle-pdf-context"]')
      expect(command?.textContent).toContain('Remove PDF from context')
      // Unlink is reversible, so it never takes the danger styling.
      expect(command?.className).not.toContain('danger')
      await clickMenuCommand('toggle-pdf-context')
      expect(unlinkPdfContext).toHaveBeenCalledWith(
        expect.objectContaining({ bindingId: 'binding-1' })
      )
    }
  )

  it('omits the reading-context command for non-PDF and non-linkable tabs', async () => {
    useSessionStore.setState({ sessions: [], selectedSessionId: undefined })
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore
      .getState()
      .upsertItem(
        createFileItem({ id: 'item-2', format: 'pdf', title: 'paper.pdf', name: 'paper.pdf' })
      )
    await renderPanel()

    await openTabContextMenu(0)
    expect(menuCommands()).not.toContain('toggle-pdf-context')

    // A PDF without immutable Version identity is not linkable.
    await openTabContextMenu(1)
    expect(menuCommands()).not.toContain('toggle-pdf-context')
  })

  it('offers local-file actions and disables close-others for a single tab', async () => {
    usePreviewWorkbenchStore
      .getState()
      .upsertAndActivateItem(createFileItem({ source: 'local', id: 'local:/tmp/notes.md' }))
    await renderPanel()

    await openTabContextMenu(0)

    expect(menuCommands()).toEqual([
      'close',
      'close-others',
      'copy-path',
      'download',
      'save-as-artifact'
    ])
    expect(
      document.body
        .querySelector<HTMLElement>('[role="menuitem"][data-action-id="close-others"]')
        ?.getAttribute('aria-disabled')
    ).toBe('true')
  })

  it('closes the other tabs from the menu and focuses the kept tab', async () => {
    await renderTwoFileTabs()

    await openTabContextMenu(1)
    await clickMenuCommand('close-others')

    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-2'])
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
    expect(document.body.querySelector('[data-testid="preview-tab-context-menu"]')).toBeNull()
  })

  it('closes the right-clicked tab from the menu', async () => {
    await renderTwoFileTabs()

    await openTabContextMenu(0)
    await clickMenuCommand('close')

    expect(usePreviewWorkbenchStore.getState().items.map((item) => item.id)).toEqual(['item-2'])
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
  })

  it('downloads a managed file from the menu', async () => {
    await renderTwoFileTabs()

    await openTabContextMenu(0)
    await clickMenuCommand('download')

    await act(async () => {
      await Promise.resolve()
    })
    expect(window.api.saveManagedFile).toHaveBeenCalledWith({
      source: 'artifact',
      projectId: 'default',
      fileId: 'item-1',
      suggestedName: 'file-1.png'
    })
  })

  it('copies a local file path and stages it as an artifact from the menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const stageLocalPath = vi.fn().mockResolvedValue({ id: 'attachment-1' })
    Object.assign(navigator, { clipboard: { writeText } })
    window.api = {
      saveManagedFile: vi.fn().mockResolvedValue({ saved: true }),
      managedFileVersions: {},
      uploads: { stageLocalPath }
    } as unknown as Window['api']
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createFileItem({
        source: 'local',
        id: 'local:/tmp/notes.md',
        path: '/tmp/notes.md',
        name: 'notes.md'
      })
    )
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'item-2',
        title: 'other.png',
        path: '/w/other.png',
        name: 'other.png'
      })
    )
    await renderPanel()

    await openTabContextMenu(0)
    await clickMenuCommand('copy-path')
    expect(writeText).toHaveBeenCalledWith('/tmp/notes.md')

    await openTabContextMenu(0)
    await clickMenuCommand('save-as-artifact')
    await act(async () => {
      await Promise.resolve()
    })
    expect(stageLocalPath).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'notes.md', sourcePath: '/tmp/notes.md' })
    )
  })
  it.each([
    ['download', 'Could not download this file.'],
    ['copy-path', 'Could not copy the file path.'],
    ['save-as-artifact', 'Could not save this file as an artifact.']
  ])('shows a retryable failure for %s from an inactive tab', async (command, title) => {
    const failure = new Error('File operation denied')
    const rejectOperation = vi.fn().mockRejectedValue(failure)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.assign(navigator, { clipboard: { writeText: rejectOperation } })
    if (command === 'download') window.api.saveManagedFile = rejectOperation
    if (command === 'save-as-artifact') window.api.uploads.stageLocalPath = rejectOperation
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'local-file',
        source: 'local',
        name: 'notes.png',
        title: 'notes.png',
        path: '/workspace/notes.png'
      })
    )
    await renderPanel()
    try {
      await openTabContextMenu(1)
      await clickMenuCommand(command)
      expect(rejectOperation).toHaveBeenCalledTimes(1)
      expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-1')
      expect(document.body.querySelector('[role="menu"]')).toBeNull()
      const notice = container.querySelector('[data-testid="preview-tab-action-error"]')
      expect(notice?.closest('[hidden]')).toBeNull()
      expect(notice?.querySelector('[role="alert"]')?.textContent).toContain(title)
      expect(document.body.textContent).toContain(title)
      expect(document.body.textContent).toContain(failure.message)
      const retry = Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent === 'Try again' || button.textContent === 'Retry'
      )
      expect(retry).toBeDefined()
      // Retry still targets the original file after its tab has been removed.
      await act(async () => usePreviewWorkbenchStore.getState().removeItem('local-file'))
      await act(async () => retry!.click())
      expect(rejectOperation).toHaveBeenCalledTimes(2)
      expect(document.body.textContent).toContain(title)
      let finish!: () => void
      rejectOperation.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          })
      )
      await act(async () => retry!.click())
      expect(retry!.disabled).toBe(true)
      await act(async () => retry!.click())
      expect(rejectOperation).toHaveBeenCalledTimes(3)
      const request = rejectOperation.mock.calls[2][0]
      if (command === 'copy-path') expect(request).toBe('/workspace/notes.png')
      else
        expect(request).toEqual(
          expect.objectContaining(
            command === 'download'
              ? { path: '/workspace/notes.png' }
              : { sourcePath: '/workspace/notes.png' }
          )
        )
      await act(async () => finish())
      expect(document.body.textContent).not.toContain(title)
    } finally {
      log.mockRestore()
    }
  })

  it.each(['download', 'copy-path', 'save-as-artifact'])(
    'clears the failure after %s succeeds from the menu',
    async (command) => {
      const operation = vi.fn().mockRejectedValueOnce(new Error('File operation denied'))
      Object.assign(navigator, { clipboard: { writeText: operation } })
      if (command === 'download') window.api.saveManagedFile = operation
      if (command === 'save-as-artifact') window.api.uploads.stageLocalPath = operation
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({ source: 'local' }))
      await renderPanel()

      await openTabContextMenu(0)
      await clickMenuCommand(command)
      expect(container.querySelector('[data-testid="preview-tab-action-error"]')).not.toBeNull()

      operation.mockResolvedValue({ saved: true })
      await openTabContextMenu(0)
      await clickMenuCommand(command)
      expect(operation).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-testid="preview-tab-action-error"]')).toBeNull()
    }
  )

  it.each(['download', 'copy-path', 'save-as-artifact'])(
    'disables the same menu command while %s is being retried',
    async (command) => {
      let finish!: () => void
      const operation = vi
        .fn()
        .mockRejectedValueOnce(new Error('Permission denied'))
        .mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve
            })
        )
      Object.assign(navigator, { clipboard: { writeText: operation } })
      if (command === 'download') window.api.saveManagedFile = operation
      if (command === 'save-as-artifact') window.api.uploads.stageLocalPath = operation
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({ source: 'local' }))
      await renderPanel()
      await openTabContextMenu(0)
      await clickMenuCommand(command)
      const retry = getRetryButton()
      await act(async () => retry.click())
      expect(operation).toHaveBeenCalledTimes(2)
      try {
        await openTabContextMenu(0)
        const menuAction = document.body.querySelector(`[data-action-id="${command}"]`)
        expect(menuAction?.getAttribute('aria-disabled')).toBe('true')
        await clickMenuCommand(command)
        expect(operation).toHaveBeenCalledTimes(2)
      } finally {
        await act(async () => finish())
      }
      await openTabContextMenu(0)
      expect(
        document.body.querySelector(`[data-action-id="${command}"]`)?.getAttribute('aria-disabled')
      ).not.toBe('true')
    }
  )

  it('focuses the remaining active tab after closing the focused tab from its menu', async () => {
    await renderTwoFileTabs()
    container.querySelector<HTMLButtonElement>('[role="tab"]')!.focus()
    await openTabContextMenu(0)
    await clickMenuCommand('close')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('item-2')
    const remaining = document.getElementById('preview-tab-item-2')
    expect(remaining).not.toBeNull()
    expect(document.activeElement).toBe(remaining)
  })
  it('keeps download cancellation silent', async () => {
    vi.mocked(window.api.saveManagedFile).mockResolvedValue({ saved: false })
    await renderTwoFileTabs()
    await openTabContextMenu(0)
    await clickMenuCommand('download')
    expect(window.api.saveManagedFile).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="preview-tab-action-error"]')).toBeNull()
  })

  it('hands focus to the composer after the last tab is closed from its menu', async () => {
    const composer = document.createElement('textarea')
    document.body.appendChild(composer)
    const focusComposer = (): void => composer.focus()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusComposer)
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({}))
    await renderPanel()
    try {
      await openTabContextMenu(0)
      await clickMenuCommand('close')
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(usePreviewWorkbenchStore.getState().items).toHaveLength(0)
      expect(document.activeElement).toBe(composer)
    } finally {
      window.removeEventListener(FOCUS_COMPOSER_EVENT, focusComposer)
      composer.remove()
    }
  })
  it.each([false, true])(
    'discards a previous project action failure (late rejection: %s)',
    async (late) => {
      useNavigationStore.setState({ activeProjectId: 'project-a' })
      usePreviewWorkbenchStore.getState().activateProject('project-a')
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createFileItem({
          source: 'local',
          projectId: 'project-a'
        })
      )
      let reject!: (error: Error) => void
      const save = vi.fn(
        () =>
          new Promise<never>((_, fail) => {
            reject = fail
          })
      )
      window.api.uploads.stageLocalPath = save
      await renderPanel()
      await openTabContextMenu(0)
      await clickMenuCommand('save-as-artifact')
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-a' }))
      const rejectSave = async (): Promise<void> => {
        await act(async () => reject(new Error('Project A save failed')))
      }
      if (!late) {
        await rejectSave()
        expect(container.querySelector('[data-testid="preview-tab-action-error"]')).not.toBeNull()
      }
      await act(async () => {
        useNavigationStore.setState({ activeProjectId: 'project-b' })
        usePreviewWorkbenchStore.getState().activateProject('project-b')
      })
      if (late) await rejectSave()
      expect(container.querySelector('[data-testid="preview-tab-action-error"]')).toBeNull()
      await act(async () => {
        useNavigationStore.setState({ activeProjectId: 'project-a' })
        usePreviewWorkbenchStore.getState().activateProject('project-a')
      })
      expect(container.querySelector('[data-testid="preview-tab-action-error"]')).toBeNull()
      expect(save).toHaveBeenCalledTimes(1)
    }
  )

  it('rejects a stale retry click after navigation changes projects', async () => {
    useNavigationStore.setState({ activeProjectId: 'project-a' })
    usePreviewWorkbenchStore.getState().activateProject('project-a')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({ source: 'local' }))
    const save = vi.fn().mockRejectedValue(new Error('Project A save failed'))
    window.api.uploads.stageLocalPath = save
    await renderPanel()
    await openTabContextMenu(0)
    await clickMenuCommand('save-as-artifact')
    const retry = getRetryButton()
    expect(retry).not.toBeNull()
    await act(async () => {
      useNavigationStore.setState({ activeProjectId: 'project-b' })
      retry.click()
    })
    expect(save).toHaveBeenCalledTimes(1)
  })
  it('keeps retry progress scoped to the current project failure', async () => {
    let finishA: (() => void) | undefined
    let finishB: (() => void) | undefined
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error('Project A save failed'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishA = resolve
          })
      )
      .mockRejectedValueOnce(new Error('Project B save failed'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishB = resolve
          })
      )
    window.api.uploads.stageLocalPath = save
    const openProject = (projectId: string): void => {
      useNavigationStore.setState({ activeProjectId: projectId })
      usePreviewWorkbenchStore.getState().activateProject(projectId)
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createFileItem({
          source: 'local',
          projectId,
          id: projectId
        })
      )
    }
    openProject('project-a')
    await renderPanel()
    try {
      await openTabContextMenu(0)
      await clickMenuCommand('save-as-artifact')
      await act(async () => getRetryButton().click())
      expect(save).toHaveBeenCalledTimes(2)
      await act(async () => openProject('project-b'))
      await openTabContextMenu(0)
      await clickMenuCommand('save-as-artifact')
      expect(save).toHaveBeenCalledTimes(3)
      expect(getRetryButton().disabled).toBe(false)
      await act(async () => getRetryButton().click())
      expect(save).toHaveBeenCalledTimes(4)
      await act(async () => finishA?.())
      expect(getRetryButton().disabled).toBe(true)
      await act(async () => finishB?.())
      expect(container.querySelector('[data-testid="preview-tab-action-error"]')).toBeNull()
    } finally {
      await act(async () => {
        finishA?.()
        finishB?.()
      })
    }
  })

  it('keeps each concurrent retry disabled in its tab menu', async () => {
    let finishFirst!: () => void
    let finishSecond!: () => void
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error('First save failed'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve
          })
      )
      .mockRejectedValueOnce(new Error('Second save failed'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecond = resolve
          })
      )
    window.api.uploads.stageLocalPath = save
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createFileItem({ source: 'local' }))
    usePreviewWorkbenchStore.getState().upsertItem(
      createFileItem({
        id: 'second-local-file',
        source: 'local',
        name: 'second.txt',
        title: 'second.txt',
        path: '/workspace/second.txt'
      })
    )
    await renderPanel()

    try {
      await openTabContextMenu(0)
      await clickMenuCommand('save-as-artifact')
      await act(async () => getRetryButton().click())
      await openTabContextMenu(1)
      await clickMenuCommand('save-as-artifact')
      await act(async () => getRetryButton().click())

      await openTabContextMenu(0)
      expect(
        document.body
          .querySelector('[data-action-id="save-as-artifact"]')
          ?.getAttribute('aria-disabled')
      ).toBe('true')
    } finally {
      await act(async () => {
        finishFirst?.()
        finishSecond?.()
      })
    }
  })
})
