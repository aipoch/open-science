// @vitest-environment jsdom
import { act } from 'react'
import { fireEvent, screen } from '@testing-library/react'
import {
  observeNotebookMemoryPolicy,
  presentNotebookMemoryRejection,
  useNotebookMemoryNoticeStore
} from '@/stores/notebook-memory-notice-store'
import type { NotebookMemoryRejectedEvent } from '../../../../shared/notebook-memory'
import { getByRole } from '@testing-library/dom'
import { installWebRendererContracts } from '../../../web/api-installer'
import { WEB_INVOKE_CHANNELS } from '../../../../shared/web-api-map.generated'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as React from 'react'

import { NotebookMemoryPressureNotice } from './NotebookMemoryNoticeBridge'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createInitialPreviewWorkbenchState,
  createProjectFilesPreviewItem,
  PROJECT_COMPUTE_PREVIEW_ID,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import { createInitialProjectState, useProjectStore } from '@/stores/project-store'
import { createInitialSessionState, useSessionStore } from '@/stores/session-store'

// Keep unrelated panes inert; render the real WorkspacePage and WorkspaceSidebar.
vi.mock('@/components/ui/resizable', () => ({
  ResizablePanel: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizableHandle: (): React.JSX.Element => <div data-testid="resize-handle" />
}))

const memoryRuntime = vi.hoisted(() => ({ sendMessage: vi.fn() }))
const previewFixture = vi.hoisted(() => ({ renderCompute: false }))

vi.mock('@/lib/acp/useWorkspaceAgentRuntime', () => ({
  useWorkspaceAgentRuntime: () => ({
    sessionCleanups: {},
    actionError: null,
    pendingPermissions: [],
    sendMessage: memoryRuntime.sendMessage,
    cancelRun: vi.fn(),
    deleteRuntimeSession: vi.fn(),
    respondToPermission: vi.fn()
  })
}))

vi.mock('./ConversationPanel', () => ({
  ConversationPanel: (): React.JSX.Element => <section data-testid="conversation" />
}))

vi.mock('./PreviewPanel', async () => {
  const { PreviewToolContent } = await import('./previews/PreviewToolContent')
  const { usePreviewWorkbenchStore } = await import('@/stores/preview-workbench-store')
  return {
    PreviewPanel: (): React.JSX.Element => {
      const activeItem = usePreviewWorkbenchStore((state) =>
        state.items.find((item) => item.id === state.activeItemId)
      )
      if (
        previewFixture.renderCompute &&
        activeItem?.type === 'tool' &&
        activeItem.toolKind === 'compute'
      ) {
        return <PreviewToolContent item={activeItem} />
      }
      return <div data-testid="preview-panel" />
    }
  }
})

vi.mock('./SessionReproducibilityDialog', () => ({
  SessionReproducibilityDialog: ({ session }: { session?: { id: string } }) =>
    session ? <section aria-label="Reproducibility checks">{session.id}</section> : null
}))

vi.mock('./EditSessionDialog', () => ({
  EditSessionDialog: (): React.JSX.Element => <div />
}))

vi.mock('./DeleteSessionDialog', () => ({
  DeleteSessionDialog: (): React.JSX.Element => <div />
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { WorkspacePage } = await import('./WorkspacePage')

const crossProjectRefusal: NotebookMemoryRejectedEvent = {
  projectId: 'another-project',
  sessionId: 'affected-session',
  source: 'agent',
  refusalId: 'cross-project-refusal',
  memory: {
    status: 'pressured',
    reason: 'linux-memory-low',
    source: 'linux-proc',
    executionScope: 'linux:host',
    checkedAt: 1
  }
}

describe('WorkspacePage Compute entry with Web capabilities', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    previewFixture.renderCompute = false
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    memoryRuntime.sendMessage
      .mockReset()
      .mockResolvedValue({ sessionId: 'sess-1', messageId: 'new-prompt' })
    useNotebookMemoryNoticeStore.setState({
      rejection: undefined,
      pressure: undefined,
      terminal: undefined,
      dismissedPressureScopes: [],
      dismissedRefusalIds: []
    })
    useSessionStore.setState(createInitialSessionState())
    useProjectStore.setState({
      ...createInitialProjectState(),
      projects: [
        {
          id: 'proj-1',
          name: 'Project One',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'proj-1' })
    useSessionStore.setState({
      sessions: [
        {
          id: 'sess-1',
          projectId: 'proj-1',
          title: 'Session',
          cwd: '/workspace/proj-1',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      selectedSessionId: 'sess-1'
    })
    window.api = {
      platform: 'linux',
      acp: {
        getPlanProjection: vi.fn().mockResolvedValue(null),
        continueNotebookExecution: vi.fn()
      },
      notebook: { getReference: vi.fn().mockResolvedValue(null) },
      preview: {
        load: vi.fn().mockResolvedValue(undefined),
        save: vi.fn(({ expectedRevision }) =>
          Promise.resolve({ status: 'saved' as const, revision: expectedRevision + 1 })
        )
      },
      compute: { enabledHostsSet: vi.fn().mockResolvedValue(undefined) }
    } as never
    // Let the production Web installer supply the reported API shape, including events.
    // No Electron-only namespace is manually supplied by this fixture.
    installWebRendererContracts(window.api, {
      availableRpcChannels: new Set([
        WEB_INVOKE_CHANNELS['notebook.getProjectActivity'],
        WEB_INVOKE_CHANNELS['notebook.getProjectResources'],
        WEB_INVOKE_CHANNELS['notebook.releaseSessionResources'],
        WEB_INVOKE_CHANNELS['notebook.retryResourceRelease'],
        WEB_INVOKE_CHANNELS['compute.jobsList']
      ]),
      restrictedRpcChannels: new Set(),
      invoke: vi.fn(async (channel) =>
        channel === WEB_INVOKE_CHANNELS['notebook.getProjectActivity']
          ? { kernels: [], backgroundRuns: [] }
          : []
      ),
      subscribe: vi.fn(() => vi.fn()),
      nativeAdapters: {}
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    previewLeaveGuards.clear()
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    vi.restoreAllMocks()
    container.remove()
  })

  const renderPage = async (ready = true): Promise<HTMLButtonElement> => {
    await act(async () =>
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={ready}
          canDeleteConversations={true}
        />
      )
    )
    const navigation = getByRole(container, 'complementary', { name: 'Workspace navigation' })
    return getByRole(navigation, 'button', {
      name: 'Compute'
    }) as HTMLButtonElement
  }

  it.each(['agent', 'reproduction'])(
    'handles a live %s refusal with the Notebook pane closed',
    async (source) => {
      let reject!: (event: NotebookMemoryRejectedEvent) => void
      window.api.notebook.onMemoryRejected = (listener) => {
        reject = listener
        return () => undefined
      }
      await renderPage()
      await act(async () =>
        reject({
          projectId: 'proj-1',
          sessionId: 'sess-1',
          source,
          refusalId: 'live-refusal',
          workspaceCwd: '/workspace/proj-1',
          memory: {
            status: 'pressured',
            reason: 'linux-memory-low',
            source: 'linux-proc',
            executionScope: 'linux:host',
            checkedAt: 1
          }
        })
      )
      expect(screen.getByRole('dialog', { name: 'System memory is under pressure' })).toBeTruthy()
      expect(memoryRuntime.sendMessage).not.toHaveBeenCalled()
      if (source === 'reproduction') {
        await act(async () =>
          fireEvent.click(screen.getByRole('button', { name: 'Open reproducibility checks' }))
        )
        expect(screen.getByRole('region', { name: 'Reproducibility checks' }).textContent).toBe(
          'sess-1'
        )
      } else {
        expect(screen.queryByRole('button', { name: 'Check and continue' })).toBeNull()
      }
      expect(memoryRuntime.sendMessage).not.toHaveBeenCalled()
    }
  )

  it.each(['Web', 'Electron'])('opens project Compute with %s capabilities', async (surface) => {
    if (surface === 'Electron') {
      window.api.backgroundResultDelivery = { getProjectActivity: vi.fn() } as never
    }
    if (surface === 'Web') {
      expect(window.api.backgroundResultDelivery?.getProjectActivity).toBeUndefined()
      expect(typeof window.api.backgroundResultDelivery?.onChanged).toBe('function')
    }
    expect(typeof window.api.notebook.getProjectActivity).toBe('function')
    expect(typeof window.api.notebook.onChanged).toBe('function')
    expect(typeof window.api.compute.jobsList).toBe('function')
    expect(typeof window.api.compute.onJobUpdated).toBe('function')

    const compute = await renderPage()
    const navigation = getByRole(container, 'complementary', { name: 'Workspace navigation' })
    // The neighboring Files entry proves that persistence readiness is not blocking navigation.
    expect((getByRole(navigation, 'button', { name: 'Files' }) as HTMLButtonElement).disabled).toBe(
      false
    )
    expect(compute.disabled).toBe(false)
    await act(async () => compute.click())
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(PROJECT_COMPUTE_PREVIEW_ID)
  })

  it('opens Compute for a cross-project refusal without leaving the current workspace', async () => {
    await renderPage()
    await act(async () => presentNotebookMemoryRejection(crossProjectRefusal))
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Manage Notebook resources' }))
    )

    const workbench = usePreviewWorkbenchStore.getState()
    expect(workbench.activeItemId).toBe(PROJECT_COMPUTE_PREVIEW_ID)
    expect(workbench.items.find((item) => item.id === workbench.activeItemId)).toMatchObject({
      computeResourceRequest: { projectId: 'another-project', sessionId: 'affected-session' }
    })
    expect(useNavigationStore.getState().activeProjectId).toBe('proj-1')
    expect(useSessionStore.getState().selectedSessionId).toBe('sess-1')
    expect(screen.queryByTestId('notebook-memory-notice')).toBeNull()
    expect(memoryRuntime.sendMessage).not.toHaveBeenCalled()
  })

  it('reveals all projects in an existing Compute tab when the affected project has no entry', async () => {
    previewFixture.renderCompute = true
    window.api.notebook.getProjectResources = vi.fn().mockResolvedValue({
      groups: [],
      pendingDecisions: [],
      releases: []
    })
    window.api.notebook.getProcessMonitor = vi.fn().mockResolvedValue({
      sampledAt: 1,
      resourceProjectIds: [],
      instances: [],
      processMetricsAvailable: false
    })
    const compute = await renderPage()
    await act(async () => compute.click())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Current project' })))
    expect(screen.getByRole('button', { name: 'All projects', pressed: false })).toBeTruthy()

    await act(async () => presentNotebookMemoryRejection(crossProjectRefusal))
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Manage Notebook resources' }))
    )

    expect(screen.getByRole('heading', { name: 'Local computer' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'All projects', pressed: true })).toBeTruthy()
    expect(screen.queryByTestId('notebook-memory-notice')).toBeNull()
    expect(
      usePreviewWorkbenchStore
        .getState()
        .items.filter((item) => item.id === PROJECT_COMPUTE_PREVIEW_ID)
    ).toEqual([expect.objectContaining({ computeResourceRequest: undefined })])
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Current project' })))
    expect(screen.getByRole('button', { name: 'Current project', pressed: true })).toBeTruthy()
  })

  it('offers Compute on the pressure toast only when ready and dismisses it after opening', async () => {
    const renderWithToast = async (ready: boolean): Promise<void> => {
      await act(async () =>
        root.render(
          <>
            <WorkspacePage
              isSessionPersistenceHydrated={true}
              isSessionPersistenceReady={ready}
              canDeleteConversations={true}
            />
            <NotebookMemoryPressureNotice />
          </>
        )
      )
    }
    const pressure = {
      hasLiveResources: true,
      memory: {
        status: 'pressured',
        reason: 'mac-memory-warning',
        source: 'darwin-sysctl-dispatch',
        executionScope: 'darwin:host',
        checkedAt: 1,
        pressureLevel: 'warning'
      }
    } as const
    await renderWithToast(false)
    await act(async () => observeNotebookMemoryPolicy(pressure))
    expect(screen.getByTestId('notebook-memory-pressure-toast')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open Compute' })).toBeNull()

    await renderWithToast(true)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open Compute' })))
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(PROJECT_COMPUTE_PREVIEW_ID)
    await act(async () => observeNotebookMemoryPolicy(pressure))
    expect(screen.queryByTestId('notebook-memory-pressure-toast')).toBeNull()
    expect(memoryRuntime.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps the refusal available until the preview leave guard permits opening Compute', async () => {
    await renderPage()
    const files = createProjectFilesPreviewItem()
    await act(async () => usePreviewWorkbenchStore.getState().upsertAndActivateItem(files))
    const scope = workbenchPreviewGuardScope('proj-1', files.id)!
    let approveLeave: (() => boolean | void) | undefined
    previewLeaveGuards.register(scope, (action) => {
      approveLeave = action
      return false
    })
    await act(async () => presentNotebookMemoryRejection(crossProjectRefusal))
    const manage = screen.getByRole('button', { name: 'Manage Notebook resources' })
    await act(async () => fireEvent.click(manage))

    expect(approveLeave).toBeDefined()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(files.id)
    expect(screen.getByTestId('notebook-memory-notice')).toBeTruthy()
    await act(async () => {
      approveLeave?.()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(PROJECT_COMPUTE_PREVIEW_ID)
    expect(screen.queryByTestId('notebook-memory-notice')).toBeNull()
  })

  it('keeps remote Web Notebook resource management scoped to its current project', async () => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    await renderPage()
    await act(async () => presentNotebookMemoryRejection(crossProjectRefusal))
    expect(screen.getByRole('button', { name: 'Manage Notebook resources' })).toHaveProperty(
      'disabled',
      true
    )
  })

  it.each([
    ['notebook', 'getProjectActivity'],
    ['notebook', 'getProjectResources'],
    ['notebook', 'releaseSessionResources'],
    ['notebook', 'retryResourceRelease'],
    ['notebook', 'onChanged'],
    ['compute', 'jobsList'],
    ['compute', 'onJobUpdated']
  ] as const)('keeps Compute disabled without %s.%s', async (namespace, method) => {
    // An unrelated Electron capability cannot substitute for a dependency of this panel.
    window.api.backgroundResultDelivery = { getProjectActivity: vi.fn() } as never
    Reflect.deleteProperty(window.api[namespace], method)
    const compute = await renderPage()
    expect(compute.disabled).toBe(true)
    await act(async () => compute.click())
    expect(usePreviewWorkbenchStore.getState().activeItemId).not.toBe(PROJECT_COMPUTE_PREVIEW_ID)
  })

  it('keeps Compute disabled until session persistence is ready', async () => {
    const compute = await renderPage(false)
    expect(compute.disabled).toBe(true)
    await act(async () => compute.click())
    expect(usePreviewWorkbenchStore.getState().activeItemId).not.toBe(PROJECT_COMPUTE_PREVIEW_ID)
  })
})
