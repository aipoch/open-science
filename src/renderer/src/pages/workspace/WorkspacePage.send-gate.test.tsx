// @vitest-environment jsdom
// Pins that WorkspacePage disables sending while the active session is auto-compacting after a
// request-size overflow. ConversationPanel only renders the note; the canSendMessage gate is computed
// here, so without this a manual prompt could race the recovery resend into the same session.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as React from 'react'

import { toAcpStateCommandResponse, type AcpStateSnapshot } from '../../../../shared/acp'
import {
  useWorkspaceAgentRuntime,
  WorkspaceAgentRuntimeProvider
} from '@/lib/acp/useWorkspaceAgentRuntime'
import { resetWorkspaceRuntimeEventOwnerForTests } from '@/lib/acp/workspace-runtime-event-owner'
import { useSettingsStore } from '@/stores/settings-store'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import { useComputeStore } from '@/stores/compute-store'
import { createInitialSkillImportState, useSkillImportStore } from '@/stores/skill-import-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { createInitialMemoryState, useMemoryStore } from '@/stores/memory-store'
import {
  createInitialPreviewWorkbenchState,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { useProjectStore } from '@/stores/project-store'
import { createInitialReviewState, useReviewStore } from '@/stores/review-store'
import {
  createInitialSessionState,
  hydrateSession,
  toPersistedSession,
  useSessionStore,
  type ChatSession
} from '@/stores/session-store'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../../../shared/session-persistence'
import {
  resolveActiveConversationActivities,
  resolveActiveConversationMessages,
  projectConversationMessage
} from '../../../../shared/conversation-graph'
import { canAdmitExistingWorkspacePrompt } from '@/lib/acp/workspace-runtime-prompt-preparation-owner'
import type { SessionWriteIssue } from '@/lib/session-persistence/session-write-recovery'
import {
  reportWorkspaceOperationError,
  useWorkspaceOperationErrors
} from '@/lib/acp/workspace-operation-error'
import { resetSessionPersistenceWriteFailuresForTests } from '@/lib/session-persistence/session-persistence'
import type { PendingElicitationRequest } from '../../../../shared/elicitation'
import type { ReviewWithChecks } from '../../../../shared/reviewer'
import type { ActivePlanProjection } from '../../../../shared/session-plan/contract'

import { type ComposerDoc } from './composer/composer-doc'
import {
  markWorkspaceReviewHistoryLoaded,
  setDefaultWorkspaceAgentSettings
} from './workspace-page-test-fixtures'

// Capture the ConversationPanel props the page computes, notably canSendMessage and the draft callback.
let conversationProps: Parameters<(typeof import('./ConversationPanel'))['ConversationPanel']>[0]

const runtime = vi.hoisted(() => ({
  actionError: null as string | null,
  sessionCleanups: {} as ReturnType<
    (typeof import('@/lib/acp/useWorkspaceAgentRuntime'))['useWorkspaceAgentRuntime']
  >['sessionCleanups'],
  retrySessionCleanup: vi.fn().mockResolvedValue(undefined),
  pendingElicitations: [] as PendingElicitationRequest[],
  promptInFlightSessionIds: [] as string[],
  sendPreparationInFlightSessionIds: [] as string[],
  nativeContextCompactionSessionIds: ['sess-a'] as string[],
  sendMessage: vi.fn(),
  compactContext: vi.fn(),
  ensureSessionReady: vi.fn().mockResolvedValue(undefined),
  cancelRun: vi.fn().mockResolvedValue(undefined),
  deleteRuntimeSession: vi.fn(),
  respondToPermission: vi.fn(),
  setPermissionProfile: vi.fn().mockResolvedValue(true),
  setMemoryEnabled: vi.fn()
}))

vi.mock('@/components/ui/resizable', () => ({
  ResizablePanel: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <div>{children}</div>
  ),
  ResizableHandle: (): React.JSX.Element => <div data-testid="resize-handle" />
}))

vi.mock('@/lib/acp/useWorkspaceAgentRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/useWorkspaceAgentRuntime')>()),
  useWorkspaceAgentRuntime: vi.fn(() => ({
    sessionCleanups: runtime.sessionCleanups,
    retrySessionCleanup: runtime.retrySessionCleanup,
    actionError: runtime.actionError,
    pendingPermissions: [],
    pendingElicitations: runtime.pendingElicitations,
    promptInFlightSessionIds: runtime.promptInFlightSessionIds,
    sendPreparationInFlightSessionIds: runtime.sendPreparationInFlightSessionIds,
    nativeContextCompactionSessionIds: runtime.nativeContextCompactionSessionIds,
    sendMessage: runtime.sendMessage,
    compactContext: runtime.compactContext,
    ensureSessionReady: runtime.ensureSessionReady,
    cancelRun: runtime.cancelRun,
    deleteRuntimeSession: runtime.deleteRuntimeSession,
    respondToPermission: runtime.respondToPermission,
    setPermissionProfile: runtime.setPermissionProfile,
    setMemoryEnabled: runtime.setMemoryEnabled
  }))
}))

vi.mock('./WorkspaceSidebar', () => ({
  WorkspaceSidebar: (): React.JSX.Element => <aside />
}))

vi.mock('./ConversationPanel', () => ({
  ConversationPanel: (props: typeof conversationProps): React.JSX.Element => {
    conversationProps = props
    return <section data-testid="conversation" />
  }
}))

vi.mock('./PreviewPanel', () => ({
  PreviewPanel: (): React.JSX.Element => <div data-testid="preview-panel" />
}))

vi.mock('./EditSessionDialog', () => ({
  EditSessionDialog: (): React.JSX.Element => <div />
}))

vi.mock('./DeleteSessionDialog', () => ({
  DeleteSessionDialog: (): React.JSX.Element => <div />
}))

const { WorkspacePage } = await import('./WorkspacePage')

const createSession = (overrides: Partial<ChatSession> = {}): ChatSession => {
  const now = Date.now()

  return {
    id: 'sess-a',
    projectId: 'proj-1',
    title: 'sess-a',
    cwd: '/workspace/proj-1',
    status: 'idle',
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

const createReviewableSession = (): ChatSession =>
  createSession({
    messages: [
      {
        id: 'user-before-analysis',
        role: 'user',
        content: 'Analyze',
        status: 'complete',
        eventIds: [],
        createdAt: 0,
        updatedAt: 0
      },
      {
        id: 'agent-1',
        role: 'agent',
        content: 'Analysis complete.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })

const textDoc = (text: string): ComposerDoc => ({ nodes: [{ type: 'text', text }] })

const planOriginMessage: ChatSession['messages'][number] = {
  id: 'plan-origin',
  role: 'user',
  content: 'Create a plan.',
  status: 'complete',
  eventIds: [],
  createdAt: 1,
  updatedAt: 1
}

const planProjection = (approval: 'pending' | 'approved', revision = 3): ActivePlanProjection => ({
  artifactId: 'plan-artifact-1',
  artifactVersionId: 'plan-version-1',
  artifactChecksum: 'a'.repeat(64),
  revision,
  approval,
  lifecycle: approval === 'pending' ? 'awaiting_approval' : 'approved',
  document: {
    schema_version: 1,
    task_summary: 'Analyze data',
    phases: [
      {
        name: 'Analysis',
        delegations: [
          {
            name: 'Main Agent',
            steps: [{ title: 'Analyze', description: 'Analyze the data.' }]
          }
        ]
      }
    ],
    desired_outputs: ['Result'],
    feasibility: { confidence: 'high', rationale: 'Ready.' }
  },
  stepStatuses: {},
  stepStates: { Analyze: { status: 'not_started' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 0, inProgress: 0 }
})

describe('WorkspacePage send gate while compacting', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false }, true)
    setDefaultWorkspaceAgentSettings()
    useComputeStore.setState({ pendingApprovals: [] })
    useSettingsStore.setState({ pendingApprovals: [], pendingCredentialRequests: [] })
    useSkillImportStore.setState(createInitialSkillImportState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    useProjectStore.setState({ projects: [] })
    markWorkspaceReviewHistoryLoaded({ projectId: 'proj-1', sessionId: 'sess-a' })
    useMemoryStore.setState(createInitialMemoryState())
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'proj-1' })
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [createSession()],
      selectedSessionId: 'sess-a'
    })
    vi.clearAllMocks()
    runtime.pendingElicitations = []
    runtime.actionError = null
    runtime.sessionCleanups = {}
    useWorkspaceOperationErrors.setState({
      errors: {},
      providerValidations: {},
      providerTargets: {},
      diagnostics: {}
    })
    runtime.promptInFlightSessionIds = []
    runtime.sendPreparationInFlightSessionIds = []
    runtime.nativeContextCompactionSessionIds = ['sess-a']

    window.api = {
      acp: {
        getPlanProjection: vi.fn(() => Promise.resolve(null)),
        respondPlan: vi.fn(() => Promise.resolve({ changed: true }))
      },
      notebook: {
        onAvailable: vi.fn(() => vi.fn()),
        getReference: vi.fn(() => Promise.resolve(null))
      },
      preview: {
        load: vi.fn(() => Promise.resolve(undefined)),
        save: vi.fn(() => Promise.resolve())
      },
      uploads: { deleteUpload: vi.fn() },
      reviewer: {
        run: vi.fn(() => Promise.resolve({ started: true })),
        onUpdated: vi.fn(() => vi.fn()),
        onSuppressNextAutoReview: vi.fn(() => vi.fn()),
        onFixLoopStart: vi.fn(() => vi.fn()),
        onFixLoopEnd: vi.fn(() => vi.fn()),
        abortFixLoop: vi.fn(() => Promise.resolve())
      },
      compute: { enabledHostsSet: vi.fn(() => Promise.resolve()) },
      memory: {
        snapshot: vi.fn(() =>
          Promise.resolve({ revision: 1, enabled: true, categories: [], projects: [] })
        ),
        onChanged: vi.fn(() => vi.fn())
      }
    } as never

    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    vi.useRealTimers()
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false }, true)
    container.remove()
  })

  const renderPage = async (
    persistenceBlockedSessionIds: readonly string[] = [],
    persistenceWriteIssues: readonly SessionWriteIssue[] = [],
    onRetryPersistence?: (target: string) => void
  ): Promise<void> => {
    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={true}
          persistenceBlockedSessionIds={persistenceBlockedSessionIds}
          persistenceWriteIssues={persistenceWriteIssues}
          onRetryPersistence={onRetryPersistence}
          canDeleteConversations={true}
        />
      )
    })
  }

  it('keeps cleanup recovery available without a Session row and scopes it to the Project', async () => {
    useSessionStore.setState({ sessions: [], selectedSessionId: undefined })
    const cleanup = {
      projectId: 'proj-1',
      sessionId: 'late-real-session',
      result: { status: 'failed', reason: 'runtime', runtimeDetached: false } as const,
      retrying: false
    }
    runtime.sessionCleanups = {
      current: cleanup,
      other: { ...cleanup, projectId: 'proj-2', sessionId: 'other-project-cleanup' }
    }
    await renderPage()
    expect(container.textContent).toContain('Session cleanup needs attention')
    expect(container.textContent).toContain('late-real-session')
    expect(container.textContent).not.toContain('other-project-cleanup')
    const retryButton = (): HTMLButtonElement =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Retry cleanup'
      )!
    await act(async () => retryButton().click())
    expect(runtime.retrySessionCleanup).toHaveBeenCalledExactlyOnceWith({
      projectId: 'proj-1',
      sessionId: 'late-real-session'
    })
    const present = async (ready = true): Promise<void> => {
      await act(async () => {
        root.render(
          <WorkspacePage
            isSessionPersistenceHydrated={true}
            isSessionPersistenceReady={ready}
            canDeleteConversations={ready}
          />
        )
      })
    }
    runtime.sessionCleanups = { current: { ...cleanup, retrying: true } }
    await present()
    expect(retryButton().disabled).toBe(true)
    expect(retryButton().getAttribute('aria-busy')).toBe('true')
    runtime.sessionCleanups = {
      current: {
        ...cleanup,
        result: { status: 'deleted', runtimeDetached: true, cleanupPending: true }
      }
    }
    await present(false)
    expect(container.textContent).toContain(
      'The Session was deleted, but some cleanup could not be completed.'
    )
    expect(retryButton().disabled).toBe(true)
    await present()
    expect(retryButton().disabled).toBe(false)
    runtime.sessionCleanups = {}
    await present()
    expect(container.textContent).not.toContain('Session cleanup needs attention')
  })

  it('binds header pin actions to the existing Session owner and disables mutations before persistence is ready', async () => {
    const togglePinned = vi
      .spyOn(useSessionStore.getState(), 'togglePinned')
      .mockImplementation(() => {})
    await renderPage()
    const session = useSessionStore.getState().sessions[0]
    await act(async () => {
      await conversationProps.sessionTools.menuBindings?.['toggle-pin']?.execute({
        session,
        presentedStatus: session.status
      })
    })
    expect(togglePinned).toHaveBeenCalledWith(session.id)
    await act(async () => {
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={false}
          canDeleteConversations={false}
        />
      )
    })
    expect(conversationProps.sessionTools.menuBindings?.['toggle-pin']?.disabled).toBe(true)
    expect(conversationProps.sessionTools.menuBindings?.edit?.disabled).toBe(true)
    togglePinned.mockRestore()
  })

  it('keeps a previously ready local draft editable during service recovery without enabling persistence writes', async () => {
    root = createRoot(container)
    const present = async (ready: boolean): Promise<void> => {
      await act(async () =>
        root.render(
          <WorkspacePage
            isSessionPersistenceHydrated={true}
            isSessionPersistenceReady={ready}
            canDeleteConversations={false}
          />
        )
      )
    }
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected' }))
    await present(false)
    expect(conversationProps.view.canEditLocalDraft).toBe(false)
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' }))
    await present(true)
    expect(conversationProps.view.canEditLocalDraft).toBe(true)
    await act(async () => useDesktopRuntimeRecoveryStore.setState({ phase: 'reconnecting' }))
    await present(false)
    expect(conversationProps.view.canEditLocalDraft).toBe(true)
    expect(conversationProps.view.canEditDraft).toBe(false)
  })

  it.each(['codex-shared', 'codex-isolated'] as const)(
    'keeps Side chat available when the global main provider changes to %s',
    async (type) => {
      useSessionStore.setState({ sessions: [createReviewableSession()] })
      await renderPage()
      await act(async () => {
        conversationProps.composer.actions.changeDoc(textDoc('Ask on the side'))
      })
      expect(conversationProps.view.sideChatDisabledReason).toBeUndefined()

      await act(async () => {
        useSettingsStore.setState({
          activeProviderId: 'builtin-codex-subscription',
          activeModel: 'gpt-5.6-luna',
          providers: [
            {
              id: 'builtin-codex-subscription',
              type,
              name: 'Codex subscription',
              models: ['gpt-5.6-luna'],
              hasKey: true,
              needsKey: false,
              supportsImageInput: true
            }
          ]
        })
      })

      expect(conversationProps.view.sideChatDisabledReason).toBeUndefined()
    }
  )

  it('scopes operation errors to the active Session and reserves the global runtime error for no Session', async () => {
    runtime.actionError = 'Runtime action failed elsewhere'
    useSessionStore.setState({
      sessions: [createSession(), createSession({ id: 'sess-b', title: 'sess-b' })]
    })
    await renderPage()
    expect(conversationProps.view.actionError).toBeNull()

    await act(async () => reportWorkspaceOperationError('sess-a', 'Session A operation failed'))
    expect(conversationProps.view.actionError).toBe('Session A operation failed')

    await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-b' }))
    expect(conversationProps.view.actionError).toBeNull()

    await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-a' }))
    expect(conversationProps.view.actionError).toBe('Session A operation failed')

    await act(async () => useSessionStore.setState({ selectedSessionId: undefined }))
    expect(conversationProps.view.actionError).toBe('Runtime action failed elsewhere')
  })

  it.each([-100_000, 100_000])(
    'unblocks both sessions after login despite renderer clock offset %i and preserves manual sending',
    async (clockOffset) => {
      runtime.nativeContextCompactionSessionIds = []
      const sessions = [createSession(), createSession({ id: 'sess-b' })]
      useSessionStore.setState({ sessions })
      markWorkspaceReviewHistoryLoaded(
        ...sessions.map(({ id, projectId }) => ({ sessionId: id, projectId }))
      )
      const now = vi.spyOn(Date, 'now').mockReturnValue(20 + clockOffset)
      reportWorkspaceOperationError('sess-a', 'Authentication required')
      reportWorkspaceOperationError('sess-b', 'Authentication required')
      await renderPage()
      await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Draft A')))
      expect(conversationProps.view.authenticationRecovery?.required).toBe(true)
      await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-b' }))
      await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Draft B')))
      expect(conversationProps.view.authenticationRecovery?.required).toBe(true)
      expect(conversationProps.conversation.availability.submit).toBe(false)
      await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-a' }))
      await act(async () => {
        conversationProps.view.authenticationRecovery?.openSettings()
        useSettingsStore.setState({
          providers: useSettingsStore.getState().providers.map((provider) => ({
            ...provider,
            lastValidatedAt: 30
          }))
        })
      })
      expect(conversationProps.view.authenticationRecovery?.required).toBe(false)
      expect(conversationProps.composer.view.doc).toEqual(textDoc('Draft A'))
      await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-b' }))
      expect(conversationProps.view.authenticationRecovery?.required).toBe(false)
      expect(conversationProps.conversation.availability.submit).toBe(true)
      expect(conversationProps.composer.view.doc).toEqual(textDoc('Draft B'))
      expect(runtime.sendMessage).not.toHaveBeenCalled()
      runtime.sendMessage.mockResolvedValueOnce({ sessionId: 'sess-b', messageId: 'message-b' })
      await act(async () => {
        conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      })
      expect(runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Draft B' }))
      await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Next message')))
      now.mockReturnValue(40 + clockOffset)
      await act(async () => reportWorkspaceOperationError('sess-b', 'Authentication required'))
      expect(conversationProps.view.authenticationRecovery?.required).toBe(true)
      expect(conversationProps.conversation.availability.submit).toBe(false)
      now.mockRestore()
    }
  )

  it('routes both sessions to the captured failed account and restores their drafts after its validation', async () => {
    runtime.nativeContextCompactionSessionIds = []
    const selected = useSettingsStore.getState().providers[0]
    const failed = {
      ...selected,
      id: 'explicit-target',
      name: 'Requested account',
      models: ['requested-model'],
      lastValidatedAt: 10
    }
    useSettingsStore.setState({ providers: [selected, failed] })
    const sessions = [createSession(), createSession({ id: 'sess-b' })]
    useSessionStore.setState({ sessions })
    markWorkspaceReviewHistoryLoaded(
      ...sessions.map(({ id, projectId }) => ({ sessionId: id, projectId }))
    )
    for (const session of sessions)
      reportWorkspaceOperationError(session.id, 'Authentication required', {
        providerTarget: { providerId: failed.id, model: 'requested-model' }
      })
    await renderPage()
    await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Draft A')))
    expect(conversationProps.view.authenticationRecovery?.provider?.id).toBe(failed.id)
    expect(conversationProps.conversation.availability.submit).toBe(false)
    await act(async () => conversationProps.view.authenticationRecovery?.openSettings())
    expect(useSettingsStore.getState().pendingSettingsIntent?.route).toMatchObject({
      panel: 'model',
      view: { recoveryProviderId: failed.id }
    })
    await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-b' }))
    await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Draft B')))
    expect(conversationProps.view.authenticationRecovery?.provider?.id).toBe(failed.id)
    await act(async () =>
      useSettingsStore.setState({ providers: [{ ...selected, lastValidatedAt: 30 }, failed] })
    )
    expect(conversationProps.view.authenticationRecovery?.required).toBe(true)
    await act(async () =>
      useSettingsStore.setState({
        providers: [
          selected,
          {
            ...failed,
            lastValidatedAt: 30,
            lastValidatedTarget: { model: 'requested-model' }
          }
        ]
      })
    )
    expect(conversationProps.view.authenticationRecovery?.required).toBe(false)
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.composer.view.doc).toEqual(textDoc('Draft B'))
    await act(async () => useSessionStore.setState({ selectedSessionId: 'sess-a' }))
    expect(conversationProps.view.authenticationRecovery?.required).toBe(false)
    expect(conversationProps.composer.view.doc).toEqual(textDoc('Draft A'))
    expect(runtime.sendMessage).not.toHaveBeenCalled()
  })

  it('saves the selected branch before stopping its Subagents', async () => {
    let releaseSave: (() => void) | undefined
    const saveSession = vi.fn(
      (session: PersistedChatSession) =>
        new Promise<PersistedChatSession>((resolve) => {
          releaseSave = () => resolve(session)
        })
    )
    window.api.sessions = { saveSession } as never
    const cancel = vi.fn().mockResolvedValue(undefined)
    window.api.acp.cancel = cancel
    await renderPage()
    const stopping = Promise.resolve(conversationProps.subagents?.stop?.())
    try {
      expect(cancel).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
      expect(saveSession.mock.calls[0][0].id).toBe('sess-a')
      expect(cancel).not.toHaveBeenCalled()
      releaseSave!()
      await stopping
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ sessionId: 'sess-a', scope: 'subagents' })
    } finally {
      releaseSave?.()
      await stopping
    }
  })

  it('propagates a branch save failure without sending a Subagent Stop', async () => {
    const error = new Error('Session storage unavailable')
    window.api.sessions = { saveSession: vi.fn().mockRejectedValue(error) } as never
    const cancel = vi.fn().mockResolvedValue(undefined)
    window.api.acp.cancel = cancel
    await renderPage()
    try {
      await expect(Promise.resolve(conversationProps.subagents?.stop?.())).rejects.toBe(error)
      expect(cancel).not.toHaveBeenCalled()
    } finally {
      resetSessionPersistenceWriteFailuresForTests()
    }
  })

  it('disables sending while the active session is compacting, and re-enables after', async () => {
    await renderPage()

    // A non-empty draft on an idle session is normally sendable — this is the control.
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('retry this'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)

    // Entering the compacting recovery state must gate the composer even though the status is idle and the
    // draft is unchanged, so a manual prompt can't race the recovery resend.
    await act(async () => {
      useSessionStore.getState().beginCompaction('sess-a')
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)

    // Once the replay turn starts (running) and the recovery clears the flag, sending is governed by the
    // normal status rules again. Finishing the run returns to idle with the draft still sendable.
    await act(async () => {
      useSessionStore.getState().finishRun('sess-a')
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)
  })

  it('advances live questions from command responses and ignores late broadcasts', async () => {
    const actual = await vi.importActual<typeof import('@/lib/acp/useWorkspaceAgentRuntime')>(
      '@/lib/acp/useWorkspaceAgentRuntime'
    )
    const first: PendingElicitationRequest = {
      requestId: 'first',
      sessionId: 'sess-a',
      toolCallId: 'tool-a',
      message: 'Choose a dataset',
      fields: [
        {
          id: 'dataset',
          label: 'Dataset',
          kind: 'single-select',
          required: true,
          options: [
            { value: 'alpha', label: 'Alpha' },
            { value: 'beta', label: 'Beta' }
          ]
        }
      ]
    }
    const second = { ...first, requestId: 'second', toolCallId: 'tool-b', message: 'Second?' }
    const initial: AcpStateSnapshot = {
      revision: 10,
      status: 'connected',
      cwd: '/workspace',
      sessionIds: ['sess-a'],
      events: [],
      pendingPermissions: [],
      pendingElicitations: [first],
      permissionProfiles: {},
      permissionGrants: {},
      contextUsageBySession: {},
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const next = { ...initial, revision: 12, pendingElicitations: [second] }
    let broadcast!: (snapshot: AcpStateSnapshot) => void
    Object.assign(window.api.acp, {
      getState: vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(next),
      onState: (listener: typeof broadcast) => {
        broadcast = listener
        return vi.fn()
      },
      respondToElicitation: vi
        .fn()
        .mockResolvedValueOnce(toAcpStateCommandResponse(next))
        .mockResolvedValueOnce(
          toAcpStateCommandResponse({ ...initial, revision: 14, pendingElicitations: [] })
        )
    })
    resetWorkspaceRuntimeEventOwnerForTests()
    root = createRoot(container)
    try {
      await vi
        .mocked(useWorkspaceAgentRuntime)
        .withImplementation(actual.useWorkspaceAgentRuntime, async () => {
          await act(async () =>
            root.render(
              <WorkspaceAgentRuntimeProvider>
                <WorkspacePage
                  isSessionPersistenceHydrated
                  isSessionPersistenceReady
                  canDeleteConversations
                />
              </WorkspaceAgentRuntimeProvider>
            )
          )
          expect(conversationProps.elicitation.requests).toEqual([first])
          await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Keep draft')))
          await act(async () =>
            conversationProps.elicitation.respond({
              requestId: first.requestId,
              action: 'accept',
              answers: [{ fieldId: 'dataset', value: 'alpha' }]
            })
          )
          expect(conversationProps.elicitation.requests).toEqual([second])
          await act(async () => broadcast({ ...initial, revision: 11 }))
          expect(conversationProps.elicitation.requests).toEqual([second])
          await act(async () =>
            conversationProps.elicitation.respond({
              requestId: second.requestId,
              action: 'decline'
            })
          )
          expect(conversationProps.elicitation.requests).toEqual([])
          expect(conversationProps.composer.view.doc).toEqual(textDoc('Keep draft'))
          expect(conversationProps.conversation.availability.submit).toBe(true)
          await act(async () => broadcast({ ...next, revision: 13 }))
          expect(conversationProps.elicitation.requests).toEqual([])
          expect(conversationProps.conversation.availability.submit).toBe(true)
        })
    } finally {
      resetWorkspaceRuntimeEventOwnerForTests()
    }
  })

  it('allows sending on a branch with only another branch’s pending question', async () => {
    const active = createReviewableSession()
    const original = materializeSessionConversationGraph({
      ...toPersistedSession(active),
      status: 'waiting-for-user',
      activities: [
        {
          id: 'ask-other',
          kind: 'tool',
          status: 'in_progress',
          title: 'Other question',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          promptMessageId: active.messages[0].id,
          elicitation: {
            state: 'pending',
            message: 'Other question',
            fields: [],
            durable: { kind: 'agent-user-choice', requestId: 'other' }
          }
        }
      ]
    })
    const graph = original.conversationGraph!
    const sibling = { ...graph.branches[0], id: 'sibling', headMessageId: 'sibling-prompt' }
    const selectedGraph = {
      ...graph,
      frames: graph.frames.map((frame) => ({ ...frame, activeBranchId: sibling.id })),
      branches: [...graph.branches, sibling],
      messages: [
        ...graph.messages,
        { ...graph.messages[0], id: sibling.headMessageId, introducedOnBranchId: sibling.id }
      ]
    }
    const session = hydrateSession({
      ...original,
      conversationGraph: selectedGraph,
      messages: resolveActiveConversationMessages(selectedGraph).map(projectConversationMessage),
      ...resolveActiveConversationActivities(selectedGraph)
    })
    expect(session.activities ?? []).toHaveLength(0)
    useSessionStore.setState({ sessions: [session], selectedSessionId: active.id })
    expect(
      canAdmitExistingWorkspacePrompt(
        { pendingPermissions: [], promptInFlightSessionIds: [] },
        { sessionId: active.id }
      )
    ).toBe(true)
    await renderPage()
    await act(async () =>
      conversationProps.composer.actions.changeDoc(textDoc('Active branch draft'))
    )
    expect(conversationProps.elicitation.requests).toEqual([])
    expect(conversationProps.conversation.availability.submit).toBe(true)
    // A newly announced live wait may belong to this branch before its request arrives.
    await act(async () =>
      useSessionStore.setState({
        sessions: [{ ...session, liveInteractionState: { permission: false, elicitation: true } }]
      })
    )
    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(
      canAdmitExistingWorkspacePrompt(
        { pendingPermissions: [], promptInFlightSessionIds: [] },
        { sessionId: active.id }
      )
    ).toBe(false)

    runtime.pendingElicitations = [
      {
        sessionId: active.id,
        requestId: 'other',
        toolCallId: 'ask-other',
        message: 'Other question',
        fields: []
      }
    ]
    await act(async () =>
      conversationProps.composer.actions.changeDoc(textDoc('Still on the active branch'))
    )
    expect.soft(conversationProps.conversation.availability.submit).toBe(true)
    expect(
      canAdmitExistingWorkspacePrompt(
        {
          pendingPermissions: [],
          pendingElicitations: runtime.pendingElicitations,
          promptInFlightSessionIds: []
        },
        { sessionId: active.id }
      )
    ).toBe(true)
  })

  it('blocks further sends after an active Session exceeds the storage limit', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        createSession({
          status: 'running',
          activeRun: { promptMessageId: 'prompt-1', startedAt: 1 }
        })
      ],
      selectedSessionId: 'sess-a'
    })

    await renderPage(['sess-a'])
    expect(conversationProps.view.persistenceBlocked).toBe(true)

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('continue growing'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)
  })

  it('keeps unrelated conversations usable when another conversation exceeds its storage limit', async () => {
    runtime.nativeContextCompactionSessionIds = []
    await renderPage(['another-session'])
    await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Keep working')))
    expect(conversationProps.view.persistenceBlocked).toBe(false)
    expect(conversationProps.conversation.availability.submit).toBe(true)
  })

  it('projects the active conversation write issue and its recovery action while send stays blocked', async () => {
    runtime.nativeContextCompactionSessionIds = []
    const issue: SessionWriteIssue = {
      target: 'session:sess-a',
      sessionId: 'sess-a',
      projectId: 'proj-1',
      kind: 'connection',
      state: 'failed',
      canDiscard: true,
      reviewRequired: true
    }
    const review = vi.fn()
    await renderPage(
      ['sess-a'],
      [{ ...issue, target: 'session:other', sessionId: 'other', kind: 'size-limit' }, issue],
      review
    )
    expect(conversationProps.view.persistenceIssue).toBe(issue)
    expect(conversationProps.view.persistenceBlocked).toBe(true)
    await act(async () => conversationProps.composer.actions.changeDoc(textDoc('Keep my draft')))
    expect(conversationProps.conversation.availability.submit).toBe(false)
    conversationProps.sessionTools.retryPersistence?.('session:sess-a')
    expect(review).toHaveBeenCalledOnce()
  })

  it('defaults Memory off and explains the global gate when Memory is off in Settings', async () => {
    vi.mocked(window.api.memory.snapshot).mockResolvedValue({
      revision: 1,
      enabled: false,
      categories: [],
      projects: []
    })

    await renderPage()

    expect(conversationProps.agentControls).toMatchObject({
      canChangeMemory: false,
      memoryEnabled: false,
      memoryDisabledReason:
        'Memory is off in Settings. Turn it on to use Memory in this conversation.'
    })

    conversationProps.agentControls.toggleMemory?.(true)
    expect(runtime.setMemoryEnabled).not.toHaveBeenCalled()

    await act(async () => useSessionStore.getState().clearSelection())
    expect(conversationProps.agentControls).toMatchObject({
      canChangeMemory: false,
      memoryEnabled: false
    })

    runtime.sendMessage.mockResolvedValueOnce({ sessionId: 'new-session', messageId: 'message-1' })
    await act(async () => conversationProps.composer.actions.changeDoc(textDoc('start safely')))
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      await Promise.resolve()
    })
    expect(runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ memoryEnabled: false, text: 'start safely' })
    )
  })

  it.each(['running', 'waiting-permission'] as const)(
    'keeps permission mode editable while the Session is %s',
    async (status) => {
      useSessionStore.setState({
        sessions: [createSession({ status })],
        selectedSessionId: 'sess-a'
      })

      await renderPage()

      expect(conversationProps.agentControls.canChange).toBe(false)
      expect(conversationProps.agentControls.canChangeAutoReview).toBe(false)
      expect(conversationProps.agentControls.canChangeMemory).toBe(false)
      expect(conversationProps.agentControls.canChangeSpecialist).toBe(false)
      expect(conversationProps.permissions.canChangePermissionProfile).toBe(true)
    }
  )

  it('freezes the permission profile while queued prompts retain its captured value', async () => {
    useSessionStore.setState({
      sessions: [
        createSession({
          status: 'running',
          conversationGraph: {
            schemaVersion: 1,
            rootFrameId: 'root',
            activeFrameId: 'root',
            frames: [
              {
                id: 'root',
                originBindingState: 'root',
                kind: 'root',
                status: 'running',
                activeBranchId: 'branch-a',
                createdAt: 1
              }
            ],
            branches: [
              {
                id: 'branch-a',
                agentFrameId: 'root',
                headMessageId: 'message-a',
                createdAt: 1,
                updatedAt: 1
              }
            ],
            messages: [
              {
                id: 'message-a',
                role: 'user',
                content: 'Original prompt',
                status: 'complete',
                eventIds: [],
                agentFrameId: 'root',
                introducedOnBranchId: 'branch-a',
                createdAt: 1,
                updatedAt: 1
              }
            ],
            activities: [],
            activityGroups: [],
            runtimeSegments: []
          }
        })
      ],
      selectedSessionId: 'sess-a'
    })
    await renderPage()
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(true)

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('queue this'))
    })
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
    })

    expect(conversationProps.conversation.queue.items).toHaveLength(1)
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(false)
  })

  it('gates branch and Agent controls for a hidden automatic application delivery', async () => {
    const runningSession = createSession({
      status: 'running',
      conversationGraph: {
        schemaVersion: 1,
        rootFrameId: 'root',
        activeFrameId: 'root',
        frames: [
          {
            id: 'root',
            originBindingState: 'root',
            kind: 'root',
            status: 'running',
            activeBranchId: 'branch-a',
            createdAt: 1
          }
        ],
        branches: [
          {
            id: 'branch-a',
            agentFrameId: 'root',
            headMessageId: 'message-a',
            createdAt: 1,
            updatedAt: 1
          }
        ],
        messages: [
          {
            id: 'message-a',
            role: 'user',
            content: 'Original prompt',
            status: 'complete',
            eventIds: [],
            agentFrameId: 'root',
            introducedOnBranchId: 'branch-a',
            createdAt: 1,
            updatedAt: 1
          }
        ],
        activities: [],
        activityGroups: [],
        runtimeSegments: []
      }
    })
    useSessionStore.setState({ sessions: [runningSession], selectedSessionId: 'sess-a' })
    await renderPage()
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(true)

    act(() => {
      void conversationProps.conversation.admitApplicationMessage({
        session: runningSession,
        text: 'Analyze job-1.',
        attribution: {
          kind: 'application',
          feature: 'compute',
          purpose: 'job-completion-analysis',
          deliveryKey: 'compute_done:sess-a:job-1',
          jobIds: ['job-1']
        }
      })
    })

    expect(conversationProps.conversation.queue.items).toEqual([])
    expect(conversationProps.conversation.queue.hasPendingWork).toBe(true)
    expect(conversationProps.conversation.availability.branch).toBe(false)
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(false)
    expect(conversationProps.agentControls.canChange).toBe(false)
  })

  it('does not query Plan authority before a newly bound Session is persisted', async () => {
    useSessionStore.setState({
      sessions: [createSession({ status: 'running' })],
      selectedSessionId: 'sess-a'
    })
    vi.mocked(window.api.acp.getPlanProjection).mockRejectedValueOnce(
      new Error('Cannot read runtime context for a missing Session.')
    )

    await renderPage()

    expect(window.api.acp.getPlanProjection).not.toHaveBeenCalled()
  })

  it('blocks overlapping actions while the Session is waiting for a user answer', async () => {
    useSessionStore.setState({
      sessions: [createSession({ status: 'waiting-for-user' })],
      selectedSessionId: 'sess-a'
    })

    await renderPage()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('start another request'))
    })

    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(conversationProps.agentControls.canChange).toBe(false)
  })

  it('blocks overlapping actions while a remote approval is pending and unlocks after settlement', async () => {
    useComputeStore.getState().enqueueApproval({
      id: 'remote-approval',
      session_id: 'sess-a',
      provider_id: 'ssh:cluster',
      provider_name: 'Cluster',
      shape: 'direct_ssh',
      intent: 'Run remote analysis',
      operation: 'call_command',
      command_preview: 'python analysis.py',
      command_full: 'python analysis.py'
    })
    await renderPage()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('start another request'))
    })

    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(conversationProps.agentControls.canChange).toBe(false)

    await act(async () => useComputeStore.getState().dismissApproval('remote-approval'))
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.conversation.availability.revise).toBe(true)
    expect(conversationProps.agentControls.canChange).toBe(true)
  })

  it('releases the Composer lane after a credential request closes despite failed cancellation', async () => {
    useSettingsStore.setState({
      pendingCredentialRequests: [
        {
          id: 'closed-credential',
          credentialId: 'openalex',
          connector: 'literature',
          method: 'openalex_search_works',
          sessionId: 'sess-a',
          closed: true,
          responseFailed: true
        }
      ]
    })
    await renderPage()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('continue after closing'))
    })

    expect(conversationProps.permissions.credentialRequests).toEqual([])
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.agentControls.canChange).toBe(true)
  })

  it('unlocks a waiting Session after main confirms there is no active Plan', async () => {
    useSessionStore.setState({
      sessions: [createSession({ status: 'waiting-plan-approval' })],
      selectedSessionId: 'sess-a'
    })

    await renderPage()

    expect(window.api.acp.getPlanProjection).toHaveBeenCalledWith('proj-1', 'sess-a')
    expect(useSessionStore.getState().sessions[0]?.status).toBe('idle')
  })

  it('recovers a restored Plan wait after a transient authority read failure', async () => {
    vi.useFakeTimers()
    let rejectFirstProjection!: (error: Error) => void
    const firstProjection = new Promise<ActivePlanProjection | null>((_resolve, reject) => {
      rejectFirstProjection = reject
    })
    useSessionStore.setState({
      sessions: [createSession({ status: 'waiting-plan-approval' })],
      selectedSessionId: 'sess-a'
    })
    vi.mocked(window.api.acp.getPlanProjection).mockReturnValue(firstProjection)

    await renderPage()
    vi.mocked(window.api.acp.getPlanProjection).mockResolvedValue(null)
    await act(async () => {
      rejectFirstProjection(new Error('temporary projection read failure'))
      await firstProjection.catch(() => undefined)
    })

    expect(conversationProps.conversation.planProjectionRecoveryError).toBe(true)
    expect(conversationProps.view.canEditDraft).toBe(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    expect(window.api.acp.getPlanProjection).toHaveBeenCalledTimes(2)
    expect(conversationProps.conversation.planProjectionRecoveryError).toBe(false)
    expect(useSessionStore.getState().sessions[0]?.status).toBe('idle')
    expect(conversationProps.view.actionError).toBeNull()
    expect(conversationProps.view.canEditDraft).toBe(true)
  })

  it('retries a failed feedback refresh while an old projection was cached', async () => {
    vi.useFakeTimers()
    const pending = {
      ...planProjection('pending'),
      originatingPromptMessageId: planOriginMessage.id
    }
    useSessionStore.setState({
      sessions: [
        createSession({
          status: 'waiting-plan-approval',
          messages: [planOriginMessage],
          activePlanProjection: pending,
          runtimeContext: {
            version: 1,
            revision: pending.revision,
            plan: {
              artifactId: pending.artifactId,
              artifactVersionId: pending.artifactVersionId,
              artifactChecksum: pending.artifactChecksum,
              approval: 'pending',
              stepStatuses: {},
              originatingPromptMessageId: planOriginMessage.id,
              document: pending.document
            }
          }
        })
      ],
      selectedSessionId: 'sess-a'
    })
    vi.mocked(window.api.acp.respondPlan).mockResolvedValue({
      kind: 'feedback',
      message: {
        id: 'committed-feedback',
        content: 'Split by cohort.',
        createdAt: 2,
        responseToMessageId: planOriginMessage.id
      },
      planRevision: pending.revision + 1
    })
    vi.mocked(window.api.acp.getPlanProjection).mockRejectedValue(
      new Error('temporary refresh failure')
    )
    await renderPage()
    await act(async () => {
      await conversationProps.conversation.actions.submit.restoredPlan({
        feedback: 'Split by cohort.'
      })
    })
    expect(
      useSessionStore
        .getState()
        .sessions[0].messages.some((message) => message.id === 'committed-feedback')
    ).toBe(true)
    const callsAfterSubmission = vi.mocked(window.api.acp.getPlanProjection).mock.calls.length
    const latest = { ...pending, revision: pending.revision + 1 }
    vi.mocked(window.api.acp.getPlanProjection).mockResolvedValue(latest)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(vi.mocked(window.api.acp.getPlanProjection).mock.calls.length).toBeGreaterThan(
      callsAfterSubmission
    )
    expect(useSessionStore.getState().sessions[0].activePlanProjection?.revision).toBe(
      latest.revision
    )
  })

  it('submits restored Plan-card feedback through the atomic human-gated Plan command', async () => {
    const pending = {
      ...planProjection('pending'),
      originatingPromptMessageId: planOriginMessage.id
    }
    useSessionStore.setState({
      sessions: [
        createSession({
          status: 'waiting-plan-approval',
          messages: [planOriginMessage],
          activePlanProjection: pending
        })
      ],
      selectedSessionId: 'sess-a'
    })
    runtime.sendMessage.mockResolvedValue({ sessionId: 'sess-a', messageId: 'message-1' })
    await renderPage()

    await act(async () => {
      await conversationProps.conversation.actions.submit.restoredPlan({
        feedback: 'Split the analysis by cohort.'
      })
    })

    expect(window.api.acp.respondPlan).toHaveBeenCalledWith({
      projectId: 'proj-1',
      sessionId: 'sess-a',
      feedback: 'Split the analysis by cohort.'
    })
    expect(runtime.ensureSessionReady).toHaveBeenCalledWith('sess-a')
    expect(runtime.ensureSessionReady.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(window.api.acp.respondPlan).mock.invocationCallOrder[0]!
    )
    expect(runtime.sendMessage).not.toHaveBeenCalled()
  })

  it.each(['approved', 'rejected'] as const)(
    'submits restored %s through the human-gated Plan command',
    async (decision) => {
      const pending = {
        ...planProjection('pending'),
        originatingPromptMessageId: planOriginMessage.id
      }
      useSessionStore.setState({
        sessions: [
          createSession({
            status: 'waiting-plan-approval',
            messages: [planOriginMessage],
            activePlanProjection: pending
          })
        ],
        selectedSessionId: 'sess-a'
      })
      runtime.sendMessage.mockResolvedValue({ sessionId: 'sess-a', messageId: 'message-1' })
      await renderPage()

      await act(async () => {
        await conversationProps.conversation.actions.submit.restoredPlan({ decision })
      })

      expect(window.api.acp.respondPlan).toHaveBeenCalledWith({
        projectId: 'proj-1',
        sessionId: 'sess-a',
        artifactVersionId: 'plan-version-1',
        expectedRevision: 3,
        decision
      })
      expect(runtime.sendMessage).not.toHaveBeenCalled()
    }
  )

  it('sends an approved-Plan follow-up as an ordinary Message for the Agent to interpret', async () => {
    useSessionStore.setState({
      sessions: [createSession({ activePlanProjection: planProjection('approved') })],
      selectedSessionId: 'sess-a'
    })
    runtime.sendMessage.mockResolvedValue({ sessionId: 'sess-a', messageId: 'message-1' })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('continue'))
    })
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      await Promise.resolve()
    })

    expect(runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'continue'
      })
    )
    runtime.sendMessage.mockClear()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('What is the weather?'))
    })
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      await Promise.resolve()
    })
  })

  it('sends approval language as an ordinary user Message after a Plan interaction ends', async () => {
    window.api.acp.respondPlan = vi.fn()
    const pending = planProjection('pending')
    useSessionStore.setState({
      sessions: [createSession({ status: 'idle', activePlanProjection: pending })],
      selectedSessionId: 'sess-a'
    })
    runtime.sendMessage.mockResolvedValue({ sessionId: 'sess-a', messageId: 'message-1' })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('approve and continue'))
    })
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      await vi.waitFor(() => expect(runtime.sendMessage).toHaveBeenCalledOnce())
    })

    expect(window.api.acp.respondPlan).not.toHaveBeenCalled()
    expect(runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'approve and continue'
      })
    )
  })

  it('does not convert a plain orphaned-Plan approval Message into a UI decision', async () => {
    const pending = planProjection('pending')
    useSessionStore.setState({
      sessions: [createSession({ status: 'idle', activePlanProjection: pending })],
      selectedSessionId: 'sess-a'
    })
    window.api.acp.respondPlan = vi.fn()
    runtime.sendMessage.mockResolvedValue({ sessionId: 'sess-a', messageId: 'message-1' })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('approve'))
    })
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
      await vi.waitFor(() => expect(runtime.sendMessage).toHaveBeenCalledOnce())
    })

    expect(window.api.acp.respondPlan).not.toHaveBeenCalled()
    expect(runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'approve' }))
  })

  it('blocks message-branch changes only while the project-scoped review is running', async () => {
    await renderPage()
    expect(conversationProps.conversation.availability.revise).toBe(true)

    const runningReview: ReviewWithChecks = {
      id: 'review-1',
      projectId: 'proj-1',
      sessionId: 'sess-a',
      turnMessageId: 'reply-1',
      scope: {
        turnMessageId: 'reply-1',
        messageBranchId: 'message-branch-1',
        blocks: [],
        artifactVersionIds: []
      },
      lifecycle: 'running',
      outcome: null,
      model: 'test-model',
      reviewerLog: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      checks: []
    }

    await act(async () => {
      useReviewStore.getState().handleReviewUpdate({ review: runningReview })
    })
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(useSessionStore.getState().sessions[0]?.branchSwitchBlocked).toBe(true)

    await act(async () => {
      useReviewStore.getState().handleReviewUpdate({
        review: {
          ...runningReview,
          lifecycle: 'complete',
          outcome: 'pass',
          updatedAt: 2_000
        }
      })
    })
    expect(conversationProps.conversation.availability.revise).toBe(true)
    expect(useSessionStore.getState().sessions[0]?.branchSwitchBlocked).not.toBe(true)
  })

  it('restores the send lock from a persisted active Fix Loop review', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('do not race the correction'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)

    const activeFixLoopReview: ReviewWithChecks = {
      id: 'review-fix-loop',
      projectId: 'proj-1',
      sessionId: 'sess-a',
      turnMessageId: 'agent-1',
      scope: {
        turnMessageId: 'agent-1',
        blocks: [],
        artifactVersionIds: []
      },
      lifecycle: 'running',
      outcome: null,
      model: 'test-model',
      reviewerLog: [],
      createdAt: 1_000,
      updatedAt: 1_000,
      checks: [
        {
          id: 'finding-1',
          reviewId: 'review-fix-loop',
          status: 'fail',
          claim: 'The answer is incorrect.',
          evidence: 'The persisted result still requires correction.',
          resolution: 'open',
          reflagCount: 0,
          sortIndex: 0
        }
      ]
    }

    await act(async () => {
      useReviewStore.getState().handleReviewUpdate({ review: activeFixLoopReview })
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)

    await act(async () => {
      useReviewStore.getState().handleReviewUpdate({
        review: {
          ...activeFixLoopReview,
          lifecycle: 'complete',
          outcome: 'flagged',
          updatedAt: 2_000
        }
      })
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)
  })

  it('keeps idle turn mutations locked until review history hydration establishes no active Fix Loop', async () => {
    useReviewStore.setState(createInitialReviewState())
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('wait for review history'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(conversationProps.conversation.availability.branch).toBe(false)

    await act(async () => {
      useReviewStore.setState({ loadedReviewSessions: { 'proj-1\0sess-a': true } })
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.conversation.availability.revise).toBe(true)
    expect(conversationProps.conversation.availability.branch).toBe(true)
  })

  it('keeps running turn mutations locked until review history hydration establishes no active Fix Loop', async () => {
    useReviewStore.setState(createInitialReviewState())
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [{ ...createReviewableSession(), status: 'running' }],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('do not queue before review history'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)

    await act(async () => {
      useReviewStore.setState({ loadedReviewSessions: { 'proj-1\0sess-a': true } })
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.conversation.availability.revise).toBe(true)
  })

  it('keeps sending locked when review history hydration fails', async () => {
    useReviewStore.setState({
      ...createInitialReviewState(),
      loadedReviewSessions: { 'proj-1\0sess-a': true },
      loadErrorsBySession: { 'proj-1\0sess-a': 'database unavailable' }
    })
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('wait for review retry'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)
  })

  it('keeps manual review locked until review history hydration establishes no active Fix Loop', async () => {
    useReviewStore.setState(createInitialReviewState())
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    act(() => {
      conversationProps.workflows.review.request()
    })
    expect(window.api.reviewer.run).not.toHaveBeenCalled()
    expect(conversationProps.workflows.review.disabled).toBe(true)

    await act(async () => {
      useReviewStore.setState({ loadedReviewSessions: { 'proj-1\0sess-a': true } })
    })
    expect(conversationProps.workflows.review.disabled).toBe(false)
  })

  it('disables sending while the runtime owns an otherwise idle session', async () => {
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('wait for compaction'))
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)

    runtime.promptInFlightSessionIds = ['sess-a']
    await act(async () => {
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={true}
          canDeleteConversations={true}
        />
      )
    })
    expect(conversationProps.conversation.availability.submit).toBe(false)

    runtime.promptInFlightSessionIds = []
    await act(async () => {
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={true}
          canDeleteConversations={true}
        />
      )
    })
    expect(conversationProps.conversation.availability.submit).toBe(true)
  })

  it('reports an automatic Stop failure on the affected Session when Lab sign-in expires', async () => {
    runtime.cancelRun.mockRejectedValueOnce(new Error('Cancellation unavailable'))
    runtime.promptInFlightSessionIds = ['sess-a']
    useSessionStore.setState({
      sessions: [
        createSession({
          agentConfiguration: {
            providerId: 'builtin-lab',
            model: 'team:research-default',
            reasoningEffort: 'default'
          }
        })
      ],
      selectedSessionId: 'sess-a'
    })
    useSettingsStore.setState({
      activeProviderId: 'builtin-lab',
      activeModel: 'team:research-default',
      providers: [
        {
          id: 'builtin-lab',
          type: 'lab',
          name: 'team',
          models: ['team:research-default'],
          supportsImageInput: false,
          hasKey: false,
          needsKey: false
        }
      ],
      team: {
        state: 'expired',
        serverUrl: 'https://lab.example.com',
        error: { code: 'expired' }
      }
    })
    await renderPage()

    expect(runtime.cancelRun).toHaveBeenCalledWith('sess-a')
    expect(useWorkspaceOperationErrors.getState().errors['sess-a']).toBe('Cancellation unavailable')
  })

  it('locks draft submission and message editing while a send prepares runtime adoption', async () => {
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('wait for adoption'))
    })
    expect(conversationProps.view.canEditDraft).toBe(true)
    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.conversation.availability.revise).toBe(true)

    runtime.sendPreparationInFlightSessionIds = ['sess-a']
    await act(async () => {
      root.render(
        <WorkspacePage
          isSessionPersistenceHydrated={true}
          isSessionPersistenceReady={true}
          canDeleteConversations={true}
        />
      )
    })

    expect(conversationProps.view.canEditDraft).toBe(false)
    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(false)
  })

  it('blocks new prompts after terminal conversation graph synchronization fails', async () => {
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'error',
        error: 'Conversation history could not be finalized safely.',
        conversationGraphSyncBlocked: true
      }))
    }))
    await renderPage()

    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('do not overwrite the durable graph'))
    })

    expect(conversationProps.conversation.availability.submit).toBe(false)
    expect(conversationProps.conversation.availability.revise).toBe(false)
  })

  it('keeps replay-independent Session actions available until history replay is sent', async () => {
    useSessionStore.setState({
      sessions: [
        createSession({
          pendingHistoryReplay: { kind: 'all' },
          messages: [
            {
              id: 'user-1',
              role: 'user',
              content: 'Inspect the data',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            },
            {
              id: 'agent-1',
              role: 'agent',
              content: 'The analysis is complete.',
              status: 'complete',
              eventIds: [],
              createdAt: 2,
              updatedAt: 2
            }
          ]
        })
      ],
      selectedSessionId: 'sess-a'
    })
    await renderPage()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('continue from this branch'))
    })

    expect(conversationProps.conversation.availability.submit).toBe(true)
    expect(conversationProps.conversation.availability.branch).toBe(true)
    expect(conversationProps.workflows.review.disabled).toBe(true)
    expect(conversationProps.workflows.saveAsSkill.disabled).toBe(true)
    expect(conversationProps.contextWindow.canCompact).toBe(false)
    expect(conversationProps.contextWindow.compactDisabledReason).toBe(
      'Send a message to reconnect this session before compacting.'
    )
    expect(conversationProps.agentControls.canChange).toBe(false)
    expect(conversationProps.agentControls.canChangeAutoReview).toBe(true)
    expect(conversationProps.agentControls.canChangeMemory).toBe(true)
    expect(conversationProps.agentControls.canChangeSpecialist).toBe(true)
    expect(conversationProps.permissions.canChangePermissionProfile).toBe(true)
    await act(async () => conversationProps.permissions.changeProfile('ask'))
    expect(runtime.setPermissionProfile).toHaveBeenCalledWith('sess-a', 'ask')
    expect(conversationProps.view.sideChatDisabledReason).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toEqual({ kind: 'all' })
  })

  it.each(['creating', 'preparing', 'compacting'] as const)(
    'keeps permission changes blocked while a replay Session is %s',
    async (phase) => {
      useSessionStore.setState({
        sessions: [
          createSession({
            pendingHistoryReplay: { kind: 'all' },
            isPending: phase === 'creating',
            compacting: phase === 'compacting'
          })
        ]
      })
      if (phase === 'preparing') runtime.sendPreparationInFlightSessionIds = ['sess-a']
      await renderPage()

      expect(conversationProps.permissions.canChangePermissionProfile).toBe(false)
      await act(async () => conversationProps.permissions.changeProfile('full'))
      expect(runtime.setPermissionProfile).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toEqual({ kind: 'all' })
    }
  )

  it('allows repair and sending after initial connection failure without clearing the error', async () => {
    useSessionStore.setState({
      sessions: [
        createSession({
          status: 'error',
          isPending: true,
          pendingRetryable: true,
          error: 'Agent startup failed'
        })
      ],
      selectedSessionId: 'sess-a'
    })
    await renderPage()
    await act(async () => {
      conversationProps.composer.actions.changeDoc(textDoc('continue after repair'))
    })

    expect(conversationProps.view.canEditDraft).toBe(true)
    expect(conversationProps.agentControls.canChange).toBe(true)
    expect(conversationProps.agentControls.canChangeMemory).toBe(false)
    expect(conversationProps.conversation.availability.submit).toBe(true)
    await act(async () => {
      conversationProps.conversation.actions.submit.draft({ forcedSkillIds: [] })
    })
    expect(runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-a', text: 'continue after repair' })
    )
  })

  it('keeps Side chat blocked while the parent Session is still being created', async () => {
    useSessionStore.setState({
      sessions: [{ ...createReviewableSession(), isPending: true }]
    })
    await renderPage()

    expect(conversationProps.view.sideChatDisabledReason).toBe(
      'Resolve the current Session operation first.'
    )
  })

  it('allows manual compaction only for an idle session, not an unresolved error', async () => {
    await renderPage()

    expect(conversationProps.contextWindow.canCompact).toBe(true)

    await act(async () => {
      useSessionStore.getState().failRun('sess-a', 'Keep this failure visible')
    })

    expect(conversationProps.contextWindow.canCompact).toBe(false)
    expect(conversationProps.contextWindow.compactDisabledReason).toBe(
      'Resolve the current session error before compacting.'
    )
  })

  it('keeps context compaction locked until review history hydration establishes no active Fix Loop', async () => {
    useReviewStore.setState(createInitialReviewState())
    await renderPage()

    act(() => {
      conversationProps.contextWindow.compact()
    })
    expect(runtime.compactContext).not.toHaveBeenCalled()
    expect(conversationProps.contextWindow.canCompact).toBe(false)

    await act(async () => {
      useReviewStore.setState({ loadedReviewSessions: { 'proj-1\0sess-a': true } })
    })
    expect(conversationProps.contextWindow.canCompact).toBe(true)

    act(() => {
      conversationProps.contextWindow.compact()
    })
    expect(runtime.compactContext).toHaveBeenCalledWith('sess-a')
  })

  it('surfaces restored permission retry errors without replacing the authorization card', async () => {
    reportWorkspaceOperationError('sess-a', 'Permission response failed')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request: {
              requestId: 'permission-restored',
              sessionId: session.id,
              toolCallId: 'tool-1',
              title: 'Run npm test',
              options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
            },
            originatingPromptMessageId: 'prompt-1',
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))
    await renderPage()

    expect(conversationProps.view.actionError).toBe('Permission response failed')

    await act(async () => {
      useWorkspaceOperationErrors.setState({
        errors: {},
        providerValidations: {},
        providerTargets: {},
        diagnostics: {}
      })
      useSessionStore.getState().failRun('sess-a', 'Continuation failed')
      useSessionStore.getState().setPermissionPending('sess-a')
    })

    expect(conversationProps.view.actionError).toBe('Continuation failed')
  })

  it('surfaces a failed Memory reconfiguration for the active conversation', async () => {
    runtime.setMemoryEnabled.mockRejectedValueOnce(new Error('Memory update failed'))
    await renderPage()

    await act(async () => {
      conversationProps.agentControls.toggleMemory?.(false)
      await Promise.resolve()
    })

    expect(runtime.setMemoryEnabled).toHaveBeenCalledWith('sess-a', false)
    expect(conversationProps.view.actionError).toBe('Memory update failed')
  })

  it('hydrates a displayed page before changing automatic review', async () => {
    const complete = toPersistedSession(createReviewableSession())
    let resolve!: (session: PersistedChatSession) => void
    const loadOne = vi.fn(
      () =>
        new Promise<PersistedChatSession>((done) => {
          resolve = done
        })
    )
    window.api.sessions = { loadOne } as never
    useSessionStore.setState({
      sessions: [
        {
          ...createReviewableSession(),
          contentLoaded: false,
          historyPage: { revision: 0, hasMore: true, totalItems: 80 }
        }
      ],
      selectedSessionId: 'sess-a'
    })
    await renderPage()
    act(() => conversationProps.agentControls.toggleAutoReview?.(true))
    expect(loadOne).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].autoReviewEnabled).not.toBe(true)
    await act(async () => {
      resolve(complete)
    })
    const saved = toPersistedSession(useSessionStore.getState().sessions[0])
    expect(saved.autoReviewEnabled).toBe(true)
    expect(saved.messages).toEqual(complete.messages)
  })

  it('hydrates complete history before assembling a manual review from a displayed page', async () => {
    const complete = toPersistedSession(createReviewableSession())
    let resolve!: (session: PersistedChatSession) => void
    const loadOne = vi.fn(
      () =>
        new Promise<PersistedChatSession>((done) => {
          resolve = done
        })
    )
    window.api.sessions = { loadOne } as never
    useSessionStore.setState({
      sessions: [
        {
          ...createReviewableSession(),
          contentLoaded: false,
          historyPage: { revision: 0, hasMore: true, totalItems: 80 }
        }
      ],
      selectedSessionId: 'sess-a'
    })
    await renderPage()
    act(() => conversationProps.workflows.review.request())
    expect(loadOne).toHaveBeenCalledOnce()
    expect(window.api.reviewer.run).not.toHaveBeenCalled()
    await act(async () => {
      resolve(complete)
    })
    expect(window.api.reviewer.run).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].contentLoaded).not.toBe(false)
  })

  it('locks a manual review request before the running event arrives', async () => {
    let resolveReview!: (result: { started: boolean }) => void
    const pendingReview = new Promise<{ started: boolean }>((resolve) => {
      resolveReview = resolve
    })
    vi.mocked(window.api.reviewer.run).mockReturnValueOnce(pendingReview)
    useSessionStore.setState({
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    act(() => {
      conversationProps.workflows.review.request()
      conversationProps.workflows.review.request()
    })

    expect(window.api.reviewer.run).toHaveBeenCalledTimes(1)
    expect(conversationProps.workflows.review.disabled).toBe(true)
    expect(conversationProps.workflows.review.running).toBe(true)
    expect(conversationProps.conversation.availability.revise).toBe(false)
    expect(useSessionStore.getState().sessions[0]?.branchSwitchBlocked).toBe(true)

    await act(async () => {
      resolveReview({ started: true })
      await pendingReview
    })
  })

  it('surfaces a manual review that did not start and leaves it retriable', async () => {
    vi.mocked(window.api.reviewer.run).mockResolvedValueOnce({
      started: false,
      reason: 'load-failed'
    })
    useSessionStore.setState({
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.workflows.review.request()
      await Promise.resolve()
    })

    expect(conversationProps.view.actionError).toBe('Review could not start. Try again.')
    expect(conversationProps.workflows.review.disabled).toBe(false)
    expect(conversationProps.workflows.review.running).toBe(false)
  })

  it('surfaces a rejected manual review request and leaves it retriable', async () => {
    vi.mocked(window.api.reviewer.run).mockRejectedValueOnce(new Error('review IPC unavailable'))
    useSessionStore.setState({
      sessions: [createReviewableSession()],
      selectedSessionId: 'sess-a'
    })
    await renderPage()

    await act(async () => {
      conversationProps.workflows.review.request()
      await Promise.resolve()
    })

    expect(conversationProps.view.actionError).toBe('Review could not start. Try again.')
    expect(conversationProps.workflows.review.disabled).toBe(false)
    expect(conversationProps.workflows.review.running).toBe(false)
  })
})
