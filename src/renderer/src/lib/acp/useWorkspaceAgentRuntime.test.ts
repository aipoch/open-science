import { AcpElicitationOwner } from '../../../../main/acp/elicitation-owner'
import { createAcpHandlerWorkflows } from '../../../../main/acp/handler-workflows'
import { completeRuntimeAttachmentRecovery } from '../../../../main/session-persistence/runtime-attachment-recovery'
import { visibleProjectSessions } from '../../pages/workspace/visible-project-sessions'
import { sanitizeRendererSaveSessionOptions } from '../../../../main/session-persistence/renderer-save-options'
import { LiteratureDocumentReader } from '../../../../main/literature/document-reader'
import { initI18n, prepareI18nLocale } from '../../i18n'
import {
  reportWorkspaceOperationError,
  useWorkspaceOperationErrors
} from './workspace-operation-error'
import { CODEX_SESSION_PROVIDER_MISMATCH } from '../../../../shared/application-command-contract'
import { RuntimeSessionOwner } from '../../../../main/session-persistence/runtime-session-owner'
import { SessionPromptPreparationOwner } from '../../../../main/session-persistence/prompt-preparation-owner'
import { SessionPersistenceStateOwner } from '../../../../main/session-persistence/state-owner'
import type { RuntimeSessionScope } from '../../../../shared/runtime-session-projection'
import type { SaveSessionOptions } from '../../../../shared/session-persistence'
import {
  pendingSessionConversationCommands,
  resetSessionConversationIntentsForTests
} from '../../stores/session-conversation-intents'
import type { ArtifactReference } from '../../../../shared/artifacts'
import { SessionPdfContextOwner } from '../../../../main/session-persistence/pdf-context-owner'
import { inspectPdfPageCount } from '../../../../main/uploads/attachment-media'
import { extractPdfText } from '../../../../main/uploads/pdf-text-extraction'
import type {
  AcpContinueInterruptedTurnRequest,
  AcpPromptRequest,
  AcpPermissionRequest,
  AcpRuntimeEvent,
  AcpStateSnapshot
} from '../../../../shared/acp'
import type { HistoryReplayTarget } from '../../../../shared/history-preamble'
import type {
  DelegationPolicy,
  PersistedChatSession,
  SessionPdfContext,
  MessagePdfContextSnapshot
} from '../../../../shared/session-persistence'
import {
  createSessionFile,
  normalizeSessionFile,
  materializeSessionConversationGraph,
  SessionSizeLimitError,
  SessionRevisionConflictError,
  setTurnOutcome
} from '../../../../shared/session-persistence'
import type { AgentFrameworkId } from '../../../../shared/settings'
import {
  MAX_COMPOSER_ATTACHMENTS,
  type FinalizeUploadSessionRequest,
  type UploadedAttachment
} from '../../../../shared/uploads'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import {
  createInitialSessionState,
  toPersistedSession,
  useSessionStore,
  type ChatMessage,
  type ChatSession
} from '../../stores/session-store'
import {
  createInitialPreviewWorkbenchState,
  usePreviewWorkbenchStore
} from '../../stores/preview-workbench-store'
import {
  saveSessionInOrder,
  resetSessionContentCacheForTests,
  resetSessionPersistenceWriteFailuresForTests
} from '../session-persistence/session-persistence'
import {
  applyWorkspaceRuntimeEvent,
  scheduleCommittedRuntimeTranscriptAutoReview
} from './workspace-events'
import {
  clearLinkedPendingPdfContext,
  createWorkspaceRuntimeEventProcessor,
  getResumeFailureMessage,
  pendingWorkspacePermissions,
  processVisibleWorkspaceRuntimeEvents,
  revealLinkedPdfContext,
  setWorkspacePermissionProfile,
  syncWorkspaceContextUsage
} from './useWorkspaceAgentRuntime'
import {
  resendEditedWorkspaceMessage,
  sendWorkspaceMessage
} from './workspace-runtime-command-owner'
import { resetWorkspacePromptRollbacksForTests } from './workspace-prompt-preparation'
import { respondToWorkspaceElicitation } from './workspace-elicitation-runtime'
import { pendingWorkspaceElicitations } from './useWorkspaceElicitation'
import { AcpDurableContinuationContextOwner } from '../../../../main/acp/durable-continuation-context-owner'
import { acceptAcpRuntimeSnapshotRevision } from './runtime-snapshot-revision-owner'
import {
  resetWorkspaceRuntimeEventOwnerForTests,
  syncWorkspaceAgentFirstOutputState,
  syncWorkspaceElicitationState,
  syncWorkspacePermissionState
} from './workspace-runtime-event-owner'
import {
  cancelWorkspaceRun,
  compactWorkspaceSession,
  createWorkspaceRuntimeSessionLifecycleOwner,
  processContextOverflowRecovery,
  recoverContextOverflowWorkspaceSession,
  recoverCodexWorkspaceSession,
  resumeInterruptedWorkspaceSession
} from './workspace-runtime-session-lifecycle-owner'

vi.mock('../../../../main/uploads/pdf-text-extraction', () => ({ extractPdfText: vi.fn() }))

vi.mock('../../../../main/uploads/attachment-media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../main/uploads/attachment-media')>()),
  inspectPdfPageCount: vi.fn()
}))

// Runtime boundary tests deliberately feed incomplete provider/IPC events through defensive guards.
const createEvent = (overrides: Partial<AcpRuntimeEvent>): AcpRuntimeEvent =>
  ({
    id: 'event-1',
    timestamp: 1710000000000,
    kind: 'message',
    level: 'info',
    sessionId: 'transport-session-1',
    ...overrides
  }) as unknown as AcpRuntimeEvent

const createSnapshot = (sessionIds: string[] = []): AcpStateSnapshot => ({
  status: 'connected',
  cwd: '/workspace/project',
  sessionIds,
  events: [],
  pendingPermissions: [],
  permissionProfiles: {},
  permissionGrants: {},
  contextUsageBySession: {},
  promptInFlight: false,
  promptInFlightSessionIds: []
})

const createDeferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((promiseResolve) => {
    resolve = promiseResolve
  })

  return { promise, resolve }
}

const testPreparationBaselines = new Map<string, PersistedChatSession>()
const testDurableSessions = new Map<string, PersistedChatSession>()
// Legacy renderer fixtures treat submitted snapshots as their native authority. This adapter only
// supplies a durable preparation witness, receipt acknowledgement and scoped compensation so
// these tests exercise renderer calls. Even legacy transcripts get a new Main-owned witness.
// Actual conditional rollback is covered by workspace-prompt-preparation.test.ts and the real Main
// owner used below in the Main-owned overflow retry tests.
const acknowledgeTestSessionCommands = (
  session: PersistedChatSession,
  options?: SaveSessionOptions
): PersistedChatSession => {
  const commands = options?.conversationCommands ?? []
  for (const command of commands)
    if (command.kind === 'prepare-prompt')
      testPreparationBaselines.set(command.id, structuredClone(session))
  const rollback = commands.find((command) => command.kind === 'rollback-prompt')
  const baseline = rollback?.preparationId
    ? testPreparationBaselines.get(rollback.preparationId)
    : undefined
  const result = materializeSessionConversationGraph(
    baseline
      ? {
          ...session,
          status: baseline.status,
          error: baseline.error,
          failure: baseline.failure,
          activeRun: baseline.activeRun,
          resumeRecovery: baseline.resumeRecovery,
          // Provider reset/open-segment is an ambient Main fact, outside the tagged prompt undo.
          pendingHistoryReplay: session.pendingHistoryReplay,
          branchContextResetRequired: session.branchContextResetRequired,
          messages: baseline.messages,
          conversationGraph:
            baseline.conversationGraph && session.conversationGraph
              ? {
                  ...baseline.conversationGraph,
                  runtimeSegments: session.conversationGraph.runtimeSegments
                }
              : baseline.conversationGraph
        }
      : session
  )
  for (const command of commands) {
    if (command.kind === 'prepare-prompt') {
      const previousState = {
        status: result.status,
        error: result.error,
        failure: result.failure,
        resumeRecovery: result.resumeRecovery
      }
      result.promptPreparation = {
        id: command.id,
        projectId: result.projectId,
        sessionId: result.id,
        promptMessageId: command.promptMessageId,
        mode: command.mode,
        preparedAt: command.timestamp,
        previousState: structuredClone(previousState),
        expectedState: structuredClone(previousState)
      }
    } else if (
      command.kind === 'rollback-prompt' &&
      result.promptPreparation?.id === command.preparationId
    ) {
      delete result.promptPreparation
    }
  }
  const currentOverlay = useSessionStore.getState().sessions.find(({ id }) => id === session.id)
  const acknowledged = {
    ...result,
    ...(result.runtimeContext
      ? {}
      : currentOverlay?.runtimeContext
        ? { runtimeContext: currentOverlay.runtimeContext }
        : {}),
    ...(useSessionStore.getState().sessions.find(({ id }) => id === session.id)
      ?.delegationPolicyAuthorityPending && testDurableSessions.has(session.id)
      ? { delegationPolicy: testDurableSessions.get(session.id)!.delegationPolicy }
      : {}),
    runtimeConversationCommandIds: [
      ...new Set([
        ...(session.runtimeConversationCommandIds ?? []),
        ...(options?.conversationCommands?.map(({ id }) => id) ?? [])
      ])
    ]
  }
  testDurableSessions.set(session.id, acknowledged)
  return structuredClone(acknowledged)
}

const createSessionPolicyApi = (): {
  saveSession: Mock<
    (session: PersistedChatSession, options?: SaveSessionOptions) => Promise<PersistedChatSession>
  >
  setDelegationPolicy: Mock<
    (
      projectId: string,
      sessionId: string,
      policy: DelegationPolicy
    ) => Promise<PersistedChatSession>
  >
  loadOne: Mock<(request: { sessionId: string }) => Promise<PersistedChatSession | undefined>>
  deleteSession: Mock<typeof window.api.sessions.deleteSession>
} => ({
  deleteSession: vi.fn(async ({ sessionId }) => {
    testDurableSessions.delete(sessionId)
    useSessionStore.getState().deleteSession(sessionId)
    return { status: 'deleted' as const, runtimeDetached: true }
  }),
  loadOne: vi.fn(async ({ sessionId }) => {
    const durable = testDurableSessions.get(sessionId)
    const source = useSessionStore.getState().sessions.find(({ id }) => id === sessionId)
    return durable && (!source || durable.createdAt === source.createdAt)
      ? structuredClone(durable)
      : source
        ? toPersistedSession(source)
        : undefined
  }),
  saveSession: vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
    acknowledgeTestSessionCommands(session, options)
  ),
  setDelegationPolicy: vi.fn(
    async (_projectId: string, sessionId: string, policy: DelegationPolicy) => {
      const session = useSessionStore
        .getState()
        .sessions.find((candidate) => candidate.id === sessionId)
      const source = testDurableSessions.get(sessionId) ?? (session && toPersistedSession(session))
      if (!source) throw new Error(`Session not found: ${sessionId}`)
      const authority = {
        ...source,
        revision: (source.revision ?? 0) + 1,
        delegationPolicy: policy
      }
      testDurableSessions.set(sessionId, authority)
      return authority
    }
  )
})

// IPC success for a continuation means Main observed the provider's first update. Model that
// authority explicitly; resolving an adapter promise alone must never clear recovery in renderer.
const acceptTestMainContinuation = async (
  { sessionId, promptMessageId }: { sessionId: string; promptMessageId: string },
  terminal?: Partial<AcpRuntimeEvent>
): Promise<AcpStateSnapshot> => {
  const source = useSessionStore.getState().sessions.find(({ id }) => id === sessionId)!
  let durable = acknowledgeTestSessionCommands(toPersistedSession(source), {
    conversationCommands: pendingSessionConversationCommands(sessionId)
  })
  const graph = durable.conversationGraph!
  const frame = graph.frames.find(({ id }) => id === graph.activeFrameId)!
  const scope = {
    sessionId,
    projectId: source.projectId,
    promptMessageId,
    executionId: crypto.randomUUID(),
    rootFrameId: graph.rootFrameId,
    agentFrameId: frame.id,
    messageBranchId: frame.activeBranchId,
    runtimeSegmentId: graph.runtimeSegments
      .filter(({ agentFrameId }) => agentFrameId === frame.id)
      .at(-1)!.id
  }
  const owner = new RuntimeSessionOwner({
    loadSession: async () => durable,
    mutateSession: async (_scope, mutate) => {
      durable = { ...mutate(durable), runtimeTranscriptOwner: 'main' }
      testDurableSessions.set(sessionId, durable)
      return durable
    },
    finalizeArtifacts: async () => []
  })
  await owner.begin(scope)
  // Admission can advance the logical clock beyond wall time; fixture events belong to this run.
  const startedAt = durable.activeRun!.startedAt
  // Main's accepted continuation releases the legacy recovery aliases alongside admission.
  durable = {
    ...durable,
    error: undefined,
    failure: undefined,
    resumeRecovery: undefined,
    pendingHistoryReplay: undefined
  }
  owner.accept(
    createEvent({
      id: crypto.randomUUID(),
      timestamp: Math.max(Date.now(), startedAt),
      kind: 'raw',
      sessionId,
      promptMessageId,
      raw: { runState: 'active' }
    })
  )
  await owner.flush(sessionId, promptMessageId)
  if (terminal)
    await owner.commitTerminal(
      createEvent({
        id: crypto.randomUUID(),
        timestamp: Math.max(Date.now(), startedAt),
        sessionId,
        promptMessageId,
        ...terminal
      }),
      () => undefined
    )
  testDurableSessions.set(sessionId, durable)
  const current = useSessionStore.getState().sessions.find(({ id }) => id === sessionId)
  if (current)
    useSessionStore.getState().applyDurableSessionProjection({
      source: current,
      session: durable,
      mode: 'runtime-transcript-authority'
    })
  return createSnapshot([sessionId])
}

const projectTestMainAttachment = (sessionId: string): void => {
  const source = useSessionStore.getState().sessions.find(({ id }) => id === sessionId)!
  const authority = {
    ...toPersistedSession(source),
    status: 'idle' as const,
    error: undefined,
    failure: undefined,
    resumeRecovery: undefined,
    runtimeTranscriptOwner: 'main' as const
  }
  testDurableSessions.set(sessionId, authority)
  useSessionStore.getState().applyDurableSessionProjection({
    source,
    session: authority,
    mode: 'runtime-transcript-authority'
  })
}

const createAttachment = (overrides: Partial<UploadedAttachment> = {}): UploadedAttachment => ({
  id: 'upload-1',
  sessionId: '.pending',
  name: 'notes.txt',
  originalName: 'notes.txt',
  path: '/Users/example/.open-science/uploads/default-project/.pending/notes.txt',
  mimeType: 'text/plain',
  size: 12,
  ...overrides
})

const flushRuntimeTasks = async (): Promise<void> => {
  // Receipt admission crosses several persistence boundaries before dispatch.
  for (let turn = 0; turn < 120; turn += 1) await Promise.resolve()
}

beforeEach(() => {
  testPreparationBaselines.clear()
  testDurableSessions.clear()
  resetSessionConversationIntentsForTests()
  resetSessionContentCacheForTests()
  resetSessionPersistenceWriteFailuresForTests()
  resetWorkspacePromptRollbacksForTests()
  useWorkspaceOperationErrors.setState({ errors: {}, codexResumeRecoveries: {} })
  vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi() } })
})

describe('A03 unavailable permission downgrade projection', () => {
  it('hydrates complete history before changing a permission profile from a displayed page', async () => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier question',
      permissionProfile: 'full'
    })
    useSessionStore.getState().finishRun('session-1')
    const original = useSessionStore.getState().sessions[0]
    const complete = toPersistedSession(original)
    useSessionStore.setState({
      sessions: [{ ...original, messages: [], conversationGraph: undefined, contentLoaded: false }]
    })
    let resolve!: (session: PersistedChatSession) => void
    const loadOne = vi.fn(
      () =>
        new Promise<PersistedChatSession>((done) => {
          resolve = done
        })
    )
    window.api.sessions.loadOne = loadOne
    const changed = setWorkspacePermissionProfile(
      { state: createSnapshot([]), setPermissionProfile: vi.fn() },
      'session-1',
      'ask'
    )
    expect(loadOne).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].permissionProfile).toBe('full')
    resolve(complete)
    await expect(changed).resolves.toBe(true)
    const saved = toPersistedSession(useSessionStore.getState().sessions[0])
    expect(saved.messages).toEqual(complete.messages)
    expect(saved.permissionProfile).toBe('ask')
  })

  it.each(['empty snapshot', 'rejection'] as const)(
    'preserves the stored profile without notifying the saver after %s',
    async (failure) => {
      useSessionStore.setState(createInitialSessionState())
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Original question',
        permissionProfile: 'full'
      })
      useSessionStore.getState().finishRun('session-1')
      const original = useSessionStore.getState().sessions[0]
      const durable = toPersistedSession(original)
      const changed = vi.fn()
      const unsubscribe = useSessionStore.subscribe(changed)
      const runtime = {
        state: createSnapshot(['session-1']),
        setPermissionProfile:
          failure === 'rejection'
            ? vi.fn().mockRejectedValue(new Error('Permission profile is not available: ask'))
            : vi.fn().mockResolvedValue(undefined)
      }
      try {
        if (failure === 'rejection') {
          await expect(setWorkspacePermissionProfile(runtime, 'session-1', 'ask')).rejects.toThrow(
            'not available'
          )
        } else {
          expect(await setWorkspacePermissionProfile(runtime, 'session-1', 'ask')).toBe(false)
        }
        expect(useSessionStore.getState().sessions[0]).toBe(original)
        expect(toPersistedSession(useSessionStore.getState().sessions[0])).toEqual(durable)
        expect(changed).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    }
  )
})

describe('workspace permission wait recovery', () => {
  it('rehydrates independent network cards and removes them when the branch no longer owns them', () => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'network-session',
      content: 'Run sample client',
      projectId: 'project-fixture',
      cwd: '/workspace'
    })
    const source = useSessionStore.getState().sessions[0]
    const persisted = materializeSessionConversationGraph(toPersistedSession(source))
    const graph = persisted.conversationGraph!
    const frame = graph.frames.find(({ id }) => id === graph.activeFrameId)!
    const approvals = ['first.example.test', 'second.example.test'].map((hostname, index) => ({
      version: 1 as const,
      kind: 'sandbox-network' as const,
      state: 'pending' as const,
      requestId: `network-${index}`,
      sessionId: source.id,
      executionId: 'execution-fixture',
      commandFingerprint: 'a'.repeat(64),
      hostname,
      protocol: 'http' as const,
      port: 443,
      runtime: 'bash' as const,
      originatingPromptMessageId: source.messages[0].id,
      agentFrameId: frame.id,
      messageBranchId: frame.activeBranchId,
      createdAt: 1
    }))
    const session: ChatSession = {
      ...source,
      conversationGraph: graph,
      status: 'waiting-permission',
      runtimeContext: { version: 1, revision: 1, networkApprovals: approvals }
    }
    const restored = pendingWorkspacePermissions([session], [])
    expect(restored.map(({ requestId }) => requestId)).toEqual(['network-0', 'network-1'])
    expect(restored[0]).toMatchObject({
      appOwned: true,
      durable: true,
      rawInput: { notebookNetworkApproval: { retryRequired: true } }
    })
    expect(pendingWorkspacePermissions([session], [restored[0]])).toHaveLength(2)
    const inactive = {
      ...session,
      runtimeContext: {
        ...session.runtimeContext!,
        networkApprovals: approvals.map((item) => ({
          ...item,
          messageBranchId: 'different-branch'
        }))
      }
    }
    expect(pendingWorkspacePermissions([inactive], [])).toEqual([])
  })

  it('projects a restored main-owned request and prefers a matching live request', () => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the verification',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    const durableRequest = {
      requestId: 'permission-1',
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      title: 'Run npm test',
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request: durableRequest,
            originatingPromptMessageId: session.messages[0].id,
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))

    expect(pendingWorkspacePermissions(useSessionStore.getState().sessions, [])).toEqual([
      durableRequest
    ])

    const liveRequest = { ...durableRequest, title: 'Live runtime title' }
    expect(pendingWorkspacePermissions(useSessionStore.getState().sessions, [liveRequest])).toEqual(
      [liveRequest]
    )

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1'
          ? { ...session, status: 'error', error: 'Continuation failed' }
          : session
      )
    }))
    expect(pendingWorkspacePermissions(useSessionStore.getState().sessions, [])).toEqual([
      durableRequest
    ])

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        runtimeContext: session.runtimeContext?.permission
          ? {
              ...session.runtimeContext,
              permission: { ...session.runtimeContext.permission, state: 'continuing' }
            }
          : session.runtimeContext
      }))
    }))
    expect(pendingWorkspacePermissions(useSessionStore.getState().sessions, [])).toEqual([])
  })
})

describe('workspace permission profile persistence', () => {
  it('persists the profile committed by the runtime instead of a superseded request', async () => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Test permission mode',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'full'
    })
    const committedSnapshot = createSnapshot(['session-1'])
    committedSnapshot.permissionProfiles['session-1'] = {
      selectedProfile: 'ask',
      effectiveProfile: 'ask',
      availableModeIds: [],
      fullAccessAvailable: true
    }
    const runtime = {
      state: createSnapshot(['session-1']),
      setPermissionProfile: vi.fn().mockResolvedValue(committedSnapshot)
    }

    await expect(setWorkspacePermissionProfile(runtime, 'session-1', 'full')).resolves.toBe(true)

    expect(runtime.setPermissionProfile).toHaveBeenCalledWith('session-1', 'full')
    expect(
      useSessionStore.getState().sessions.find(({ id }) => id === 'session-1')?.permissionProfile
    ).toBe('ask')
  })
})

describe('workspace agent runtime event processing', () => {
  const createTextEvents = (count: number): AcpRuntimeEvent[] =>
    Array.from({ length: count }, (_, index) =>
      createEvent({
        id: `message-event-${index + 1}`,
        role: 'assistant',
        messageId: 'assistant-message-1',
        text: '字'
      })
    )

  const createTimerPresentation = (): {
    now: () => number
    schedule: (callback: () => void, delayMs: number) => () => void
    shouldAnimate: () => boolean
  } => ({
    now: Date.now,
    schedule: (callback: () => void, delayMs: number): (() => void) => {
      const timer = setTimeout(callback, delayMs)
      return () => clearTimeout(timer)
    },
    shouldAnimate: () => true
  })

  it('does not replay a retained snapshot after incremental events were already applied', async () => {
    const appliedEventIds: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(async (event) => {
      appliedEventIds.push(event.id)
      return true
    })
    const events = Array.from({ length: 600 }, (_, index) =>
      createEvent({
        id: `tool-event-${index + 1}`,
        kind: 'tool',
        toolCallId: `tool-${index + 1}`,
        status: 'completed'
      })
    )

    for (const event of events) await processor.processIncremental([event])
    await processor.process(events.slice(-500))

    expect(appliedEventIds).toEqual(events.map((event) => event.id))
  })

  it('does not replay a processed event from an oversized incremental batch', async () => {
    const appliedEventIds: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(async (event) => {
      appliedEventIds.push(event.id)
      return true
    })
    const firstEvent = createEvent({ id: 'tool-event-1', kind: 'tool', status: 'completed' })
    const laterEvents = Array.from({ length: 600 }, (_, index) =>
      createEvent({
        id: `tool-event-${index + 2}`,
        kind: 'tool',
        status: 'completed'
      })
    )

    await processor.processIncremental([firstEvent])
    await processor.processIncremental([firstEvent, ...laterEvents])
    await processor.drain()

    expect(appliedEventIds).toEqual([firstEvent, ...laterEvents].map((event) => event.id))
  })

  it('drops thought chunks before renderer event admission', async () => {
    let eventIdReads = 0
    const appliedEventIds: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(async (event) => {
      appliedEventIds.push(event.id)
      return true
    })
    const events = Array.from({ length: 1_200 }, (_, index) => {
      const event = createEvent({
        id: `thought-event-${index + 1}`,
        kind: 'thought',
        role: 'assistant',
        text: 'x'
      })
      const eventId = event.id
      Object.defineProperty(event, 'id', {
        enumerable: true,
        get: () => {
          eventIdReads += 1
          return eventId
        }
      })
      return event
    })

    // IPC listeners admit live events synchronously and intentionally do not await presentation.
    const drains = events.map((event) => processor.processIncremental([event]))
    const admissionEventIdReads = eventIdReads
    await Promise.all(drains)
    await processor.drain()

    expect(admissionEventIdReads).toBe(0)
    expect(appliedEventIds).toEqual([])
  })

  it('does not schedule a presentation drain for a thought burst', async () => {
    let eventIdReads = 0
    const appliedEventIds: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(
      async (event) => {
        appliedEventIds.push(event.id)
        return true
      },
      { presentation: createTimerPresentation() }
    )
    const events = Array.from({ length: 1_200 }, (_, index) => {
      const event = createEvent({
        id: `thought-event-${index + 1}`,
        kind: 'thought',
        role: 'assistant',
        text: 'x'
      })
      const eventId = event.id
      Object.defineProperty(event, 'id', {
        enumerable: true,
        get: () => {
          eventIdReads += 1
          return eventId
        }
      })
      return event
    })

    const drains = events.map((event) => processor.processIncremental([event]))
    await Promise.all(drains)
    await processor.drain()

    // Admission-only budget is 20 reads/event. Live drain also walks the pending lane and the
    // selected batch, so allow a still-linear 32. The unfixed presentation path was ~4,600.
    expect(eventIdReads).toBe(0)
    expect(appliedEventIds).toEqual([])
  })

  it('keeps a Stop boundary responsive after a live thought burst', async () => {
    let eventIdReads = 0
    const appliedEventIds: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(
      async (event) => {
        appliedEventIds.push(event.id)
        return true
      },
      { presentation: createTimerPresentation() }
    )
    const thoughtEvents = Array.from({ length: 400 }, (_, index) => {
      const event = createEvent({
        id: `thought-event-${index + 1}`,
        kind: 'thought',
        role: 'assistant',
        text: 'x'
      })
      const eventId = event.id
      Object.defineProperty(event, 'id', {
        enumerable: true,
        get: () => {
          eventIdReads += 1
          return eventId
        }
      })
      return event
    })
    const stopEvent = createEvent({ id: 'stop-event-1', kind: 'stop' })

    const thoughtDrain = processor.processIncremental(thoughtEvents)
    const stopDrain = processor.processIncremental([stopEvent])
    await Promise.all([thoughtDrain, stopDrain])
    await processor.drain()

    expect(appliedEventIds.at(-1)).toBe('stop-event-1')
    expect(eventIdReads).toBe(0)
  })

  it('releases fast assistant text in grapheme-budgeted 30 fps batches', async () => {
    vi.useFakeTimers()
    try {
      const visibleBatches: Array<{ ids: string[]; timestamp: number }> = []
      const applyEvent = vi
        .fn<(event: AcpRuntimeEvent) => Promise<boolean>>()
        .mockResolvedValue(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent, {
        applyEventBatch: async (events) => {
          visibleBatches.push({ ids: events.map((event) => event.id), timestamp: Date.now() })
          return true
        },
        presentation: createTimerPresentation()
      })

      const singleGraphemes = ['x', '\r\n', '👩‍🔬', '字']
      const events = createTextEvents(24).map((event, i) => ({
        ...event,
        text: singleGraphemes[i % singleGraphemes.length]
      }))
      const drain = processor.process(events)
      await vi.advanceTimersByTimeAsync(200)
      await drain

      expect(visibleBatches.map(({ ids }) => ids.length)).toEqual([8, 8, 8])
      expect(visibleBatches.flatMap(({ ids }) => ids)).toEqual(events.map((event) => event.id))
      expect(
        visibleBatches
          .slice(1)
          .every((batch, index) => batch.timestamp - visibleBatches[index].timestamp >= 33)
      ).toBe(true)
      expect(applyEvent).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { extra: '', batches: [1, 1] },
    { extra: '字', batches: [2] }
  ])(
    'bypasses pacing only above the Unicode backlog limit ($batches)',
    async ({ extra, batches }) => {
      const observed: number[] = []
      const record = async (size: number): Promise<boolean> => {
        observed.push(size)
        return true
      }
      const processor = createWorkspaceRuntimeEventProcessor(() => record(1), {
        applyEventBatch: (events) => record(events.length),
        presentation: createTimerPresentation()
      })
      const text = 'e\u0301'.repeat(16_384)
      const events = createTextEvents(2).map((event, i) => ({
        ...event,
        text: i === 0 ? text : text + extra
      }))
      await processor.process(events)
      expect(observed).toEqual(batches)
    }
  )

  it('catches up before an ordinary tool boundary within four presentation frames', async () => {
    vi.useFakeTimers()
    try {
      const calls: Array<{ kind: 'text' | 'tool'; timestamp: number; count: number }> = []
      const processor = createWorkspaceRuntimeEventProcessor(
        async (event) => {
          calls.push({
            kind: event.kind === 'tool' ? 'tool' : 'text',
            timestamp: Date.now(),
            count: 1
          })
          return true
        },
        {
          applyEventBatch: async (events) => {
            calls.push({ kind: 'text', timestamp: Date.now(), count: events.length })
            return true
          },
          presentation: createTimerPresentation()
        }
      )
      const tool = createEvent({
        id: 'tool-event-1',
        kind: 'tool',
        toolCallId: 'tool-1',
        status: 'in_progress'
      })

      const drain = processor.process([...createTextEvents(32), tool])
      await vi.advanceTimersByTimeAsync(200)
      await drain

      expect(calls.map(({ kind, count }) => `${kind}:${count}`)).toEqual([
        'text:8',
        'text:8',
        'text:8',
        'text:8',
        'tool:1'
      ])
      expect(calls.at(-1)!.timestamp - calls[0].timestamp).toBeLessThanOrEqual(132)
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes all pending text immediately at a terminal boundary', async () => {
    const calls: string[] = []
    const processor = createWorkspaceRuntimeEventProcessor(
      async (event) => {
        calls.push(event.kind)
        return true
      },
      {
        applyEventBatch: async (events) => {
          calls.push(`text:${events.length}`)
          return true
        },
        presentation: createTimerPresentation()
      }
    )

    await processor.process([
      ...createTextEvents(24),
      createEvent({ id: 'stop-event-1', kind: 'stop' })
    ])

    expect(calls).toEqual(['text:24', 'stop'])
  })

  it('flushes accepted text immediately at a persistence barrier', async () => {
    vi.useFakeTimers()
    try {
      const visibleEventIds: string[] = []
      const processor = createWorkspaceRuntimeEventProcessor(async () => true, {
        applyEventBatch: async (events) => {
          visibleEventIds.push(...events.map((event) => event.id))
          return true
        },
        presentation: createTimerPresentation()
      })

      const visibleDrain = processor.process(createTextEvents(24))
      await Promise.resolve()
      await Promise.resolve()
      const persistenceDrain = processor.drain()
      await Promise.all([visibleDrain, persistenceDrain])

      expect(visibleEventIds).toEqual(createTextEvents(24).map((event) => event.id))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not mark failed runtime events as processed so they can retry', async () => {
    const processedEventIds = new Set<string>()
    const event = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      runId: 'run-1',
      artifactClaimId: 'claim-1'
    })
    const applyEvent = vi
      .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('move failed'))
      .mockResolvedValueOnce(true)

    await processVisibleWorkspaceRuntimeEvents([event], processedEventIds, applyEvent)

    expect(processedEventIds.has('artifact-event-1')).toBe(false)

    await processVisibleWorkspaceRuntimeEvents([event], processedEventIds, applyEvent)

    expect(applyEvent).toHaveBeenCalledTimes(2)
    expect(processedEventIds.has('artifact-event-1')).toBe(true)
  })

  it('retries a transiently failed runtime event without requiring new runtime input', async () => {
    vi.useFakeTimers()
    try {
      const event = createEvent({
        id: 'artifact-event-1',
        kind: 'artifact',
        runId: 'run-1',
        artifactClaimId: 'claim-1'
      })
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockRejectedValueOnce(new Error('move failed'))
        .mockResolvedValueOnce(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

      await processor.process([event])
      expect(applyEvent).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(249)
      expect(applyEvent).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1)

      expect(applyEvent).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a transiently failed text batch without requiring new runtime input', async () => {
    vi.useFakeTimers()
    try {
      const events = createTextEvents(2)
      const applyEventBatch = vi
        .fn<(runtimeEvents: AcpRuntimeEvent[]) => Promise<boolean>>()
        .mockRejectedValueOnce(new Error('batch apply failed'))
        .mockResolvedValueOnce(true)
      const processor = createWorkspaceRuntimeEventProcessor(async () => true, {
        applyEventBatch
      })

      await processor.process(events)
      expect(applyEventBatch).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(249)
      expect(applyEventBatch).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1)

      expect(applyEventBatch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies a scheduled retry before resolving an explicit session drain', async () => {
    vi.useFakeTimers()
    try {
      const event = createEvent({
        id: 'artifact-event-1',
        kind: 'artifact',
        runId: 'run-1',
        artifactClaimId: 'claim-1'
      })
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockRejectedValueOnce(new Error('move failed'))
        .mockResolvedValueOnce(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

      await processor.process([event])
      await processor.drain(event.sessionId)

      expect(applyEvent).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('terminalizes a persistently failing event across later snapshots and drains', async () => {
    vi.useFakeTimers()
    try {
      const event = createEvent({
        id: 'artifact-event-1',
        kind: 'artifact',
        runId: 'run-1',
        artifactClaimId: 'claim-1'
      })
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockRejectedValue(new Error('move failed'))
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

      await processor.process([event])
      await vi.runAllTimersAsync()
      await processor.process([event])
      await processor.processIncremental([event])
      await processor.drain()

      expect(applyEvent).toHaveBeenCalledTimes(3)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks ignored runtime events as processed after the adapter handles them', async () => {
    const processedEventIds = new Set<string>()
    const event = createEvent({ id: 'tool-event-1', kind: 'tool' })
    const applyEvent = vi
      .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
      .mockResolvedValue(false)

    await processVisibleWorkspaceRuntimeEvents([event], processedEventIds, applyEvent)
    await processVisibleWorkspaceRuntimeEvents([event], processedEventIds, applyEvent)

    expect(applyEvent).toHaveBeenCalledTimes(1)
    expect(processedEventIds.has('tool-event-1')).toBe(true)
  })

  it('does not start duplicate processing while an event is already in flight', async () => {
    const processedEventIds = new Set<string>()
    const processingEventIds = new Set<string>()
    const event = createEvent({ id: 'artifact-event-1', kind: 'artifact' })
    let finishProcessing: ((wasApplied: boolean) => void) | undefined
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>(
      () =>
        new Promise((resolve) => {
          finishProcessing = resolve
        })
    )

    const firstPass = processVisibleWorkspaceRuntimeEvents(
      [event],
      processedEventIds,
      applyEvent,
      processingEventIds
    )
    await processVisibleWorkspaceRuntimeEvents(
      [event],
      processedEventIds,
      applyEvent,
      processingEventIds
    )

    finishProcessing?.(true)
    await firstPass

    expect(applyEvent).toHaveBeenCalledTimes(1)
    expect(processedEventIds.has('artifact-event-1')).toBe(true)
  })

  it('keeps failed runtime events retryable while processing later visible events', async () => {
    const processedEventIds = new Set<string>()
    const artifactEvent = createEvent({ id: 'artifact-event-1', kind: 'artifact' })
    const stopEvent = createEvent({ id: 'stop-event-1', kind: 'stop' })
    const applyEvent = vi
      .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('move failed'))
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)

    await processVisibleWorkspaceRuntimeEvents(
      [artifactEvent, stopEvent],
      processedEventIds,
      applyEvent
    )

    expect(applyEvent).toHaveBeenCalledTimes(2)
    expect(processedEventIds.has('artifact-event-1')).toBe(false)
    expect(processedEventIds.has('stop-event-1')).toBe(true)

    await processVisibleWorkspaceRuntimeEvents(
      [artifactEvent, stopEvent],
      processedEventIds,
      applyEvent
    )

    expect(applyEvent).toHaveBeenCalledTimes(3)
    expect(processedEventIds.has('artifact-event-1')).toBe(true)
    expect(processedEventIds.has('stop-event-1')).toBe(true)
  })

  it.each([
    ['one session', 'transport-session-1'],
    ['unscoped events', undefined]
  ] as const)('serializes overlapping snapshots for %s', async (_scope, sessionId) => {
    const artifactEvent = createEvent({ id: 'artifact-event-1', kind: 'artifact', sessionId })
    const stopEvent = createEvent({ id: 'stop-event-1', kind: 'stop', sessionId })
    let finishArtifact: ((wasApplied: boolean) => void) | undefined
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) => {
      if (event.id === 'artifact-event-1') {
        return new Promise((resolve) => {
          finishArtifact = resolve
        })
      }

      return Promise.resolve(true)
    })
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const firstDrain = processor.process([artifactEvent])
    const secondDrain = processor.process([artifactEvent, stopEvent])

    await Promise.resolve()

    expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual(['artifact-event-1'])

    finishArtifact?.(true)
    await Promise.all([firstDrain, secondDrain])

    expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual([
      'artifact-event-1',
      'stop-event-1'
    ])
  })

  it('processes another session while an earlier session event is still in flight', async () => {
    const artifactEvent = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      sessionId: 'transport-session-1'
    })
    const messageEvent = createEvent({
      id: 'message-event-2',
      sessionId: 'transport-session-2'
    })
    const artifact = createDeferred<boolean>()
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) =>
      event.id === artifactEvent.id ? artifact.promise : Promise.resolve(true)
    )
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const firstDrain = processor.process([artifactEvent])
    const secondDrain = processor.process([artifactEvent, messageEvent])

    await Promise.resolve()

    expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual([
      'artifact-event-1',
      'message-event-2'
    ])

    artifact.resolve(true)
    await Promise.all([firstDrain, secondDrain])
  })

  it('keeps an accepted session event when a newer snapshot no longer contains it', async () => {
    const artifactEvent = createEvent({ id: 'artifact-event-1', kind: 'artifact' })
    const stopEvent = createEvent({ id: 'stop-event-1', kind: 'stop' })
    const artifact = createDeferred<boolean>()
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) =>
      event.id === artifactEvent.id ? artifact.promise : Promise.resolve(true)
    )
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const firstDrain = processor.process([artifactEvent])
    const secondDrain = processor.process([artifactEvent, stopEvent])
    const emptySnapshotDrain = processor.process([])

    artifact.resolve(true)
    await Promise.all([firstDrain, secondDrain, emptySnapshotDrain])

    expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual([
      'artifact-event-1',
      'stop-event-1'
    ])
  })

  it('retries an accepted event that fails after a newer snapshot evicts it', async () => {
    vi.useFakeTimers()
    try {
      const artifactEvent = createEvent({ id: 'artifact-event-1', kind: 'artifact' })
      let rejectFirstAttempt!: (reason: Error) => void
      const firstAttempt = new Promise<boolean>((_resolve, reject) => {
        rejectFirstAttempt = reject
      })
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockImplementationOnce(() => firstAttempt)
        .mockResolvedValueOnce(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

      const firstDrain = processor.process([artifactEvent])
      void processor.process([])
      rejectFirstAttempt(new Error('move failed'))
      await firstDrain
      await vi.advanceTimersByTimeAsync(250)

      expect(applyEvent).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases an evicted event after its deferred retry also fails', async () => {
    vi.useFakeTimers()
    try {
      const artifactEvent = createEvent({ id: 'artifact-event-1', kind: 'artifact' })
      let rejectFirstAttempt!: (reason: Error) => void
      const firstAttempt = new Promise<boolean>((_resolve, reject) => {
        rejectFirstAttempt = reject
      })
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockImplementationOnce(() => firstAttempt)
        .mockRejectedValueOnce(new Error('move still failing'))
        .mockResolvedValue(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

      const firstDrain = processor.process([artifactEvent])
      void processor.process([])
      rejectFirstAttempt(new Error('move failed'))
      await firstDrain
      await vi.advanceTimersByTimeAsync(250)

      await processor.process([])
      await processor.drain()

      expect(applyEvent).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues with later lane events after an evicted retry fails', async () => {
    vi.useFakeTimers()
    try {
      const failedEvent = createEvent({
        id: 'message-event-1',
        role: 'assistant',
        messageId: 'assistant-message-1',
        text: '字'.repeat(100)
      })
      const laterEvents = createTextEvents(2).map((event, index) => ({
        ...event,
        id: `message-event-${index + 2}`
      }))
      const applyEvent = vi
        .fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>()
        .mockRejectedValueOnce(new Error('move failed'))
        .mockRejectedValueOnce(new Error('move still failing'))
        .mockResolvedValue(true)
      const processor = createWorkspaceRuntimeEventProcessor(applyEvent, {
        presentation: createTimerPresentation()
      })

      await processor.process([failedEvent])
      await processor.processIncremental(laterEvents)
      await processor.process(laterEvents)
      await vi.advanceTimersByTimeAsync(250)

      expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual([
        'message-event-1',
        'message-event-1',
        'message-event-2',
        'message-event-3'
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves a snapshot without waiting for an in-flight lane that is no longer visible', async () => {
    const artifactEvent = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      sessionId: 'transport-session-1'
    })
    const messageEvent = createEvent({
      id: 'message-event-2',
      sessionId: 'transport-session-2'
    })
    const artifact = createDeferred<boolean>()
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) =>
      event.id === artifactEvent.id ? artifact.promise : Promise.resolve(true)
    )
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const firstDrain = processor.process([artifactEvent])
    const secondDrain = processor.process([messageEvent])
    const secondDrainFinished = await Promise.race([
      secondDrain.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 0))
    ])

    expect(applyEvent.mock.calls.map(([event]) => event.id)).toEqual([
      'artifact-event-1',
      'message-event-2'
    ])
    expect(secondDrainFinished).toBe(true)

    artifact.resolve(true)
    await Promise.all([firstDrain, secondDrain])
  })

  it('waits for every accepted lane at an explicit persistence barrier', async () => {
    const artifactEvent = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      sessionId: 'transport-session-1'
    })
    const artifact = createDeferred<boolean>()
    const processor = createWorkspaceRuntimeEventProcessor(() => artifact.promise)

    const firstDrain = processor.process([artifactEvent])
    await processor.process([])
    const persistenceDrain = processor.drain()
    let persistenceFinished = false
    void persistenceDrain.then(() => (persistenceFinished = true))

    await Promise.resolve()
    expect(persistenceFinished).toBe(false)

    artifact.resolve(true)
    await Promise.all([firstDrain, persistenceDrain])
    expect(persistenceFinished).toBe(true)
  })

  it('waits for a lane accepted while the persistence barrier is in progress', async () => {
    const firstSessionEvent = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      sessionId: 'transport-session-1'
    })
    const secondSessionEvent = createEvent({
      id: 'artifact-event-2',
      kind: 'artifact',
      sessionId: 'transport-session-2'
    })
    const firstArtifact = createDeferred<boolean>()
    const secondArtifact = createDeferred<boolean>()
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) =>
      event.sessionId === firstSessionEvent.sessionId
        ? firstArtifact.promise
        : secondArtifact.promise
    )
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const firstDrain = processor.process([firstSessionEvent])
    const persistenceDrain = processor.drain()
    let persistenceFinished = false
    void persistenceDrain.then(() => (persistenceFinished = true))
    const secondDrain = processor.process([secondSessionEvent])

    firstArtifact.resolve(true)
    await firstDrain
    await Promise.resolve()
    expect(persistenceFinished).toBe(false)

    secondArtifact.resolve(true)
    await Promise.all([persistenceDrain, secondDrain])
  })

  it('waits only for the requested session at an explicit resume barrier', async () => {
    const firstSessionEvent = createEvent({
      id: 'artifact-event-1',
      kind: 'artifact',
      sessionId: 'transport-session-1'
    })
    const secondSessionEvent = createEvent({
      id: 'artifact-event-2',
      kind: 'artifact',
      sessionId: 'transport-session-2'
    })
    const firstArtifact = createDeferred<boolean>()
    const secondArtifact = createDeferred<boolean>()
    const applyEvent = vi.fn<(runtimeEvent: AcpRuntimeEvent) => Promise<boolean>>((event) =>
      event.sessionId === firstSessionEvent.sessionId
        ? firstArtifact.promise
        : secondArtifact.promise
    )
    const processor = createWorkspaceRuntimeEventProcessor(applyEvent)

    const visibleDrain = processor.process([firstSessionEvent, secondSessionEvent])
    const firstSessionDrain = processor.drain('transport-session-1')
    firstArtifact.resolve(true)

    await firstSessionDrain
    expect(applyEvent).toHaveBeenCalledTimes(2)

    secondArtifact.resolve(true)
    await visibleDrain
  })
})

describe('resume failure classification', () => {
  it('preserves authentication recovery after Electron IPC serialization', () => {
    expect(
      getResumeFailureMessage(
        new Error(
          "Error invoking remote method 'acp:resume-session': Error: Authentication required"
        )
      )
    ).toBe('Agent session resume failed: Authentication required')
  })

  it('preserves the main-process Claude version gate message when resuming', () => {
    const message = getResumeFailureMessage(
      new Error(
        "Error invoking remote method 'acp:resume-session': Error: The installed Claude Code CLI is incompatible or its version could not be verified. Update Claude Code to 2.1.118 or later, then re-detect it in Settings."
      )
    )

    expect(message).toBe(
      'The installed Claude Code CLI is incompatible or its version could not be verified. Update Claude Code to 2.1.118 or later, then re-detect it in Settings.'
    )
  })

  it('classifies an opaque ACP Internal error as unknown without guessing a cause', () => {
    const message = getResumeFailureMessage(
      new Error("Error invoking remote method 'acp:resume-session': RequestError: Internal error")
    )

    expect(message).toBe('Agent session resume failed: Unknown error')
  })

  it('classifies a bare Internal error as unknown when IPC drops the custom error name', () => {
    const message = getResumeFailureMessage(
      new Error("Error invoking remote method 'acp:resume-session': Error: Internal error")
    )

    expect(message).toBe('Agent session resume failed: Unknown error')
  })

  it('classifies an empty downstream failure at the Electron IPC seam as unknown', () => {
    const message = getResumeFailureMessage(
      new Error("Error invoking remote method 'acp:resume-session': Error")
    )

    expect(message).toBe('Agent session resume failed: Unknown error')
  })

  it('keeps a specific RequestError cause visible', () => {
    const message = getResumeFailureMessage(
      new Error(
        "Error invoking remote method 'acp:resume-session': RequestError: Internal error while loading provider configuration"
      )
    )

    expect(message).toBe(
      'Agent session resume failed: RequestError: Internal error while loading provider configuration'
    )
  })

  it('rewrites a genuine model↔framework incompatibility into the actionable settings message', () => {
    // Verbatim error thrown by settings/service.ts when the active provider cannot drive the framework.
    const message = getResumeFailureMessage(
      new Error(
        "The active model isn't compatible with Claude Code. Open Settings → Model to pick a compatible model or switch the agent framework."
      )
    )

    expect(message).toBe(
      "The active model isn't compatible with this agent framework. Open Settings → Model to pick a compatible model or switch frameworks."
    )
  })

  it('does not mislabel an ACP protocol-version mismatch as a model incompatibility', () => {
    // Different "not compatible with" phrase from the ACP handshake; must pass through unchanged.
    const message = getResumeFailureMessage(
      new Error('ACP protocol version is not compatible with this client')
    )

    expect(message).toBe(
      'Agent session resume failed: ACP protocol version is not compatible with this client'
    )
  })
})

describe('workspace context usage persistence', () => {
  it('keeps detached snapshots and replaces or clears attached snapshots', () => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Persist context usage',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    const usage = { used: 24_890, size: 200_000 }
    const updatedAt = useSessionStore.getState().sessions[0].updatedAt

    syncWorkspaceContextUsage(['session-1'], { 'session-1': usage })
    const sessionWithUsage = useSessionStore.getState().sessions[0]
    expect(toPersistedSession(sessionWithUsage).contextUsage).toEqual(usage)
    expect(sessionWithUsage.updatedAt).toBe(updatedAt)

    syncWorkspaceContextUsage([], {})
    expect(useSessionStore.getState().sessions[0]).toBe(sessionWithUsage)

    syncWorkspaceContextUsage(['session-1'], { 'session-1': { ...usage } })
    expect(useSessionStore.getState().sessions[0]).toBe(sessionWithUsage)

    syncWorkspaceContextUsage(['session-1'], {
      'session-1': { used: 30_000, size: 200_000 }
    })
    expect(useSessionStore.getState().sessions[0].contextUsage?.used).toBe(30_000)

    syncWorkspaceContextUsage(['session-1'], {})
    expect(useSessionStore.getState().sessions[0].contextUsage).toBeUndefined()
  })
})

describe('workspace durable elicitation', () => {
  beforeEach(() => {
    resetWorkspaceRuntimeEventOwnerForTests()
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-choice-1',
      content: 'Build something',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'opencode',
      agentBackendId: 'opencode:provider-1'
    })
    useSessionStore.getState().finishRun('session-choice-1')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(
    [true, false].flatMap((mainOwned) =>
      [false, true].flatMap((failSecondMutation) =>
        (failSecondMutation ? [false, true] : [true]).map((attachmentFailed) => ({
          mainOwned,
          failSecondMutation,
          attachmentFailed
        }))
      )
    )
  )(
    'retains a cold response and a usable exit after failure (Main-owned: $mainOwned, second mutation fails: $failSecondMutation, attachment failed: $attachmentFailed)',
    async ({ mainOwned, failSecondMutation, attachmentFailed }) => {
      const source = useSessionStore.getState().sessions[0]
      const promptMessageId = source.messages[0].id
      let stored: PersistedChatSession = materializeSessionConversationGraph({
        ...toPersistedSession(source),
        runtimeTranscriptOwner: mainOwned ? 'main' : undefined,
        status: 'waiting-for-user',
        activities: [
          {
            id: 'tool-choice-1',
            kind: 'tool',
            title: 'Continue?',
            status: 'in_progress',
            promptMessageId,
            eventIds: [],
            sortIndex: 0,
            createdAt: 1,
            updatedAt: 1,
            elicitation: {
              message: 'Continue?',
              fields: [{ id: 'question_0', label: 'Response', kind: 'text' }],
              state: 'pending',
              durable: { kind: 'agent-user-choice', requestId: 'choice-1', promptMessageId }
            }
          }
        ]
      })
      const publish = (session = stored): void =>
        useSessionStore.getState().applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          session,
          mode: 'runtime-transcript-authority'
        })
      publish()
      let mutationCount = 0
      let recoveryWriteFailed = false
      const owner = new AcpDurableContinuationContextOwner(
        {
          loadSessionForContinuation: async () => structuredClone(stored),
          mutateRuntimeSession: async (_scope, mutate) => {
            mutationCount += 1
            if (failSecondMutation && mutationCount === 2) {
              recoveryWriteFailed = true
              throw new Error('Injected recovery persistence failure')
            }
            // Match production state-owner: runtime mutation adopts Main ownership after the callback.
            stored = { ...mutate(structuredClone(stored)), runtimeTranscriptOwner: 'main' }
            // Main publishes the first committed decision even if a later recovery write fails.
            publish()
            return structuredClone(stored)
          }
        },
        publish
      )
      const request = pendingWorkspaceElicitations(useSessionStore.getState().sessions[0])[0]
      expect(request).toBeDefined()
      const answers = [{ fieldId: 'question_0', value: 'Keep this answer' }]
      let savedBeforeResume = false
      const resumeSession = vi.fn(async () => {
        savedBeforeResume = stored.activities?.[0].elicitation?.state === 'answered'
        if (attachmentFailed) throw new Error('The bound specialist is unavailable.')
        return { sessionId: stored.id }
      })
      let prepared = false
      const runtime = {
        state: createSnapshot([]),
        resumeSession,
        respondToElicitation: async (
          response: Parameters<typeof respondToWorkspaceElicitation>[1]
        ) => {
          const input = {
            ...response,
            projectId: stored.projectId,
            sessionId: stored.id,
            toolCallId: request.toolCallId
          }
          const continuePrepared = !response.prepareContinuation && prepared
          if (continuePrepared) prepared = false
          await owner.prepareElicitation({
            ...input,
            continuePrepared,
            ...(response.continuationFailure
              ? {
                  recovery: {
                    error: response.continuationFailure
                  }
                }
              : {})
          })
          if (response.prepareContinuation) prepared = true
          return createSnapshot([])
        }
      }
      await respondToWorkspaceElicitation(runtime, {
        requestId: request.requestId,
        action: 'accept',
        answers,
        request
      }).catch((error: unknown) => {
        if (!failSecondMutation) throw error
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe('Injected recovery persistence failure')
      })
      expect(recoveryWriteFailed).toBe(failSecondMutation)
      expect(stored.activities?.[0].elicitation?.state).toBe('answered')
      expect(stored.activities?.[0].elicitation?.answers).toEqual(answers)
      if (!failSecondMutation) expect(resumeSession).toHaveBeenCalledTimes(1)
      if (resumeSession.mock.calls.length > 0) expect(savedBeforeResume).toBe(true)
      if (failSecondMutation)
        expect(stored.activities?.[0].elicitation?.continuationPending).toBe(true)
      expect(stored.activities?.[0].elicitation?.continuationRecovery).toEqual(
        failSecondMutation ? undefined : { error: 'The bound specialist is unavailable.' }
      )
      expect(
        useSessionStore.getState().sessions[0].activities?.[0].elicitation?.continuationRecovery
      ).toEqual({
        error: attachmentFailed
          ? 'The bound specialist is unavailable.'
          : 'Injected recovery persistence failure'
      })
      expect
        .soft(pendingWorkspaceElicitations(useSessionStore.getState().sessions[0]))
        .toHaveLength(1)
      const attachmentAttempts = resumeSession.mock.calls.length
      await respondToWorkspaceElicitation(runtime, {
        requestId: request.requestId,
        action: 'cancel',
        request
      })
      expect(resumeSession).toHaveBeenCalledTimes(attachmentAttempts)
      expect(pendingWorkspaceElicitations(useSessionStore.getState().sessions[0])).toEqual([])
      expect(useSessionStore.getState().sessions[0].status).toBe('idle')
      expect(stored.activities?.[0].elicitation?.answers).toEqual(answers)
    }
  )

  it.each([false, true])(
    'clears the prior question error before retry (new failure: %s)',
    async (fails) => {
      useWorkspaceOperationErrors.setState({
        errors: { 'session-choice-1': 'Previous failure', 'another-session': 'Unrelated failure' },
        diagnostics: {}
      })
      const promptMessageId = useSessionStore.getState().sessions[0].messages[0].id
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({ ...session, runtimeTranscriptOwner: 'main' }))
      }))
      useSessionStore.getState().upsertToolActivity({
        sessionId: 'session-choice-1',
        toolCallId: 'tool-choice-1',
        eventId: 'pending-choice',
        promptMessageId,
        status: 'in_progress',
        elicitation: {
          message: 'Continue?',
          fields: [],
          state: 'pending',
          durable: { kind: 'agent-user-choice', requestId: 'choice-1', promptMessageId }
        }
      })
      await respondToWorkspaceElicitation(
        {
          state: createSnapshot(['session-choice-1']),
          resumeSession: vi.fn(),
          respondToElicitation: async () => {
            expect(
              useWorkspaceOperationErrors.getState().errors['session-choice-1']
            ).toBeUndefined()
            if (fails) {
              await applyWorkspaceRuntimeEvent({
                id: 'retry-failed',
                timestamp: Date.now(),
                kind: 'error',
                level: 'error',
                sessionId: 'session-choice-1',
                promptMessageId,
                title: 'Could not continue the Agent task',
                text: 'Retry failed'
              })
            }
            return createSnapshot(['session-choice-1'])
          }
        },
        {
          requestId: 'choice-1',
          action: 'accept',
          answers: [],
          request: {
            requestId: 'choice-1',
            sessionId: 'session-choice-1',
            toolCallId: 'tool-choice-1',
            message: 'Continue?',
            fields: []
          }
        }
      )
      expect(useWorkspaceOperationErrors.getState().errors).toEqual({
        'another-session': 'Unrelated failure',
        ...(fails ? { 'session-choice-1': 'Retry failed' } : {})
      })
    }
  )

  it('keeps another session waiting on a restored permission after answering a durable question', async () => {
    const permissionRequest: AcpPermissionRequest = {
      requestId: 'permission-restored',
      sessionId: 'session-permission-1',
      toolCallId: 'tool-permission-1',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      durable: true
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: permissionRequest.sessionId,
      content: 'Run the verification',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun(permissionRequest.sessionId)
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === permissionRequest.sessionId
          ? {
              ...session,
              status: 'waiting-permission',
              runtimeContext: {
                version: 1,
                revision: 1,
                permission: {
                  state: 'pending',
                  request: permissionRequest,
                  originatingPromptMessageId: session.messages[0].id,
                  fingerprint: 'a'.repeat(64),
                  createdAt: 1
                }
              }
            }
          : session
      )
    }))
    syncWorkspacePermissionState([permissionRequest])
    useSessionStore.getState().setElicitationPending('session-choice-1', true)

    await respondToWorkspaceElicitation(
      {
        state: createSnapshot(['session-choice-1']),
        resumeSession: vi.fn(),
        respondToElicitation: vi.fn().mockResolvedValue(createSnapshot(['session-choice-1']))
      },
      {
        requestId: 'choice-1',
        action: 'accept',
        answers: [{ fieldId: 'question_0', value: 'Minimal' }],
        request: {
          requestId: 'choice-1',
          sessionId: 'session-choice-1',
          toolCallId: 'tool-choice-1',
          message: 'Choose an approach',
          fields: [{ id: 'question_0', label: 'Approach', kind: 'text' }],
          durable: { kind: 'agent-user-choice', requestId: 'choice-1' }
        }
      }
    )

    expect(
      useSessionStore
        .getState()
        .sessions.find((session) => session.id === permissionRequest.sessionId)
    ).toMatchObject({
      status: 'waiting-permission',
      runtimeContext: { permission: { state: 'pending', request: permissionRequest } }
    })
  })

  it('falls back to a pending permission in the same session after answering a durable question', async () => {
    const permissionRequest: AcpPermissionRequest = {
      requestId: 'permission-live',
      sessionId: 'session-choice-1',
      toolCallId: 'tool-permission-live',
      title: 'Run npm test',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    const elicitationRequest = {
      requestId: 'choice-1',
      sessionId: 'session-choice-1',
      toolCallId: 'tool-choice-1',
      message: 'Choose an approach',
      fields: [{ id: 'question_0', label: 'Approach', kind: 'text' as const }],
      durable: { kind: 'agent-user-choice' as const, requestId: 'choice-1' }
    }
    syncWorkspacePermissionState([permissionRequest])
    syncWorkspaceElicitationState([elicitationRequest])
    const continued = {
      ...createSnapshot(['session-choice-1']),
      pendingPermissions: [permissionRequest],
      pendingElicitations: []
    }

    await respondToWorkspaceElicitation(
      {
        state: {
          ...createSnapshot(['session-choice-1']),
          pendingPermissions: [permissionRequest],
          pendingElicitations: [elicitationRequest]
        },
        resumeSession: vi.fn(),
        respondToElicitation: vi.fn().mockResolvedValue(continued)
      },
      {
        requestId: elicitationRequest.requestId,
        action: 'accept',
        answers: [{ fieldId: 'question_0', value: 'Minimal' }],
        request: elicitationRequest
      }
    )

    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-permission')
  })

  it('drops an early choice draft when the live request is replaced before its tool arrives', () => {
    const sessionId = 'session-choice-1'
    const request = {
      sessionId,
      requestId: 'first',
      toolCallId: 'tool',
      message: 'Choose',
      fields: []
    }
    syncWorkspaceElicitationState([request])
    const session = useSessionStore.getState().sessions[0]
    const draft = { requestId: 'first', activeQuestionIndex: 0, values: { question_0: 'Beta' } }
    useSessionStore.setState({ sessions: [{ ...session, elicitationEditDrafts: { tool: draft } }] })
    syncWorkspaceElicitationState([request])
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.tool).toEqual(draft)
    syncWorkspaceElicitationState([{ ...request, requestId: 'next' }])
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.tool).toBeUndefined()
  })

  it('waits for the next live form until the last answer reaches the Agent', async () => {
    const sessionId = 'session-choice-1'
    const dataset = {
      requestId: 'dataset-1',
      sessionId,
      toolCallId: 'tool-dataset',
      message: 'Which dataset?',
      fields: [{ id: 'dataset', label: 'Dataset', kind: 'text' as const }]
    }
    const period = {
      requestId: 'period-1',
      sessionId,
      toolCallId: 'tool-period',
      message: 'Which period?',
      fields: [{ id: 'period', label: 'Period', kind: 'text' as const }]
    }
    const running = {
      ...createSnapshot([sessionId]),
      promptInFlight: true,
      promptInFlightSessionIds: [sessionId],
      agentPromptInFlightSessionIds: [sessionId]
    }
    const continued = { ...running, pendingElicitations: [period] }
    const respondToElicitation = vi
      .fn()
      .mockResolvedValueOnce(continued)
      .mockResolvedValueOnce(running)
    const runtime = {
      state: { ...running, pendingElicitations: [dataset] },
      resumeSession: vi.fn(),
      respondToElicitation
    }
    syncWorkspaceElicitationState([dataset])

    await respondToWorkspaceElicitation(runtime, {
      requestId: dataset.requestId,
      action: 'accept',
      answers: [{ fieldId: 'dataset', value: 'beta' }]
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-for-user',
      interactionState: { elicitation: true },
      agentPromptInFlight: true,
      awaitingFirstAgentOutput: true
    })

    await respondToWorkspaceElicitation(
      { ...runtime, state: continued },
      {
        requestId: period.requestId,
        action: 'accept',
        answers: [{ fieldId: 'period', value: 'monthly' }]
      }
    )
    expect(useSessionStore.getState().sessions[0].status).toBe('running')
  })

  it.each(['cancel', 'decline'] as const)('ends a live form once on %s', async (action) => {
    const sessionId = 'session-choice-1'
    const owner = new AcpElicitationOwner({ onProjection: vi.fn() })
    const result = owner.request(
      {
        mode: 'form',
        sessionId: 'agent-session',
        toolCallId: 'tool-dataset',
        message: 'Which dataset?',
        requestedSchema: {
          type: 'object',
          properties: { dataset: { type: 'string', title: 'Dataset' } }
        }
      },
      { sessionId }
    )
    const pendingElicitations = owner.getPendingRequests()
    syncWorkspaceElicitationState(pendingElicitations)
    const response = { requestId: pendingElicitations[0].requestId, action }
    await respondToWorkspaceElicitation(
      {
        state: { ...createSnapshot([sessionId]), pendingElicitations },
        resumeSession: vi.fn(),
        respondToElicitation: async (answer) => {
          owner.respond(answer)
          return { ...createSnapshot([sessionId]), pendingElicitations: owner.getPendingRequests() }
        }
      },
      response
    )

    await expect(result).resolves.toEqual({ action })
    expect(owner.getPendingRequests()).toEqual([])
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
    expect(() => owner.respond(response)).toThrow('Unknown structured input request')
  })

  it('keeps a settled live form closed when its response arrives after stop', async () => {
    const request = {
      requestId: 'choice-1',
      sessionId: 'session-choice-1',
      toolCallId: 'tool-choice-1',
      message: 'Choose an approach',
      fields: [{ id: 'question_0', label: 'Approach', kind: 'text' as const }]
    }
    const initialSnapshot = {
      ...createSnapshot(['session-choice-1']),
      revision: 1,
      pendingElicitations: [request]
    }
    const responseSnapshot = {
      ...createSnapshot(['session-choice-1']),
      revision: 2,
      pendingElicitations: [request],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-choice-1'],
      agentPromptInFlightSessionIds: ['session-choice-1']
    }
    const terminalSnapshot = {
      ...createSnapshot(['session-choice-1']),
      revision: 3
    }
    const responseDeferred = createDeferred<AcpStateSnapshot>()
    const respondToElicitation = vi.fn(() => responseDeferred.promise)

    expect(acceptAcpRuntimeSnapshotRevision(initialSnapshot)).toBe(true)
    syncWorkspaceElicitationState([request])
    const responsePromise = respondToWorkspaceElicitation(
      {
        state: initialSnapshot,
        resumeSession: vi.fn(),
        respondToElicitation
      },
      {
        requestId: request.requestId,
        action: 'accept',
        answers: [{ fieldId: 'question_0', value: 'Minimal' }]
      }
    )
    await vi.waitFor(() => expect(respondToElicitation).toHaveBeenCalledOnce())

    expect(acceptAcpRuntimeSnapshotRevision(terminalSnapshot)).toBe(true)
    syncWorkspaceAgentFirstOutputState([])
    syncWorkspaceElicitationState([])
    responseDeferred.resolve(responseSnapshot)
    await responsePromise

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      interactionState: { elicitation: false },
      agentPromptInFlight: undefined,
      awaitingFirstAgentOutput: undefined
    })
  })

  it('keeps waiting when another elicitation for the session remains pending', async () => {
    useSessionStore.getState().setElicitationPending('session-choice-1', true)
    const response = {
      requestId: 'choice-1',
      action: 'accept' as const,
      answers: [{ fieldId: 'question_0', value: 'Minimal' }],
      request: {
        requestId: 'choice-1',
        sessionId: 'session-choice-1',
        toolCallId: 'tool-choice-1',
        message: 'Choose an approach',
        fields: [{ id: 'question_0', label: 'Approach', kind: 'text' as const }]
      }
    }
    const continued = {
      ...createSnapshot(['session-choice-1']),
      promptInFlight: true,
      promptInFlightSessionIds: ['session-choice-1'],
      agentPromptInFlightSessionIds: ['session-choice-1'],
      pendingElicitations: [
        {
          requestId: 'choice-2',
          sessionId: 'session-choice-1',
          toolCallId: 'tool-choice-2',
          message: 'Choose a format',
          fields: [{ id: 'question_0', label: 'Format', kind: 'text' as const }],
          durable: { kind: 'agent-user-choice' as const, requestId: 'choice-2' }
        }
      ]
    }

    await respondToWorkspaceElicitation(
      {
        state: createSnapshot(['session-choice-1']),
        resumeSession: vi.fn(),
        respondToElicitation: vi.fn().mockResolvedValue(continued)
      },
      response
    )

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-for-user',
      agentPromptInFlight: true
    })
  })

  it('keeps a durable question waiting when its runtime is replaced', () => {
    const request = {
      requestId: 'choice-1',
      sessionId: 'session-choice-1',
      toolCallId: 'tool-choice-1',
      message: 'Choose an approach',
      fields: [{ id: 'question_0', label: 'Approach', kind: 'text' as const }],
      durable: { kind: 'agent-user-choice' as const, requestId: 'choice-1' }
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === request.sessionId
          ? {
              ...session,
              status: 'waiting-for-user',
              activities: [
                {
                  id: request.toolCallId,
                  kind: 'tool',
                  title: 'Waiting for an answer',
                  status: 'in_progress',
                  sortIndex: 1,
                  eventIds: [],
                  elicitation: {
                    message: request.message,
                    fields: request.fields,
                    state: 'pending',
                    durable: request.durable
                  },
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                }
              ]
            }
          : session
      )
    }))

    syncWorkspaceElicitationState([request])
    syncWorkspaceElicitationState([])

    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-for-user')
  })

  it('does not rearm an answered durable question when Permission becomes pending', () => {
    const request = {
      requestId: 'choice-1',
      sessionId: 'session-choice-1',
      toolCallId: 'tool-choice-1',
      message: 'Choose an approach',
      fields: [{ id: 'question_0', label: 'Approach', kind: 'text' as const }],
      durable: { kind: 'agent-user-choice' as const, requestId: 'choice-1' }
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === request.sessionId
          ? {
              ...session,
              status: 'waiting-for-user',
              activities: [
                {
                  id: request.toolCallId,
                  kind: 'tool',
                  title: 'Waiting for an answer',
                  status: 'in_progress',
                  sortIndex: 1,
                  eventIds: [],
                  elicitation: {
                    message: request.message,
                    fields: request.fields,
                    state: 'pending',
                    durable: request.durable
                  },
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                }
              ]
            }
          : session
      )
    }))

    syncWorkspaceElicitationState([request])
    useSessionStore.getState().setElicitationPending(request.sessionId, false)
    useSessionStore.getState().setPermissionPending(request.sessionId)
    syncWorkspaceElicitationState([])
    useSessionStore.getState().clearPermissionPending(request.sessionId)

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      interactionState: { permission: false, elicitation: false }
    })
  })

  it.each<readonly [string, AgentFrameworkId, string, HistoryReplayTarget]>([
    ['Claude Code', 'claude-code', 'claude-code:anthropic', 'claude-code'],
    ['OpenCode', 'opencode', 'opencode:provider-1', 'opencode'],
    ['Codex Responses', 'codex', 'codex:responses-provider', 'codex-response'],
    ['Codex Bridge', 'codex', 'codex:bridge-provider', 'codex-bridge'],
    [
      'Built-in harness',
      'open-science-agent',
      'open-science-agent:provider-1',
      'open-science-agent'
    ]
  ])(
    'reattaches a restored session before submitting its durable answer through %s',
    async (_path, frameworkId, backendId, historyReplayTarget) => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          agentFrameworkId: frameworkId,
          agentBackendId: backendId
        }))
      }))
      const resumeSession = vi.fn().mockResolvedValue({
        sessionId: 'session-choice-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId,
        backendId
      })
      const response = {
        requestId: 'choice-1',
        action: 'accept' as const,
        answers: [{ fieldId: 'question_0', value: 'Minimal' }],
        request: {
          requestId: 'choice-1',
          sessionId: 'session-choice-1',
          toolCallId: 'tool-choice-1',
          message: 'Choose an approach',
          fields: [
            {
              id: 'question_0',
              label: 'Approach',
              kind: 'single-select' as const,
              options: [
                { value: 'Minimal', label: 'Minimal' },
                { value: 'Expanded', label: 'Expanded' }
              ]
            }
          ],
          durable: { kind: 'agent-user-choice' as const, requestId: 'choice-1' }
        }
      }
      useSessionStore.getState().setElicitationPending(response.request.sessionId, true)
      const respondToElicitation = vi.fn(async () => {
        const persisted = useSessionStore
          .getState()
          .sessions.find((session) => session.id === response.request.sessionId)
        if (persisted?.status !== 'waiting-for-user') {
          throw new Error('Durable elicitation no longer matches the pending Session activity.')
        }
        return createSnapshot(['session-choice-1'])
      })

      await respondToWorkspaceElicitation(
        { state: createSnapshot(), resumeSession, respondToElicitation },
        response,
        {
          agentTarget: {
            frameworkId,
            providerId: backendId.slice(backendId.indexOf(':') + 1),
            model: 'session-model',
            reasoningEffort: 'high'
          },
          historyReplayDescriptor: { target: historyReplayTarget }
        }
      )

      expect(resumeSession).toHaveBeenCalledWith(
        'session-choice-1',
        '/workspace/project',
        'project-1',
        'ask',
        frameworkId,
        backendId,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          frameworkId,
          providerId: backendId.slice(backendId.indexOf(':') + 1),
          model: 'session-model',
          reasoningEffort: 'high'
        },
        true
      )
      expect(respondToElicitation).toHaveBeenNthCalledWith(1, {
        ...response,
        prepareContinuation: true
      })
      expect(respondToElicitation.mock.invocationCallOrder[0]).toBeLessThan(
        resumeSession.mock.invocationCallOrder[0]
      )
      expect(resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
        respondToElicitation.mock.invocationCallOrder[1]
      )
      expect(respondToElicitation).toHaveBeenCalledWith({
        ...response,
        historyReplay: {
          historyPreamble: expect.stringContaining('Build something'),
          historyAttachments: [],
          historyImages: []
        }
      })
    }
  )

  it('replays prior history when restoring the provider resets its context', async () => {
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'session-choice-1',
      cwd: '/workspace/project',
      contextReset: true,
      frameworkId: 'opencode',
      backendId: 'opencode:provider-1'
    })
    const respondToElicitation = vi.fn().mockResolvedValue(createSnapshot(['session-choice-1']))
    const response = {
      requestId: 'choice-1',
      action: 'accept' as const,
      answers: [{ fieldId: 'question_0', value: 'Minimal' }],
      request: {
        requestId: 'choice-1',
        sessionId: 'session-choice-1',
        toolCallId: 'tool-choice-1',
        message: 'Choose an approach',
        fields: [
          {
            id: 'question_0',
            label: 'Approach',
            kind: 'single-select' as const,
            options: [
              { value: 'Minimal', label: 'Minimal' },
              { value: 'Expanded', label: 'Expanded' }
            ]
          }
        ],
        durable: { kind: 'agent-user-choice' as const, requestId: 'choice-1' }
      }
    }

    await respondToWorkspaceElicitation(
      { state: createSnapshot(), resumeSession, respondToElicitation },
      response,
      { supportsImageInput: true }
    )

    expect(respondToElicitation).toHaveBeenCalledWith({
      ...response,
      historyReplay: {
        historyPreamble: expect.stringContaining('Build something'),
        historyAttachments: [],
        historyImages: []
      }
    })
    expect(useSessionStore.getState().sessions[0].elicitationHistoryReplayRequestId).toBeUndefined()
  })

  it('keeps context-reset history for a retry after submitting the answer fails', async () => {
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'session-choice-1',
      cwd: '/workspace/project',
      contextReset: true,
      frameworkId: 'opencode',
      backendId: 'opencode:provider-1'
    })
    const respondToElicitation = vi
      .fn()
      .mockResolvedValueOnce(createSnapshot([]))
      .mockRejectedValueOnce(new Error('bridge failed'))
      .mockResolvedValueOnce(createSnapshot(['session-choice-1']))
    const response = {
      requestId: 'choice-retry',
      action: 'accept' as const,
      answers: [{ fieldId: 'question_0', value: 'Minimal' }],
      request: {
        requestId: 'choice-retry',
        sessionId: 'session-choice-1',
        toolCallId: 'tool-choice-retry',
        message: 'Choose an approach',
        fields: [
          {
            id: 'question_0',
            label: 'Approach',
            kind: 'single-select' as const,
            options: [
              { value: 'Minimal', label: 'Minimal' },
              { value: 'Expanded', label: 'Expanded' }
            ]
          }
        ],
        durable: { kind: 'agent-user-choice' as const, requestId: 'choice-retry' }
      }
    }

    await expect(
      respondToWorkspaceElicitation(
        { state: createSnapshot(), resumeSession, respondToElicitation },
        response,
        { supportsImageInput: true }
      )
    ).rejects.toThrow('bridge failed')
    expect(useSessionStore.getState().sessions[0].elicitationHistoryReplayRequestId).toBe(
      'choice-retry'
    )

    await respondToWorkspaceElicitation(
      {
        state: createSnapshot(['session-choice-1']),
        resumeSession,
        respondToElicitation
      },
      response,
      { supportsImageInput: true }
    )

    expect(resumeSession).toHaveBeenCalledTimes(1)
    expect(respondToElicitation).toHaveBeenLastCalledWith({
      ...response,
      historyReplay: {
        historyPreamble: expect.stringContaining('Build something'),
        historyAttachments: [],
        historyImages: []
      }
    })
    expect(useSessionStore.getState().sessions[0].elicitationHistoryReplayRequestId).toBeUndefined()
  })

  it('rewinds from an answered question and replays the retained history with the replacement answer', async () => {
    const session = useSessionStore.getState().sessions[0]
    const prompt = session.messages[0]
    const questionAt = prompt.createdAt + 10
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((candidate) =>
        candidate.id === session.id
          ? {
              ...candidate,
              agentFrameworkId: 'codex',
              agentBackendId: 'codex:provider-2',
              agentModel: 'old-model',
              agentConfiguration: {
                providerId: 'provider-2',
                model: 'old-model',
                reasoningEffort: 'default'
              },
              messages: [
                ...candidate.messages,
                {
                  id: 'question-preamble',
                  role: 'agent' as const,
                  content: 'Question preamble',
                  status: 'complete' as const,
                  eventIds: [],
                  sortIndex: 9,
                  createdAt: questionAt,
                  updatedAt: questionAt
                },
                {
                  id: 'downstream-answer',
                  role: 'agent' as const,
                  content: 'The old answer path',
                  status: 'complete' as const,
                  eventIds: [],
                  sortIndex: 11,
                  createdAt: questionAt,
                  updatedAt: questionAt
                }
              ],
              activities: [
                {
                  id: 'tool-choice-answered',
                  kind: 'tool' as const,
                  title: 'Choose an approach',
                  status: 'completed' as const,
                  eventIds: ['choice-event'],
                  sortIndex: 10,
                  promptMessageId: prompt.id,
                  createdAt: questionAt,
                  updatedAt: questionAt,
                  elicitation: {
                    message: 'Choose an approach',
                    fields: [
                      {
                        id: 'question_0',
                        label: 'Approach',
                        kind: 'single-select' as const,
                        options: [
                          { value: 'Minimal', label: 'Minimal' },
                          { value: 'Expanded', label: 'Expanded' }
                        ]
                      }
                    ],
                    state: 'answered' as const,
                    durable: {
                      kind: 'agent-user-choice' as const,
                      requestId: 'choice-revision',
                      promptMessageId: prompt.id
                    },
                    answers: [{ fieldId: 'question_0', value: 'Minimal' }]
                  }
                }
              ]
            }
          : candidate
      )
    }))
    const shutdown = vi.fn().mockResolvedValue({ status: 'shutdown' })
    vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi(), notebook: { shutdown } } })
    const resetSessionContext = vi.fn().mockResolvedValue({
      sessionId: session.id,
      cwd: session.cwd,
      contextReset: true,
      frameworkId: 'codex',
      backendId: 'codex:provider-2'
    })
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: session.id,
      cwd: session.cwd,
      contextReset: false,
      frameworkId: 'codex',
      backendId: 'codex:provider-2'
    })
    const respondToElicitation = vi.fn().mockResolvedValue({
      ...createSnapshot([session.id]),
      pendingElicitations: [
        {
          requestId: 'follow-up',
          sessionId: session.id,
          toolCallId: 'tool-follow-up',
          message: 'Provide additional input',
          fields: [{ id: 'detail', label: 'Detail', kind: 'text' }]
        }
      ]
    })
    const onSendPreparationStateChange = vi.fn()
    const persistedRevision = createDeferred<void>()
    const flushPersistence = vi.fn(() => persistedRevision.promise)
    const response = {
      requestId: 'choice-revision',
      action: 'accept' as const,
      replacePreviousAnswer: true,
      answers: [{ fieldId: 'question_0', value: 'Expanded' }],
      request: {
        requestId: 'choice-revision',
        sessionId: session.id,
        toolCallId: 'tool-choice-answered',
        message: 'Choose an approach',
        fields: [
          {
            id: 'question_0',
            label: 'Approach',
            kind: 'single-select' as const,
            options: [
              { value: 'Minimal', label: 'Minimal' },
              { value: 'Expanded', label: 'Expanded' }
            ]
          }
        ],
        durable: {
          kind: 'agent-user-choice' as const,
          requestId: 'choice-revision',
          promptMessageId: prompt.id
        }
      }
    }

    const revision = respondToWorkspaceElicitation(
      {
        state: createSnapshot([session.id]),
        resumeSession,
        resetSessionContext,
        respondToElicitation
      },
      response,
      {
        supportsImageInput: true,
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:provider-2',
        agentModel: 'new-model',
        agentTarget: {
          frameworkId: 'codex',
          providerId: 'provider-2',
          model: 'new-model',
          reasoningEffort: 'high'
        },
        onSendPreparationStateChange,
        flushPersistence
      }
    )
    const competingSendPrompt = vi.fn()
    const competing = await sendWorkspaceMessage(
      {
        state: createSnapshot([session.id]),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: competingSendPrompt
      },
      {
        sessionId: session.id,
        text: 'race the revision',
        cwd: session.cwd,
        projectId: session.projectId,
        supportsImageInput: true
      }
    )
    expect(competing).toBeUndefined()
    expect(competingSendPrompt).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(flushPersistence).toHaveBeenCalledOnce())
    expect(respondToElicitation).not.toHaveBeenCalled()
    persistedRevision.resolve(undefined)
    await revision

    expect(resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
      shutdown.mock.invocationCallOrder[0]
    )
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      resetSessionContext.mock.invocationCallOrder[0]
    )
    expect(resetSessionContext.mock.invocationCallOrder[0]).toBeLessThan(
      flushPersistence.mock.invocationCallOrder[0]
    )
    expect(flushPersistence.mock.invocationCallOrder[0]).toBeLessThan(
      respondToElicitation.mock.invocationCallOrder[0]
    )
    expect(resumeSession).toHaveBeenCalledWith(
      session.id,
      session.cwd,
      session.projectId,
      'ask',
      'codex',
      'codex:provider-2',
      undefined,
      undefined,
      undefined,
      undefined,
      {
        frameworkId: 'codex',
        providerId: 'provider-2',
        model: 'new-model',
        reasoningEffort: 'high'
      },
      true
    )
    expect(onSendPreparationStateChange.mock.calls).toEqual([
      [session.id, true],
      [session.id, false]
    ])
    expect(respondToElicitation).toHaveBeenCalledWith({
      ...response,
      request: {
        ...response.request,
        toolCallId: expect.stringMatching(/^ask-user-question-revision-/)
      },
      historyReplay: {
        historyPreamble: expect.stringContaining('Build something'),
        historyAttachments: [],
        historyImages: []
      }
    })
    expect(respondToElicitation.mock.calls[0]?.[0].historyReplay?.historyPreamble).toContain(
      'Question preamble'
    )
    expect(respondToElicitation.mock.calls[0]?.[0].historyReplay?.historyPreamble).not.toContain(
      'The old answer path'
    )
    const revised = useSessionStore.getState().sessions[0]
    expect(revised.interactionState?.elicitation).toBe(true)
    expect(revised.messages.map((message) => message.content)).toEqual([
      'Build something',
      'Question preamble'
    ])
    expect(revised.activities).toEqual([])
    expect(revised.conversationGraph?.branches).toHaveLength(2)
    expect(revised.agentFrameworkId).toBe('codex')
    expect(revised.agentBackendId).toBe('codex:provider-2')
    expect(revised.agentModel).toBe('new-model')
    expect(revised.conversationGraph?.runtimeSegments.at(-1)?.model).toBe('new-model')
    expect(toPersistedSession(revised).branchContextResetRequired).toBeUndefined()
  })

  it.each([false, true])('retries a failed revision: %s', async (retryRevision) => {
    const session = useSessionStore.getState().sessions[0]
    const prompt = session.messages[0]
    const questionAt = prompt.createdAt + 10
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((candidate) =>
        candidate.id === session.id
          ? {
              ...candidate,
              messages: [
                ...candidate.messages,
                {
                  id: 'old-downstream',
                  role: 'agent' as const,
                  content: 'The old answer path',
                  status: 'complete' as const,
                  eventIds: [],
                  createdAt: questionAt + 10,
                  updatedAt: questionAt + 10
                }
              ],
              activities: [
                {
                  id: 'answered-choice',
                  kind: 'tool' as const,
                  title: 'Choose an approach',
                  status: 'completed' as const,
                  eventIds: [],
                  sortIndex: 1,
                  promptMessageId: prompt.id,
                  createdAt: questionAt,
                  updatedAt: questionAt,
                  elicitation: {
                    message: 'Choose an approach',
                    fields: [
                      {
                        id: 'question_0',
                        label: 'Approach',
                        kind: 'single-select' as const,
                        options: [
                          { value: 'Minimal', label: 'Minimal' },
                          { value: 'Expanded', label: 'Expanded' }
                        ]
                      }
                    ],
                    state: 'answered' as const,
                    durable: {
                      kind: 'agent-user-choice' as const,
                      requestId: 'failed-revision',
                      promptMessageId: prompt.id
                    },
                    answers: [{ fieldId: 'question_0', value: 'Minimal' }]
                  }
                }
              ]
            }
          : candidate
      )
    }))
    const shutdown = vi.fn().mockResolvedValue({ status: 'shutdown' })
    vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi(), notebook: { shutdown } } })
    const resetSessionContext = vi.fn().mockResolvedValue({
      sessionId: session.id,
      cwd: session.cwd,
      contextReset: true,
      frameworkId: 'opencode',
      backendId: 'opencode:provider-1'
    })
    const response = {
      requestId: 'failed-revision',
      action: 'accept' as const,
      replacePreviousAnswer: true,
      answers: [{ fieldId: 'question_0', value: 'Expanded' }],
      request: {
        requestId: 'failed-revision',
        sessionId: session.id,
        toolCallId: 'answered-choice',
        message: 'Choose an approach',
        fields: [
          {
            id: 'question_0',
            label: 'Approach',
            kind: 'single-select' as const,
            options: [
              { value: 'Minimal', label: 'Minimal' },
              { value: 'Expanded', label: 'Expanded' }
            ]
          }
        ],
        durable: {
          kind: 'agent-user-choice' as const,
          requestId: 'failed-revision',
          promptMessageId: prompt.id
        }
      }
    }

    await expect(
      respondToWorkspaceElicitation(
        {
          state: createSnapshot([session.id]),
          resumeSession: vi.fn(),
          resetSessionContext,
          respondToElicitation: vi.fn().mockRejectedValue(new Error('bridge unavailable'))
        },
        response,
        { supportsImageInput: true }
      )
    ).rejects.toThrow('bridge unavailable')

    const restored = useSessionStore.getState().sessions[0]
    expect(restored.messages.map((message) => message.content)).toEqual([
      'Build something',
      'The old answer path'
    ])
    expect(restored.activities?.map((activity) => activity.id)).toEqual(['answered-choice'])
    expect(restored.branchContextResetRequired).toBe(true)

    if (retryRevision) {
      const respondToElicitation = vi.fn().mockResolvedValue(createSnapshot([session.id]))
      await respondToWorkspaceElicitation(
        {
          state: createSnapshot([session.id]),
          resumeSession: vi.fn(),
          resetSessionContext,
          respondToElicitation
        },
        response,
        { supportsImageInput: true }
      )
      expect(respondToElicitation).toHaveBeenCalledOnce()
      expect(resetSessionContext).toHaveBeenCalledTimes(2)
      const saved = toPersistedSession(useSessionStore.getState().sessions[0])
      useSessionStore.setState(createInitialSessionState())
      useSessionStore.getState().hydrateSessions([saved])
    }

    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot([session.id]))
    const replayReset = vi.fn().mockResolvedValue({
      sessionId: session.id,
      cwd: session.cwd,
      contextReset: true,
      frameworkId: 'opencode',
      backendId: 'opencode:provider-1'
    })
    const sent = await sendWorkspaceMessage(
      {
        state: createSnapshot([session.id]),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: replayReset,
        sendPrompt
      },
      {
        sessionId: session.id,
        text: 'continue safely',
        cwd: session.cwd,
        projectId: session.projectId,
        supportsImageInput: true,
        agentFrameworkId: 'opencode',
        agentBackendId: 'opencode:provider-1'
      }
    )

    expect(sent).toBeDefined()
    expect(replayReset).toHaveBeenCalledTimes(retryRevision ? 0 : 1)
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
    if (!retryRevision) {
      expect(sendPrompt.mock.calls[0]?.[5]).toContain('The old answer path')
    }
  })
})

describe('workspace agent message sending', () => {
  it('clears only committed PDFs from a multiple Reading draft', () => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    const selections = ['1', '2', '3'].map((id) => ({
      kind: 'version' as const,
      sourceKind: 'literature-attachment-version' as const,
      sourceVersionId: `version-${id}`,
      previewItemId: `literature:version-${id}`
    }))
    const pending = { kind: 'multiple' as const, selections }
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', pending)
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-2', pending)

    clearLinkedPendingPdfContext('project-1', pending, {
      version: 1,
      bindings: ['1', '3'].map((id) => ({
        version: 1,
        bindingId: `binding-${id}`,
        sourceKind: 'literature-attachment-version',
        sourceFileId: `attachment-${id}`,
        sourceVersionId: `version-${id}`,
        name: `paper-${id}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes: 42,
        checksum: 'a'.repeat(64),
        linkedAt: 1
      }))
    })

    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual(
      selections[1]
    )
    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-2']).toEqual(
      pending
    )
  })

  it('clears only the pending PDF selection proven by the linked context', () => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    const sentSelection = {
      kind: 'staged-upload' as const,
      attachmentId: 'upload-1',
      previewItemId: 'upload:upload-1'
    }
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', sentSelection)
    const replacementSelection = {
      kind: 'version' as const,
      sourceKind: 'artifact-version' as const,
      sourceFileId: 'artifact-2',
      sourceVersionId: 'version-2',
      previewItemId: 'artifact:version-2'
    }
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', replacementSelection)

    clearLinkedPendingPdfContext('project-1', sentSelection, {
      version: 1,
      bindings: [
        {
          version: 1,
          bindingId: 'binding-1',
          sourceKind: 'upload-version',
          sourceFileId: 'upload-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    })

    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual(
      replacementSelection
    )
  })

  it('clears the exact staged PDF selection after its linked binding is committed', () => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    const selection = {
      kind: 'staged-upload' as const,
      attachmentId: 'upload-1',
      previewItemId: 'upload:upload-1'
    }
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', selection)

    clearLinkedPendingPdfContext('project-1', selection, {
      version: 1,
      bindings: [
        {
          version: 1,
          bindingId: 'binding-1',
          sourceKind: 'upload-version',
          sourceFileId: 'upload-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    })

    expect(
      usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']
    ).toBeUndefined()
  })

  it('keeps a pending PDF selection when the committed context does not contain it', () => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    const selection = {
      kind: 'version' as const,
      sourceKind: 'artifact-version' as const,
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      previewItemId: 'artifact:version-1'
    }
    usePreviewWorkbenchStore.getState().setPendingPdfContext('project-1', selection)

    clearLinkedPendingPdfContext('project-1', selection, {
      version: 1,
      bindings: [
        {
          version: 1,
          bindingId: 'binding-2',
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-2',
          sourceVersionId: 'version-2',
          sourceSessionId: 'session-1',
          name: 'other-paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'b'.repeat(64),
          linkedAt: 1
        }
      ]
    })

    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject['project-1']).toEqual(
      selection
    )
  })

  it('reveals a PDF only after its Session context link completes', () => {
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    const pdfContext: SessionPdfContext = {
      version: 1,
      bindings: [
        {
          version: 1,
          bindingId: 'binding-1',
          sourceKind: 'upload-version',
          sourceFileId: 'upload-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }

    revealLinkedPdfContext('project-1', pdfContext)

    const preview = usePreviewWorkbenchStore.getState()
    expect(preview.activeItemId).toBe('upload:upload-1')
    expect(preview.panelState).toBe('open')
    expect(preview.items).toEqual([
      expect.objectContaining({
        id: 'upload:upload-1',
        projectId: 'project-1',
        path: 'upload-version:project-1/session-1/version-1',
        format: 'pdf'
      })
    ])
  })

  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi()
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each<AgentFrameworkId>(['claude-code', 'opencode', 'codex', 'codebuddy'])(
    'does not append duplicate prompts when retrying a send blocked by a revision conflict (%s)',
    async (agentFrameworkId) => {
      useSessionStore.getState().hydrateSessions([
        {
          id: 'transport-session-1',
          projectId: 'project-1',
          cwd: '/workspace/project',
          title: 'Conversation',
          revision: 117,
          status: 'idle',
          agentFrameworkId,
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      ])
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const input = {
        sessionId: 'transport-session-1',
        text: 'Reproduce the selected paper',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId
      }
      const lifecycle = {
        flushPersistence: vi.fn().mockRejectedValue(new SessionRevisionConflictError(117, 119))
      }

      await expect(sendWorkspaceMessage(runtime, input, lifecycle)).resolves.toBeUndefined()
      expect(useWorkspaceOperationErrors.getState().errors['transport-session-1']).toContain(
        'Session revision conflict: expected 117, actual 119'
      )
      const firstAttempt = useSessionStore.getState().sessions[0].messages.map(({ id }) => id)
      await expect(sendWorkspaceMessage(runtime, input, lifecycle)).resolves.toBeUndefined()

      expect(firstAttempt).toEqual([])
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions[0].messages.map(({ id }) => id)).toEqual(
        firstAttempt
      )
    }
  )

  it('drains ordinary user Message persistence before provider dispatch', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      selectedSessionId: 'transport-session-1',
      sessions: [
        {
          id: 'transport-session-1',
          projectId: 'project-1',
          cwd: '/workspace/project',
          title: 'Conversation',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ]
    })
    const preflight = createDeferred<void>()
    const persistence = createDeferred<void>()
    const flushPersistence = vi
      .fn()
      .mockImplementationOnce(() => preflight.promise)
      .mockImplementationOnce(() => persistence.promise)
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const sending = sendWorkspaceMessage(
      runtime,
      {
        sessionId: 'transport-session-1',
        text: 'Delegate this task',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId: 'opencode'
      },
      { flushPersistence }
    )

    await vi.waitFor(() => expect(flushPersistence).toHaveBeenCalledOnce())
    expect(useSessionStore.getState().sessions[0].messages).toEqual([])
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    preflight.resolve()

    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[0]?.messages).toEqual([
        expect.objectContaining({ role: 'user', content: 'Delegate this task' })
      ])
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    expect(flushPersistence).toHaveBeenCalledTimes(2)
    persistence.resolve()
    await expect(sending).resolves.toEqual(
      expect.objectContaining({ sessionId: 'transport-session-1' })
    )
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it.each<AgentFrameworkId>(['claude-code', 'opencode', 'codex', 'codebuddy'])(
    'persists a stable application-owned Message before dispatching through %s',
    async (agentFrameworkId) => {
      useSessionStore.setState({
        ...createInitialSessionState(),
        selectedSessionId: 'transport-session-1',
        sessions: [
          {
            id: 'transport-session-1',
            projectId: 'project-1',
            cwd: '/workspace/project',
            title: 'Compute analysis',
            status: 'idle',
            messages: [],
            createdAt: 1,
            updatedAt: 1
          } as ChatSession
        ]
      })
      const persisted = createDeferred<PersistedChatSession>()
      const saveSession = vi.fn((session: PersistedChatSession, options?: SaveSessionOptions) => {
        if (options?.conversationCommands?.some((command) => command.kind === 'prepare-prompt'))
          return Promise.resolve(acknowledgeTestSessionCommands(session, options))
        return persisted.promise.then((value) => acknowledgeTestSessionCommands(value, options))
      })
      vi.stubGlobal('window', { api: { sessions: { saveSession } } })
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const input = {
        sessionId: 'transport-session-1',
        messageId: 'automatic-analysis-message-1',
        text: 'Analyze the completed compute job',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId
      }

      const sending = sendWorkspaceMessage(runtime, input)

      await vi.waitFor(() => expect(saveSession).toHaveBeenCalledTimes(2))
      expect(saveSession.mock.calls[1]?.[0].messages).toEqual([
        expect.objectContaining({
          id: 'automatic-analysis-message-1',
          role: 'user',
          content: 'Analyze the completed compute job'
        })
      ])
      expect(runtime.sendPrompt).not.toHaveBeenCalled()

      persisted.resolve(saveSession.mock.calls[1]![0])
      await expect(sending).resolves.toEqual({
        sessionId: 'transport-session-1',
        messageId: 'automatic-analysis-message-1'
      })
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()

      await expect(sendWorkspaceMessage(runtime, input)).resolves.toEqual({
        sessionId: 'transport-session-1',
        messageId: 'automatic-analysis-message-1'
      })
      expect(saveSession).toHaveBeenCalledTimes(2)
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it('redispatches a persisted stable Message when no response or active run exists', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1',
      content: 'Analyze the completed compute job',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'transport-session-1'
          ? { ...session, status: 'idle', activeRun: undefined }
          : session
      )
    }))
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    vi.stubGlobal('window', { api: { sessions: { saveSession } } })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        messageId: 'automatic-analysis-message-1',
        text: 'Analyze the completed compute job',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId: 'claude-code'
      })
    ).resolves.toEqual({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1'
    })

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1]?.[0]).toMatchObject({
      status: 'running',
      activeRun: { promptMessageId: 'automatic-analysis-message-1' },
      messages: [
        {
          id: 'automatic-analysis-message-1',
          role: 'user',
          content: 'Analyze the completed compute job'
        }
      ]
    })
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('reports a size-limit failure while rearming a stable Message', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1',
      content: 'Analyze the completed compute job',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const failure = new SessionSizeLimitError()
    vi.stubGlobal('window', {
      api: { sessions: { saveSession: vi.fn().mockRejectedValue(failure) } }
    })
    const onSessionSizeLimit = vi.fn()
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await expect(
      sendWorkspaceMessage(
        runtime,
        {
          sessionId: 'transport-session-1',
          messageId: 'automatic-analysis-message-1',
          text: 'Analyze the completed compute job',
          cwd: '/workspace/project',
          projectId: 'project-1',
          agentFrameworkId: 'claude-code'
        },
        { onSessionSizeLimit }
      )
    ).resolves.toBeUndefined()

    expect(onSessionSizeLimit).toHaveBeenCalledWith('transport-session-1')
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('redispatches a stable Message preserved on an inactive conversation Branch', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1',
      content: 'Analyze the completed compute job',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore
      .getState()
      .truncateSessionFromMessage('transport-session-1', 'automatic-analysis-message-1')

    const truncated = useSessionStore.getState().sessions[0]
    expect(truncated.messages).toEqual([])
    expect(
      truncated.conversationGraph?.messages.filter(
        (message) => message.id === 'automatic-analysis-message-1'
      )
    ).toHaveLength(1)

    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    vi.stubGlobal('window', { api: { sessions: { saveSession } } })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        messageId: 'automatic-analysis-message-1',
        text: 'Analyze the completed compute job',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId: 'claude-code'
      })
    ).resolves.toEqual({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1'
    })

    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].messages).toEqual([
      expect.objectContaining({ id: 'automatic-analysis-message-1' })
    ])
    expect(
      useSessionStore
        .getState()
        .sessions[0].conversationGraph?.messages.filter(
          (message) => message.id === 'automatic-analysis-message-1'
        )
    ).toHaveLength(1)
  })

  it('reports a stable application-owned Message as unsent when prompt ownership is lost', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      selectedSessionId: 'transport-session-1',
      sessions: [
        {
          id: 'transport-session-1',
          projectId: 'project-1',
          cwd: '/workspace/project',
          title: 'Compute analysis',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ]
    })
    const persisted = createDeferred<PersistedChatSession>()
    const saveSession = vi.fn((session: PersistedChatSession, options?: SaveSessionOptions) => {
      if (options?.conversationCommands?.some((command) => command.kind === 'prepare-prompt'))
        return Promise.resolve(acknowledgeTestSessionCommands(session, options))
      return persisted.promise.then((value) => acknowledgeTestSessionCommands(value, options))
    })
    vi.stubGlobal('window', { api: { sessions: { saveSession } } })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const sending = sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1',
      text: 'Analyze the completed compute job',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code'
    })

    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledTimes(2))
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'transport-session-1'
          ? { ...session, status: 'idle', activeRun: undefined }
          : session
      )
    }))
    persisted.resolve(saveSession.mock.calls[1]![0])

    await expect(sending).resolves.toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('does not pin a catalog fallback model onto an unpinned send target', async () => {
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'continue on the account default',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.4',
      agentConfiguration: {
        providerId: 'builtin-codex-subscription',
        reasoningEffort: 'default'
      }
    })

    const target = useSessionStore.getState().sessions[0].messages[0]?.agentTarget
    expect(target).toEqual({
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription',
      providerId: 'builtin-codex-subscription',
      reasoningEffort: 'default'
    })
    expect(target).not.toHaveProperty('model')
  })

  it('stamps an explicit configuration model onto the send target', async () => {
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'pin a model',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.4',
      agentConfiguration: {
        providerId: 'builtin-codex-subscription',
        model: 'gpt-5.4',
        reasoningEffort: 'high'
      }
    })

    expect(useSessionStore.getState().sessions[0].messages[0]?.agentTarget).toEqual({
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription',
      providerId: 'builtin-codex-subscription',
      model: 'gpt-5.4',
      reasoningEffort: 'high'
    })
  })

  it.each(['plan-first', undefined] as const)(
    'inherits the source turn intent on edit resend: %s',
    async (turnIntent) => {
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      await sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        text: 'analyze this dataset',
        cwd: '/workspace/project',
        projectId: 'project-1',
        turnIntent
      })
      await flushRuntimeTasks()
      const source = useSessionStore.getState().sessions[0].messages[0]
      expect(source.turnIntent).toBe(turnIntent)
      expect(runtime.sendPrompt.mock.calls[0]?.[11]).toBe(turnIntent)
      useSessionStore.getState().finishRun('transport-session-1')
      runtime.sendPrompt.mockClear()

      await expect(
        resendEditedWorkspaceMessage(runtime, {
          sessionId: 'transport-session-1',
          messageId: source.id,
          text: 'analyze the revised dataset'
        })
      ).resolves.toBe(true)
      await flushRuntimeTasks()

      const revised = useSessionStore.getState().sessions[0].messages.at(-1)
      expect(revised?.content).toBe('analyze the revised dataset')
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect.soft(revised?.turnIntent).toBe(turnIntent)
      expect.soft(runtime.sendPrompt.mock.calls[0]?.[11]).toBe(turnIntent)
    }
  )

  it('announces the real message before waiting for persistence or dispatching the prompt', async () => {
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }
    let release!: () => void
    const persistence = new Promise<void>((resolve) => {
      release = resolve
    })
    let flushCount = 0
    const flushPersistence = vi.fn(() => {
      flushCount += 1
      return flushCount === 1 ? Promise.resolve() : persistence
    })
    const onMessageAppended = vi.fn(({ sessionId, messageId }) => {
      const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId)
      expect(session?.messages.find((m) => m.id === messageId)?.content).toBe('mobile send')
    })
    const send = sendWorkspaceMessage(
      runtime,
      {
        sessionId: 'transport-session-1',
        text: 'mobile send',
        cwd: '/workspace/project',
        projectId: 'project-1',
        onMessageAppended
      },
      { flushPersistence }
    )
    await vi.waitFor(() => expect(onMessageAppended).toHaveBeenCalledOnce())
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    release()
    const result = await send
    expect(result).toEqual(onMessageAppended.mock.calls[0][0])
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('forwards and durably stores Plan first for an existing Session', async () => {
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'analyze this dataset',
      cwd: '/workspace/project',
      projectId: 'project-1',
      forcedSkillIds: ['skill-analysis'],
      turnIntent: 'plan-first'
    })

    expect(runtime.sendPrompt.mock.calls[0]?.[11]).toBe('plan-first')
    expect(useSessionStore.getState().sessions[0].messages[0]).toMatchObject({
      role: 'user',
      content: 'analyze this dataset',
      turnIntent: 'plan-first'
    })
  })

  it.each(['existing', 'branched'])(
    'provides history fallback for a %s bound Specialist without explicit Skill chips',
    async (scenario) => {
      useSessionStore.setState({
        sessions: [
          {
            id: 'transport-session-1',
            projectId: 'project-1',
            cwd: '/workspace/project',
            title: 'Research',
            status: 'idle',
            specialistId: 'research-specialist',
            createdAt: 1,
            updatedAt: 1,
            messages: [
              {
                id: 'prior-user',
                role: 'user',
                content: 'Prior research question',
                status: 'complete',
                eventIds: [],
                createdAt: 1,
                updatedAt: 1
              },
              {
                id: 'prior-agent',
                role: 'agent',
                content: 'Prior research answer',
                status: 'complete',
                eventIds: [],
                createdAt: 2,
                updatedAt: 2
              }
            ]
          }
        ]
      })
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi
          .fn()
          .mockResolvedValue({ sessionId: 'branched-session', cwd: '/workspace/project' }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      await sendWorkspaceMessage(runtime, {
        ...(scenario === 'branched'
          ? { branchSourceSessionId: 'transport-session-1', specialistId: 'research-specialist' }
          : { sessionId: 'transport-session-1' }),
        text: 'Continue the research',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      await flushRuntimeTasks()
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      expect(runtime.sendPrompt.mock.calls[0]?.[8]).toMatchObject({
        historyPreamble: expect.stringContaining('Prior research question')
      })
      expect(runtime.sendPrompt.mock.calls[0]?.[8]?.historyPreamble).not.toContain(
        'Continue the research'
      )
    }
  )

  it('sends annotation-only context while preserving structured Message data', async () => {
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt
    }
    const annotation = {
      id: 'annotation-1',
      kind: 'text' as const,
      target: 'agent' as const,
      quote: 'The confidence intervals overlap.',
      note: 'Explain the consequence.',
      source: {
        kind: 'agent-message' as const,
        sessionId: 'transport-session-1',
        messageId: 'agent-message-1'
      }
    }

    const sent = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: '',
      annotations: [annotation],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(sent).toBeDefined()
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
    expect(sendPrompt.mock.calls[0]?.[1]).toContain('[Annotations]')
    expect(sendPrompt.mock.calls[0]?.[1]).toContain('The confidence intervals overlap.')
    expect(sendPrompt.mock.calls[0]?.[1]).toContain(JSON.stringify(annotation.source))
    expect(useSessionStore.getState().sessions[0].messages[0]).toMatchObject({
      role: 'user',
      content: '',
      annotations: [annotation]
    })
  })

  it.each([true, false])(
    'dispatches PDF region evidence with bitmap retained=%s',
    async (withBitmap) => {
      const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt
      }
      const annotation = {
        id: 'pdf-region-1',
        kind: 'pdf' as const,
        target: 'agent' as const,
        source: {
          kind: 'upload-version' as const,
          projectId: 'project-1',
          sessionId: 'transport-session-1',
          versionId: 'version-1',
          name: 'paper.pdf',
          path: 'upload-version:project-1/transport-session-1/version-1',
          checksum: 'a'.repeat(64)
        },
        selector: {
          kind: 'region' as const,
          pageNumber: 2,
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
          pageRotation: 0,
          ...(withBitmap
            ? { image: { mimeType: 'image/png' as const, data: 'AQID', byteLength: 3 } }
            : { imageOmissionReason: 'session-budget' as const })
        }
      }

      await sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        text: 'Explain this figure.',
        annotations: [annotation],
        cwd: '/workspace/project',
        projectId: 'project-1',
        supportsImageInput: withBitmap
      })

      await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
      expect(sendPrompt.mock.calls[0]?.[1]).toContain('"type":"pdf-region"')
      expect(sendPrompt.mock.calls[0]?.[1]).not.toContain('AQID')
      expect(sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
      expect(sendPrompt.mock.calls[0]?.[14]).toEqual(
        withBitmap ? [{ mimeType: 'image/png', data: 'AQID', byteLength: 3 }] : undefined
      )
      if (!withBitmap)
        expect(sendPrompt.mock.calls[0]?.[1]).toContain('"imageOmissionReason":"session-budget"')
      expect(useSessionStore.getState().sessions[0].messages[0]?.annotations).toEqual([annotation])
    }
  )

  it('rejects PDF region Evidence before mutation when no visual model is available', async () => {
    const sendPrompt = vi.fn()
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt
    }
    const sessionsBefore = useSessionStore.getState().sessions

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        text: 'Explain this figure.',
        annotations: [
          {
            id: 'pdf-region-1',
            kind: 'pdf',
            target: 'agent',
            source: {
              kind: 'upload-version',
              projectId: 'project-1',
              sessionId: 'transport-session-1',
              versionId: 'version-1',
              name: 'paper.pdf',
              path: 'upload-version:project-1/transport-session-1/version-1',
              checksum: 'a'.repeat(64)
            },
            selector: {
              kind: 'region',
              pageNumber: 2,
              rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
              pageRotation: 0,
              image: { mimeType: 'image/png', data: 'AQID', byteLength: 3 }
            }
          }
        ],
        cwd: '/workspace/project',
        projectId: 'project-1',
        supportsImageInput: false
      })
    ).rejects.toThrow("The selected model doesn't support images")

    expect(sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toBe(sessionsBefore)
  })

  it('dispatches mixed image annotations with fixed references, stable numbers, and natural pixels', async () => {
    const acquire = vi.fn().mockResolvedValue({
      id: 'fixed-image-resource',
      url: 'open-science-preview://fixed-image-resource',
      size: 1024,
      mimeType: 'image/png',
      version: 1
    })
    const release = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', {
      api: { sessions: createSessionPolicyApi(), previewResources: { acquire, release } }
    })
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt
    }
    const imageSource = {
      kind: 'artifact-version' as const,
      projectId: 'project-1',
      sessionId: 'transport-session-1',
      versionId: 'version-fixed',
      name: 'figure.png',
      path: 'artifact-version:project-1/transport-session-1/artifact-1/version-fixed',
      mimeType: 'image/png'
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Compare these details.',
      annotations: [
        {
          id: 'quote-1',
          kind: 'text',
          target: 'agent',
          quote: 'First detail',
          source: {
            kind: 'agent-message',
            sessionId: 'transport-session-1',
            messageId: 'agent-1'
          }
        },
        {
          id: 'point-1',
          kind: 'image-point',
          target: 'agent',
          note: 'Inspect this point',
          source: imageSource,
          point: { x: 0.5, y: 1 },
          naturalSize: { width: 1000, height: 500 }
        },
        {
          id: 'point-2',
          kind: 'image-point',
          target: 'agent',
          note: 'Compare this point',
          source: imageSource,
          point: { x: 0, y: 0 },
          naturalSize: { width: 1000, height: 500 }
        }
      ],
      referencedArtifacts: [
        {
          id: 'artifact-1',
          name: 'figure.png',
          path: imageSource.path,
          source: 'artifact',
          versionId: imageSource.versionId
        }
      ],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledOnce())
    expect(sendPrompt.mock.calls[0]?.[1]).toContain(
      '"type":"image-point","source":{"kind":"artifact-version","artifactId":"artifact-1","versionId":"version-fixed","name":"figure.png"},"imageAttachment":1,"x":500,"y":499,"instruction":"Inspect this point"'
    )
    expect(sendPrompt.mock.calls[0]?.[1]).toContain(
      '"type":"image-point","source":{"kind":"artifact-version","artifactId":"artifact-1","versionId":"version-fixed","name":"figure.png"},"imageAttachment":1,"x":0,"y":0,"instruction":"Compare this point"'
    )
    expect(sendPrompt.mock.calls[0]?.[4]).toEqual([
      expect.objectContaining({ versionId: 'version-fixed', path: imageSource.path })
    ])
    expect(acquire).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledWith({ resourceId: 'fixed-image-resource' })
  })

  it('rejects an unavailable fixed image Version before mutating the Session or dispatching', async () => {
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const acquire = vi.fn().mockRejectedValue(new Error('Permission denied'))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        previewResources: { acquire, release: vi.fn().mockResolvedValue(undefined) }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt
    }
    const sessionsBefore = useSessionStore.getState().sessions

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        text: 'Inspect the fixed source.',
        annotations: [
          {
            id: 'point-unavailable',
            kind: 'image-point',
            target: 'agent',
            note: 'This point matters.',
            source: {
              kind: 'artifact-version',
              projectId: 'project-1',
              sessionId: 'transport-session-1',
              versionId: 'deleted-version',
              name: 'figure.png',
              path: 'artifact-version:project-1/transport-session-1/artifact-1/deleted-version',
              mimeType: 'image/png'
            },
            point: { x: 0.5, y: 0.5 },
            naturalSize: { width: 800, height: 600 }
          }
        ],
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
    ).rejects.toThrow('An annotated image is no longer available')

    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-1',
        versionId: 'deleted-version'
      })
    )
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toBe(sessionsBefore)
  })

  it('rejects an oversized annotation at the runtime boundary', async () => {
    const sendPrompt = vi.fn()
    const sent = await sendWorkspaceMessage(
      {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt
      },
      {
        sessionId: 'transport-session-1',
        text: '',
        annotations: [
          {
            id: 'annotation-oversized',
            kind: 'text',
            target: 'agent',
            quote: 'x'.repeat(4_001),
            source: {
              kind: 'agent-message',
              sessionId: 'transport-session-1',
              messageId: 'agent-message-1'
            }
          }
        ],
        cwd: '/workspace/project',
        projectId: 'project-1'
      }
    )

    expect(sent).toBeUndefined()
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('snapshots one linked PDF into the durable user turn and shared file-reference budget', async () => {
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }
    const pdfContext = {
      version: 1 as const,
      bindings: [
        {
          version: 1 as const,
          bindingId: 'binding-1',
          sourceKind: 'artifact-version' as const,
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf' as const,
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }

    const readingPosition = { pageNumber: 7, pageCount: 14 }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Summarize the linked paper',
      cwd: '/workspace/project',
      projectId: 'project-1',
      pdfContext,
      pdfReadingPosition: readingPosition,
      referencedArtifacts: [
        {
          id: 'artifact-1',
          name: 'paper.pdf',
          source: 'artifact',
          path: 'artifact-version:project-1/source-session-1/artifact-1/version-1',
          versionId: 'version-1',
          mimeType: 'application/pdf'
        }
      ]
    })

    expect(runtime.sendPrompt.mock.calls[0]?.[4]).toEqual([
      expect.objectContaining({
        id: 'artifact-1',
        source: 'artifact',
        versionId: 'version-1',
        mimeType: 'application/pdf',
        pdfReadingPosition: readingPosition
      })
    ])
    expect(useSessionStore.getState().sessions[0].messages[0].pdfContext).toEqual({
      ...pdfContext,
      activeBindingId: 'binding-1',
      readingPosition
    })
  })

  it.each(
    (['single-page', 'unavailable', 'unreadable', 'retained'] as const).flatMap((candidate) =>
      (['new', 'existing'] as const).map((sessionKind) => ({ candidate, sessionKind }))
    )
  )(
    'keeps a draft reading page with its original PDF in a $sessionKind Session when that candidate is $candidate',
    async ({ candidate, sessionKind }) => {
      if (sessionKind === 'existing') {
        useSessionStore.getState().appendUserMessage({
          sessionId: 'transport-session-1',
          content: 'Earlier message',
          cwd: '/workspace/project',
          projectId: 'project-1'
        })
        useSessionStore.getState().finishRun('transport-session-1')
      }
      const sources = ['a', 'b'].map((id) => ({
        sourceKind: 'artifact-version' as const,
        sourceFileId: `artifact-${id}`,
        sourceVersionId: `version-${id}`
      }))
      const bindings = sources.map((source) => ({
        version: 1 as const,
        bindingId: `binding-${source.sourceVersionId}`,
        ...source,
        sourceSessionId: 'source-session',
        name: `${source.sourceVersionId}.pdf`,
        mimeType: 'application/pdf' as const,
        sizeBytes: 42,
        checksum: source.sourceVersionId,
        linkedAt: 1
      }))
      vi.mocked(inspectPdfPageCount).mockImplementation(async (path) => {
        if (String(path).includes('version-a')) {
          if (candidate === 'unreadable') throw new Error('Cannot read PDF')
          return candidate === 'single-page' ? 1 : 14
        }
        return 14
      })
      const owner = new SessionPdfContextOwner({
        sources: {
          resolveVersion: async ({ sourceVersionId }) => {
            if (sourceVersionId === 'version-a' && candidate === 'unavailable') return undefined
            const binding = bindings.find((binding) => binding.sourceVersionId === sourceVersionId)!
            return {
              ...binding,
              filename: binding.name,
              contentType: binding.mimeType,
              path: sourceVersionId
            }
          }
        },
        sessions: {
          ...createSessionPolicyApi(),
          readSessionRuntimeContext: vi.fn(),
          patchSessionRuntimeContext: vi.fn()
        }
      })
      const filterPdfContextCandidates = vi.fn(owner.filterCandidates.bind(owner))
      const eligible = await owner.filterCandidates({ projectId: 'project-1', sources })
      expect(eligible.sources).toEqual(candidate === 'retained' ? sources : [sources[1]])
      const linkedContext = {
        version: 1 as const,
        bindings: bindings.filter((binding) =>
          eligible.sources.some((source) => source.sourceVersionId === binding.sourceVersionId)
        )
      }
      vi.stubGlobal('window', {
        api: {
          sessions: {
            filterPdfContextCandidates,
            linkPdfContext: vi
              .fn()
              .mockResolvedValue({ version: 1, revision: 1, pdfContext: linkedContext }),
            saveSession: vi.fn(
              async (session: PersistedChatSession, options?: SaveSessionOptions) =>
                acknowledgeTestSessionCommands(session, options)
            )
          }
        }
      })
      const runtime = {
        state: createSnapshot(sessionKind === 'existing' ? ['transport-session-1'] : []),
        createSession: vi
          .fn()
          .mockResolvedValue({ sessionId: 'transport-session-1', cwd: '/workspace/project' }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      await sendWorkspaceMessage(runtime, {
        sessionId: sessionKind === 'existing' ? 'transport-session-1' : undefined,
        text: 'Explain the page I am reading',
        cwd: '/workspace/project',
        projectId: 'project-1',
        pendingPdfContextVersions: sources,
        pdfReadingPositionSource: sources[0],
        pdfReadingPosition: { pageNumber: 1, pageCount: candidate === 'single-page' ? 1 : 14 }
      })
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      const message = useSessionStore.getState().sessions[0].messages.at(-1)
      if (candidate === 'retained') {
        expect(message?.pdfContext).toMatchObject({
          activeBindingId: bindings[0].bindingId,
          readingPosition: { pageNumber: 1, pageCount: 14 }
        })
      } else {
        expect({
          snapshot: message?.pdfContext?.readingPosition,
          promptPositions: runtime.sendPrompt.mock.calls[0]?.[4]?.map(
            (file: ArtifactReference) => file.pdfReadingPosition
          )
        }).toEqual({ snapshot: undefined, promptPositions: [undefined] })
      }
    }
  )

  it('keeps the current PDF page on its existing document when linking another', async () => {
    const firstBinding: SessionPdfContext['bindings'][number] = {
      version: 1,
      bindingId: 'binding-1',
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      sourceSessionId: 'source-session-1',
      name: 'first.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 42,
      checksum: 'a'.repeat(64),
      linkedAt: 1
    }
    const secondBinding: SessionPdfContext['bindings'][number] = {
      ...firstBinding,
      bindingId: 'binding-2',
      sourceFileId: 'artifact-2',
      sourceVersionId: 'version-2',
      name: 'second.pdf',
      checksum: 'b'.repeat(64),
      linkedAt: 2
    }
    const firstContext: SessionPdfContext = { version: 1, bindings: [firstBinding] }
    const linkedContext: SessionPdfContext = {
      version: 1,
      bindings: [firstBinding, secondBinding]
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Read the first paper',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        runtimeContext: { version: 1, revision: 1, pdfContext: firstContext }
      }))
    }))
    const linkPdfContext = vi.fn().mockResolvedValue({
      version: 1,
      revision: 2,
      pdfContext: linkedContext
    })
    vi.stubGlobal('window', {
      api: {
        sessions: {
          linkPdfContext,
          saveSession: vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
            acknowledgeTestSessionCommands(session, options)
          ),
          filterPdfContextCandidates: vi.fn().mockResolvedValue({
            sources: [{ sourceKind: 'artifact-version', sourceVersionId: 'version-2' }],
            pendingAttachmentIds: []
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Now inspect the second paper',
      cwd: '/workspace/project',
      projectId: 'project-1',
      pdfContext: {
        ...firstContext,
        activeBindingId: firstBinding.bindingId,
        readingPosition: { pageNumber: 7, pageCount: 14 }
      },
      pdfReadingPosition: { pageNumber: 7, pageCount: 14 },
      pendingPdfContextVersions: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-2',
          sourceVersionId: 'version-2'
        }
      ]
    })

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    const message = useSessionStore.getState().sessions[0].messages.at(-1)
    expect(message?.pdfContext).toEqual({
      ...linkedContext,
      activeBindingId: firstBinding.bindingId,
      readingPosition: { pageNumber: 7, pageCount: 14 }
    })
    expect(
      runtime.sendPrompt.mock.calls[0]?.[4]?.find(
        (file: ArtifactReference) => file.versionId === secondBinding.sourceVersionId
      )
    ).not.toHaveProperty('pdfReadingPosition')
  })

  it.each(['staged', 'immutable', 'excluded-staged', 'excluded-immutable'] as const)(
    'preserves source identity in mixed PDF sends (%s)',
    async (viewed) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'transport-session-1',
        content: 'Existing prompt',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      useSessionStore.getState().finishRun('transport-session-1')
      const stagedPdf = createAttachment({
        id: 'pdf-upload-1',
        name: 'staged-paper.pdf',
        originalName: 'staged-paper.pdf',
        path: '/uploads/.pending/staged-paper.pdf',
        mimeType: 'application/pdf'
      })
      const finalizedPdf = createAttachment({
        ...stagedPdf,
        sessionId: 'transport-session-1',
        path: 'upload-version:project-1/transport-session-1/pdf-version-1',
        versionId: 'pdf-version-1',
        versionNumber: 1,
        checksum: 'a'.repeat(64)
      })
      const stagedBinding: SessionPdfContext['bindings'][number] = {
        version: 1,
        bindingId: 'binding-upload',
        sourceKind: 'upload-version',
        sourceFileId: stagedPdf.id,
        sourceVersionId: finalizedPdf.versionId!,
        sourceSessionId: 'transport-session-1',
        name: stagedPdf.name,
        mimeType: 'application/pdf',
        sizeBytes: stagedPdf.size,
        checksum: 'a'.repeat(64),
        linkedAt: 1
      }
      const immutableBinding: SessionPdfContext['bindings'][number] = {
        ...stagedBinding,
        bindingId: 'binding-artifact',
        sourceKind: 'artifact-version',
        sourceFileId: 'artifact-2',
        sourceVersionId: 'artifact-version-2',
        sourceSessionId: 'source-session-2',
        name: 'library-paper.pdf',
        checksum: 'b'.repeat(64),
        linkedAt: 2
      }
      const linkedContext: SessionPdfContext = {
        version: 1,
        bindings: [stagedBinding, immutableBinding].filter((binding) =>
          viewed === 'excluded-staged'
            ? binding !== stagedBinding
            : viewed === 'excluded-immutable'
              ? binding !== immutableBinding
              : true
        )
      }
      const eligibleSources = linkedContext.bindings.map(
        ({ sourceKind, sourceFileId, sourceVersionId }) => ({
          sourceKind,
          sourceFileId,
          sourceVersionId
        })
      )
      const linkPdfContext = vi
        .fn()
        .mockResolvedValue({ version: 1, revision: 1, pdfContext: linkedContext })
      vi.stubGlobal('window', {
        api: {
          uploads: { finalizeSession: vi.fn().mockResolvedValue([finalizedPdf]) },
          sessions: {
            linkPdfContext,
            saveSession: vi.fn(
              async (session: PersistedChatSession, options?: SaveSessionOptions) =>
                acknowledgeTestSessionCommands(session, options)
            ),
            filterPdfContextCandidates: vi.fn().mockResolvedValue({
              sources: eligibleSources.filter(
                ({ sourceKind }) => sourceKind === 'artifact-version'
              ),
              pendingAttachmentIds: viewed === 'excluded-staged' ? [] : [stagedPdf.id]
            })
          }
        }
      })
      const runtime = {
        state: createSnapshot(['transport-session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const readingPosition = { pageNumber: 5, pageCount: 14 }

      await sendWorkspaceMessage(runtime, {
        sessionId: 'transport-session-1',
        text: 'Compare these papers',
        attachments: [stagedPdf],
        pendingPdfContextAttachmentIds: [stagedPdf.id],
        pendingPdfContextVersions: [
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-2',
            sourceVersionId: 'artifact-version-2'
          }
        ],
        pdfReadingPosition: readingPosition,
        pdfReadingPositionSource: viewed.endsWith('staged')
          ? { attachmentId: stagedPdf.id }
          : immutableBinding,
        cwd: '/workspace/project',
        projectId: 'project-1'
      })

      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      expect(linkPdfContext).toHaveBeenCalledOnce()
      expect(linkPdfContext).toHaveBeenCalledWith({
        projectId: 'project-1',
        sessionId: 'transport-session-1',
        expectedRevision: 0,
        sources: eligibleSources,
        excludeSinglePage: true
      })
      const activeBinding = viewed === 'immutable' ? immutableBinding : linkedContext.bindings[0]
      expect(useSessionStore.getState().sessions[0].messages.at(-1)?.pdfContext).toEqual({
        ...linkedContext,
        activeBindingId: activeBinding.bindingId,
        ...(!viewed.startsWith('excluded') ? { readingPosition } : {})
      })
      expect(
        runtime.sendPrompt.mock.calls[0]?.[4]
          ?.filter((file: ArtifactReference) => file.pdfReadingPosition)
          .map((file: ArtifactReference) => file.versionId)
      ).toEqual(viewed.startsWith('excluded') ? [] : [activeBinding.sourceVersionId])
    }
  )

  it('limits eligible follow-up PDFs to the remaining Reading capacity', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Existing prompt',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const binding = (index: number): SessionPdfContext['bindings'][number] => ({
      version: 1,
      bindingId: `binding-${index}`,
      sourceKind: 'upload-version',
      sourceFileId: `pdf-upload-${index}`,
      sourceVersionId: `pdf-version-${index}`,
      sourceSessionId: 'transport-session-1',
      name: `paper-${index}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 42,
      checksum: String(index).repeat(64),
      linkedAt: index
    })
    const existingContext: SessionPdfContext = {
      version: 1,
      bindings: [binding(1), binding(2)]
    }
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        runtimeContext: { version: 1, revision: 2, pdfContext: existingContext }
      }))
    }))
    const stagedPdf = createAttachment({
      id: 'pdf-upload-3',
      name: 'staged-paper.pdf',
      originalName: 'staged-paper.pdf',
      path: '/uploads/.pending/staged-paper.pdf',
      mimeType: 'application/pdf'
    })
    const finalizedPdf = createAttachment({
      ...stagedPdf,
      sessionId: 'transport-session-1',
      path: 'upload-version:project-1/transport-session-1/pdf-version-3',
      versionId: 'pdf-version-3',
      versionNumber: 1,
      checksum: '3'.repeat(64)
    })
    const linkedContext: SessionPdfContext = {
      version: 1,
      bindings: [...existingContext.bindings, binding(3)]
    }
    const linkPdfContext = vi.fn().mockResolvedValue({
      version: 1,
      revision: 3,
      pdfContext: linkedContext
    })
    vi.stubGlobal('window', {
      api: {
        uploads: { finalizeSession: vi.fn().mockResolvedValue([finalizedPdf]) },
        sessions: {
          linkPdfContext,
          saveSession: vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
            acknowledgeTestSessionCommands(session, options)
          ),
          filterPdfContextCandidates: vi.fn().mockResolvedValue({
            sources: [
              {
                sourceKind: 'artifact-version',
                sourceFileId: 'artifact-4',
                sourceVersionId: 'artifact-version-4'
              }
            ],
            pendingAttachmentIds: [stagedPdf.id]
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Compare these papers',
      attachments: [stagedPdf],
      pendingPdfContextAttachmentIds: [stagedPdf.id],
      pendingPdfContextVersions: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-4',
          sourceVersionId: 'artifact-version-4'
        }
      ],
      pdfContext: existingContext,
      pdfReadingPosition: { pageNumber: 2, pageCount: 14 },
      pdfReadingPositionSource: {
        sourceKind: 'artifact-version',
        sourceVersionId: 'artifact-version-4'
      },
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(linkPdfContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sources: [
          {
            sourceKind: 'upload-version',
            sourceFileId: stagedPdf.id,
            sourceVersionId: finalizedPdf.versionId
          }
        ]
      })
    )
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.pdfContext).not.toHaveProperty(
      'readingPosition'
    )
    expect(
      runtime.sendPrompt.mock.calls[0]?.[4]?.some(
        (file: ArtifactReference) => file.pdfReadingPosition
      )
    ).toBe(false)
  })

  it.each([true, false, undefined])(
    'preserves initial auto-review %s through pending Session binding and returns the bound identity',
    async (autoReviewEnabled) => {
      const created = createDeferred<{ sessionId: string; cwd: string }>()
      const runtime = {
        state: createSnapshot([]),
        createSession: vi.fn(() => created.promise),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['review-session']))
      }
      const sending = sendWorkspaceMessage(
        runtime,
        {
          text: 'Review this',
          cwd: '/workspace/project',
          projectId: 'project-1',
          autoReviewEnabled
        },
        { awaitPendingPreparation: true }
      )
      await vi.waitFor(() => expect(runtime.createSession).toHaveBeenCalledOnce())
      const pending = useSessionStore.getState().sessions[0]
      expect(pending.isPending).toBe(true)
      expect(pending.autoReviewEnabled === true).toBe(autoReviewEnabled === true)
      created.resolve({ sessionId: 'review-session', cwd: '/workspace/project' })
      const result = await sending
      expect(result).toEqual({
        sessionId: 'review-session',
        messageId: pending.activeRun!.promptMessageId
      })
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      const bound = useSessionStore.getState().sessions.find(({ id }) => id === result!.sessionId)!
      expect(bound.isPending).toBe(false)
      expect(bound.autoReviewEnabled === true).toBe(autoReviewEnabled === true)
      expect(toPersistedSession(bound).autoReviewEnabled).toBe(autoReviewEnabled === true)
    }
  )

  it('keeps an auto-review change made while a new Session is being prepared', async () => {
    const created = createDeferred<{ sessionId: string; cwd: string }>()
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(() => created.promise),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['review-session']))
    }
    const sending = sendWorkspaceMessage(
      runtime,
      {
        text: 'Review this',
        cwd: '/workspace/project',
        projectId: 'project-1',
        autoReviewEnabled: true
      },
      { awaitPendingPreparation: true }
    )
    await vi.waitFor(() => expect(runtime.createSession).toHaveBeenCalledOnce())
    useSessionStore
      .getState()
      .setAutoReviewEnabled(useSessionStore.getState().sessions[0].id, false)
    created.resolve({ sessionId: 'review-session', cwd: '/workspace/project' })
    const result = await sending
    expect(result?.sessionId).toBe('review-session')
    expect(useSessionStore.getState().sessions[0].autoReviewEnabled).toBe(false)
  })

  it.each(['new', 'existing', 'new-partial', 'existing-partial'] as const)(
    'LR-05 blocks an unavailable selected literature version (%s)',
    async (kind) => {
      if (kind.startsWith('existing')) {
        useSessionStore.getState().appendUserMessage({
          sessionId: 'transport-session-1',
          content: 'Existing prompt',
          cwd: '/workspace/project',
          projectId: 'project-1'
        })
        useSessionStore.getState().finishRun('transport-session-1')
      }
      const linkPdfContext = vi.fn()
      vi.stubGlobal('window', {
        api: {
          sessions: {
            filterPdfContextCandidates: vi.fn().mockResolvedValue({
              sources: kind.endsWith('partial')
                ? [
                    {
                      sourceKind: 'literature-attachment-version',
                      sourceVersionId: 'healthy-version'
                    }
                  ]
                : [],
              pendingAttachmentIds: []
            }),
            linkPdfContext,
            saveSession: vi.fn(
              async (session: PersistedChatSession, options?: SaveSessionOptions) =>
                acknowledgeTestSessionCommands(session, options)
            )
          }
        }
      })
      const runtime = {
        state: createSnapshot(kind.startsWith('existing') ? ['transport-session-1'] : []),
        createSession: vi
          .fn()
          .mockResolvedValue({ sessionId: 'transport-session-1', cwd: '/workspace/project' }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const before = useSessionStore.getState().sessions
      const result = await sendWorkspaceMessage(
        runtime,
        {
          ...(kind.startsWith('existing') ? { sessionId: 'transport-session-1' } : {}),
          text: 'Read the selected paper',
          cwd: '/workspace/project',
          projectId: 'project-1',
          pendingPdfContextVersions: [
            { sourceKind: 'literature-attachment-version', sourceVersionId: 'deleted-version' },
            ...(kind.endsWith('partial')
              ? [
                  {
                    sourceKind: 'literature-attachment-version' as const,
                    sourceVersionId: 'healthy-version'
                  }
                ]
              : [])
          ]
        },
        { awaitPendingPreparation: true }
      ).catch((error) => error)
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
      expect(linkPdfContext).not.toHaveBeenCalled()
      expect(runtime.createSession).not.toHaveBeenCalled()
      expect(result).toBeInstanceOf(Error)
      expect(result.message).toContain('deleted-version')
      expect(useSessionStore.getState().sessions).toEqual(before)
    }
  )

  it('keeps an ineligible follow-up PDF as an ordinary attachment', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Existing prompt',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const stagedPdf = createAttachment({
      id: 'oversized-pdf',
      name: 'oversized.pdf',
      originalName: 'oversized.pdf',
      path: '/uploads/.pending/oversized.pdf',
      mimeType: 'application/pdf',
      size: 50 * 1024 * 1024 + 1
    })
    const finalizedPdf = createAttachment({
      ...stagedPdf,
      sessionId: 'transport-session-1',
      path: 'upload-version:project-1/transport-session-1/oversized-version',
      versionId: 'oversized-version',
      versionNumber: 1,
      checksum: 'a'.repeat(64)
    })
    const filterPdfContextCandidates = vi.fn().mockResolvedValue({
      sources: [],
      pendingAttachmentIds: []
    })
    const linkPdfContext = vi
      .fn()
      .mockRejectedValue(new Error('PDF context files must be 50 MB or smaller.'))
    vi.stubGlobal('window', {
      api: {
        uploads: { finalizeSession: vi.fn().mockResolvedValue([finalizedPdf]) },
        sessions: {
          filterPdfContextCandidates,
          linkPdfContext,
          saveSession: vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
            acknowledgeTestSessionCommands(session, options)
          )
        }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const sent = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Keep this available as an attachment',
      attachments: [stagedPdf],
      pendingPdfContextAttachmentIds: [stagedPdf.id],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(sent).toBeDefined()
    expect(filterPdfContextCandidates).toHaveBeenCalledWith({
      projectId: 'project-1',
      sources: [],
      pendingAttachments: [
        {
          attachmentId: stagedPdf.id,
          path: stagedPdf.path,
          name: stagedPdf.name,
          mimeType: stagedPdf.mimeType
        }
      ]
    })
    expect(linkPdfContext).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(runtime.sendPrompt.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({
        id: stagedPdf.id,
        versionId: finalizedPdf.versionId
      })
    ])
  })

  it('does not append a prompt when attachment finalization fails', async () => {
    const attachment = createAttachment()
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Existing prompt',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        uploads: {
          finalizeSession: vi.fn().mockRejectedValue(new Error('attachment finalization failed'))
        }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const result = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'inspect the attachment',
      attachments: [attachment],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(result).toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      error: undefined,
      messages: [expect.objectContaining({ content: 'Existing prompt' })]
    })
    expect(useWorkspaceOperationErrors.getState().errors['transport-session-1']).toBe(
      'attachment finalization failed'
    )
  })

  it.each([
    ['edit-first', 'attachments'],
    ['edit-middle', 'attachments'],
    ['resume', 'attachments'],
    ['resume', 'event-drain'],
    ['edit-middle', 'event-drain'],
    ['edit-middle', 'pdf'],
    ['edit-middle', 'admission']
  ] as const)(
    'B01: replays visible history on ordinary retry after %s resets context and %s fails',
    async (mode, failureStage) => {
      const sessionId = 'transport-session-1'
      const first = useSessionStore.getState().appendUserMessage({
        sessionId,
        content: 'The sample is blue.',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })!
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId,
        streamId: 'answer-1',
        eventId: 'answer-1',
        content: 'I will remember blue.'
      })
      useSessionStore.getState().finishRun(sessionId)
      const middle = useSessionStore.getState().appendUserMessage({
        sessionId,
        content: 'Keep the original sample.'
      })!
      useSessionStore.getState().finishRun(sessionId)
      const visibleHistory = useSessionStore
        .getState()
        .sessions[0].messages.map((message) => message.content)
      const pdfSource = {
        sourceKind: 'upload-version' as const,
        sourceFileId: 'file-1',
        sourceVersionId: 'version-1'
      }
      const failure = new Error(`${failureStage} failed`)
      vi.stubGlobal('window', {
        api: {
          sessions: {
            ...createSessionPolicyApi(),
            filterPdfContextCandidates: vi
              .fn()
              .mockResolvedValue({ sources: [pdfSource], pendingAttachmentIds: [] }),
            linkPdfContext: vi.fn().mockRejectedValue(failure)
          },
          uploads: {
            finalizeSession: vi.fn(async () => {
              if (failureStage === 'attachments') throw failure
              if (failureStage === 'admission') runtime.state.promptInFlightSessionIds = [sessionId]
              return [createAttachment()]
            })
          }
        }
      })
      const runtime = {
        state: createSnapshot(mode === 'resume' ? [] : [sessionId]),
        createSession: vi.fn(),
        resumeSession: vi.fn().mockResolvedValue({ sessionId, contextReset: true }),
        resetSessionContext: vi.fn().mockResolvedValue({ sessionId }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot([sessionId]))
      }
      expect(
        await sendWorkspaceMessage(
          runtime,
          {
            sessionId,
            text: 'Change the sample to red.',
            attachments: [createAttachment()],
            cwd: '/workspace/project',
            projectId: 'project-1',
            pendingPdfContextVersions: failureStage === 'pdf' ? [pdfSource] : undefined,
            truncateFromMessageId:
              mode === 'resume'
                ? undefined
                : mode === 'edit-first'
                  ? first.messageId
                  : middle.messageId
          },
          {
            drainRuntimeEvents:
              failureStage === 'event-drain' ? vi.fn().mockRejectedValue(failure) : undefined
          }
        )
      ).toBeUndefined()
      expect(
        mode === 'resume' ? runtime.resumeSession : runtime.resetSessionContext
      ).toHaveBeenCalledOnce()
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
      expect(
        useSessionStore.getState().sessions[0].messages.map((message) => message.content)
      ).toEqual(visibleHistory)

      runtime.state = createSnapshot([sessionId])
      expect(
        await sendWorkspaceMessage(runtime, {
          sessionId,
          text: 'What color is the sample?',
          cwd: '/workspace/project',
          projectId: 'project-1'
        })
      ).toBeDefined()
      await flushRuntimeTasks()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
      for (const content of visibleHistory)
        expect(preamble).toEqual(expect.stringContaining(content))
      expect(preamble).not.toContain('Change the sample to red.')
      expect(runtime.sendPrompt.mock.calls[0]?.[10]).toBe(true)
      expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toBeUndefined()
    }
  )

  it.each([
    [false, false],
    [true, false],
    [false, true]
  ])(
    'B03: sends the selected branch after restart (fresh resume=%s, reset fails once=%s)',
    async (contextReset, resetFailsOnce) => {
      const sessionId = 'transport-session-1'
      const first = useSessionStore.getState().appendUserMessage({
        sessionId,
        content: 'The sample is blue.',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })!
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId,
        streamId: 'blue-answer',
        eventId: 'blue-answer',
        content: 'I remember blue.'
      })
      useSessionStore.getState().finishRun(sessionId)
      const runtime = {
        state: createSnapshot([sessionId]),
        createSession: vi.fn(),
        resumeSession: vi
          .fn()
          .mockResolvedValue({ sessionId, contextReset, providerSessionId: 'provider-red' }),
        resetSessionContext: vi
          .fn()
          .mockResolvedValue({ sessionId, providerSessionId: 'provider-fresh' }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot([sessionId]))
      }
      await sendWorkspaceMessage(runtime, {
        sessionId,
        text: 'The sample is red.',
        truncateFromMessageId: first.messageId,
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      await flushRuntimeTasks()
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId,
        streamId: 'red-answer',
        eventId: 'red-answer',
        content: 'I remember red.'
      })
      useSessionStore.getState().finishRun(sessionId)
      useSessionStore.getState().markResumed(sessionId, { providerSessionId: 'provider-red' })
      const originalBranchId =
        useSessionStore.getState().sessions[0].conversationGraph!.branches[0].id
      useSessionStore.getState().activateMessageBranch(sessionId, originalBranchId)
      const file = JSON.parse(
        JSON.stringify(
          createSessionFile(toPersistedSession(useSessionStore.getState().sessions[0]))
        )
      )
      const restored = normalizeSessionFile(file)!
      expect(restored).toBeDefined()
      useSessionStore.setState(createInitialSessionState())
      useSessionStore.getState().hydrateSessions([restored])
      expect(
        useSessionStore.getState().sessions[0].messages.map((message) => message.content)
      ).toEqual(['The sample is blue.', 'I remember blue.'])
      expect(restored.providerSessionId).toBe('provider-red')
      runtime.state = createSnapshot([])
      runtime.resetSessionContext.mockClear()
      runtime.sendPrompt.mockClear()
      if (resetFailsOnce) {
        runtime.resetSessionContext.mockRejectedValueOnce(new Error('Context reset failed'))
        expect(
          await sendWorkspaceMessage(runtime, {
            sessionId,
            text: 'What color is the sample?',
            cwd: '/workspace/project',
            projectId: 'project-1'
          })
        ).toBeUndefined()
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
        // Another save/restart after failure must retain the obligation as well.
        const failed = normalizeSessionFile(
          JSON.parse(
            JSON.stringify(
              createSessionFile(toPersistedSession(useSessionStore.getState().sessions[0]))
            )
          )
        )!
        useSessionStore.setState(createInitialSessionState())
        useSessionStore.getState().hydrateSessions([failed])
      }
      await sendWorkspaceMessage(runtime, {
        sessionId,
        text: 'What color is the sample?',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      await flushRuntimeTasks()
      expect(runtime.resumeSession).toHaveBeenCalledTimes(resetFailsOnce ? 2 : 1)
      expect(runtime.resetSessionContext).toHaveBeenCalledTimes(
        contextReset ? 0 : resetFailsOnce ? 2 : 1
      )
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('The sample is blue.')
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).not.toContain('The sample is red.')
      expect(runtime.sendPrompt.mock.calls[0]?.[10]).toBe(true)
      expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBeUndefined()
    }
  )

  it('rejects an ordinary runtime prompt while Plan approval owns the Session', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-plan-approval'
      }))
    }))
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const sent = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'start another turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(sent).toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('admits a main runtime prompt while only a delegated Permission is pending', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Delegate research',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        status: 'waiting-permission',
        interactionState: { permission: true, elicitation: false, plan: false }
      }))
    }))
    const snapshot = createSnapshot(['transport-session-1'])
    snapshot.pendingPermissions = [
      {
        requestId: 'delegated-permission',
        sessionId: 'transport-session-1',
        toolCallId: 'delegated-tool',
        title: 'Run delegated command',
        options: [],
        delegated: {
          frameId: 'child-frame',
          attemptId: 'attempt-1',
          childTitle: 'Researcher',
          riskScope: 'This call only'
        }
      }
    ]
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(snapshot)
    }

    const sent = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'continue the main work',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(sent).toMatchObject({ sessionId: 'transport-session-1' })
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('keeps the original Specialist replay clearing when the provider rejects the prompt', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original specialist turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.getState().markSpecialistSwitchResetRequired('transport-session-1')
    const snapshot = createSnapshot(['transport-session-1'])
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: { getState: vi.fn().mockResolvedValue(snapshot) }
      }
    })
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockRejectedValue(new Error('provider unavailable'))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue with the new specialist',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBeUndefined()
  })

  it('clears Specialist replay before provider prompt completion settles', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original specialist turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.getState().markSpecialistSwitchResetRequired('transport-session-1')
    const accepted = createDeferred<AcpStateSnapshot>()
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(() => accepted.promise)
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue with the new specialist',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBeUndefined()

    accepted.resolve(createSnapshot(['transport-session-1']))
    await flushRuntimeTasks()
    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBeUndefined()
  })

  it('rebuilds Agent and Notebook context before continuing a switched Branch', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const previousRuntimeSegmentCount =
      useSessionStore.getState().sessions[0]?.conversationGraph?.runtimeSegments.length ?? 0
    const previousRuntimeSegmentId = useSessionStore
      .getState()
      .sessions[0]?.conversationGraph?.runtimeSegments.at(-1)?.id
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    const shutdown = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      status: 'shutdown'
    })
    vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi(), notebook: { shutdown } } })
    const resetSessionContext = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      contextReset: true
    })
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const persistedGraphs: NonNullable<PersistedChatSession['conversationGraph']>[] = []
    const flushPersistence = vi.fn(async () => {
      const graph = useSessionStore.getState().sessions[0]?.conversationGraph
      if (graph) persistedGraphs.push(structuredClone(graph))
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext,
      sendPrompt
    }

    await sendWorkspaceMessage(
      runtime,
      {
        sessionId: 'transport-session-1',
        text: 'Continue selected branch',
        cwd: '/workspace/project',
        projectId: 'project-1'
      },
      { flushPersistence }
    )

    expect(shutdown).toHaveBeenCalledWith({
      sessionId: 'transport-session-1',
      workspaceCwd: '/workspace/project',
      projectId: 'project-1'
    })
    expect(resetSessionContext).toHaveBeenCalledOnce()
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      resetSessionContext.mock.invocationCallOrder[0]
    )
    expect(resetSessionContext.mock.invocationCallOrder[0]).toBeLessThan(
      sendPrompt.mock.invocationCallOrder[0]
    )
    expect(sendPrompt).toHaveBeenCalledWith(
      'transport-session-1',
      'Continue selected branch',
      [],
      undefined,
      undefined,
      expect.stringContaining('Original branch turn'),
      [],
      [],
      undefined,
      expect.objectContaining({ promptMessageId: expect.any(String) }),
      true,
      undefined,
      true
    )
    const promptContext = sendPrompt.mock.calls[0]?.[9]
    const resetSession = useSessionStore.getState().sessions[0]
    expect(promptContext?.runtimeSegmentId).not.toBe(previousRuntimeSegmentId)
    expect(resetSession.conversationGraph?.runtimeSegments).toHaveLength(
      previousRuntimeSegmentCount + 1
    )
    expect(
      resetSession.conversationGraph?.runtimeSegments.some(
        (segment) => segment.id === promptContext?.runtimeSegmentId
      )
    ).toBe(true)
    expect(
      persistedGraphs
        .at(-1)
        ?.messages.some(
          (message) =>
            message.id === promptContext?.promptMessageId &&
            message.runtimeSegmentId === promptContext?.runtimeSegmentId
        )
    ).toBe(true)
    expect(flushPersistence.mock.invocationCallOrder[0]).toBeLessThan(
      sendPrompt.mock.invocationCallOrder[0]
    )
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBeUndefined()
  })

  it('resets a detached same-framework Branch after adoption before replay', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    const shutdown = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      status: 'shutdown'
    })
    vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi(), notebook: { shutdown } } })
    const resetSessionContext = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      contextReset: true,
      frameworkId: 'claude-code',
      backendId: 'claude-code:anthropic'
    })
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      contextReset: false,
      frameworkId: 'claude-code',
      backendId: 'claude-code:anthropic'
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession,
      resetSessionContext,
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue detached branch',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })

    expect(shutdown).toHaveBeenCalledOnce()
    expect(resetSessionContext).toHaveBeenCalledWith(
      'transport-session-1',
      '/workspace/project',
      'project-1',
      'ask',
      true
    )
    expect(resumeSession).toHaveBeenCalledWith(
      'transport-session-1',
      '/workspace/project',
      'project-1',
      'ask',
      'claude-code',
      'claude-code:anthropic',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      resumeSession.mock.invocationCallOrder[0]
    )
    expect(resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
      resetSessionContext.mock.invocationCallOrder[0]
    )
    expect(resetSessionContext.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.sendPrompt.mock.invocationCallOrder[0]
    )
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Original branch turn')
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBeUndefined()
  })

  it('adopts the selected framework when a Branch reset and framework switch share a turn', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original Claude branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    const shutdown = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      status: 'shutdown'
    })
    vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi(), notebook: { shutdown } } })
    const resumeCanFinish = createDeferred<{
      sessionId: string
      cwd: string
      contextReset: boolean
      frameworkId: string
      backendId: string
    }>()
    const resumeSession = vi.fn().mockReturnValue(resumeCanFinish.promise)
    const resumeResult = {
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      contextReset: false,
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    }
    const resetSessionContext = vi.fn().mockResolvedValue({
      ...resumeResult,
      contextReset: true
    })
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const runtime = {
      // A draining runtime may still expose the logical session while the selected runtime takes over.
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession,
      resetSessionContext,
      sendPrompt
    }

    const sendRequest = sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue this branch with Codex',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription'
    })
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledOnce())

    // Keep the prior Runtime Segment active until adoption succeeds. A draining stop/error can then
    // settle the prior turn without accidentally finishing the optimistic Codex run.
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      activeRun: undefined,
      messages: [expect.objectContaining({ content: 'Original Claude branch turn' })]
    })

    resumeCanFinish.resolve(resumeResult)
    await sendRequest
    await flushRuntimeTasks()

    expect(resetSessionContext).toHaveBeenCalledWith(
      'transport-session-1',
      '/workspace/project',
      'project-1',
      'ask',
      true
    )
    expect(resumeSession).toHaveBeenCalledWith(
      'transport-session-1',
      '/workspace/project',
      'project-1',
      'ask',
      'claude-code',
      'claude-code:anthropic',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      resumeSession.mock.invocationCallOrder[0]
    )
    expect(resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
      resetSessionContext.mock.invocationCallOrder[0]
    )
    expect(resetSessionContext.mock.invocationCallOrder[0]).toBeLessThan(
      sendPrompt.mock.invocationCallOrder[0]
    )
    const switchedSession = useSessionStore.getState().sessions[0]
    const promptContext = sendPrompt.mock.calls[0]?.[9]
    const promptSegment = switchedSession.conversationGraph?.runtimeSegments.find(
      (segment) => segment.id === promptContext?.runtimeSegmentId
    )
    expect(promptSegment).toMatchObject({
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    })
    expect(switchedSession.branchContextResetRequired).toBeUndefined()
  })

  it('drains accepted runtime events before opening the adopted run', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original prompt',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const sendPrompt = vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex',
        backendId: 'codex:builtin-codex-subscription'
      }),
      resetSessionContext: vi.fn(),
      sendPrompt
    }
    const drainRuntimeEvents = vi.fn(async () => {
      await applyWorkspaceRuntimeEvent(
        createEvent({
          id: 'accepted-final-message',
          sessionId: 'transport-session-1',
          messageId: 'accepted-agent-message',
          role: 'assistant',
          text: 'Accepted final answer'
        })
      )
      await applyWorkspaceRuntimeEvent(
        createEvent({
          id: 'accepted-stop',
          sessionId: 'transport-session-1',
          kind: 'stop'
        })
      )
    })

    await sendWorkspaceMessage(
      runtime,
      {
        sessionId: 'transport-session-1',
        text: 'Continue with Codex',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:builtin-codex-subscription'
      },
      { drainRuntimeEvents }
    )

    expect(drainRuntimeEvents).toHaveBeenCalledOnce()
    expect(drainRuntimeEvents).toHaveBeenCalledWith('transport-session-1')
    expect(sendPrompt.mock.calls[0]?.[5]).toContain('Accepted final answer')
    const updatedGraph = useSessionStore.getState().sessions[0]?.conversationGraph
    const drainedRuntimeSegmentId = updatedGraph?.messages.find(
      (message) => message.content === 'Accepted final answer'
    )?.runtimeSegmentId
    expect(drainedRuntimeSegmentId).toEqual(expect.any(String))
    expect(sendPrompt.mock.calls[0]?.[9]?.runtimeSegmentId).not.toBe(drainedRuntimeSegmentId)
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'running',
      activeRun: { promptMessageId: expect.any(String) }
    })
  })

  it('does not recreate a session deleted while runtime adoption is in flight', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original prompt',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    const resumeGate = createDeferred<{
      sessionId: string
      cwd: string
      contextReset: boolean
      frameworkId: 'codex'
      backendId: string
    }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => resumeGate.promise),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const sendRequest = sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Do not resurrect this conversation',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription'
    })
    await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())

    useSessionStore.getState().deleteSession('transport-session-1')
    resumeGate.resolve({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      contextReset: true,
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    })

    await expect(sendRequest).resolves.toBeUndefined()
    expect(
      useSessionStore.getState().sessions.some((session) => session.id === 'transport-session-1')
    ).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('keeps Branch replay required when the reset prompt is rejected', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        notebook: { shutdown: vi.fn().mockResolvedValue({ status: 'shutdown' }) },
        acp: { getState: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1'])) }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockRejectedValue(new Error('prompt rejected'))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue selected branch',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
  })

  it('keeps branch reset retryable when Electron reports an authentication failure', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({ ...session, branchContextResetRequired: true }))
    }))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        notebook: { shutdown: vi.fn().mockResolvedValue({ status: 'shutdown' }) }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'acp:reset-session-context': Error: Authentication required"
          )
        ),
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue selected branch',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    await flushRuntimeTasks()

    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
    expect(useWorkspaceOperationErrors.getState().errors['transport-session-1']).toBe(
      'Agent session resume failed: Authentication required'
    )
  })

  it('adopts a model-only Session target before resetting a selected Branch', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Original branch turn',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentConfiguration: {
        providerId: 'provider-1',
        model: 'old-model',
        reasoningEffort: 'default'
      }
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        notebook: { shutdown: vi.fn().mockResolvedValue({ status: 'shutdown' }) }
      }
    })
    const agentConfiguration = {
      providerId: 'provider-1',
      model: 'new-model',
      reasoningEffort: 'high'
    } as const
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project',
      frameworkId: 'codex',
      backendId: 'codex:provider-1',
      contextReset: true
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession,
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue selected branch',
      cwd: '/workspace/project',
      projectId: 'project-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'new-model',
      agentConfiguration
    })

    expect(resumeSession).toHaveBeenCalledWith(
      'transport-session-1',
      '/workspace/project',
      'project-1',
      'ask',
      'codex',
      'codex:provider-1',
      undefined,
      undefined,
      undefined,
      undefined,
      { frameworkId: 'codex', ...agentConfiguration },
      true
    )
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('keeps uploaded image references in Branch replay for a text-only model', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Inspect this upload',
      attachments: [
        {
          id: 'upload-1',
          sessionId: 'transport-session-1',
          name: 'figure.png',
          originalName: 'figure.png',
          path: 'upload-version:upload-version-1',
          mimeType: 'image/png',
          size: 12,
          versionId: 'upload-version-1',
          versionNumber: 1
        }
      ],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        branchContextResetRequired: true
      }))
    }))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        notebook: { shutdown: vi.fn().mockResolvedValue({ status: 'shutdown' }) }
      }
    })
    const runtime = {
      state: createSnapshot(['transport-session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-1',
      text: 'Continue selected branch',
      cwd: '/workspace/project',
      projectId: 'project-1',
      supportsImageInput: false
    })
    await flushRuntimeTasks()

    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual([
      expect.objectContaining({ id: 'upload-1', versionId: 'upload-version-1' })
    ])
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBeFalsy()
  })

  it('shows a new conversation prompt before ACP session creation resolves', async () => {
    let resolveCreatedSession!: (value: { sessionId: string; cwd?: string }) => void
    const createdSession = new Promise<{ sessionId: string; cwd?: string }>((resolve) => {
      resolveCreatedSession = resolve
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(() => createdSession),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const sent = await sendWorkspaceMessage(runtime, {
      text: 'Help me inspect this notebook',
      cwd: '/workspace/project',
      agentModel: 'model-used-by-run'
    })

    expect(runtime.createSession).toHaveBeenCalledWith(
      '/workspace/project',
      undefined,
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: sent?.sessionId,
      isPending: true,
      agentModel: 'model-used-by-run',
      status: 'running',
      messages: [
        expect.objectContaining({
          id: sent?.messageId,
          role: 'user',
          content: 'Help me inspect this notebook'
        })
      ]
    })

    resolveCreatedSession({
      sessionId: 'transport-session-1',
      cwd: '/workspace/project'
    })
    await Promise.resolve()
    await Promise.resolve()

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-1',
      isPending: false,
      agentModel: 'model-used-by-run',
      messages: [
        expect.objectContaining({
          id: sent?.messageId,
          content: 'Help me inspect this notebook'
        })
      ]
    })
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'transport-session-1',
      'Help me inspect this notebook',
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.objectContaining({
        rootFrameId: 'root-frame-transport-session-1',
        agentFrameId: 'root-frame-transport-session-1',
        messageBranchId: 'message-branch-transport-session-1',
        runtimeSegmentId: 'runtime-segment-transport-session-1',
        promptMessageId: expect.any(String)
      }),
      false,
      undefined,
      true
    )
  })

  it.each([
    'new',
    'existing',
    'new-notification',
    'cancel-upload',
    'cancel-link',
    'cancel-link-error',
    'cancel-rollback-error',
    'cancel-superseded'
  ] as const)(
    'preserves Reading PDF admission through Main persistence: %s',
    async (sessionKind) => {
      vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000)
      const staged = createAttachment({
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        mimeType: 'application/pdf'
      })
      const finalized = createAttachment({
        ...staged,
        sessionId: 'transport-session-1',
        versionId: 'pdf-version-1',
        versionNumber: 1,
        checksum: 'a'.repeat(64),
        path: 'upload-version:project-1/transport-session-1/pdf-version-1'
      })
      const pdfContext: SessionPdfContext = {
        version: 1,
        bindings: [
          {
            version: 1,
            bindingId: 'binding-1',
            sourceKind: 'upload-version',
            sourceFileId: staged.id,
            sourceVersionId: finalized.versionId!,
            sourceSessionId: finalized.sessionId,
            name: staged.name,
            mimeType: 'application/pdf',
            sizeBytes: staged.size,
            checksum: 'a'.repeat(64),
            linkedAt: 1
          }
        ]
      }
      let durable: PersistedChatSession | undefined
      const preparationReached = createDeferred<void>()
      const continuePreparation = createDeferred<void>()
      let failRollback = sessionKind === 'cancel-rollback-error'
      const persistence = new SessionPersistenceStateOwner({
        repository: {
          loadSessionWithDiagnostics: async () =>
            durable
              ? { status: 'found', session: structuredClone(durable) }
              : { status: 'missing' },
          saveSession: async (candidate) => {
            durable = { ...structuredClone(candidate), revision: (durable?.revision ?? 0) + 1 }
            return structuredClone(durable)
          }
        },
        fileIndex: { syncSession: vi.fn(async () => []) },
        assertMutable: vi.fn(),
        notifyFilesChanged: vi.fn(),
        notifyRuntimeContextSessionUpdated: vi.fn((session) => {
          if (sessionKind === 'new-notification')
            useSessionStore.getState().upsertPersistedSession(session)
        }),
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
      if (sessionKind === 'existing') {
        durable = materializeSessionConversationGraph({
          id: 'transport-session-1',
          projectId: 'project-1',
          title: 'Reading',
          cwd: '/workspace/project',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1,
          runtimeTranscriptOwner: 'main'
        })
        useSessionStore.getState().hydrateSessions([durable])
      }
      vi.stubGlobal('window', {
        api: {
          uploads: {
            finalizeSession: vi.fn(async () => {
              if (sessionKind === 'cancel-upload') {
                preparationReached.resolve()
                await continuePreparation.promise
              }
              return [finalized]
            })
          },
          sessions: {
            saveSession: (candidate: PersistedChatSession, options?: SaveSessionOptions) => {
              if (
                failRollback &&
                options?.conversationCommands?.some(({ kind }) => kind === 'rollback-prompt')
              )
                return Promise.reject(new Error('Rollback write failed'))
              return persistence.saveSession(
                candidate,
                sanitizeRendererSaveSessionOptions(options, candidate)
              )
            },
            loadOne: async () => durable && structuredClone(durable),
            filterPdfContextCandidates: vi.fn().mockResolvedValue({
              sources: [],
              pendingAttachmentIds: [staged.id]
            }),
            linkPdfContext: async (request: {
              projectId: string
              sessionId: string
              expectedRevision: number
            }) => {
              if (
                sessionKind === 'cancel-link' ||
                sessionKind === 'cancel-link-error' ||
                sessionKind === 'cancel-rollback-error' ||
                sessionKind === 'cancel-superseded'
              ) {
                preparationReached.resolve()
                await continuePreparation.promise
                if (sessionKind === 'cancel-link-error') throw new Error('PDF linking failed')
              }
              return persistence.patchRuntimeContext({ ...request, patch: { pdfContext } })
            }
          }
        }
      })
      const runtime = {
        state: createSnapshot(sessionKind === 'existing' ? ['transport-session-1'] : []),
        createSession: vi.fn().mockResolvedValue({
          sessionId: 'transport-session-1',
          cwd: '/workspace/project'
        }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        cancel: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const sending = sendWorkspaceMessage(
        runtime,
        {
          sessionId: sessionKind === 'existing' ? 'transport-session-1' : undefined,
          text: 'Summarize the full paper',
          attachments: [staged],
          pendingPdfContextAttachmentIds: [staged.id],
          cwd: '/workspace/project',
          projectId: 'project-1'
        },
        {
          awaitPendingPreparation: true,
          onSessionBound: () => {
            if (sessionKind !== 'new-notification') return
            // A saver can observe the new canonical identity synchronously at binding.
            const source = useSessionStore
              .getState()
              .sessions.find(({ id }) => id === 'transport-session-1')!
            expect(source.messages.at(-1)?.pdfContext?.bindings).toEqual(pdfContext.bindings)
          },
          flushPersistence: async () => {
            const source = useSessionStore
              .getState()
              .sessions.find(({ id }) => id === 'transport-session-1')
            if (source) await saveSessionInOrder(toPersistedSession(source))
          }
        }
      )
      if (sessionKind.startsWith('cancel-')) {
        await preparationReached.promise
        const pending = useSessionStore.getState().sessions.find(({ isPending }) => isPending)!
        expect(durable?.promptPreparation).toBeDefined()
        await cancelWorkspaceRun(runtime, pending.id)
        const replacement =
          sessionKind === 'cancel-superseded'
            ? useSessionStore.getState().appendUserMessage({
                sessionId: pending.id,
                content: 'A newer request',
                cwd: '/workspace/project',
                projectId: 'project-1'
              })
            : undefined
        continuePreparation.resolve()
        await sending
        await flushRuntimeTasks()
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
        expect(runtime.cancel).not.toHaveBeenCalled()
        if (sessionKind === 'cancel-rollback-error') {
          expect(durable?.promptPreparation).toBeDefined()
          expect(
            useWorkspaceOperationErrors.getState().errors['transport-session-1']
          ).toBeUndefined()
          failRollback = false
          await cancelWorkspaceRun(runtime, 'transport-session-1')
          expect(runtime.cancel).not.toHaveBeenCalled()
        }
        expect(durable?.promptPreparation).toBeUndefined()
        expect(durable?.activeRun).toBeUndefined()
        expect(durable?.messages).toEqual([])
        if (replacement) {
          expect(
            useSessionStore.getState().sessions.find(({ id }) => id === pending.id)
          ).toMatchObject({
            activeRun: { promptMessageId: replacement.messageId }
          })
          return
        }
        // Stop binds an already prepared upload owner before restoring its retry draft.
        expect(
          useSessionStore.getState().sessions.find(({ id }) => id === 'transport-session-1')
        ).toMatchObject({ isPending: false, status: 'idle', activeRun: undefined })
        return
      }
      const sent = await sending
      expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(durable?.runtimeContext?.pdfContext).toEqual(pdfContext)
      expect(
        useSessionStore.getState().sessions.find(({ id }) => id === sent!.sessionId)?.runtimeContext
          ?.pdfContext
      ).toEqual(pdfContext)
      // Keep the renderer send, Main command sanitization/persistence, and public reader real.
      // Only provider execution, repository I/O, upload resolution and PDF extraction are doubles.
      const text = '--- Page 1 ---\nStudy methods.\n--- Page 2 ---\nStudy findings.'
      vi.mocked(extractPdfText).mockResolvedValue({ text, pageCount: 2, truncated: false })
      const reader = new LiteratureDocumentReader({
        storageRoot: '/unused-sequential-reader',
        sessions: { loadSessionForContinuation: async () => structuredClone(durable!) },
        sources: {
          resolveVersion: vi.fn(async () => ({
            sourceKind: 'upload-version' as const,
            sourceFileId: staged.id,
            sourceVersionId: finalized.versionId!,
            sourceSessionId: finalized.sessionId,
            filename: staged.name,
            contentType: 'application/pdf',
            sizeBytes: staged.size,
            checksum: 'a'.repeat(64),
            path: finalized.path
          }))
        }
      })
      await expect(
        reader.readCurrent({
          projectId: 'project-1',
          sessionId: 'transport-session-1',
          promptMessageId: sent!.messageId,
          input: { documentId: 'binding-1' }
        })
      ).resolves.toMatchObject({
        scope: 'full-document',
        document: { id: 'binding-1', name: 'paper.pdf' },
        passage: { text },
        nextCursor: null
      })
    }
  )

  it.each([false, true])(
    'links staged and immutable PDFs atomically before the first Session prompt (prose areas: %s)',
    async (withProseAreas) => {
      const stagedPdf = createAttachment({
        id: 'pdf-upload-1',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/uploads/.pending/paper.pdf',
        mimeType: 'application/pdf'
      })
      const finalizedPdf = createAttachment({
        ...stagedPdf,
        sessionId: 'transport-session-1',
        path: 'upload-version:project-1/transport-session-1/pdf-version-1',
        versionId: 'pdf-version-1',
        versionNumber: 1,
        checksum: 'a'.repeat(64)
      })
      const pdfContext: SessionPdfContext = {
        version: 1,
        bindings: [
          {
            version: 1,
            bindingId: 'binding-1',
            sourceKind: 'upload-version',
            sourceFileId: stagedPdf.id,
            sourceVersionId: finalizedPdf.versionId!,
            sourceSessionId: 'transport-session-1',
            name: 'paper.pdf',
            mimeType: 'application/pdf',
            sizeBytes: stagedPdf.size,
            checksum: 'a'.repeat(64),
            linkedAt: 1
          },
          {
            version: 1,
            bindingId: 'binding-2',
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-2',
            sourceVersionId: 'artifact-version-2',
            sourceSessionId: 'source-session-2',
            name: 'library-paper.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 84,
            checksum: 'b'.repeat(64),
            linkedAt: 2
          }
        ]
      }
      const region = { page: 2, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
      const proseRegionsByBindingId = withProseAreas
        ? { 'binding-1': [region], 'binding-2': [{ ...region, page: 3 }] }
        : undefined
      const readingPosition = { pageNumber: 3, pageCount: 14 }
      const saveSession = vi.fn(
        async (session: PersistedChatSession, options?: SaveSessionOptions) =>
          acknowledgeTestSessionCommands(
            {
              ...session,
              runtimeContext: {
                ...(session.runtimeContext ?? { version: 1 as const }),
                revision: 3
              }
            },
            options
          )
      )
      const linkPdfContext = vi.fn().mockResolvedValue({
        version: 1,
        revision: 1,
        pdfContext
      })
      vi.stubGlobal('window', {
        api: {
          uploads: { finalizeSession: vi.fn().mockResolvedValue([finalizedPdf]) },
          sessions: {
            saveSession,
            linkPdfContext,
            filterPdfContextCandidates: vi.fn().mockResolvedValue({
              sources: [
                {
                  sourceKind: 'artifact-version',
                  sourceFileId: 'artifact-2',
                  sourceVersionId: 'artifact-version-2'
                }
              ],
              pendingAttachmentIds: [stagedPdf.id]
            })
          }
        }
      })
      const runtime = {
        state: createSnapshot(),
        createSession: vi.fn().mockResolvedValue({
          sessionId: 'transport-session-1',
          cwd: '/workspace/project'
        }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
      }
      const onPdfContextLinked = vi.fn()
      const evidence = {
        id: 'first-pdf-evidence',
        kind: 'pdf' as const,
        target: 'agent' as const,
        source: {
          kind: 'artifact-version' as const,
          projectId: 'project-1',
          sessionId: 'source-session-2',
          versionId: 'artifact-version-2',
          name: 'library-paper.pdf',
          path: 'artifact-version:project-1/source-session-2/artifact-2/artifact-version-2',
          checksum: 'b'.repeat(64)
        },
        selector: {
          kind: 'text' as const,
          pageNumber: 1,
          exact: 'Selected before the first message',
          position: { start: 0, end: 33 },
          quads: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.02 }],
          extractorVersion: 'pdfjs-5.4.624'
        }
      }

      const sent = await sendWorkspaceMessage(
        runtime,
        {
          text: 'Read this paper',
          annotations: [evidence],
          attachments: [stagedPdf],
          pendingPdfContextAttachmentIds: [stagedPdf.id],
          pendingPdfContextVersions: [
            {
              sourceKind: 'artifact-version',
              sourceFileId: 'artifact-2',
              sourceVersionId: 'artifact-version-2'
            }
          ],
          ...(withProseAreas
            ? {
                pdfProseReadingSelections: [
                  { source: { attachmentId: stagedPdf.id }, proseRegions: [region] },
                  {
                    source: {
                      sourceKind: 'artifact-version' as const,
                      sourceVersionId: 'artifact-version-2',
                      sourceFileId: 'artifact-2'
                    },
                    proseRegions: [{ ...region, page: 3 }]
                  }
                ]
              }
            : {}),
          pdfReadingPosition: readingPosition,
          pdfReadingPositionSource: { attachmentId: stagedPdf.id },
          cwd: '/workspace/project',
          projectId: 'project-1'
        },
        { onPdfContextLinked }
      )
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())

      expect(runtime.createSession).toHaveBeenCalledWith(
        '/workspace/project',
        'project-1',
        'ask',
        undefined,
        undefined,
        true,
        true,
        undefined
      )
      expect(linkPdfContext).toHaveBeenCalledWith({
        projectId: 'project-1',
        sessionId: 'transport-session-1',
        expectedRevision: 3,
        sources: [
          {
            sourceKind: 'upload-version',
            sourceFileId: 'pdf-upload-1',
            sourceVersionId: 'pdf-version-1'
          },
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-2',
            sourceVersionId: 'artifact-version-2'
          }
        ],
        excludeSinglePage: true
      })
      expect(runtime.sendPrompt.mock.calls[0]?.[4]).toEqual([
        expect.objectContaining({
          id: stagedPdf.id,
          source: 'upload',
          versionId: 'pdf-version-1'
        }),
        expect.objectContaining({
          id: 'artifact-2',
          source: 'artifact',
          versionId: 'artifact-version-2'
        })
      ])
      const session = useSessionStore.getState().sessions[0]
      expect(session.runtimeContext?.revision).toBe(3)
      expect(
        session.messages.find((message) => message.id === sent?.messageId)?.annotations
      ).toEqual([evidence])
      expect(runtime.sendPrompt.mock.calls[0]?.[1]).toContain(evidence.selector.exact)
      expect(
        session.messages.find((message) => message.id === sent?.messageId)?.pdfContext
      ).toEqual({
        ...pdfContext,
        activeBindingId: 'binding-1',
        readingPosition,
        ...(proseRegionsByBindingId ? { proseRegionsByBindingId } : {})
      })
      expect(onPdfContextLinked).toHaveBeenCalledWith('transport-session-1', {
        ...pdfContext,
        activeBindingId: 'binding-1',
        readingPosition,
        ...(proseRegionsByBindingId ? { proseRegionsByBindingId } : {})
      })
      expect(
        saveSession.mock.calls.filter(([, options]) =>
          options?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt')
        )
      ).toHaveLength(1)
      expect(
        saveSession.mock.calls.filter(([, options]) =>
          options?.conversationCommands?.some(({ kind }) => kind === 'start-run')
        )
      ).toHaveLength(1)
    }
  )

  it('does not provision Literature when every staged PDF candidate is single-page', async () => {
    const stagedPdf = createAttachment({
      id: 'single-page-pdf',
      name: 'one-page.pdf',
      originalName: 'one-page.pdf',
      path: '/uploads/.pending/one-page.pdf',
      mimeType: 'application/pdf'
    })
    const finalizedPdf = createAttachment({
      ...stagedPdf,
      sessionId: 'transport-session-1',
      path: 'upload-version:project-1/transport-session-1/single-page-version',
      versionId: 'single-page-version'
    })
    const linkPdfContext = vi.fn()
    const filterPdfContextCandidates = vi.fn().mockResolvedValue({
      sources: [],
      pendingAttachmentIds: []
    })
    vi.stubGlobal('window', {
      api: {
        uploads: { finalizeSession: vi.fn().mockResolvedValue([finalizedPdf]) },
        sessions: { ...createSessionPolicyApi(), filterPdfContextCandidates, linkPdfContext }
      }
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Describe this file',
      attachments: [stagedPdf],
      pendingPdfContextAttachmentIds: [stagedPdf.id],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())

    expect(filterPdfContextCandidates).toHaveBeenCalledWith({
      projectId: 'project-1',
      sources: [],
      pendingAttachments: [
        {
          attachmentId: stagedPdf.id,
          path: stagedPdf.path,
          name: stagedPdf.name,
          mimeType: stagedPdf.mimeType
        }
      ]
    })
    expect(runtime.createSession).toHaveBeenCalledWith(
      '/workspace/project',
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
    expect(linkPdfContext).not.toHaveBeenCalled()
  })

  it('notifies Session bind so first-turn overflow can keep the admitted target', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }
    const onSessionBound = vi.fn()

    const sent = await sendWorkspaceMessage(
      runtime,
      {
        text: 'Help me inspect this notebook',
        cwd: '/workspace/project'
      },
      { onSessionBound }
    )
    await vi.waitFor(() => expect(onSessionBound).toHaveBeenCalledTimes(1))

    expect(sent?.sessionId).toBeDefined()
    expect(sent?.sessionId).not.toBe('transport-session-1')
    expect(onSessionBound).toHaveBeenCalledWith(sent?.sessionId, 'transport-session-1')
  })

  it('persists enabled Compute Hosts before dispatching a new Session prompt', async () => {
    const persisted = createDeferred<PersistedChatSession>()
    const saveSession = vi.fn(
      async (session: PersistedChatSession, options?: SaveSessionOptions) => {
        void session
        return acknowledgeTestSessionCommands(await persisted.promise, options)
      }
    )
    vi.stubGlobal('window', { api: { sessions: { saveSession } } })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Inspect the cluster',
      cwd: '/workspace/project',
      projectId: 'project-1',
      enabledComputeHosts: ['ssh:cluster']
    })

    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
    expect(saveSession.mock.calls[0]?.[0]).toMatchObject({
      id: 'transport-session-1',
      enabledComputeHosts: ['ssh:cluster']
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    persisted.resolve(saveSession.mock.calls[0]![0])
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
  })

  it('materializes a denied new Session and confirms policy authority before dispatch', async () => {
    const materialized = createDeferred<PersistedChatSession>()
    const authorized = createDeferred<PersistedChatSession>()
    const saveSession = vi.fn(
      async (session: PersistedChatSession, options?: SaveSessionOptions) => {
        void session
        return acknowledgeTestSessionCommands(await materialized.promise, options)
      }
    )
    const setDelegationPolicy = vi.fn(() => authorized.promise)
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, setDelegationPolicy } }
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-denied',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-denied']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Work without creating Subagents',
      cwd: '/workspace/project',
      projectId: 'project-1',
      delegationPolicy: 'deny'
    })

    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
    expect(saveSession.mock.calls[0]?.[0]).toMatchObject({
      id: 'transport-session-denied',
      delegationPolicy: 'allow'
    })
    expect(setDelegationPolicy).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    materialized.resolve(saveSession.mock.calls[0]![0])
    await vi.waitFor(() => expect(setDelegationPolicy).toHaveBeenCalledOnce())
    expect(setDelegationPolicy).toHaveBeenCalledWith(
      'project-1',
      'transport-session-denied',
      'deny'
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    authorized.resolve({
      ...saveSession.mock.calls[0]![0],
      revision: 2,
      delegationPolicy: 'deny'
    })
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-denied',
      revision: 2,
      delegationPolicy: 'deny'
    })
  })

  it('materializes an explicit allow projection before a new Session prompt', async () => {
    const persisted = createDeferred<PersistedChatSession>()
    const saveSession = vi.fn(
      async (session: PersistedChatSession, options?: SaveSessionOptions) => {
        void session
        return acknowledgeTestSessionCommands(await persisted.promise, options)
      }
    )
    const setDelegationPolicy = vi.fn(async () => ({
      ...saveSession.mock.calls[0]![0],
      revision: 2,
      delegationPolicy: 'allow' as const
    }))
    vi.stubGlobal('window', { api: { sessions: { saveSession, setDelegationPolicy } } })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-allowed',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-allowed']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Work with optional delegation',
      cwd: '/workspace/project',
      projectId: 'project-1',
      delegationPolicy: 'allow'
    })

    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
    expect(saveSession.mock.calls[0]?.[0]).toMatchObject({ delegationPolicy: 'allow' })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    persisted.resolve(saveSession.mock.calls[0]![0])
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(setDelegationPolicy).toHaveBeenCalledWith(
      'project-1',
      'transport-session-allowed',
      'allow'
    )
  })

  it('confirms an inherited denied Message Branch before dispatch without a caller override', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('source-session')
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDelegationPolicyAuthority({
      ...toPersistedSession(source),
      revision: 2,
      delegationPolicy: 'deny',
      updatedAt: source.updatedAt + 1
    })
    let materialized!: PersistedChatSession
    const saveSession = vi.fn(
      async (session: PersistedChatSession, options?: SaveSessionOptions) => {
        materialized = session
        return acknowledgeTestSessionCommands(await session, options)
      }
    )
    const setDelegationPolicy = vi.fn(async () => ({
      ...materialized,
      revision: (materialized.revision ?? 0) + 1,
      delegationPolicy: 'deny' as const
    }))
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, setDelegationPolicy } }
    })
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const sent = await sendWorkspaceMessage(
      runtime,
      {
        branchSourceSessionId: 'source-session',
        text: 'Try a different interpretation'
      },
      { awaitPendingPreparation: true }
    )

    expect(sent?.sessionId).toBe('branched-runtime-session')
    expect(
      saveSession.mock.calls.map(
        ([, options]) => options?.conversationCommands?.map(({ kind }) => kind) ?? []
      )
    ).toEqual([[], ['prepare-prompt'], ['append-user', 'start-run']])
    expect(saveSession.mock.calls[0]?.[0]).toMatchObject({ delegationPolicy: 'allow' })
    expect(setDelegationPolicy).toHaveBeenCalledWith(
      'project-1',
      'branched-runtime-session',
      'deny'
    )
    expect(setDelegationPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.sendPrompt.mock.invocationCallOrder[0]
    )
  })

  it('persists an explicit denied Message Branch override from an allowed source', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1',
      delegationPolicy: 'allow'
    })
    useSessionStore.getState().finishRun('source-session')
    const policyApi = createSessionPolicyApi()
    vi.stubGlobal('window', { api: { sessions: policyApi } })
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const sent = await sendWorkspaceMessage(
      runtime,
      {
        branchSourceSessionId: 'source-session',
        text: 'Try a different interpretation',
        delegationPolicy: 'deny'
      },
      { awaitPendingPreparation: true }
    )

    expect(sent).toBeDefined()
    expect(policyApi.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ delegationPolicy: 'allow' })
    )
    expect(policyApi.setDelegationPolicy).toHaveBeenCalledWith(
      'project-1',
      'branched-runtime-session',
      'deny'
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      delegationPolicy: 'deny',
      delegationPolicyAuthorityPending: undefined
    })
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it.each<readonly [string, AgentFrameworkId, string]>([
    ['Claude Code', 'claude-code', 'claude-code:anthropic'],
    ['OpenCode', 'opencode', 'opencode:provider-1'],
    ['Codex Responses', 'codex', 'codex:responses-provider'],
    ['Codex Bridge', 'codex', 'codex:bridge-provider'],
    ['CodeBuddy', 'codebuddy', 'codebuddy:provider-1']
  ])(
    'keeps one visible row while %s publishes a seed before pending binding',
    async (_path, frameworkId, backendId) => {
      const api = createSessionPolicyApi()
      const save = api.saveSession
      let sawSeed = false
      api.saveSession = vi.fn(
        async (session: PersistedChatSession, options?: SaveSessionOptions) => {
          const authority = await save(session, options)
          useSessionStore.getState().upsertPersistedSession(authority)
          const sessions = useSessionStore.getState().sessions
          const pending = sessions.find((candidate) => candidate.isPending)
          if (pending) {
            sawSeed = true
            expect(pending.pendingBindingSessionId).toBe(session.id)
            expect(sessions.some((candidate) => candidate.id === session.id)).toBe(true)
            expect(visibleProjectSessions(sessions, 'project-1')).toEqual([pending])
          }
          expect(authority).not.toHaveProperty('pendingBindingSessionId')
          return authority
        }
      )
      vi.stubGlobal('window', { api: { sessions: api } })
      const runtime = {
        state: createSnapshot(),
        createSession: vi.fn().mockResolvedValue({
          sessionId: 'bound-session',
          cwd: '/workspace/project',
          backendId,
          frameworkId
        }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['bound-session']))
      }
      const sent = await sendWorkspaceMessage(
        runtime,
        {
          text: 'hello',
          cwd: '/workspace/project',
          projectId: 'project-1',
          agentFrameworkId: frameworkId
        },
        { awaitPendingPreparation: true }
      )
      expect(sawSeed).toBe(true)
      expect(sent?.sessionId).toBe('bound-session')
      expect(visibleProjectSessions(useSessionStore.getState().sessions, 'project-1')).toHaveLength(
        1
      )
      expect(useSessionStore.getState().sessions[0].pendingBindingSessionId).toBeUndefined()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it('releases a seed binding if Stop arrives during the seed save', async () => {
    const api = createSessionPolicyApi()
    const save = api.saveSession
    api.saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) => {
      const authority = await save(session, options)
      useSessionStore.getState().upsertPersistedSession(authority)
      const pending = useSessionStore.getState().sessions.find((candidate) => candidate.isPending)!
      useSessionStore.getState().finishRun(pending.id)
      return authority
    })
    vi.stubGlobal('window', { api: { sessions: api } })
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'stopped-seed', cwd: '/workspace/project' }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    await sendWorkspaceMessage(
      runtime,
      {
        text: 'hello',
        cwd: '/workspace/project',
        projectId: 'project-1'
      },
      { awaitPendingPreparation: true }
    )
    const sessions = useSessionStore.getState().sessions
    expect(sessions.find((session) => session.isPending)?.pendingBindingSessionId).toBeUndefined()
    expect(
      visibleProjectSessions(sessions, 'project-1').some((session) => session.id === 'stopped-seed')
    ).toBe(false)
    expect(api.deleteSession).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'stopped-seed'
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('releases the pending row binding when saving its seed fails', async () => {
    const api = createSessionPolicyApi()
    api.saveSession = vi.fn().mockRejectedValue(new Error('Seed could not be saved'))
    vi.stubGlobal('window', { api: { sessions: api } })
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'failed-seed', cwd: '/workspace/project' }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    await sendWorkspaceMessage(
      runtime,
      {
        text: 'hello',
        cwd: '/workspace/project',
        projectId: 'project-1'
      },
      { awaitPendingPreparation: true }
    )
    const pending = useSessionStore.getState().sessions.find((session) => session.isPending)!
    expect(pending).toBeDefined()
    expect(pending.pendingBindingSessionId).toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('forwards a setup capability when creating its new runtime Session', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Set up WSL2',
      cwd: '/workspace/project',
      projectId: 'project-1',
      setupSessionToken: 'setup-token-1'
    })

    expect(runtime.createSession).toHaveBeenCalledWith(
      '/workspace/project',
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      'setup-token-1'
    )
  })

  it('reports a denied new Session preparation failure without dispatching its prompt', async () => {
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    const setDelegationPolicy = vi.fn().mockRejectedValue(new Error('Policy authority unavailable'))
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, setDelegationPolicy } }
    })
    const deleteSession = vi.fn().mockResolvedValue(createSnapshot())
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-denied',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      deleteSession,
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-denied']))
    }

    const sent = await sendWorkspaceMessage(
      runtime,
      {
        text: 'Work without creating Subagents',
        cwd: '/workspace/project',
        projectId: 'project-1',
        delegationPolicy: 'deny'
      },
      { awaitPendingPreparation: true }
    )

    expect(sent).toBeUndefined()
    await flushRuntimeTasks()
    expect(deleteSession).toHaveBeenCalledWith('transport-session-denied')
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      delegationPolicy: 'allow'
    })

    runtime.state = createSnapshot(['transport-session-denied'])

    const retried = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-denied',
      text: 'Retry without creating Subagents',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(retried).toBeDefined()
    expect(setDelegationPolicy).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBeUndefined()
  })

  it('confirms denied authority before PDF linking and keeps retry fail-closed after link failure', async () => {
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    const setDelegationPolicy = createSessionPolicyApi().setDelegationPolicy
    const linkPdfContext = vi.fn().mockRejectedValue(new SessionSizeLimitError())
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession,
          setDelegationPolicy,
          linkPdfContext,
          filterPdfContextCandidates: vi.fn().mockResolvedValue({
            sources: [{ sourceKind: 'artifact-version', sourceVersionId: 'version-1' }],
            pendingAttachmentIds: []
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-pdf-denied',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-pdf-denied']))
    }
    const onSessionSizeLimit = vi.fn()

    const sent = await sendWorkspaceMessage(
      runtime,
      {
        text: 'Read without creating Subagents',
        cwd: '/workspace/project',
        projectId: 'project-1',
        delegationPolicy: 'deny',
        pendingPdfContextVersions: [
          {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceVersionId: 'version-1'
          }
        ]
      },
      { awaitPendingPreparation: true, onSessionSizeLimit }
    )

    expect(sent).toBeUndefined()
    expect(setDelegationPolicy).toHaveBeenCalledWith(
      'project-1',
      'transport-session-pdf-denied',
      'deny'
    )
    expect(setDelegationPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      linkPdfContext.mock.invocationCallOrder[0]
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      delegationPolicy: 'deny',
      status: 'idle'
    })
    expect(useSessionStore.getState().sessions[0].delegationPolicyAuthorityPending).toBeUndefined()
    expect(useWorkspaceOperationErrors.getState().errors['transport-session-pdf-denied']).toContain(
      'persistence limit'
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(onSessionSizeLimit).toHaveBeenCalledWith('transport-session-pdf-denied')

    runtime.state = createSnapshot(['transport-session-pdf-denied'])
    await flushRuntimeTasks()
    const retried = await sendWorkspaceMessage(runtime, {
      sessionId: 'transport-session-pdf-denied',
      text: 'Retry the reading',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })

    expect(retried).toBeDefined()
    expect(setDelegationPolicy).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBeUndefined()
  })

  it('deletes a new runtime Session when enabled Compute Host persistence fails', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession: vi.fn().mockRejectedValue(new Error('Session write failed'))
        }
      }
    })
    const deleteSession = vi.fn().mockResolvedValue(createSnapshot())
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      deleteSession,
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Inspect the cluster',
      cwd: '/workspace/project',
      projectId: 'project-1',
      enabledComputeHosts: ['ssh:cluster']
    })

    await flushRuntimeTasks()
    expect(deleteSession).toHaveBeenCalledWith('transport-session-1')
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      activeRun: undefined
    })
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBe('Session write failed')
  })

  it('retains Plan first while a new Session waits for ACP creation', async () => {
    const created = createDeferred<{ sessionId: string; cwd?: string }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(() => created.promise),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Plan the analysis',
      cwd: '/workspace/project',
      turnIntent: 'plan-first'
    })
    created.resolve({ sessionId: 'transport-session-1', cwd: '/workspace/project' })
    await flushRuntimeTasks()

    expect(runtime.sendPrompt.mock.calls[0]?.[11]).toBe('plan-first')
  })

  it('creates and selects a branched Session before replaying its active history into a fresh ACP session', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'The original analysis is complete.'
    })
    useSessionStore.getState().finishRun('source-session')
    const sourceBeforeBranch = useSessionStore.getState().sessions[0]
    const created = createDeferred<{ sessionId: string; cwd?: string }>()
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn(() => created.promise),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const branched = await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Try a different interpretation',
      cwd: '/ignored-by-source-snapshot',
      projectId: 'wrong-project',
      turnIntent: 'plan-first'
    })

    expect(branched).toBeDefined()
    expect(runtime.createSession).toHaveBeenCalledWith(
      '/workspace/project',
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
    expect(useSessionStore.getState().selectedSessionId).toBe(branched?.sessionId)
    expect(useSessionStore.getState().sessions).toHaveLength(2)
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === 'source-session')
    ).toEqual(sourceBeforeBranch)
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === branched?.sessionId)
    ).toMatchObject({
      id: branched?.sessionId,
      isPending: true,
      title: 'Try a different interpretation',
      messages: [
        expect.objectContaining({ content: 'Inspect the original data' }),
        expect.objectContaining({ content: 'The original analysis is complete.' }),
        expect.objectContaining({ content: 'Try a different interpretation' })
      ]
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    created.resolve({ sessionId: 'branched-runtime-session', cwd: '/workspace/project' })
    await flushRuntimeTasks()

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(useSessionStore.getState().selectedSessionId).toBe('branched-runtime-session')
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'branched-runtime-session',
      'Try a different interpretation',
      [],
      undefined,
      undefined,
      expect.stringContaining('Inspect the original data'),
      [],
      [],
      undefined,
      expect.objectContaining({ promptMessageId: branched?.messageId }),
      true,
      'plan-first',
      true
    )
  })

  it('relinks the captured PDF context before dispatching a branched Session', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the paper',
      cwd: '/workspace/project',
      projectId: 'project-1',
      delegationPolicy: 'deny'
    })
    useSessionStore.getState().finishRun('source-session')
    const pdfContext: MessagePdfContextSnapshot = {
      version: 1,
      proseRegionsByBindingId: {
        'source-binding': [{ page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }]
      },
      bindings: [
        {
          version: 1,
          bindingId: 'source-binding',
          sourceKind: 'artifact-version',
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session',
          name: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }
    const branchedPdfContext: SessionPdfContext = {
      version: 1,
      bindings: [{ ...pdfContext.bindings[0], bindingId: 'branched-binding' }]
    }
    let materialized!: PersistedChatSession
    const saveSession = vi.fn(
      async (session: PersistedChatSession, options?: SaveSessionOptions) => {
        materialized = {
          ...session,
          runtimeContext: { version: 1 as const, revision: 3 }
        }
        return acknowledgeTestSessionCommands(await materialized, options)
      }
    )
    const setDelegationPolicy = vi.fn(async (_projectId, _sessionId, policy: DelegationPolicy) => ({
      ...materialized,
      revision: (materialized.revision ?? 0) + 1,
      delegationPolicy: policy
    }))
    const linkPdfContext = vi.fn().mockResolvedValue({
      version: 1,
      revision: 4,
      pdfContext: branchedPdfContext
    })
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession,
          setDelegationPolicy,
          linkPdfContext,
          filterPdfContextCandidates: vi.fn().mockResolvedValue({
            sources: [{ sourceKind: 'artifact-version', sourceVersionId: 'version-1' }],
            pendingAttachmentIds: []
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Try a different interpretation',
      pdfContext
    })
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())

    expect(linkPdfContext).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'branched-runtime-session',
      expectedRevision: 3,
      sources: [{ sourceKind: 'artifact-version', sourceVersionId: 'version-1' }],
      excludeSinglePage: true
    })
    expect(
      useSessionStore
        .getState()
        .sessions.find(({ id }) => id === 'branched-runtime-session')
        ?.messages.at(-1)?.pdfContext?.proseRegionsByBindingId
    ).toEqual({ 'branched-binding': pdfContext.proseRegionsByBindingId?.['source-binding'] })
    expect(saveSession.mock.calls.length).toBeGreaterThan(0)
    expect(saveSession.mock.calls[0]?.[0]).toMatchObject({ delegationPolicy: 'allow' })
    expect(runtime.sendPrompt.mock.calls[0]?.[4]).toEqual([
      expect.objectContaining({
        id: 'artifact-1',
        source: 'artifact',
        versionId: 'version-1',
        mimeType: 'application/pdf'
      })
    ])
  })

  it('creates and persists an idle branched Session without sending a prompt', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1',
      delegationPolicy: 'allow'
    })
    const firstAnswer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'The original analysis is complete.'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Continue in the source Session'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'later-stream',
      eventId: 'later-event',
      content: 'Later answer'
    })
    useSessionStore.getState().finishRun('source-session')
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(
        await {
          ...session,
          revision: 4,
          delegationPolicy: 'allow' as const
        },
        options
      )
    )
    const setDelegationPolicy = vi.fn(async () => ({
      ...saveSession.mock.calls[0]![0],
      revision: 5,
      delegationPolicy: 'deny' as const
    }))
    vi.stubGlobal('window', { api: { sessions: { saveSession, setDelegationPolicy } } })
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      deleteSession: vi.fn(),
      sendPrompt: vi.fn()
    }

    const branched = await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      branchSourceMessageId: firstAnswer?.messageId ?? '',
      text: '',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:shared',
      agentModel: 'gpt-5.4',
      delegationPolicy: 'deny',
      specialistId: 'specialist-b'
    })

    expect(branched).toEqual({
      sessionId: 'branched-session',
      messageId: firstAnswer?.messageId
    })
    expect(runtime.createSession).toHaveBeenCalledWith(
      '/workspace/project',
      'project-1',
      'ask',
      'specialist-b',
      undefined,
      true
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(saveSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'branched-session',
        status: 'idle',
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:shared',
        agentModel: 'gpt-5.4',
        specialistId: 'specialist-b',
        delegationPolicy: 'allow',
        pendingHistoryReplay: { kind: 'all' },
        messages: [
          expect.objectContaining({ content: 'Inspect the original data' }),
          expect.objectContaining({ content: 'The original analysis is complete.' })
        ]
      })
    )
    expect(setDelegationPolicy).toHaveBeenCalledWith('project-1', 'branched-session', 'deny')
    expect(useSessionStore.getState().selectedSessionId).toBe('branched-session')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'branched-session',
      revision: 5,
      delegationPolicy: 'deny',
      delegationPolicyAuthorityPending: undefined
    })
  })

  it('rejects a prompt while an idle branched Session is still binding', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    const firstAnswer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'The original analysis is complete.'
    })
    useSessionStore.getState().finishRun('source-session')
    const created = createDeferred<{ sessionId: string; cwd?: string }>()
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    vi.stubGlobal('window', {
      api: {
        sessions: { saveSession, setDelegationPolicy: createSessionPolicyApi().setDelegationPolicy }
      }
    })
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn(() => created.promise),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      deleteSession: vi.fn(),
      sendPrompt: vi.fn()
    }

    const branchPromise = sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      branchSourceMessageId: firstAnswer?.messageId ?? '',
      text: ''
    })
    await vi.waitFor(() => expect(runtime.createSession).toHaveBeenCalledOnce())
    const pending = useSessionStore.getState().sessions.find((session) => session.isPending)
    expect(pending).toBeDefined()
    if (!pending) throw new Error('Expected a pending branched Session')

    const immediateSend = await sendWorkspaceMessage(runtime, {
      sessionId: pending.id,
      text: 'Follow up before binding completes'
    })

    expect(immediateSend).toBeUndefined()
    expect(pending.messages.map((message) => message.content)).toEqual([
      'Inspect the original data',
      'The original analysis is complete.'
    ])
    expect(runtime.createSession).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    created.resolve({ sessionId: 'branched-session', cwd: '/workspace/project' })
    await expect(branchPromise).resolves.toEqual({
      sessionId: 'branched-session',
      messageId: firstAnswer?.messageId
    })
  })

  it.each([
    ['omits', false],
    ['replays', true]
  ] as const)(
    '%s history images based on Vision relay support',
    async (_action, supportsImageRelay) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'source-session',
        content: 'Inspect this chart',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'source-session',
        streamId: 'source-stream',
        eventId: 'source-image-event',
        image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
      })
      useSessionStore.getState().finishRun('source-session')
      const sourceBeforeBranch = useSessionStore.getState().sessions[0]
      const runtime = {
        state: createSnapshot(['source-session']),
        createSession: vi.fn().mockResolvedValue({
          sessionId: 'branched-runtime-session',
          cwd: '/workspace/project'
        }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
      }

      const branched = await sendWorkspaceMessage(runtime, {
        branchSourceSessionId: 'source-session',
        text: 'Try another chart explanation',
        supportsImageInput: false,
        supportsImageRelay
      })

      expect(branched).toBeDefined()
      await flushRuntimeTasks()

      expect(runtime.createSession).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Inspect this chart')
      expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual([])
      expect(runtime.sendPrompt.mock.calls[0]?.[7]).toEqual(
        supportsImageRelay
          ? [expect.objectContaining({ mimeType: 'image/png', data: 'aGVsbG8=' })]
          : []
      )
      expect(
        useSessionStore.getState().sessions.find((session) => session.id === 'source-session')
      ).toEqual(sourceBeforeBranch)
      expect(useSessionStore.getState().selectedSessionId).toBe('branched-runtime-session')
    }
  )

  it('publishes a path-only legacy history upload under the source Session before replay', async () => {
    const finalizedHistory = createAttachment({
      id: 'legacy-upload-1',
      sessionId: 'source-session',
      path: 'upload-version:project-1/source-session/legacy-upload-1/legacy-version-1',
      mimeType: 'image/png',
      versionId: 'legacy-version-1',
      versionNumber: 1
    })
    const finalizeSession = vi.fn().mockResolvedValue([finalizedHistory])
    vi.stubGlobal('window', {
      api: { uploads: { finalizeSession }, sessions: createSessionPolicyApi() }
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect this legacy chart',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session'
          ? {
              ...session,
              messages: session.messages.map((message) => ({
                ...message,
                uploads: [
                  {
                    id: 'legacy-upload-1',
                    sessionId: 'source-session',
                    name: 'legacy.png',
                    originalName: 'legacy.png',
                    path: '/legacy/uploads/source-session/legacy.png',
                    mimeType: 'image/png',
                    size: 12
                  }
                ]
              }))
            }
          : session
      )
    }))
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const branched = await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Try another chart explanation'
    })
    await flushRuntimeTasks()

    expect(branched).toBeDefined()
    expect(finalizeSession).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'source-session',
      attachments: [
        expect.objectContaining({
          id: 'legacy-upload-1',
          sessionId: 'source-session',
          path: '/legacy/uploads/source-session/legacy.png'
        })
      ]
    })
    const source = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'source-session')
    const child = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'branched-runtime-session')
    expect(source?.messages[0].uploads).toEqual([
      expect.objectContaining({ versionId: 'legacy-version-1' })
    ])
    expect(child?.messages[0].uploads).toEqual(source?.messages[0].uploads)
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'branched-runtime-session',
      'Try another chart explanation',
      [],
      undefined,
      undefined,
      expect.stringContaining('Inspect this legacy chart'),
      [finalizedHistory],
      [],
      undefined,
      expect.objectContaining({ promptMessageId: branched?.messageId }),
      true,
      undefined,
      true
    )
  })

  it('does not create or prompt an ACP Session when a pending branch is cancelled during history reconciliation', async () => {
    const stagedHistory = createAttachment({ id: 'history-upload-1', mimeType: 'image/png' })
    const finalizedHistory = createAttachment({
      id: stagedHistory.id,
      sessionId: 'source-session',
      path: 'upload-version:project-1/source-session/history-upload-1/history-version-1',
      mimeType: 'image/png',
      versionId: 'history-version-1',
      versionNumber: 1
    })
    const finalization = createDeferred<UploadedAttachment[]>()
    const finalizeSession = vi.fn(() => finalization.promise)
    vi.stubGlobal('window', {
      api: { uploads: { finalizeSession }, sessions: createSessionPolicyApi() }
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the staged data',
      attachments: [stagedHistory],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('source-session')
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(),
      cancel: vi.fn()
    }

    const branching = sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Continue with the staged data'
    })
    await flushRuntimeTasks()

    const pending = useSessionStore.getState().sessions[0]
    expect(pending).toMatchObject({ isPending: true, status: 'running' })
    await cancelWorkspaceRun(runtime, pending.id)
    expect(runtime.cancel).not.toHaveBeenCalled()

    finalization.resolve([finalizedHistory])
    await expect(branching).resolves.toBeUndefined()
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    expect(runtime.createSession).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: pending.id,
      isPending: true,
      status: 'idle',
      activeRun: undefined
    })
  })

  it('publishes staged branch history under the source Session before replay', async () => {
    const stagedHistory = createAttachment({ id: 'history-upload-1', mimeType: 'image/png' })
    const finalizedHistory = createAttachment({
      id: stagedHistory.id,
      sessionId: 'source-session',
      path: 'upload-version:project-1/source-session/history-upload-1/history-version-1',
      mimeType: 'image/png',
      versionId: 'history-version-1',
      versionNumber: 1
    })
    const finalizeSession = vi.fn().mockResolvedValue([finalizedHistory])
    vi.stubGlobal('window', {
      api: { uploads: { finalizeSession }, sessions: createSessionPolicyApi() }
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the staged data',
      attachments: [stagedHistory],
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('source-session')
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const branched = await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Continue with the staged data'
    })
    await flushRuntimeTasks()

    expect(finalizeSession).toHaveBeenCalledOnce()
    expect(finalizeSession).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'source-session',
      attachments: [stagedHistory]
    })
    const source = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'source-session')
    const child = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'branched-runtime-session')
    expect(source?.messages[0].uploads).toEqual([
      expect.objectContaining({ sessionId: 'source-session', versionId: 'history-version-1' })
    ])
    expect(child?.messages[0].uploads).toEqual(source?.messages[0].uploads)
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'branched-runtime-session',
      'Continue with the staged data',
      [],
      undefined,
      undefined,
      expect.stringContaining('Inspect the staged data'),
      [finalizedHistory],
      [],
      undefined,
      expect.objectContaining({ promptMessageId: branched?.messageId }),
      true,
      undefined,
      true
    )
  })

  it('retries a failed branched Session with the copied history and one current prompt', async () => {
    const attachment = createAttachment()
    const finalizedAttachment = createAttachment({
      sessionId: 'branched-runtime-session',
      path: 'upload-version:project-1/branched-runtime-session/upload-1/upload-version-1',
      versionId: 'upload-version-1',
      versionNumber: 1
    })
    const finalizeSession = vi.fn().mockResolvedValue([finalizedAttachment])
    vi.stubGlobal('window', {
      api: { uploads: { finalizeSession }, sessions: createSessionPolicyApi() }
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'The original analysis is complete.'
    })
    useSessionStore.getState().finishRun('source-session')
    const runtime = {
      state: createSnapshot(['source-session']),
      createSession: vi
        .fn()
        .mockRejectedValueOnce(new Error('Provider unavailable'))
        .mockResolvedValueOnce({
          sessionId: 'branched-runtime-session',
          cwd: '/workspace/project'
        }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session']))
    }

    const branched = await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Try a different interpretation',
      attachments: [attachment]
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: branched?.sessionId,
      isPending: true,
      status: 'idle',
      messages: [
        expect.objectContaining({ content: 'Inspect the original data' }),
        expect.objectContaining({ content: 'The original analysis is complete.' })
      ]
    })

    expect(useWorkspaceOperationErrors.getState().errors[branched!.sessionId]).toBe(
      'Provider unavailable'
    )
    const retried = await sendWorkspaceMessage(runtime, {
      sessionId: branched?.sessionId,
      text: 'Try a different interpretation',
      attachments: [attachment]
    })
    await vi.waitFor(() => expect(runtime.createSession).toHaveBeenCalledTimes(2))
    await flushRuntimeTasks()

    const child = useSessionStore.getState().sessions[0]
    expect(child.id).toBe('branched-runtime-session')
    expect(child.messages).toHaveLength(3)
    expect(child.messages.at(-1)).toMatchObject({
      id: retried?.messageId,
      content: 'Try a different interpretation'
    })
    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledTimes(1))
    const promptCall = runtime.sendPrompt.mock.calls[0]
    expect(promptCall[1]).toBe('Try a different interpretation')
    expect(promptCall[2]).toEqual([finalizedAttachment])
    expect(promptCall[5]).toContain('Inspect the original data')
    expect(promptCall[5]).toContain('The original analysis is complete.')
    expect(promptCall[5]).not.toContain('Try a different interpretation')
    expect(finalizeSession).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'branched-runtime-session',
      attachments: [attachment]
    })
    expect(child.messages.at(-1)?.uploads).toEqual([
      expect.objectContaining({ versionId: 'upload-version-1' })
    ])
  })

  it('replays copied history when the first branched prompt fails after session binding', async () => {
    const attachment = createAttachment()
    const finalizedAttachment = createAttachment({
      sessionId: 'branched-runtime-session',
      path: 'upload-version:project-1/branched-runtime-session/upload-1/upload-version-1',
      versionId: 'upload-version-1',
      versionNumber: 1
    })
    const finalizeSession = vi.fn().mockResolvedValue([finalizedAttachment])
    vi.stubGlobal('window', {
      api: {
        diagnostics: { reportRendererFailure: vi.fn() },
        uploads: { finalizeSession },
        sessions: createSessionPolicyApi(),
        acp: { getState: vi.fn().mockResolvedValue(createSnapshot(['branched-runtime-session'])) }
      }
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'Inspect the original data',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'The original analysis is complete.'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-image-event',
      image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    })
    useSessionStore.getState().finishRun('source-session')
    const runtime = {
      state: createSnapshot(['source-session', 'branched-runtime-session']),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'branched-runtime-session',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi
        .fn()
        .mockRejectedValueOnce(new Error('Provider unavailable'))
        .mockResolvedValueOnce(createSnapshot(['branched-runtime-session']))
    }

    await sendWorkspaceMessage(runtime, {
      branchSourceSessionId: 'source-session',
      text: 'Try a different interpretation',
      attachments: [attachment],
      composerSnapshot: {
        draftKey: 'source-session',
        version: 1,
        doc: { nodes: [] },
        annotations: [],
        attachments: [attachment]
      }
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[0]).toMatchObject({
        id: 'branched-runtime-session',
        isPending: false,
        status: 'idle',
        activeRun: undefined
      })
    )

    expect(useWorkspaceOperationErrors.getState().errors['branched-runtime-session']).toBe(
      'Provider unavailable'
    )
    expect(useSessionStore.getState().sessions[0].messages.map(({ content }) => content)).toEqual([
      'Inspect the original data',
      'The original analysis is complete.'
    ])
    const retried = await sendWorkspaceMessage(runtime, {
      sessionId: 'branched-runtime-session',
      text: 'Try a different interpretation',
      attachments: [finalizedAttachment],
      forceHistoryReplay: true,
      supportsImageInput: false
    })
    await flushRuntimeTasks()

    const child = useSessionStore.getState().sessions[0]
    expect(child.messages).toHaveLength(3)
    expect(child.messages.at(-1)).toMatchObject({
      id: retried?.messageId,
      content: 'Try a different interpretation'
    })
    expect(child.pendingContextReplayMessageId).toBeUndefined()
    expect(runtime.createSession).toHaveBeenCalledTimes(1)
    expect(runtime.sendPrompt).toHaveBeenCalledTimes(2)
    const branchPromptCall = runtime.sendPrompt.mock.calls[0]
    expect(branchPromptCall[17]).toEqual(
      expect.objectContaining({
        promptMessageId: expect.any(String)
      })
    )
    expect(branchPromptCall[19]).toBeUndefined()
    const retryPromptCall = runtime.sendPrompt.mock.calls[1]
    expect(retryPromptCall[2]).toEqual([finalizedAttachment])
    expect(retryPromptCall[5]).toContain('Inspect the original data')
    expect(retryPromptCall[5]).toContain('The original analysis is complete.')
    expect(retryPromptCall[5]).not.toContain('Try a different interpretation')
    expect(retryPromptCall[7]).toBeUndefined()
    // The retry reuses the immutable Version returned by the first attempt instead of finalizing it
    // again under the already-bound Session.
    expect(finalizeSession).toHaveBeenCalledOnce()
    expect(child.messages.at(-1)?.uploads).toEqual([
      expect.objectContaining({ versionId: 'upload-version-1' })
    ])
  })

  it('leaves a new conversation cwd unset so main can allocate a managed workspace', async () => {
    const runtime = {
      state: { ...createSnapshot(), cwd: 'C:\\Users\\example' },
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: 'E:\\OpenScience\\workspaces\\workspace-1'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Clone a repository',
      projectId: 'project-1'
    })

    expect(runtime.createSession).toHaveBeenCalledWith(
      undefined,
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
  })

  it('does not persist the runtime home when managed session creation omits cwd', async () => {
    const runtime = {
      state: { ...createSnapshot(), cwd: 'C:\\Users\\example' },
      createSession: vi.fn().mockResolvedValue({ sessionId: 'transport-session-1' }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const sent = await sendWorkspaceMessage(runtime, {
      text: 'Clone a repository',
      projectId: 'project-1'
    })
    await flushRuntimeTasks()

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: sent?.sessionId,
      isPending: true,
      cwd: '',
      status: 'idle'
    })
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('keeps the selected run subject when initial session creation rejects', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockRejectedValue(new Error('Authentication failed')),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const sent = await sendWorkspaceMessage(runtime, {
      text: 'Start a new analysis',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.6-sol'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: sent?.sessionId,
      isPending: true,
      status: 'idle',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.6-sol'
    })
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('preserves authentication recovery when Electron session creation rejects', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'acp:create-session': Error: Authentication required"
          )
        ),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Start a new analysis',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex',
      agentConfiguration: {
        providerId: 'explicit-create-provider',
        model: 'create-model',
        reasoningEffort: 'default'
      }
    })
    await flushRuntimeTasks()

    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBe('Authentication required')
    expect(
      useWorkspaceOperationErrors.getState().providerTargets[
        useSessionStore.getState().sessions[0].id
      ]
    ).toEqual({ providerId: 'explicit-create-provider', model: 'create-model' })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it.each(['send', 'resume'] as const)(
    'captures the explicit failed account during %s instead of the stored account',
    async (operation) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Previous prompt',
        cwd: '/workspace/project',
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:stored-provider',
        agentConfiguration: { providerId: 'stored-provider', reasoningEffort: 'default' }
      })
      useSessionStore.getState().finishRun('session-1')
      const runtime = {
        state: createSnapshot(),
        createSession: vi.fn(),
        resumeSession: vi.fn().mockRejectedValue(new Error('Authentication required')),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn()
      }
      const configuration = {
        providerId: 'failed-provider',
        model: 'requested-model',
        reasoningEffort: 'default' as const
      }
      if (operation === 'send') {
        await sendWorkspaceMessage(runtime, {
          sessionId: 'session-1',
          text: 'Next prompt',
          cwd: '/workspace/project',
          agentFrameworkId: 'codex',
          agentBackendId: 'codex:failed-provider',
          agentConfiguration: configuration
        })
      } else {
        await resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
          agentTarget: { frameworkId: 'codex', ...configuration }
        })
      }
      await flushRuntimeTasks()
      expect(runtime.resumeSession).toHaveBeenCalledOnce()
      expect(useWorkspaceOperationErrors.getState().providerTargets['session-1']).toEqual({
        providerId: 'failed-provider',
        model: 'requested-model'
      })
      expect(useSessionStore.getState().sessions[0].agentConfiguration?.providerId).toBe(
        'stored-provider'
      )
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['existing', 'async'],
    ['existing', 'sync'],
    ['new', 'async'],
    ['new', 'sync']
  ] as const)(
    'retains the requested target after %s prompt dispatch rejects %s',
    async (kind, timing) => {
      const target = {
        providerId: 'requested-provider',
        model: 'requested-model',
        reasoningEffort: 'default' as const
      }
      const sessionId = 'transport-session-1'
      if (kind === 'existing') {
        useSessionStore.getState().appendUserMessage({
          sessionId,
          content: 'Previous prompt',
          cwd: '/workspace/project',
          projectId: 'project-1',
          agentConfiguration: target
        })
        useSessionStore.getState().finishRun(sessionId)
      }
      const gate = createDeferred<void>()
      const switchSelection = (): void =>
        useSessionStore.getState().setAgentConfiguration(sessionId, {
          providerId: 'new-selection',
          model: 'new-model',
          reasoningEffort: 'default'
        })
      const runtime = {
        state: createSnapshot(kind === 'existing' ? [sessionId] : []),
        createSession: vi.fn().mockResolvedValue({ sessionId, cwd: '/workspace/project' }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn(() => {
          if (timing === 'sync') {
            switchSelection()
            throw new Error('Authentication required')
          }
          return gate.promise.then(() => {
            throw new Error('Authentication required')
          })
        })
      }
      await sendWorkspaceMessage(runtime, {
        ...(kind === 'existing' ? { sessionId } : {}),
        text: 'New prompt',
        cwd: '/workspace/project',
        projectId: 'project-1',
        agentConfiguration: target
      })
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      if (timing === 'async') {
        switchSelection()
        gate.resolve()
      }
      await vi.waitFor(() =>
        expect(useWorkspaceOperationErrors.getState().errors[sessionId]).toBe(
          'Authentication required'
        )
      )
      expect(useWorkspaceOperationErrors.getState().providerTargets[sessionId]).toEqual({
        providerId: target.providerId,
        model: target.model
      })
    }
  )

  it.each(['seed', 'policy'] as const)(
    'retains the pending request target when %s preparation fails',
    async (stage) => {
      const target = {
        providerId: 'requested-provider',
        model: 'requested-model',
        reasoningEffort: 'default' as const
      }
      const sessions = createSessionPolicyApi()
      const fail = (): never => {
        const pending = useSessionStore.getState().sessions.find(({ isPending }) => isPending)!
        useSessionStore.getState().setAgentConfiguration(pending.id, {
          providerId: 'new-selection',
          model: 'new-model',
          reasoningEffort: 'default'
        })
        throw new Error('Authentication required')
      }
      if (stage === 'seed') sessions.saveSession.mockImplementationOnce(async () => fail())
      else sessions.setDelegationPolicy.mockImplementationOnce(async () => fail())
      vi.stubGlobal('window', { api: { sessions } })
      const runtime = {
        state: createSnapshot(),
        createSession: vi
          .fn()
          .mockResolvedValue({ sessionId: 'transport-session-1', cwd: '/workspace/project' }),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        deleteSession: vi.fn().mockResolvedValue(createSnapshot()),
        sendPrompt: vi.fn()
      }
      await sendWorkspaceMessage(
        runtime,
        {
          text: 'New prompt',
          cwd: '/workspace/project',
          projectId: 'project-1',
          agentConfiguration: target,
          ...(stage === 'policy' ? { delegationPolicy: 'deny' as const } : {})
        },
        { awaitPendingPreparation: true }
      )
      const failedSession = useSessionStore.getState().sessions[0]
      expect(useWorkspaceOperationErrors.getState().errors[failedSession.id]).toBe(
        'Authentication required'
      )
      expect(useWorkspaceOperationErrors.getState().providerTargets[failedSession.id]).toEqual({
        providerId: target.providerId,
        model: target.model
      })
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
    }
  )

  it('uses a generic creation error when IPC supplies no downstream detail', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockRejectedValue(new Error("Error invoking remote method 'acp:create-session': Error")),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Start a new analysis',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex'
    })
    await flushRuntimeTasks()

    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBe('Agent session could not be created.')
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('surfaces the main-process Claude version gate as actionable setup guidance', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'acp:create-session': Error: The installed Claude Code CLI is incompatible or its version could not be verified. Update Claude Code to 2.1.118 or later, then re-detect it in Settings."
          )
        ),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Start a new analysis',
      cwd: '/workspace/project',
      agentFrameworkId: 'claude-code'
    })
    await flushRuntimeTasks()

    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBe(
      'The installed Claude Code CLI is incompatible or its version could not be verified. Update Claude Code to 2.1.118 or later, then re-detect it in Settings.'
    )
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('unwraps an IPC-wrapped config failure at session start and marks it non-reportable', async () => {
    // resolveActiveAgentBackend throws app-authored setup guidance at spawn time; it crosses IPC wrapped
    // as "Error invoking remote method '…': Error: <msg>". The createSession path must unwrap it so the
    // persisted text matches the classifier's prefix and the report button is hidden (wrong-config, not
    // a bug). Uses the framework-specific wording service.ts actually builds (not the resume rewording).
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'acp:create-session': Error: The active model isn't compatible with Codex. Open Settings → Model to pick a compatible model or switch the agent framework."
          )
        ),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await sendWorkspaceMessage(runtime, {
      text: 'Start a new analysis',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex'
    })
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    // The IPC wrapper is stripped, leaving the app's own setup guidance verbatim.
    expect(useWorkspaceOperationErrors.getState().errors[session.id]).toBe(
      "The active model isn't compatible with Codex. Open Settings → Model to pick a compatible model or switch the agent framework."
    )
    // A wrong-config start failure hides the report button.
    expect(session.failure).toBeUndefined()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('sends attachments when creating a new runtime session', async () => {
    const attachment = createAttachment()
    const finalizedAttachment = createAttachment({
      sessionId: 'transport-session-1',
      path: '/Users/example/.open-science/uploads/default-project/transport-session-1/notes.txt'
    })
    const finalizeSession = vi.fn().mockResolvedValue([finalizedAttachment])

    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        uploads: {
          finalizeSession
        }
      }
    })

    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const sent = await sendWorkspaceMessage(runtime, {
      text: '',
      attachments: [attachment],
      cwd: '/workspace/project'
    })

    await flushRuntimeTasks()

    expect(finalizeSession).toHaveBeenCalledWith({
      sessionId: 'transport-session-1',
      attachments: [attachment]
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-1',
      messages: [
        expect.objectContaining({
          id: sent?.messageId,
          role: 'user',
          content: '',
          uploads: [
            expect.objectContaining({
              id: 'upload-1',
              sessionId: 'transport-session-1'
            })
          ]
        })
      ]
    })
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'transport-session-1',
      '',
      [finalizedAttachment],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.objectContaining({ promptMessageId: expect.any(String) }),
      false,
      undefined,
      true
    )
    expect(useSessionStore.getState().sessions[0].messages[0].uploads?.[0]).not.toHaveProperty(
      'path'
    )
  })

  it('reconciles an open upload preview after finalizing a new session attachment', async () => {
    const attachment = createAttachment()
    const finalizedAttachment = createAttachment({
      sessionId: 'transport-session-1',
      path: '/Users/example/.open-science/uploads/default-project/transport-session-1/notes.txt'
    })
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        uploads: {
          finalizeSession: vi.fn().mockResolvedValue([finalizedAttachment])
        }
      }
    })
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      id: 'upload:upload-1',
      sessionId: '.pending',
      type: 'file',
      source: 'upload',
      title: 'notes.txt',
      path: attachment.path,
      format: 'text',
      name: 'notes.txt'
    })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValue({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      text: '',
      attachments: [attachment],
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()

    expect(usePreviewWorkbenchStore.getState().items).toMatchObject([
      {
        id: 'upload:upload-1',
        sessionId: 'transport-session-1',
        path: finalizedAttachment.path
      }
    ])
  })

  it('retries ACP session creation for an unbound pending conversation', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({
        sessionId: 'transport-session-1',
        cwd: '/workspace/project'
      }),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['transport-session-1']))
    }

    const first = await sendWorkspaceMessage(runtime, {
      text: 'Help me inspect this notebook',
      cwd: '/workspace/project'
    })
    const pendingSessionId = first?.sessionId ?? ''

    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: pendingSessionId,
      isPending: true,
      status: 'idle',
      activeRun: undefined,
      messages: []
    })

    const retry = await sendWorkspaceMessage(runtime, {
      sessionId: pendingSessionId,
      text: 'Try again',
      cwd: '/workspace/project'
    })

    await flushRuntimeTasks()

    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(runtime.createSession).toHaveBeenCalledTimes(2)
    expect(runtime.sendPrompt).toHaveBeenCalledWith(
      'transport-session-1',
      'Try again',
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.objectContaining({ promptMessageId: expect.any(String) }),
      false,
      undefined,
      true
    )
    expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-1',
      isPending: false,
      messages: [
        expect.objectContaining({
          id: retry?.messageId,
          content: 'Try again'
        })
      ]
    })
  })

  it('refreshes the run subject when a pending session retry also fails', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi
        .fn()
        .mockRejectedValueOnce(new Error('First provider failed'))
        .mockRejectedValueOnce(new Error('Second provider failed'))
        .mockRejectedValueOnce(new Error('No provider selected')),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const first = await sendWorkspaceMessage(runtime, {
      text: 'Start with Claude',
      cwd: '/workspace/project',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic',
      agentModel: 'claude-opus-4'
    })
    await flushRuntimeTasks()

    await sendWorkspaceMessage(runtime, {
      sessionId: first?.sessionId,
      text: 'Retry with Codex',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.6-sol'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: first?.sessionId,
      isPending: true,
      status: 'idle',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription',
      agentModel: 'gpt-5.6-sol'
    })

    await sendWorkspaceMessage(runtime, {
      sessionId: first?.sessionId,
      text: 'Retry without a provider',
      cwd: '/workspace/project',
      agentFrameworkId: 'codex'
    })
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    expect(session).toMatchObject({
      id: first?.sessionId,
      isPending: true,
      status: 'idle',
      agentFrameworkId: 'codex'
    })
    expect(session.agentBackendId).toBeUndefined()
    expect(session.agentModel).toBeUndefined()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('does not fall back to the runtime home directory when retrying managed workspace creation', async () => {
    const runtime = {
      state: { ...createSnapshot(), cwd: 'C:\\Users\\example' },
      createSession: vi.fn().mockResolvedValue(undefined),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const first = await sendWorkspaceMessage(runtime, {
      text: 'Clone the repository',
      projectId: 'project-1'
    })
    await flushRuntimeTasks()

    await sendWorkspaceMessage(runtime, {
      sessionId: first?.sessionId,
      text: 'Try again',
      projectId: 'project-1'
    })

    expect(runtime.createSession).toHaveBeenNthCalledWith(
      1,
      undefined,
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
    expect(runtime.createSession).toHaveBeenNthCalledWith(
      2,
      undefined,
      'project-1',
      'ask',
      undefined,
      undefined,
      true,
      undefined,
      undefined
    )
  })

  it('does not submit another prompt for a session that already owns a run', async () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First prompt',
      cwd: '/workspace/project'
    })

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'Second prompt',
        cwd: '/workspace/project'
      })
    ).resolves.toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('shows the Resume banner when a prompt fails during a live connection drop', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi
            .fn()
            .mockResolvedValue({ ...createSnapshot(['session-1']), status: 'closed' })
        }
      }
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          {
            kind: 'error',
            level: 'error',
            text: 'Connection timeout',
            interruptionCause: 'connection-lost'
          }
        )
        throw new Error('Connection timeout')
      })
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'earlier turn',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'hello',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    // The specific failure cause is preserved in the Resume banner instead of a generic message.
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      interrupted: true,
      error: 'Connection timeout'
    })
  })

  it('shows a plain error, not the Resume banner, when a prompt fails but the connection is up', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
        }
      }
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          {
            kind: 'error',
            level: 'error',
            text: 'Invalid API key'
          }
        )
        throw new Error('Invalid API key')
      })
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'earlier turn',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'hello',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    expect(session.status).toBe('error')
    expect(session.interrupted).toBeFalsy()
    expect(session.error).toBe('Invalid API key')
  })

  it('uses the session owner status when a prompt fails on an old runtime', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi.fn().mockResolvedValue({
            ...createSnapshot(['session-1']),
            status: 'connected',
            sessionConnectionStatuses: { 'session-1': 'closed' }
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          {
            kind: 'error',
            level: 'error',
            text: 'Old runtime exited',
            interruptionCause: 'connection-lost'
          }
        )
        throw new Error('Old runtime exited')
      })
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      interrupted: true,
      error: 'Old runtime exited'
    })
  })

  it('does not treat a healthy old runtime failure as an active runtime disconnect', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi.fn().mockResolvedValue({
            ...createSnapshot(['session-1']),
            status: 'closed',
            sessionConnectionStatuses: { 'session-1': 'connected' }
          })
        }
      }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          { kind: 'error', level: 'error', text: 'Invalid API key' }
        )
        throw new Error('Invalid API key')
      })
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      error: 'Invalid API key'
    })
    expect(useSessionStore.getState().sessions[0].interrupted).toBeFalsy()
  })

  it('marks a model-provider prompt failure non-reportable from the run error event', async () => {
    // The runtime pushes a providerError-tagged error event before rejecting; the rejection path reads
    // it from the snapshot so the failure is recorded non-reportable (no "Report error" button) without
    // guessing from the message text.
    const providerErrorEvent: AcpRuntimeEvent = {
      id: 'error-provider-1',
      timestamp: Date.now(),
      kind: 'error',
      level: 'error',
      sessionId: 'session-1',
      failure: { category: 'service' as const, diagnostics: {} },
      title: 'Prompt failed',
      text: 'Invalid API key'
    }
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi
            .fn()
            .mockResolvedValue({ ...createSnapshot(['session-1']), events: [providerErrorEvent] })
        }
      }
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          {
            kind: 'error',
            level: 'error',
            text: 'Invalid API key',
            failure: { category: 'service' as const, diagnostics: {} }
          }
        )
        throw new Error('Invalid API key')
      })
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'earlier turn',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'hello',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    expect(session.status).toBe('error')
    expect(session.failure?.category).toBe('service')
  })

  it('preserves an internal ACP prompt failure classification', async () => {
    // The main runtime classifies unknown ACP failures before renderer projection.
    const acpErrorEvent: AcpRuntimeEvent = {
      id: 'error-acp-1',
      timestamp: Date.now(),
      kind: 'error',
      level: 'error',
      sessionId: 'session-1',
      title: 'Prompt failed',
      text: 'Something unexpected broke',
      failure: { category: 'internal', diagnostics: { raw: 'Something unexpected broke' } }
    }
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi
            .fn()
            .mockResolvedValue({ ...createSnapshot(['session-1']), events: [acpErrorEvent] })
        }
      }
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(async (sessionId: string, ...args: unknown[]) => {
        const promptMessageId = (args[8] as RuntimeSessionScope).promptMessageId
        await acceptTestMainContinuation(
          { sessionId, promptMessageId },
          {
            kind: 'error',
            level: 'error',
            text: 'Something unexpected broke',
            failure: { category: 'internal', diagnostics: { raw: 'Something unexpected broke' } }
          }
        )
        throw new Error('Something unexpected broke')
      })
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'earlier turn',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'hello',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    expect(session.status).toBe('error')
    expect(session.failure?.category).toBe('internal')
  })

  it('uses fallback message when error is empty or whitespace-only', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: {
          getState: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
        }
      }
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockRejectedValue(new Error('  '))
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'earlier turn',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'hello',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    const session = useSessionStore.getState().sessions[0]
    expect(session.status).toBe('idle')
    expect(session.interrupted).toBeFalsy()
    expect(session.error).toBeUndefined()
    expect(useWorkspaceOperationErrors.getState().errors[session.id]).toBe('Agent run failed')
  })

  it('blocks duplicate submits while adoption finishes before opening the restored run', async () => {
    const resumeCanFinish = createDeferred<{ sessionId: string; cwd?: string }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => resumeCanFinish.promise),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    const preparationChanged = vi.fn()
    const first = sendWorkspaceMessage(
      runtime,
      {
        sessionId: 'session-1',
        text: 'Continue restored conversation',
        cwd: '/workspace/project'
      },
      { onSendPreparationStateChange: preparationChanged }
    )
    const second = sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Duplicate submit',
      cwd: '/workspace/project'
    })

    try {
      await expect(second).resolves.toBeUndefined()
      await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledTimes(1))
      expect(useSessionStore.getState().sessions[0]).toMatchObject({
        status: 'idle',
        activeRun: undefined,
        messages: [expect.objectContaining({ content: 'Previous prompt' })]
      })
      expect(preparationChanged).toHaveBeenCalledWith('session-1', true)
    } finally {
      resumeCanFinish.resolve({ sessionId: 'session-1', cwd: '/workspace/project' })
      await first
    }

    await expect(first).resolves.toMatchObject({ sessionId: 'session-1' })
    expect(preparationChanged).toHaveBeenLastCalledWith('session-1', false)
    expect(runtime.sendPrompt).toHaveBeenCalledTimes(1)
  })

  it('admits only one local user Message when two sends race an attached idle Session', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: { getState: vi.fn().mockResolvedValue(createSnapshot(['session-1'])) }
      }
    })

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project',
      projectId: 'project-1'
    })
    useSessionStore.getState().finishRun('session-1')

    const firstGate = createDeferred<AcpStateSnapshot>()
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi
        .fn()
        .mockImplementationOnce(() => firstGate.promise)
        .mockRejectedValueOnce(new Error('An ACP prompt is already running for this session'))
    }

    const [first, second] = await Promise.all([
      sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'first',
        cwd: '/workspace/project',
        projectId: 'project-1'
      }),
      sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'second',
        cwd: '/workspace/project',
        projectId: 'project-1'
      })
    ])
    await flushRuntimeTasks()
    await flushRuntimeTasks()

    expect([first, second].filter(Boolean)).toHaveLength(1)
    const session = useSessionStore.getState().sessions[0]
    expect(
      session.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content)
    ).toEqual(['Previous prompt', first ? 'first' : 'second'])
    expect(session.status).not.toBe('error')
    firstGate.resolve(createSnapshot(['session-1']))
  })

  it('does not append a prompt while the runtime owns the session for compaction', async () => {
    const runtime = {
      state: {
        ...createSnapshot(['session-1']),
        promptInFlight: true,
        promptInFlightSessionIds: ['session-1']
      },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')
    const messagesBeforeSend = useSessionStore.getState().sessions[0]?.messages

    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'Do not race compaction',
        cwd: '/workspace/project'
      })
    ).resolves.toBeUndefined()

    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(messagesBeforeSend)
    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('fails the run with an actionable message when the resumed workspace folder is gone', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockRejectedValue(
          new Error('Invalid params: cwd does not exist on the machine running the agent: /gone')
        ),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue restored conversation',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle'
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('keeps the underlying cause visible when resume fails for an unexpected reason', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'acp:resume-session': Error: agent process crashed"
          )
        ),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue restored conversation',
      cwd: '/workspace/project'
    })

    // The IPC wrapper is stripped and the real cause is appended rather than swallowed.
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle'
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('reports a distinct message when the agent build cannot resume sessions', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockRejectedValue(new Error('ACP agent does not support session resume.')),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue restored conversation',
      cwd: '/workspace/project'
    })
    await flushRuntimeTasks()

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle'
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('softens the model↔framework incompatibility message instead of an alarming resume failure', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "The active model isn't compatible with Claude Code. Open Settings → Model to pick a compatible model or switch the agent framework."
          )
        ),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue restored conversation',
      cwd: '/workspace/project'
    })

    // No "Agent session resume failed" prefix — the fix lives in settings, which now flags this early.
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      error: undefined
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('reports a distinct message when the agent connection cannot be re-established', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockRejectedValue(new Error('ACP connection failed')),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Previous prompt',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue restored conversation',
      cwd: '/workspace/project'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle'
    })
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })
})

describe('resuming an interrupted session on demand', () => {
  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
  })

  // Seeds a restored interrupted session (detached from the runtime) via the hydration path, which
  // is what sets the `interrupted` flag in production. An empty cwd models a missing workspace.
  const seedDetachedSession = (cwd: string = '/workspace/project'): void => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'default-project',
        title: 'Interrupted',
        cwd,
        status: 'error',
        error: 'Session was interrupted before the app closed.',
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:codex-isolated',
        permissionProfile: 'ask',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
  }

  it('re-attaches a session with no recoverable user turn and unlocks the composer', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }
    seedDetachedSession()

    const agentTarget = {
      frameworkId: 'codex',
      providerId: 'codex-isolated',
      model: 'gpt-5',
      reasoningEffort: 'high'
    } as const
    await resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
      historyReplayDescriptor: { target: 'codex-bridge' },
      agentTarget
    })

    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      expect.any(String),
      'codex',
      'codex:codex-isolated',
      undefined,
      undefined,
      undefined,
      undefined,
      agentTarget,
      true
    )
    expect(useSessionStore.getState().sessions[0].status).toBe('error')
    projectTestMainAttachment('session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'idle' })
    expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
  })

  it('keeps the error visible so a retry stays possible when resume fails', async () => {
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockRejectedValue(new Error('unexpected agent state')),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    seedDetachedSession()

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      error: 'Session was interrupted before the app closed.'
    })
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toEqual(expect.any(String))
  })

  it('just clears the banner without re-resuming an already-attached session', async () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    seedDetachedSession()

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].status).toBe('error')
    projectTestMainAttachment('session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'idle' })
  })

  it('confirms pending denied authority before resuming the provider Session', async () => {
    seedDetachedSession()
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        delegationPolicy: 'deny' as const,
        delegationPolicyAuthorityPending: true
      }))
    }))
    const saveSession = vi.fn(async (session: PersistedChatSession, options?: SaveSessionOptions) =>
      acknowledgeTestSessionCommands(session, options)
    )
    const setDelegationPolicy = vi.fn(async () => {
      const session = useSessionStore.getState().sessions[0]
      return {
        ...toPersistedSession(session),
        revision: (session.revision ?? 0) + 1,
        delegationPolicy: 'deny' as const
      }
    })
    vi.stubGlobal('window', { api: { sessions: { saveSession, setDelegationPolicy } } })
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(setDelegationPolicy).toHaveBeenCalledWith('default-project', 'session-1', 'deny')
    expect(setDelegationPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.resumeSession.mock.invocationCallOrder[0]
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      delegationPolicy: 'deny',
      delegationPolicyAuthorityPending: undefined
    })
  })

  it('surfaces an actionable message when the session has no workspace to resume into', async () => {
    const runtime = {
      state: { ...createSnapshot(), cwd: '' },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    seedDetachedSession('')

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      error: 'Session was interrupted before the app closed.'
    })
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toEqual(expect.any(String))
  })

  it.each([
    ['claude-code', 'codex', 'codex-response', false],
    ['codex', 'claude-code', 'claude-code', false],
    ['claude-code', 'codex', 'codex-response', true]
  ] as const)(
    'persists attachment identity before renderer continuation: %s to %s (%s, retry=%s)',
    async (from, to, target, failFirstAttachmentSave) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Continue the original research',
        cwd: '/workspace/project',
        projectId: 'default-project',
        permissionProfile: 'ask',
        agentTarget: { frameworkId: from, providerId: from, reasoningEffort: 'default' }
      })
      useSessionStore.getState().markDisconnected('session-1')
      resetSessionConversationIntentsForTests()
      let durable = {
        ...toPersistedSession(useSessionStore.getState().sessions[0]),
        agentFrameworkId: from,
        runtimeTranscriptOwner: 'main' as const
      }
      useSessionStore.getState().hydrateSessions([durable])
      const originalPrompt = structuredClone(durable.conversationGraph!.messages[0])
      let rejectAttachmentSave = false
      let attachmentSaveFailed = false
      const persistence = new SessionPersistenceStateOwner({
        repository: {
          loadSessionWithDiagnostics: async () => ({
            status: 'found',
            session: structuredClone(durable)
          }),
          saveSession: async (candidate) => {
            if (rejectAttachmentSave) {
              rejectAttachmentSave = false
              attachmentSaveFailed = true
              throw new Error('Attachment repository save failed')
            }
            durable = {
              ...structuredClone(candidate),
              revision: (durable.revision ?? 0) + 1
            } as typeof durable
            return structuredClone(durable)
          }
        },
        fileIndex: { syncSession: vi.fn(async () => []) },
        assertMutable: vi.fn(),
        notifyFilesChanged: vi.fn(),
        notifyRuntimeContextSessionUpdated: vi.fn(),
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
      const saveSession = (
        candidate: PersistedChatSession,
        options?: SaveSessionOptions
      ): ReturnType<typeof persistence.saveSession> =>
        persistence.saveSession(candidate, sanitizeRendererSaveSessionOptions(options, candidate))
      vi.stubGlobal('window', {
        api: { sessions: { saveSession, loadOne: async () => structuredClone(durable) } }
      })
      const startContinuation = vi.fn<(request: AcpPromptRequest) => Promise<void>>(async () => {})
      const workflows = createAcpHandlerWorkflows(
        {
          getState: () => createSnapshot(['session-1']),
          hasLiveSession: () => false,
          resumeSession: async () => ({
            sessionId: 'session-1',
            frameworkId: to,
            providerSessionId: 'adopted-provider',
            contextReset: true
          }),
          getLatestUserPrompt: () => undefined,
          startContinuation
        } as never,
        { create: vi.fn() } as never,
        undefined,
        undefined,
        {
          loadSession: async () => structuredClone(durable),
          completeRuntimeAttachment: async (projectId, sessionId, attached) => {
            rejectAttachmentSave = failFirstAttachmentSave && !attachmentSaveFailed
            await persistence.mutateRuntimeSession({ projectId, sessionId }, (current) =>
              completeRuntimeAttachmentRecovery(current, attached)
            )
          }
        }
      )
      const runtime = {
        state: createSnapshot(),
        createSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn(),
        resumeSession: vi.fn(() =>
          workflows.resumeSession({
            sessionId: 'session-1',
            projectId: durable.projectId,
            cwd: durable.cwd!,
            agentTarget: { frameworkId: to, providerId: to, reasoningEffort: 'default' }
          })
        ),
        continueInterruptedTurn: vi.fn((request: AcpContinueInterruptedTurnRequest) =>
          workflows.continueInterruptedTurn(request)
        )
      }
      const resume = (): ReturnType<typeof resumeInterruptedWorkspaceSession> =>
        resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
          agentTarget: { frameworkId: to, providerId: to, reasoningEffort: 'default' },
          historyReplayDescriptor: { target },
          flushPersistence: async () => {
            const candidate = toPersistedSession(useSessionStore.getState().sessions[0])
            await saveSession(candidate, {
              conversationCommands: pendingSessionConversationCommands(candidate.id)
            })
          }
        })
      await resume()
      if (failFirstAttachmentSave) {
        expect(attachmentSaveFailed).toBe(true)
        expect(startContinuation).not.toHaveBeenCalled()
        expect(durable.agentFrameworkId).toBe(from)
        expect(useWorkspaceOperationErrors.getState().errors['session-1']).toContain(
          'Attachment repository save failed'
        )
        await resume()
      }
      expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
      expect(startContinuation).toHaveBeenCalledOnce()
      expect(durable.agentFrameworkId).toBe(to)
      expect(durable.providerSessionId).toBe('adopted-provider')
      const sent = startContinuation.mock.calls[0]?.[0] as unknown as {
        provenanceContext: { runtimeSegmentId: string }
      }
      expect(
        durable.conversationGraph?.runtimeSegments.find(
          (segment) => segment.id === sent.provenanceContext.runtimeSegmentId
        )?.frameworkId
      ).toBe(to)
      expect(durable.messages[0].agentTarget).toEqual(originalPrompt.agentTarget)
      expect(
        durable.conversationGraph!.messages.find((message) => message.id === originalPrompt.id)
          ?.runtimeSegmentId
      ).toBe(originalPrompt.runtimeSegmentId)
      expect(durable.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    }
  )

  it('reconnects and continues the interrupted turn without duplicating its user message', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue the analysis',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const originalUserMessageId = useSessionStore.getState().sessions[0].messages[0].id
    // A live drop leaves the last user turn unanswered and flags the session for Resume.
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }
    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      projectId: 'default-project',
      promptMessageId: originalUserMessageId
    })

    const session = useSessionStore.getState().sessions[0]
    const userMessages = session.messages.filter((message) => message.role === 'user')

    expect(userMessages).toHaveLength(1)
    expect(userMessages[0].id).toBe(originalUserMessageId)
    expect(userMessages[0].content).toBe('Continue the analysis')
    expect(userMessages[0].interrupted).toBeUndefined()
    expect(session.activeRun?.promptMessageId).toBe(originalUserMessageId)
    expect(session.interrupted).toBeUndefined()
  })

  it('leaves a lost Notebook turn for a new message instead of continuing its old prompt', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the original Notebook cell',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const originalUserMessageId = useSessionStore.getState().sessions[0].messages[0].id
    useSessionStore.getState().markDisconnected('session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        resumeRecovery: {
          kind: 'resume-required' as const,
          promptMessageId: originalUserMessageId,
          cause: 'notebook-authority-lost' as const
        }
      }))
    }))

    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await expect(resumeInterruptedWorkspaceSession(runtime, 'session-1')).resolves.toEqual({
      continued: false,
      resumeRecovery: expect.objectContaining({
        promptMessageId: originalUserMessageId,
        cause: 'notebook-authority-lost'
      })
    })
    expect(runtime.continueInterruptedTurn).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].messages).toHaveLength(1)
  })

  it('auto-reviews a resumed turn when the refresh precedes its lifecycle event', async ({
    onTestFinished
  }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    onTestFinished(() => clock.mockRestore())
    const store = useSessionStore.getState()
    store.appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue the analysis',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    store.appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'answer',
      eventId: 'answer',
      content: 'Analysis result.'
    })
    store.markDisconnected('session-1')
    store.setAutoReviewEnabled('session-1', true)
    const reviewerRun = vi.fn().mockResolvedValue({ started: true })
    vi.stubGlobal('window', {
      api: { sessions: createSessionPolicyApi(), reviewer: { run: reviewerRun } }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn(),
      continueInterruptedTurn: vi.fn(async (request: AcpContinueInterruptedTurnRequest) => {
        const beforeEvent = useSessionStore.getState().sessions
        const result = await acceptTestMainContinuation(request, { kind: 'stop', text: 'end_turn' })
        const committed = testDurableSessions.get('session-1')!
        committed.runtimeTranscriptLastRun = {
          promptMessageId: request.promptMessageId,
          startedAt: Date.now()
        }
        committed.runtimeTranscriptReviewOwner = {
          promptMessageId: request.promptMessageId,
          owner: 'renderer'
        }
        // The durable refresh can arrive before the same terminal lifecycle broadcast.
        useSessionStore.setState({ sessions: beforeEvent })
        return result
      })
    }
    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
    scheduleCommittedRuntimeTranscriptAutoReview(
      useSessionStore.getState().sessions[0],
      testDurableSessions.get('session-1')!
    )
    await vi.waitFor(() => expect(reviewerRun).toHaveBeenCalledOnce(), { timeout: 1500 })
  })

  it('continues an interrupted turn that is still attached without reconnecting', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue the attached turn',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const originalUserMessageId = useSessionStore.getState().sessions[0].messages[0].id
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      projectId: 'default-project',
      promptMessageId: originalUserMessageId
    })
    const session = useSessionStore.getState().sessions[0]
    expect(session.activeRun?.promptMessageId).toBe(originalUserMessageId)
    expect(session.messages.filter((message) => message.role === 'user')).toHaveLength(1)
  })

  it('keeps recovery locked until stale renderer events are drained', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue after reconnecting',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const drainGate = createDeferred<void>()
    const drainRuntimeEvents = vi.fn(() => drainGate.promise)
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resumeRequest = resumeInterruptedWorkspaceSession(
      runtime,
      'session-1',
      drainRuntimeEvents
    )
    await vi.waitFor(() => expect(drainRuntimeEvents).toHaveBeenCalledWith('session-1'))

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      interrupted: true,
      resumeRecovery: expect.objectContaining({ promptMessageId: expect.any(String) })
    })
    expect(runtime.continueInterruptedTurn).not.toHaveBeenCalled()

    drainGate.resolve()
    await resumeRequest

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'running',
      activeRun: { promptMessageId: expect.any(String), startedAt: expect.any(Number) }
    })
    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].resumeRecovery).toBeUndefined()
  })

  it('keeps recovery active until Main observes the provider first update', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Continue after provider acceptance',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const originalMessageId = useSessionStore.getState().sessions[0].messages[0].id
    useSessionStore.getState().markDisconnected('session-1')

    const providerFirstUpdate = createDeferred<AcpStateSnapshot>()
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(
        async (request: Parameters<typeof acceptTestMainContinuation>[0]) => {
          await providerFirstUpdate.promise
          return acceptTestMainContinuation(request)
        }
      ),
      sendPrompt: vi.fn()
    }

    const resumeRequest = resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
      flushPersistence: vi.fn().mockResolvedValue(undefined)
    })
    await vi.waitFor(() => expect(runtime.continueInterruptedTurn).toHaveBeenCalledOnce())

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'running',
      interrupted: true,
      resumeRecovery: { promptMessageId: originalMessageId }
    })
    expect(useSessionStore.getState().sessions[0].messages).toEqual([
      expect.objectContaining({ id: originalMessageId, role: 'user', interrupted: true })
    ])

    providerFirstUpdate.resolve(createSnapshot(['session-1']))
    await resumeRequest

    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].resumeRecovery).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages).toHaveLength(1)
  })

  it('keeps the original turn retryable when continuation fails before provider acceptance', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Retry this continuation',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const originalMessageId = useSessionStore.getState().sessions[0].messages[0].id
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi
        .fn()
        .mockRejectedValue(new Error('provider rejected continuation')),
      sendPrompt: vi.fn()
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
      flushPersistence: vi.fn().mockResolvedValue(undefined)
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      interrupted: true,
      resumeRecovery: { promptMessageId: originalMessageId },
      error: 'Connection lost — Resume to reconnect and continue.'
    })
    expect(useSessionStore.getState().sessions[0].messages).toEqual([
      expect.objectContaining({
        id: originalMessageId,
        role: 'user',
        content: 'Retry this continuation',
        interrupted: true
      })
    ])
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBe(
      'Agent session resume failed: provider rejected continuation'
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'flushes preferences before Resume authority can replace them (attached=%s)',
    async (attached) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Resume with review disabled',
        cwd: '/workspace/project',
        projectId: 'default-project',
        permissionProfile: 'ask'
      })
      useSessionStore.getState().markDisconnected('session-1')
      useSessionStore.getState().setAutoReviewEnabled('session-1', false)
      const gate = createDeferred<void>()
      const flushPersistence = vi.fn(() => gate.promise)
      const runtime = {
        state: createSnapshot(attached ? ['session-1'] : []),
        createSession: vi.fn(),
        resumeSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        resetSessionContext: vi.fn(),
        continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
        sendPrompt: vi.fn()
      }
      const resume = resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
        historyReplayDescriptor: { target: 'codex-bridge' },
        flushPersistence
      })
      await vi.waitFor(() => expect(flushPersistence).toHaveBeenCalledOnce())
      expect(flushPersistence).toHaveBeenCalledWith('session:session-1')
      expect(runtime.resumeSession).not.toHaveBeenCalled()
      expect(runtime.continueInterruptedTurn).not.toHaveBeenCalled()
      gate.resolve()
      await resume
      expect(runtime.resumeSession).toHaveBeenCalledTimes(attached ? 0 : 1)
      expect(runtime.continueInterruptedTurn).toHaveBeenCalledOnce()
      expect(flushPersistence.mock.calls).toEqual([['session:session-1'], ['session:session-1']])
      expect(useSessionStore.getState().sessions[0].autoReviewEnabled).toBe(false)
    }
  )

  it('leaves Resume retryable when its preference flush fails', async () => {
    seedDetachedSession()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    await resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
      flushPersistence: async () => {
        throw new Error('Preference save failed')
      }
    })
    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].status).toBe('error')
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toContain(
      'Preference save failed'
    )
  })

  it('coalesces repeated Resume clicks while preserving the originally selected target', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Resume once',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')
    const gate = createDeferred<{ sessionId: string; frameworkId: 'codex'; contextReset: true }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resetSessionContext: vi.fn(),
      resumeSession: vi.fn(() => gate.promise),
      sendPrompt: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation)
    }
    const owner = createWorkspaceRuntimeSessionLifecycleOwner()
    const target = {
      frameworkId: 'codex' as const,
      providerId: 'codex',
      reasoningEffort: 'default' as const
    }
    const first = owner.resume(runtime, 'session-1', async () => {}, {
      agentTarget: target,
      flushPersistence: async () => {}
    })
    const duplicate = owner.resume(runtime, 'session-1', async () => {}, {
      agentTarget: { ...target, frameworkId: 'claude-code' }
    })
    expect(first).toBe(duplicate)
    gate.resolve({ sessionId: 'session-1', frameworkId: 'codex', contextReset: true })
    await first
    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].agentFrameworkId).toBe('codex')
  })

  it('does not recreate an interrupted session deleted while reconnecting', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Do not resurrect this interrupted prompt',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const resumeGate = createDeferred<{ sessionId: string; cwd: string }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => resumeGate.promise),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resumeRequest = resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())

    useSessionStore.getState().deleteSession('session-1')
    resumeGate.resolve({ sessionId: 'session-1', cwd: '/workspace/project' })

    await resumeRequest

    expect(useSessionStore.getState().sessions).toEqual([])
    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).not.toHaveBeenCalled()
  })

  it('keeps recovery retryable and preserves the prompt when provider resume fails', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Do not lose this interrupted prompt',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const originalMessageId = useSessionStore.getState().sessions[0].messages[0].id
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockRejectedValueOnce(new Error('provider resume failed'))
        .mockResolvedValueOnce({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn()
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    const session = useSessionStore.getState().sessions[0]
    expect(session.messages.filter((message) => message.role === 'user')).toEqual([
      expect.objectContaining({
        id: originalMessageId,
        content: 'Do not lose this interrupted prompt',
        interrupted: true
      })
    ])
    expect(session.interrupted).toBe(true)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledTimes(2)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
    expect(
      useSessionStore.getState().sessions[0].messages.filter((message) => message.role === 'user')
    ).toEqual([expect.objectContaining({ content: 'Do not lose this interrupted prompt' })])
  })

  it('replays history while continuing the interrupted turn after fresh adoption', async () => {
    // A completed prior turn that must be replayed once the agent's context is gone.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Plot the sales data',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Done, saved chart.png'
    })
    useSessionStore.getState().finishRun('session-1')
    // The interrupted turn: a user message the drop left unanswered.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'now add a trend line',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValueOnce({
          sessionId: 'session-1',
          cwd: '/workspace/project',
          contextReset: true
        })
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1', undefined, {
      historyReplayDescriptor: { target: 'codex-bridge' }
    })
    await flushRuntimeTasks()

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        projectId: 'default-project',
        promptMessageId: expect.any(String),
        contextReset: expect.objectContaining({ historyReplayTarget: 'codex-bridge' })
      })
    )
    expect(
      useSessionStore.getState().sessions[0].messages.filter((message) => message.role === 'user')
    ).toHaveLength(2)
  })

  it('retains fresh-adoption replay authority until the continuation is accepted', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Summarize the source material',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'The source material is summarized.'
    })
    useSessionStore.getState().finishRun('session-1')
    const interrupted = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Now compare the findings',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi
        .fn()
        .mockRejectedValueOnce(new Error('provider rejected continuation'))
        .mockImplementationOnce(acceptTestMainContinuation),
      sendPrompt: vi.fn()
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      interrupted: true,
      resumeRecovery: { promptMessageId: interrupted?.messageId },
      pendingHistoryReplay: { kind: 'all' }
    })
    const firstRuntimeSegmentId =
      runtime.continueInterruptedTurn.mock.calls[0]?.[0].contextReset?.runtimeSegmentId

    runtime.state = createSnapshot(['session-1'])
    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledTimes(2)
    expect(runtime.continueInterruptedTurn.mock.calls[1]?.[0].contextReset).toMatchObject({
      runtimeSegmentId: firstRuntimeSegmentId
    })
    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].resumeRecovery).toBeUndefined()
  })

  it('does not continue a recovery prompt removed while stale events are draining', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Inspect the baseline data',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'The baseline is ready.'
    })
    useSessionStore.getState().finishRun('session-1')
    const interrupted = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Apply the original transformation',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const drainGate = createDeferred<void>()
    const drainRuntimeEvents = vi.fn(() => drainGate.promise)
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resumeRequest = resumeInterruptedWorkspaceSession(
      runtime,
      'session-1',
      drainRuntimeEvents
    )
    await vi.waitFor(() => expect(drainRuntimeEvents).toHaveBeenCalledWith('session-1'))

    useSessionStore.getState().truncateSessionFromMessage('session-1', interrupted?.messageId ?? '')
    drainGate.resolve()
    await resumeRequest

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      pendingHistoryReplay: { kind: 'all' }
    })
    expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
  })

  it('replays full history after fresh adoption recovers an interrupted compaction', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Summarize the dataset',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'The dataset contains 20 samples.'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().beginCompaction('session-1')

    expect(useSessionStore.getState().sessions[0].resumeRecovery).toBeUndefined()
    // Main's control-terminal projection releases the compaction gate.
    useSessionStore.getState().finishCompaction('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')

    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toEqual({ kind: 'all' })
    runtime.state = createSnapshot(['session-1'])
    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Compare the sample groups',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    await flushRuntimeTasks()

    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('Summarize the dataset')
    expect(preamble).toContain('The dataset contains 20 samples.')
    expect(preamble).not.toContain('Compare the sample groups')
    expect(runtime.sendPrompt.mock.calls[0]?.[10]).toBe(true)
    expect(useSessionStore.getState().sessions[0].pendingHistoryReplay).toBeUndefined()
  })

  it('continues a sole interrupted turn after fresh adoption', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Run the first notebook cell',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValueOnce({
          sessionId: 'session-1',
          cwd: '/workspace/project',
          contextReset: true
        })
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        contextReset: expect.objectContaining({ runtimeSegmentId: expect.any(String) })
      })
    )
    expect(
      useSessionStore.getState().sessions[0].messages.filter((message) => message.role === 'user')
    ).toHaveLength(1)
  })

  it('continues without history replay when the interrupted resume kept agent context', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier prompt',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Earlier answer'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'keep going',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      // The agent resumed its own session both times, so there is nothing to replay.
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      continueInterruptedTurn: vi.fn(acceptTestMainContinuation),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(runtime.continueInterruptedTurn).toHaveBeenCalledWith(
      expect.not.objectContaining({ contextReset: expect.anything() })
    )
    expect(
      useSessionStore.getState().sessions[0].messages.filter((message) => message.role === 'user')
    ).toHaveLength(2)
  })

  it.each(['claude-code', 'opencode', 'codex-response', 'codex-bridge'] as const)(
    'sends frozen historical Literature identities during %s application replay',
    async (target) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Compare @Study set with @Repeated title',
        cwd: '/workspace/project',
        projectId: 'default-project',
        parts: [
          {
            type: 'literature-scope',
            scope: 'collection',
            collectionId: 'frozen-collection',
            name: 'Study set'
          },
          {
            type: 'literature',
            itemId: 'frozen-item',
            metadataRevision: 7,
            item: {
              itemType: 'journalArticle',
              title: 'Repeated title',
              abstract: 'Frozen evidence abstract',
              issuedText: '2025',
              containerTitle: '',
              shortTitle: '',
              language: '',
              rights: '',
              url: '',
              extra: '',
              typeFields: {},
              creators: [],
              identifiers: [{ scheme: 'doi', value: '10.1234/history', isPrimary: true }]
            }
          }
        ]
      })
      useSessionStore.getState().finishRun('session-1')
      const runtime = {
        state: createSnapshot([]),
        createSession: vi.fn(),
        resumeSession: vi.fn().mockResolvedValue({
          sessionId: 'session-1',
          cwd: '/workspace/project',
          contextReset: true
        }),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      await sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'Continue using these references',
        cwd: '/workspace/project',
        projectId: 'default-project',
        historyReplayDescriptor: { target }
      })
      await flushRuntimeTasks()
      const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
      for (const value of [
        'frozen-collection',
        'frozen-item',
        '10.1234/history',
        'Frozen evidence abstract'
      ])
        expect(preamble).toContain(value)
      expect(preamble).toMatch(/metadataRevision[^0-9]*7/)
      expect(preamble).not.toContain('Continue using these references')
    }
  )

  it('replays Literature scopes from the active Branch without leaking the replaced Branch', async () => {
    for (const id of ['shared-scope', 'replaced-scope']) {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: `Use @${id}`,
        cwd: '/workspace/project',
        projectId: 'default-project',
        parts: [{ type: 'literature-scope', scope: 'collection', collectionId: id, name: id }]
      })
      useSessionStore.getState().finishRun('session-1')
    }
    const second = useSessionStore.getState().sessions[0].messages.at(-1)!
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }
    await resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: second.id,
      text: 'Use @active-scope',
      parts: [
        {
          type: 'literature-scope',
          scope: 'collection',
          collectionId: 'active-scope',
          name: 'active-scope'
        }
      ]
    })
    await flushRuntimeTasks()
    useSessionStore.getState().finishRun('session-1')
    runtime.state = createSnapshot([])
    runtime.resumeSession.mockResolvedValue({
      sessionId: 'session-1',
      cwd: '/workspace/project',
      contextReset: true
    })
    runtime.sendPrompt.mockClear()
    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    await flushRuntimeTasks()
    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('"collectionId":"shared-scope"')
    expect(preamble).toContain('"collectionId":"active-scope"')
    expect(preamble).not.toContain('replaced-scope')
    expect(useSessionStore.getState().sessions[0].conversationGraph?.branches.length).toBe(2)
  })

  it('replays a history preamble when a resume resets agent context', async () => {
    // A completed prior turn that should be replayed to the freshly-adopted agent.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Plot the sales data',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Done, saved chart.png'
    })
    useSessionStore.getState().finishRun('session-1')

    const runtime = {
      // Empty sessionIds forces the resume path for this existing session.
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'now add a trend line',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledTimes(1)
    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('Plot the sales data')
    expect(preamble).toContain('Done, saved chart.png')
    // The preamble carries prior turns only; the turn being sent is not folded into it.
    expect(preamble).not.toContain('now add a trend line')
  })

  it('moves the next turn to the selected framework after the prior framework turn ends', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Analyze the data with Claude',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'claude-code',
      agentBackendId: 'claude-code:anthropic'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Claude finished the analysis'
    })
    useSessionStore.getState().finishRun('session-1')

    const runtime = {
      // The retiring Claude runtime may still report the session until its deferred teardown finishes.
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex',
        backendId: 'codex:builtin-codex-subscription'
      }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue with Codex',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription'
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      'claude-code',
      'claude-code:anthropic',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('Analyze the data with Claude')
    expect(preamble).toContain('Claude finished the analysis')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:builtin-codex-subscription'
    })
    const switchedSession = useSessionStore.getState().sessions[0]
    const promptContext = runtime.sendPrompt.mock.calls[0]?.[9]
    const promptNode = switchedSession.conversationGraph?.messages.find(
      (message) => message.id === promptContext?.promptMessageId
    )
    const promptSegment = switchedSession.conversationGraph?.runtimeSegments.find(
      (segment) => segment.id === promptContext?.runtimeSegmentId
    )

    expect(promptSegment).toMatchObject({
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    })
    expect(promptNode?.runtimeSegmentId).toBe(promptContext?.runtimeSegmentId)
  })

  it('does not replay a history preamble when the resume kept agent context', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier prompt',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Earlier answer'
    })
    useSessionStore.getState().finishRun('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      // No contextReset flag: the agent resumed its own session, so nothing needs replaying.
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'keep going',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    await flushRuntimeTasks()

    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toBeUndefined()
  })

  it('resumes, resets image history, and replays only text for a model without image input', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Inspect this image',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-image-1',
      eventId: 'image-event-1',
      image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    })
    useSessionStore.getState().finishRun('session-1')
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        frameworkId: 'codex'
      }),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex'
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project',
      projectId: 'default-project',
      supportsImageInput: false
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.resumeSession.mock.invocationCallOrder[0]).toBeLessThan(
      runtime.resetSessionContext.mock.invocationCallOrder[0]
    )
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Inspect this image')
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].agentFrameworkId).toBe('codex')
  })

  it('does not reset image history when the attached text-only target is unchanged', async () => {
    const agentConfiguration = {
      providerId: 'provider-1',
      model: 'text-model',
      reasoningEffort: 'default'
    } as const
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Inspect this image',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'text-model',
      agentConfiguration
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-image-1',
      eventId: 'image-event-1',
      image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    })
    useSessionStore.getState().finishRun('session-1')
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        frameworkId: 'codex',
        backendId: 'codex:provider-1'
      }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'text-model',
      agentConfiguration,
      supportsImageInput: false
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).not.toHaveBeenCalled()
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it.each(['claude-code', 'opencode', 'codex'] as const)(
    'sends a %s follow-up on an attached Session without resuming when the explicit target is unchanged',
    async (frameworkId) => {
      const agentConfiguration = {
        providerId: 'provider-1',
        model: `${frameworkId}-model`,
        reasoningEffort: 'default'
      } as const
      const backendId = `${frameworkId}:provider-1`
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'First turn',
        cwd: '/workspace/project',
        projectId: 'default-project',
        agentFrameworkId: frameworkId,
        agentBackendId: backendId,
        agentModel: agentConfiguration.model,
        agentConfiguration
      })
      useSessionStore.getState().finishRun('session-1')
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi
          .fn()
          .mockRejectedValue(
            new Error("Error invoking remote method 'acp:resume-session': reply was never sent")
          ),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }

      await sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'Send now follow-up',
        cwd: '/workspace/project',
        projectId: 'default-project',
        agentFrameworkId: frameworkId,
        agentBackendId: backendId,
        agentModel: agentConfiguration.model,
        agentConfiguration
      })
      await flushRuntimeTasks()

      expect(runtime.resumeSession).not.toHaveBeenCalled()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
      expect(useSessionStore.getState().sessions[0].status).toBe('running')
    }
  )

  it('resumes an unchanged target when its visible Session belongs to a retiring runtime', async () => {
    const agentConfiguration = {
      providerId: 'provider-1',
      model: 'codex-model',
      reasoningEffort: 'default'
    } as const
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First turn',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: agentConfiguration.model,
      agentConfiguration
    })
    useSessionStore.getState().finishRun('session-1')
    const runtime = {
      state: {
        ...createSnapshot(['session-1']),
        sessionResumeRequiredIds: ['session-1']
      },
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        frameworkId: 'codex',
        backendId: 'codex:provider-1'
      }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'Continue after the generation switch',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: agentConfiguration.model,
      agentConfiguration
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('adopts an attached Session when only reasoning effort changed', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First turn',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'codex-model',
      agentConfiguration: {
        providerId: 'provider-1',
        model: 'codex-model',
        reasoningEffort: 'default'
      }
    })
    useSessionStore.getState().finishRun('session-1')
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      cwd: '/workspace/project',
      frameworkId: 'codex',
      backendId: 'codex:provider-1'
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession,
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'retry at higher effort',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'codex-model',
      agentConfiguration: {
        providerId: 'provider-1',
        model: 'codex-model',
        reasoningEffort: 'high'
      }
    })
    await flushRuntimeTasks()

    expect(resumeSession).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('resets image history when an explicit model changes to the provider default', async () => {
    const previousConfiguration = {
      providerId: 'provider-1',
      model: 'vision-model',
      reasoningEffort: 'default'
    } as const
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Inspect this image',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'vision-model',
      agentConfiguration: previousConfiguration
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-image-1',
      eventId: 'image-event-1',
      image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    })
    useSessionStore.getState().finishRun('session-1')
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        frameworkId: 'codex',
        backendId: 'codex:provider-1'
      }),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex',
        backendId: 'codex:provider-1'
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'text-default',
      agentConfiguration: {
        providerId: 'provider-1',
        reasoningEffort: 'default'
      },
      supportsImageInput: false
    })
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledOnce()
    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
  })

  it('does not replace a newer Session preference with a send-time snapshot', async () => {
    const snapshot = {
      providerId: 'provider-1',
      model: 'queued-model',
      reasoningEffort: 'default'
    } as const
    const preferred = {
      providerId: 'provider-1',
      model: 'preferred-model',
      reasoningEffort: 'high'
    } as const
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First turn',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'queued-model',
      agentConfiguration: snapshot
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().setAgentConfiguration('session-1', preferred)
    const resumeSession = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      cwd: '/workspace/project',
      frameworkId: 'codex',
      backendId: 'codex:provider-1'
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession,
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'queued follow-up',
      cwd: '/workspace/project',
      projectId: 'default-project',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:provider-1',
      agentModel: 'queued-model',
      agentConfiguration: snapshot,
      supportsImageInput: true
    })
    await flushRuntimeTasks()

    expect(resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      'codex',
      'codex:provider-1',
      undefined,
      undefined,
      undefined,
      undefined,
      { frameworkId: 'codex', ...snapshot },
      true
    )
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].agentConfiguration).toEqual(preferred)
  })

  it('resets text-only context when replay budgeting omits an older image turn', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: `Original task ${'a'.repeat(500)}`,
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Middle image turn that should be omitted from the replay packet',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'omitted-image',
      eventId: 'omitted-image-event',
      image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: `Latest turn ${'b'.repeat(500)}`,
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().finishRun('session-1')

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        frameworkId: 'codex'
      }),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex'
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'continue',
      cwd: '/workspace/project',
      projectId: 'default-project',
      supportsImageInput: false,
      historyReplayDescriptor: { target: 'codex-response', budget: 600 }
    })
    await flushRuntimeTasks()

    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).not.toContain('Middle image turn')
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
  })

  it('reconnects without re-sending when the last turn was already answered', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Earlier prompt',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    // A completed assistant reply means the turn was answered before the drop.
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Here is the answer'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().markDisconnected('session-1')

    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'session-1', cwd: '/workspace/project' }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    await resumeInterruptedWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(runtime.resumeSession).toHaveBeenCalledTimes(1)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].status).toBe('error')
    projectTestMainAttachment('session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'idle' })
  })
})

describe('recovering from a request-size overflow', () => {
  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const seedOverflowedConversation = (
    includeHistoryImage = false,
    pdfContext?: SessionPdfContext,
    annotations?: ChatMessage['annotations'],
    historyAttachments?: UploadedAttachment[]
  ): void => {
    // A completed prior turn (replayed as text) followed by the unanswered turn that overflowed.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Analyze the first screenshot',
      attachments: historyAttachments,
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Here is what it shows'
    })
    if (includeHistoryImage) {
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'session-1',
        streamId: 'assistant-image-1',
        eventId: 'image-event-1',
        image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
      })
    }
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'now compare with this new screenshot',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask',
      pdfContext,
      annotations
    })
    useSessionStore.getState().failRun('session-1', 'Request too large (max 32MB)')
    // This fixture starts after Main's overflow commit, rather than with unsaved renderer intents.
    resetSessionConversationIntentsForTests()
    testDurableSessions.set('session-1', {
      ...toPersistedSession(useSessionStore.getState().sessions[0]),
      runtimeTranscriptOwner: 'main'
    })
  }

  describe('A04 retry admission failures', () => {
    const imageAnnotation: NonNullable<ChatMessage['annotations']>[number] = {
      id: 'point-unavailable',
      kind: 'image-point',
      target: 'agent',
      note: 'Inspect this point.',
      source: {
        kind: 'artifact-version',
        projectId: 'default-project',
        sessionId: 'session-1',
        versionId: 'fixed-version',
        name: 'figure.png',
        path: 'artifact-version:default-project/session-1/artifact-1/fixed-version',
        mimeType: 'image/png'
      },
      point: { x: 0.5, y: 0.5 },
      naturalSize: { width: 800, height: 600 }
    }
    const regionAnnotation: NonNullable<ChatMessage['annotations']>[number] = {
      id: 'pdf-region-1',
      kind: 'pdf',
      target: 'agent',
      source: {
        kind: 'upload-version',
        projectId: 'default-project',
        sessionId: 'session-1',
        versionId: 'version-1',
        name: 'paper.pdf',
        path: 'upload-version:default-project/session-1/version-1',
        checksum: 'a'.repeat(64)
      },
      selector: {
        kind: 'region',
        pageNumber: 2,
        rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
        pageRotation: 0,
        image: { mimeType: 'image/png', data: 'AQID', byteLength: 3 }
      }
    }
    const retryRuntime = (
      native: boolean
    ): Parameters<typeof recoverContextOverflowWorkspaceSession>[0] => ({
      state: {
        ...createSnapshot(['session-1']),
        nativeContextCompactionSessionIds: native ? ['session-1'] : []
      },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        providerSessionId: 'replacement-provider',
        contextReset: true
      }),
      compactSession: vi.fn().mockResolvedValue(createSnapshot(['session-1'])),
      sendPrompt: vi.fn()
    })

    it.each([
      { native: false, failure: 'source' },
      { native: true, failure: 'source' },
      { native: false, failure: 'vision' },
      { native: true, failure: 'vision' },
      { native: false, failure: 'empty admission' },
      { native: true, failure: 'empty admission' }
    ])(
      'retains the same question and unlocks after $failure (native=$native)',
      async ({ native, failure }) => {
        const acquire = vi.fn().mockRejectedValue(new Error('Fixed version is inaccessible'))
        vi.stubGlobal('window', {
          api: {
            sessions: createSessionPolicyApi(),
            previewResources: { acquire, release: vi.fn() }
          }
        })
        seedOverflowedConversation(false, undefined, [
          failure === 'vision' ? regionAnnotation : imageAnnotation
        ])
        const messageId = useSessionStore.getState().sessions[0].messages.at(-1)!.id
        useSessionStore.getState().replaceMessageUploads({
          sessionId: 'session-1',
          messageId,
          uploads: [
            {
              id: 'upload-1',
              versionId: 'upload-version-1',
              sessionId: 'session-1',
              name: 'notes.txt',
              originalName: 'notes.txt',
              mimeType: 'text/plain',
              size: 12
            }
          ]
        })
        // Inject invalid input into the visible projection to exercise admission returning undefined.
        // This does not claim to exercise historical file hydration.
        if (failure === 'empty admission') {
          useSessionStore.setState((state) => ({
            sessions: state.sessions.map((session) => ({
              ...session,
              messages: session.messages.map((message) =>
                message.id === messageId
                  ? { ...message, annotations: [{ ...imageAnnotation, note: 'x'.repeat(100_000) }] }
                  : message
              )
            }))
          }))
        }
        const source = useSessionStore.getState().sessions[0]
        const durable = toPersistedSession(source)
        durable.conversationGraph = {
          ...durable.conversationGraph!,
          messages: durable.conversationGraph!.messages.map((node) => ({
            ...node,
            ...durable.messages.find(({ id }) => id === node.id)
          }))
        }
        testDurableSessions.set('session-1', durable)
        resetSessionConversationIntentsForTests()
        const original = useSessionStore.getState().sessions[0].messages.at(-1)!
        const runtime = retryRuntime(native)
        const result = await recoverContextOverflowWorkspaceSession(
          runtime,
          'session-1',
          false
        ).then(
          (value) => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error })
        )
        const session = useSessionStore.getState().sessions[0]
        if (failure === 'empty admission') {
          expect(result.error).toBeUndefined()
          expect(result.value).toBe(false)
          expect(acquire).not.toHaveBeenCalled()
        } else {
          expect(session.error).toBe('Request too large (max 32MB)')
          if (failure === 'source') expect(acquire).toHaveBeenCalledOnce()
          else expect(acquire).not.toHaveBeenCalled()
        }

        expect.soft(session.messages.find((message) => message.id === original.id)).toMatchObject({
          id: original.id,
          role: original.role,
          content: original.content,
          uploads: original.uploads
        })
        expect.soft(session.compacting).not.toBe(true)
        expect.soft(session.status).toBe('error')
        expect.soft(session.error).toEqual(expect.any(String))
        expect.soft(result.error).toBeUndefined()
        expect.soft(result.value).toBe(false)
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
        if (failure === 'source') expect(acquire).toHaveBeenCalledOnce()
      }
    )

    it('allows removing an unavailable annotation and resending the preserved question', async () => {
      seedOverflowedConversation(false, undefined, [imageAnnotation])
      const original = useSessionStore.getState().sessions[0].messages.at(-1)!
      vi.stubGlobal('window', {
        api: {
          sessions: createSessionPolicyApi(),
          previewResources: {
            acquire: vi.fn().mockRejectedValue(new Error('Unavailable')),
            release: vi.fn()
          }
        }
      })
      const runtime = {
        ...retryRuntime(false),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1', true)).toBe(false)
      expect(
        await resendEditedWorkspaceMessage(runtime, {
          sessionId: 'session-1',
          messageId: original.id,
          text: original.content,
          annotations: []
        })
      ).toBe(true)
      const session = useSessionStore.getState().sessions[0]
      expect(session.compacting).not.toBe(true)
      expect(session.status).toBe('running')
      expect(session.messages.at(-1)?.annotations ?? []).toEqual([])
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    })

    it('does not replace newer messages or their run when preparation returns empty', async () => {
      seedOverflowedConversation()
      const preparation = createDeferred<void>()
      const runtime = {
        ...retryRuntime(false),
        state: createSnapshot([]),
        resumeSession: vi.fn(async () => {
          await preparation.promise
          throw new Error('Old recovery admission failed')
        })
      }
      const recovery = recoverContextOverflowWorkspaceSession(runtime, 'session-1')
      await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())
      useSessionStore.getState().finishCompaction('session-1')
      const newer = useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'A newer valid question'
      })!
      const newerRun = useSessionStore.getState().sessions[0].activeRun
      preparation.resolve(undefined)
      expect(await recovery).toBe(false)
      const session = useSessionStore.getState().sessions[0]

      expect
        .soft(session.messages)
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: newer.messageId, content: 'A newer valid question' })
          ])
        )
      expect.soft(session.activeRun).toEqual(newerRun)
      expect.soft(session.status).toBe('running')
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
    })

    it.each(['cancel', 'disconnect'] as const)(
      'keeps the question and respects %s while source admission is pending',
      async (terminal) => {
        const admission = createDeferred<void>()
        const acquire = vi.fn(async () => {
          await admission.promise
          throw new Error('Fixed version disappeared')
        })
        vi.stubGlobal('window', {
          api: {
            sessions: createSessionPolicyApi(),
            previewResources: { acquire, release: vi.fn() }
          }
        })
        seedOverflowedConversation(false, undefined, [imageAnnotation])
        const original = useSessionStore.getState().sessions[0].messages.at(-1)!
        const cancelled = new Set<string>()
        const runtime = retryRuntime(false)
        const recovery = recoverContextOverflowWorkspaceSession(
          runtime,
          'session-1',
          true,
          cancelled
        ).then(
          (value) => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error })
        )
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
        if (terminal === 'cancel') {
          await cancelWorkspaceRun(
            { cancel: vi.fn().mockResolvedValue(runtime.state) },
            'session-1',
            cancelled
          )
        } else {
          useSessionStore.getState().markDisconnected('session-1', 'Connection closed')
        }
        admission.resolve(undefined)
        const result = await recovery
        const session = useSessionStore.getState().sessions[0]

        expect
          .soft(session.messages.find((message) => message.id === original.id))
          .toEqual(original)
        expect.soft(session.compacting).not.toBe(true)
        expect.soft(result.error).toBeUndefined()
        expect.soft(result.value).toBe(false)
        if (terminal === 'disconnect') expect(session.error).toContain('Connection closed')
        else {
          expect.soft(session.status).toBe('error')
          expect(session.error).toBe('Request too large (max 32MB)')
        }
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
      }
    )
  })

  describe('A04 recovery ownership', () => {
    it.each(['cancel', 'disconnect', 'replace'] as const)(
      'does not dispatch after %s during successful source admission',
      async (terminal) => {
        const admission = createDeferred<{ id: string }>()
        const acquire = vi.fn(() => admission.promise)
        const release = vi.fn().mockResolvedValue(undefined)
        vi.stubGlobal('window', {
          api: { sessions: createSessionPolicyApi(), previewResources: { acquire, release } }
        })
        seedOverflowedConversation(false, undefined, [
          {
            id: 'point-1',
            kind: 'image-point',
            target: 'agent',
            note: 'Inspect.',
            source: {
              kind: 'artifact-version',
              projectId: 'default-project',
              sessionId: 'session-1',
              versionId: 'v1',
              name: 'image.png',
              mimeType: 'image/png',
              path: 'artifact-version:default-project/session-1/a1/v1'
            },
            point: { x: 0.5, y: 0.5 },
            naturalSize: { width: 10, height: 10 }
          }
        ])
        const original = useSessionStore.getState().sessions[0].messages.at(-1)!
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
        }
        const cancelled = new Set<string>()
        const pending = recoverContextOverflowWorkspaceSession(
          runtime,
          'session-1',
          true,
          cancelled
        )
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())
        if (terminal === 'cancel') {
          await cancelWorkspaceRun(
            { cancel: vi.fn().mockResolvedValue(runtime.state) },
            'session-1',
            cancelled
          )
        } else if (terminal === 'disconnect') {
          useSessionStore.getState().markDisconnected('session-1', 'Connection closed')
        } else {
          useSessionStore.setState(createInitialSessionState())
          useSessionStore
            .getState()
            .appendUserMessage({ sessionId: 'session-1', content: 'Replacement question' })
          useSessionStore.getState().beginCompaction('session-1', { supersedeActiveRun: true })
        }
        const terminalSession = useSessionStore.getState().sessions[0]
        admission.resolve({ id: 'preview-1' })
        expect(await pending).toBe(false)
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
        expect(release).toHaveBeenCalledWith({ resourceId: 'preview-1' })
        const session = useSessionStore.getState().sessions[0]
        if (terminal === 'replace') expect(session).toBe(terminalSession)
        else {
          expect(session.messages).toContainEqual(original)
          expect(session.compacting).not.toBe(true)
        }
      }
    )

    it('retries the same unanswered message and branch even with a failed reply', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
      try {
        seedOverflowedConversation()
        const original = useSessionStore.getState().sessions[0]
        const question = original.messages.at(-1)!
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
        }
        // An error response still belongs to the unanswered turn and must not suppress its retry.
        useSessionStore.getState().appendAgentMessageChunk({
          sessionId: 'session-1',
          streamId: 'failed-reply',
          eventId: 'failed-event',
          content: 'Partial reply'
        })
        useSessionStore.getState().failRun('session-1', 'Context window exceeded')
        const graphBeforeRetry = useSessionStore.getState().sessions[0].conversationGraph
        now.mockReturnValue(1_700_000_001_000)
        expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
        await flushRuntimeTasks()
        const session = useSessionStore.getState().sessions[0]
        expect(runtime.sendPrompt).toHaveBeenCalledOnce()
        expect(session.messages.filter((message) => message.role === 'user').at(-1)?.id).toBe(
          question.id
        )
        expect(session.conversationGraph?.activeFrameId).toBe(
          original.conversationGraph?.activeFrameId
        )
        // Retrying refreshes branch activity metadata without forking or truncating its path.
        expect(session.conversationGraph?.branches).toEqual(
          graphBeforeRetry?.branches.map((branch) => ({
            ...branch,
            updatedAt: 1_700_000_001_000
          }))
        )
        expect(
          session.conversationGraph?.frames.map(({ id, activeBranchId }) => ({
            id,
            activeBranchId
          }))
        ).toEqual(
          graphBeforeRetry?.frames.map(({ id, activeBranchId }) => ({ id, activeBranchId }))
        )
        expect(session.activeRun?.promptMessageId).toBe(question.id)
        expect(session.compacting).not.toBe(true)
      } finally {
        now.mockRestore()
      }
    })

    it.each(['replay', 'dispatch'] as const)(
      'settles a synchronous %s failure while retaining the same question',
      async (failure) => {
        seedOverflowedConversation()
        const original = useSessionStore.getState().sessions[0].messages.at(-1)!
        if (failure === 'replay') {
          // Claude replays legacy upload paths; the reference-only frameworks deliberately
          // pass metadata-only historical uploads through for later resolution.
          useSessionStore.setState((state) => ({
            sessions: state.sessions.map((session) => ({
              ...session,
              agentFrameworkId: 'claude-code'
            }))
          }))
          useSessionStore.getState().replaceMessageUploads({
            sessionId: 'session-1',
            messageId: useSessionStore.getState().sessions[0].messages[0].id,
            uploads: [
              {
                id: 'broken-history',
                sessionId: 'session-1',
                name: 'image.png',
                originalName: 'image.png',
                mimeType: 'image/png',
                size: 1
              }
            ]
          })
        }
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi.fn(() => {
            throw new Error('Synchronous dispatch failed')
          })
        }
        expect(
          await recoverContextOverflowWorkspaceSession(
            runtime,
            'session-1',
            undefined,
            undefined,
            failure === 'replay' ? { target: 'claude-code' } : undefined
          )
        ).toBe(false)
        const session = useSessionStore.getState().sessions[0]
        expect.soft(session.status).toBe('error')
        expect.soft(session.activeRun).toBeUndefined()
        expect.soft(session.compacting).not.toBe(true)
        expect.soft(session.error).toBe('Request too large (max 32MB)')
        if (failure === 'dispatch')
          expect(useWorkspaceOperationErrors.getState().errors[session.id]).toBe(
            'Synchronous dispatch failed'
          )
        expect(session.messages).toContainEqual(original)
        if (failure === 'replay') expect(runtime.sendPrompt).not.toHaveBeenCalled()
        else expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      }
    )

    it('does not fail a newer run when the old dispatch throws synchronously', async () => {
      seedOverflowedConversation()
      let replacement: ChatSession | undefined
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        sendPrompt: vi.fn(() => {
          useSessionStore.getState().finishRun('session-1')
          useSessionStore
            .getState()
            .appendUserMessage({ sessionId: 'session-1', content: 'Newer question' })
          replacement = useSessionStore.getState().sessions[0]
          throw new Error('Obsolete dispatch failed')
        })
      }
      expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(false)
      expect(useSessionStore.getState().sessions[0]).toBe(replacement)
      expect(replacement?.status).toBe('running')
    })

    it('ignores an old asynchronous overlapping rejection after recovery rearms the question', async () => {
      seedOverflowedConversation()
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
      try {
        const rejection = createDeferred<void>()
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi
            .fn()
            .mockImplementationOnce(async () => {
              await rejection.promise
              throw new Error('An ACP prompt is already running for this session')
            })
            .mockResolvedValue(createSnapshot(['session-1']))
        }
        vi.stubGlobal('window', {
          api: {
            sessions: createSessionPolicyApi(),
            acp: { getState: vi.fn().mockResolvedValue(runtime.state) }
          }
        })
        expect(
          await sendWorkspaceMessage(runtime, {
            sessionId: 'session-1',
            text: 'Question whose original dispatch is still settling'
          })
        ).toBeDefined()
        const originalRun = useSessionStore.getState().sessions[0].activeRun
        const originalPreparation = useSessionStore.getState().sessions[0].promptPreparation
        expect(originalPreparation).toBeDefined()
        useSessionStore.getState().failRun('session-1', 'Context window exceeded')
        expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
        expect(runtime.sendPrompt).toHaveBeenCalledTimes(2)
        const recoveredRun = useSessionStore.getState().sessions[0].activeRun
        expect(recoveredRun).toBeDefined()
        expect(recoveredRun).not.toBe(originalRun)
        // Distinct preparations can rearm the same Message in the same millisecond.
        expect(recoveredRun?.startedAt).toBe(originalRun?.startedAt)
        expect(useSessionStore.getState().sessions[0].promptPreparation?.id).not.toBe(
          originalPreparation?.id
        )

        rejection.resolve(undefined)
        await flushRuntimeTasks()
        await flushRuntimeTasks()

        const session = useSessionStore.getState().sessions[0]
        expect.soft(session.status).toBe('running')
        expect.soft(session.activeRun).toBe(recoveredRun)
        expect.soft(session.error).toBeUndefined()
        expect(useWorkspaceOperationErrors.getState().errors[session.id]).toBeUndefined()
      } finally {
        now.mockRestore()
      }
    })

    it.each(['connected', 'closed'] as const)(
      'preserves a newer run while asynchronous recovery failure awaits a %s snapshot',
      async (status) => {
        seedOverflowedConversation()
        const rejection = createDeferred<void>()
        const rollback = createDeferred<void>()
        const rollbackStarted = vi.fn()
        const api = createSessionPolicyApi()
        const saveSession = vi.fn(
          async (submitted: PersistedChatSession, options?: SaveSessionOptions) => {
            const commands = options?.conversationCommands ?? []
            const rollbackCommand = commands.find(({ kind }) => kind === 'rollback-prompt')
            if (rollbackCommand) {
              rollbackStarted()
              await rollback.promise
              // Main clears the matching marker while preserving the newer run and graph.
              const authority = toPersistedSession(useSessionStore.getState().sessions[0])
              if (authority.promptPreparation?.id === rollbackCommand.preparationId)
                delete authority.promptPreparation
              return {
                ...authority,
                runtimeConversationCommandIds: [
                  ...(authority.runtimeConversationCommandIds ?? []),
                  ...commands.map(({ id }) => id)
                ]
              }
            }
            return acknowledgeTestSessionCommands(submitted, options)
          }
        )
        vi.stubGlobal('window', {
          api: {
            sessions: { ...api, saveSession },
            acp: {
              getState: vi.fn().mockResolvedValue({ ...createSnapshot(['session-1']), status })
            }
          }
        })
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi.fn(async () => {
            await rejection.promise
            throw new Error('An ACP prompt is already running for this session')
          })
        }
        expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
        rejection.resolve(undefined)
        await vi.waitFor(() => expect(rollbackStarted).toHaveBeenCalledOnce())
        useSessionStore.getState().finishRun('session-1')
        useSessionStore.getState().appendUserMessage({
          sessionId: 'session-1',
          content: 'New question while Main rollback is pending'
        })
        const newerSession = useSessionStore.getState().sessions[0]
        expect(newerSession.status).toBe('running')
        rollback.resolve(undefined)
        await flushRuntimeTasks()
        const session = useSessionStore.getState().sessions[0]
        expect(session.status).toBe('running')
        expect(session.activeRun).toEqual(newerSession.activeRun)
        expect(session.error).toBeUndefined()
        expect(session.messages).toEqual(newerSession.messages)
        expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      }
    )

    it.each(['save acknowledgement', 'text stream'] as const)(
      'projects the current dispatch failure after a %s for the same run',
      async (projection) => {
        seedOverflowedConversation()
        const rejection = createDeferred<void>()
        const runtime = {
          state: createSnapshot(['session-1']),
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
          sendPrompt: vi.fn(async () => {
            await rejection.promise
            throw new Error('Current dispatch failed')
          })
        }
        vi.stubGlobal('window', {
          api: {
            sessions: createSessionPolicyApi(),
            acp: { getState: vi.fn().mockResolvedValue(runtime.state) }
          }
        })
        expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
        const source = useSessionStore.getState().sessions[0]
        expect(source.activeRun).toBeDefined()
        expect(source.promptPreparation).toBeDefined()
        if (projection === 'save acknowledgement') {
          // IPC returns a distinct object for the same durable run. A save acknowledgement is
          // not a new dispatch, and must not revoke the current dispatch's failure ownership.
          const durable = structuredClone(toPersistedSession(source))
          durable.revision = (durable.revision ?? 0) + 1
          useSessionStore.getState().applyDurableSessionProjection({
            source,
            session: durable,
            mode: 'replace-persisted-if-current'
          })
          expect(useSessionStore.getState().sessions[0].activeRun).toEqual(source.activeRun)
          expect(useSessionStore.getState().sessions[0].promptPreparation).not.toBe(
            source.promptPreparation
          )
          expect(useSessionStore.getState().sessions[0].promptPreparation?.id).toBe(
            source.promptPreparation?.id
          )
        } else {
          useSessionStore.getState().appendAgentMessageChunk({
            sessionId: 'session-1',
            streamId: 'current-recovery-stream',
            eventId: 'current-recovery-output',
            content: 'Partial live output'
          })
          expect(useSessionStore.getState().sessions[0].activeRun).toBe(source.activeRun)
        }

        rejection.resolve(undefined)
        await flushRuntimeTasks()
        await flushRuntimeTasks()

        const session = useSessionStore.getState().sessions[0]
        expect.soft(session.status).toBe('error')
        expect.soft(session.error).toBe('Request too large (max 32MB)')
        expect(useWorkspaceOperationErrors.getState().errors[session.id]).toBe(
          'Current dispatch failed'
        )
        expect.soft(session.activeRun).toBeUndefined()
        expect(session.messages).toContainEqual(source.messages.at(-1))
        expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      }
    )

    it('does not revive recovery after switching away from its message Branch and back', async () => {
      seedOverflowedConversation()
      const original = useSessionStore.getState().sessions[0]
      const question = original.messages.at(-1)!
      useSessionStore.getState().removeMessage('session-1', question.id)
      const otherBranch = useSessionStore.getState().sessions[0]
      useSessionStore.setState({ sessions: [original] })
      const reset = createDeferred<{ sessionId: string; providerSessionId: string }>()
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(() => reset.promise),
        sendPrompt: vi.fn()
      }
      const pending = recoverContextOverflowWorkspaceSession(runtime, 'session-1')
      const owned = useSessionStore.getState().sessions[0]
      // Model an authoritative branch projection while the provider operation is pending.
      useSessionStore.setState({ sessions: [{ ...otherBranch, compacting: true }] })
      useSessionStore.setState({ sessions: [owned] })
      reset.resolve({ sessionId: 'session-1', providerSessionId: 'obsolete-provider' })
      expect(await pending).toBe(false)
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions[0]).toBe(owned)
    })

    it('contains unexpected scheduler failures and releases recovery dedup', async () => {
      seedOverflowedConversation()
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn()
      }
      const active = new Set<string>()
      const cooldown = new Set<string>()
      const recover = vi.fn(async () => {
        useSessionStore.getState().beginCompaction('session-1', { supersedeActiveRun: true })
        throw new Error('Recovery setup failed')
      })
      processContextOverflowRecovery(
        runtime,
        [
          createEvent({
            kind: 'error',
            sessionId: 'session-1',
            recoverable: 'context-overflow'
          })
        ],
        new Set(),
        cooldown,
        active,
        recover
      )
      await vi.waitFor(() => expect(active.size).toBe(0))
      const session = useSessionStore.getState().sessions[0]
      expect(session.compacting).not.toBe(true)
      expect(session.error).toBe('Request too large (max 32MB)')
      expect(recover).toHaveBeenCalledOnce()
      expect(cooldown.has('session-1')).toBe(true)
    })

    it('keeps the replacement recovery when an older reset finishes last', async () => {
      seedOverflowedConversation()
      const firstReset = createDeferred<{ sessionId: string; providerSessionId: string }>()
      const secondReset = createDeferred<{ sessionId: string; providerSessionId: string }>()
      const resetSessionContext = vi
        .fn()
        .mockReturnValueOnce(firstReset.promise)
        .mockReturnValueOnce(secondReset.promise)
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext,
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      const first = recoverContextOverflowWorkspaceSession(runtime, 'session-1')
      const second = recoverContextOverflowWorkspaceSession(runtime, 'session-1')
      firstReset.resolve({ sessionId: 'session-1', providerSessionId: 'obsolete-provider' })
      expect(await second).toBe(false)
      expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
      expect(await first).toBe(true)
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(useSessionStore.getState().sessions[0].providerSessionId).toBe('obsolete-provider')
      expect(useSessionStore.getState().sessions[0].compacting).not.toBe(true)
    })
  })

  it('keeps overflow dedup without retaining durable Plan admission in renderer memory', async () => {
    seedOverflowedConversation()
    useSessionStore.getState().setActivePlanProjection('session-1', {
      artifactVersionId: 'plan-version-1',
      revision: 12,
      approval: 'approved',
      lifecycle: 'in_progress'
    } as never)
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }
    const owner = createWorkspaceRuntimeSessionLifecycleOwner()
    const overflowEvent = createEvent({
      id: 'owner-overflow-1',
      kind: 'error',
      level: 'error',
      recoverable: 'context-overflow',
      sessionId: 'session-1'
    })

    expect(Object.keys(owner)).toEqual([
      'recordPromptAdmission',
      'processRuntimeEvents',
      'compact',
      'ensureReady',
      'reconfigureMemory',
      'resume',
      'cancel'
    ])
    owner.recordPromptAdmission({ sessionId: 'session-1' })
    owner.processRuntimeEvents(runtime, [overflowEvent], {
      getAgentTarget: () => undefined,
      getSupportsImageInput: () => undefined,
      getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
    })
    owner.processRuntimeEvents(runtime, [overflowEvent], {
      getAgentTarget: () => undefined,
      getSupportsImageInput: () => undefined,
      getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
    })

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledTimes(1))
    expect(runtime.compactSession).toHaveBeenCalledTimes(1)
    expect(runtime.sendPrompt.mock.calls[0]?.[11]).toBeUndefined()
  })

  it('recovers overflow with the admitted Session target after a later Composer change', async () => {
    seedOverflowedConversation()
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }
    const owner = createWorkspaceRuntimeSessionLifecycleOwner()
    const admittedTarget = {
      frameworkId: 'codex' as const,
      providerId: 'admitted-provider',
      model: 'admitted-model',
      reasoningEffort: 'high' as const
    }
    owner.recordPromptAdmission({
      sessionId: 'session-1',
      agentTarget: admittedTarget
    })
    owner.processRuntimeEvents(
      runtime,
      [
        createEvent({
          id: 'owner-overflow-admitted-target',
          kind: 'error',
          level: 'error',
          recoverable: 'context-overflow',
          sessionId: 'session-1'
        })
      ],
      {
        getAgentTarget: () => ({
          frameworkId: 'codex',
          providerId: 'later-provider',
          model: 'later-model',
          reasoningEffort: 'low'
        }),
        getSupportsImageInput: () => undefined,
        getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
      }
    )

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledTimes(1))
    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      admittedTarget,
      true
    )
  })

  it('recovers first-turn overflow with the admitted target after pending Session bind', async () => {
    useSessionStore.getState().appendPendingUserMessage({
      content: 'Analyze this notebook',
      cwd: '/workspace/project',
      projectId: 'default-project',
      permissionProfile: 'ask'
    })
    const pendingSessionId = useSessionStore.getState().sessions[0]?.id
    expect(pendingSessionId).toBeDefined()
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }
    const owner = createWorkspaceRuntimeSessionLifecycleOwner()
    const admittedTarget = {
      frameworkId: 'codex' as const,
      providerId: 'admitted-provider',
      model: 'admitted-model',
      reasoningEffort: 'high' as const
    }
    owner.recordPromptAdmission({
      sessionId: pendingSessionId,
      agentTarget: admittedTarget
    })
    useSessionStore.getState().bindPendingSession({
      pendingSessionId: pendingSessionId!,
      sessionId: 'session-1',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().failRun('session-1', 'Request too large (max 32MB)')
    resetSessionConversationIntentsForTests()
    testDurableSessions.set('session-1', toPersistedSession(useSessionStore.getState().sessions[0]))
    owner.recordPromptAdmission({
      sessionId: 'session-1',
      agentTarget: admittedTarget
    })
    owner.processRuntimeEvents(
      runtime,
      [
        createEvent({
          id: 'owner-overflow-pending-bind',
          kind: 'error',
          level: 'error',
          recoverable: 'context-overflow',
          sessionId: 'session-1'
        })
      ],
      {
        getAgentTarget: () => ({
          frameworkId: 'codex',
          providerId: 'later-provider',
          model: 'later-model',
          reasoningEffort: 'low'
        }),
        getSupportsImageInput: () => undefined,
        getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
      }
    )

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledTimes(1))
    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      admittedTarget,
      true
    )
  })

  it('drops admitted Session targets when the Session is deleted', async () => {
    seedOverflowedConversation()
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }
    const owner = createWorkspaceRuntimeSessionLifecycleOwner()
    owner.recordPromptAdmission({
      sessionId: 'session-1',
      agentTarget: {
        frameworkId: 'codex',
        providerId: 'admitted-provider',
        model: 'admitted-model',
        reasoningEffort: 'high'
      }
    })
    useSessionStore.setState({ sessions: [] })
    owner.processRuntimeEvents(runtime, [], {
      getAgentTarget: () => undefined,
      getSupportsImageInput: () => undefined,
      getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
    })
    seedOverflowedConversation()
    const laterTarget = {
      frameworkId: 'codex' as const,
      providerId: 'later-provider',
      model: 'later-model',
      reasoningEffort: 'low' as const
    }
    owner.processRuntimeEvents(
      runtime,
      [
        createEvent({
          id: 'owner-overflow-after-delete',
          kind: 'error',
          level: 'error',
          recoverable: 'context-overflow',
          sessionId: 'session-1'
        })
      ],
      {
        getAgentTarget: () => laterTarget,
        getSupportsImageInput: () => undefined,
        getHistoryReplayDescriptor: () => ({ target: 'codex-bridge' })
      }
    )

    await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledTimes(1))
    expect(runtime.resumeSession.mock.calls.at(-1)?.at(-2)).toEqual(laterTarget)
    expect(runtime.resumeSession.mock.calls.at(-1)?.at(-1)).toBe(true)
  })

  it('persists the reset provider identity and re-sends the failed turn with a text preamble', async () => {
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        acp: { getState: vi.fn().mockResolvedValue(createSnapshot(['session-1'])) }
      }
    })
    seedOverflowedConversation(true)
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        agentFrameworkId: 'claude-code',
        agentBackendId: 'claude-code:old',
        providerSessionId: 'provider-session-old',
        providerContinuityToken: 'continuity-old'
      }))
    }))

    const runtime = {
      state: {
        ...createSnapshot(['session-1']),
        promptInFlight: true,
        promptInFlightSessionIds: ['session-1']
      },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true,
        frameworkId: 'codex' as const,
        backendId: 'codex:new',
        providerSessionId: 'provider-session-new',
        providerContinuityToken: 'continuity-new'
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const agentTarget = {
      frameworkId: 'codex',
      providerId: 'provider-b',
      model: 'model-b',
      reasoningEffort: 'high'
    } as const
    const recovered = await recoverContextOverflowWorkspaceSession(
      runtime,
      'session-1',
      false,
      undefined,
      undefined,
      agentTarget
    )
    await flushRuntimeTasks()

    expect(recovered).toBe(true)
    expect(runtime.resetSessionContext).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      true
    )
    // The unanswered turn is re-sent (not duplicated) with the prior turn replayed as a text preamble.
    expect(runtime.sendPrompt.mock.calls[0]?.[1]).toBe('now compare with this new screenshot')
    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('Analyze the first screenshot')
    expect(preamble).toContain('Here is what it shows')
    expect(preamble).not.toContain('now compare with this new screenshot')
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      'codex',
      'codex:new',
      undefined,
      'provider-session-new',
      'continuity-new',
      undefined,
      agentTarget,
      true
    )
    expect(toPersistedSession(useSessionStore.getState().sessions[0])).toMatchObject({
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:new',
      providerSessionId: 'provider-session-new',
      providerContinuityToken: 'continuity-new'
    })
  })

  it.each(['claude-code', 'opencode', 'codex-response', 'codex-bridge'] as const)(
    'retries a lost %s session before the prior prompt idle snapshot arrives',
    async (target) => {
      vi.stubGlobal('window', { api: { sessions: createSessionPolicyApi() } })
      seedOverflowedConversation()
      const frameworkId = target === 'claude-code' || target === 'opencode' ? target : 'codex'
      const error =
        target === 'opencode' ? 'Internal error: OpenCode service failure' : 'Session not found'
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          runtimeTranscriptOwner: 'main' as const,
          agentFrameworkId: frameworkId,
          error
        }))
      }))
      const original = toPersistedSession(useSessionStore.getState().sessions[0])
      testDurableSessions.set('session-1', original)
      // Main has committed the terminal outcome, but its previous busy projection is still visible.
      syncWorkspaceAgentFirstOutputState(['session-1'])
      const runtime = {
        state: {
          ...createSnapshot(['session-1']),
          promptInFlight: true,
          promptInFlightSessionIds: ['session-1'],
          agentPromptInFlightSessionIds: ['session-1']
        },
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({
          sessionId: 'session-1',
          providerSessionId: 'replacement-provider',
          frameworkId,
          contextReset: true
        }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      const owner = createWorkspaceRuntimeSessionLifecycleOwner()
      const event = createEvent({
        kind: 'error',
        sessionId: 'session-1',
        recoverable: 'session-lost',
        text: error,
        publicationOwner: 'main'
      })
      const options = {
        getAgentTarget: () => undefined,
        getSupportsImageInput: () => undefined,
        getHistoryReplayDescriptor: () => ({ target })
      }
      owner.processRuntimeEvents(runtime, [event], options)
      await vi.waitFor(() => expect(runtime.sendPrompt).toHaveBeenCalledOnce())
      expect(runtime.resetSessionContext).toHaveBeenCalledWith(
        'session-1',
        '/workspace/project',
        'default-project',
        'ask',
        true
      )
      expect(runtime.sendPrompt.mock.calls[0]?.[1]).toBe('now compare with this new screenshot')
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Here is what it shows')
      const recovered = toPersistedSession(useSessionStore.getState().sessions[0])
      expect(recovered.messages.map(({ id }) => id)).toEqual(original.messages.map(({ id }) => id))
      expect(recovered.conversationGraph?.frames).toEqual(original.conversationGraph?.frames)
      expect(recovered.providerSessionId).toBe('replacement-provider')
      owner.processRuntimeEvents(runtime, [event], options)
      await flushRuntimeTasks()
      expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    }
  )

  it('keeps a pending permission blocking recovery despite a stale busy projection', async () => {
    seedOverflowedConversation()
    syncWorkspaceAgentFirstOutputState(['session-1'])
    const permission: AcpPermissionRequest = {
      requestId: 'permission-live',
      sessionId: 'session-1',
      toolCallId: 'tool-permission-live',
      title: 'Run a command',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
    }
    const original = useSessionStore.getState().sessions[0]
    const runtime = {
      state: { ...createSnapshot(['session-1']), pendingPermissions: [permission] },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        providerSessionId: 'replacement-provider',
        contextReset: true
      }),
      sendPrompt: vi.fn()
    }

    expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].messages).toEqual(original.messages)
  })

  it('does not retry a hidden Save as skill control as an ordinary prompt', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Analyze the conversation',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Analysis complete'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Evaluate this conversation for a reusable skill.',
      turnIntent: 'save-as-skill'
    })
    useSessionStore.getState().failRun('session-1', 'Request too large (max 32MB)')

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(false)
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]?.messages.at(-1)).toMatchObject({
      role: 'user',
      turnIntent: 'save-as-skill'
    })
  })

  it('does not compensate or report a preparation error after Main consumes its witness', async () => {
    seedOverflowedConversation()
    resetSessionConversationIntentsForTests()
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        runtimeTranscriptOwner: 'main' as const
      }))
    }))
    let durable = toPersistedSession(useSessionStore.getState().sessions[0])
    const preparations = new SessionPromptPreparationOwner()
    const saveSession = vi.fn(
      async (_submitted: PersistedChatSession, options?: SaveSessionOptions) => {
        durable = preparations.apply(durable, options?.conversationCommands ?? [])
        return structuredClone(durable)
      }
    )
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, loadOne: async () => structuredClone(durable) } }
    })
    const owner = new RuntimeSessionOwner({
      loadSession: async () => structuredClone(durable),
      mutateSession: async (_scope, mutate) => (durable = mutate(durable)),
      finalizeArtifacts: async () => []
    })
    const rejection = createDeferred<void>()
    const admission = createDeferred<void>()
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      sendPrompt: vi.fn(async (...args: unknown[]) => {
        expect(durable.promptPreparation).toBeDefined()
        const provenance = args[9] as RuntimeSessionScope
        await owner.begin({
          ...provenance,
          sessionId: 'session-1',
          projectId: durable.projectId,
          executionId: 'admitted-before-dispatch-rejection'
        })
        const source = useSessionStore.getState().sessions[0]
        useSessionStore.getState().applyDurableSessionProjection({
          source,
          session: structuredClone(durable),
          mode: 'runtime-transcript-authority'
        })
        admission.resolve(undefined)
        await rejection.promise
        throw new Error('Admitted provider execution failed')
      })
    }
    expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
    await admission.promise
    const admitted = useSessionStore.getState().sessions[0]
    expect(admitted.promptPreparation).toBeUndefined()
    expect(admitted.runtimeSessionAdmissions?.at(-1)?.executionId).toBe(
      'admitted-before-dispatch-rejection'
    )
    expect(admitted.activeRun).toBeDefined()
    rejection.resolve(undefined)
    await flushRuntimeTasks()
    await flushRuntimeTasks()
    expect(useSessionStore.getState().sessions[0]).toBe(admitted)
    expect(useWorkspaceOperationErrors.getState().errors[admitted.id]).toBeUndefined()
    expect(
      saveSession.mock.calls.some(([, options]) =>
        options?.conversationCommands?.some(({ kind }) => kind === 'rollback-prompt')
      )
    ).toBe(false)
  })

  it.each([true, false])(
    'persists the Main-owned overflow retry before dispatch (native=%s)',
    async (native) => {
      seedOverflowedConversation()
      resetSessionConversationIntentsForTests()
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) => ({
          ...session,
          runtimeTranscriptOwner: 'main' as const
        }))
      }))
      let durable = toPersistedSession(useSessionStore.getState().sessions[0])
      const originalSegmentIds = durable.conversationGraph!.runtimeSegments.map(({ id }) => id)
      const gate = createDeferred<void>()
      const preparations = new SessionPromptPreparationOwner()
      const saveSession = vi.fn(
        async (_submitted: PersistedChatSession, options?: SaveSessionOptions) => {
          await gate.promise
          durable = preparations.apply(durable, options?.conversationCommands ?? [])
          return structuredClone(durable)
        }
      )
      vi.stubGlobal('window', {
        api: { sessions: { saveSession, loadOne: async () => structuredClone(durable) } }
      })
      const owner = new RuntimeSessionOwner({
        loadSession: async () => structuredClone(durable),
        mutateSession: async (_scope, mutate) => (durable = mutate(durable)),
        finalizeArtifacts: async () => []
      })
      let admitted = false
      const runtime = {
        state: {
          ...createSnapshot(['session-1']),
          ...(native ? { nativeContextCompactionSessionIds: ['session-1'] } : {})
        },
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
        compactSession: vi.fn().mockResolvedValue(createSnapshot(['session-1'])),
        sendPrompt: vi.fn(async (...args: unknown[]) => {
          const provenance = args[9] as RuntimeSessionScope
          await owner.begin({
            ...provenance,
            sessionId: 'session-1',
            projectId: durable.projectId,
            executionId: 'retry'
          })
          admitted = true
          return createSnapshot(['session-1'])
        })
      }
      const pending = recoverContextOverflowWorkspaceSession(runtime, 'session-1')
      try {
        await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
        expect(runtime.sendPrompt).not.toHaveBeenCalled()
      } finally {
        gate.resolve()
      }
      expect(await pending).toBe(true)
      await vi.waitFor(() => expect(admitted).toBe(true))
      expect(durable.conversationGraph!.runtimeSegments.map(({ id }) => id)).toEqual(
        originalSegmentIds
      )
      expect((runtime.sendPrompt.mock.calls[0][9] as RuntimeSessionScope).runtimeSegmentId).toBe(
        originalSegmentIds.at(-1)
      )
    }
  )

  it('rolls back only the unadmitted retry when cancellation arrives during Main preparation', async () => {
    seedOverflowedConversation()
    resetSessionConversationIntentsForTests()
    const original = useSessionStore.getState().sessions[0]
    const prompt = original.messages.at(-1)!
    const outcome = {
      kind: 'failed' as const,
      settledAt: original.updatedAt,
      error: original.error
    }
    let durable = setTurnOutcome(toPersistedSession(original), prompt.id, outcome)
    durable.runtimeTranscriptOwner = 'main'
    const graph = durable.conversationGraph!
    const frame = graph.frames.find(({ id }) => id === graph.rootFrameId)!
    durable.runtimeSessionAdmissions = [
      {
        executionId: 'original-admitted-execution',
        promptMessageId: prompt.id,
        promptRuntimeSegmentId: graph.messages.find(({ id }) => id === prompt.id)!
          .runtimeSegmentId!,
        rootFrameId: graph.rootFrameId,
        agentFrameId: frame.id,
        messageBranchId: frame.activeBranchId,
        runtimeSegmentId: graph.runtimeSegments.at(-1)!.id
      }
    ]
    useSessionStore.getState().hydrateSessions([durable])
    const baseline = structuredClone(durable)
    const gate = createDeferred<void>()
    const persistence = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({
          status: 'found',
          session: structuredClone(durable)
        }),
        saveSession: async (candidate) => {
          durable = { ...structuredClone(candidate), revision: (durable.revision ?? 0) + 1 }
          return structuredClone(durable)
        }
      },
      fileIndex: { syncSession: vi.fn(async () => []) },
      assertMutable: vi.fn(),
      notifyFilesChanged: vi.fn(),
      notifyRuntimeContextSessionUpdated: vi.fn(),
      notifyRuntimeTranscriptSessionUpdated: vi.fn(),
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn(
      async (candidate: PersistedChatSession, options?: SaveSessionOptions) => {
        if (options?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt'))
          await gate.promise
        return persistence.saveSession(candidate, options)
      }
    )
    vi.stubGlobal('window', {
      api: { sessions: { saveSession, loadOne: async () => structuredClone(durable) } }
    })
    const cancelledSessionIds = new Set<string>()
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      sendPrompt: vi.fn()
    }
    const recovery = recoverContextOverflowWorkspaceSession(
      runtime,
      'session-1',
      undefined,
      cancelledSessionIds
    )
    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
    await cancelWorkspaceRun(
      { cancel: vi.fn().mockResolvedValue(runtime.state) },
      'session-1',
      cancelledSessionIds
    )
    gate.resolve(undefined)

    expect(await recovery).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(durable.promptPreparation).toBeUndefined()
    expect(durable.activeRun).toBeUndefined()
    expect(durable.runtimeSessionAdmissions).toEqual(baseline.runtimeSessionAdmissions)
    expect(durable.messages).toEqual(baseline.messages)
    expect(durable.conversationGraph?.branches).toEqual(
      baseline.conversationGraph?.branches.map((branch) => ({
        ...branch,
        updatedAt: expect.any(Number)
      }))
    )
    const current = useSessionStore.getState().sessions[0]
    expect(current.status).toBe(baseline.status)
    expect(current.error).toBe(baseline.error)
    expect(current.messages.at(-1)?.turnOutcome).toEqual(outcome)
    expect(current.compacting).toBeUndefined()
  })

  it('uses native framework compaction and retries without replaying app-owned history', async () => {
    seedOverflowedConversation()
    syncWorkspaceAgentFirstOutputState(['session-1'])
    const staleNativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...staleNativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: staleNativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }

    const recovered = await recoverContextOverflowWorkspaceSession(
      runtime,
      'session-1',
      false,
      undefined,
      { target: 'opencode' },
      {
        frameworkId: 'opencode',
        providerId: 'provider',
        model: 'model',
        reasoningEffort: 'default'
      }
    )
    await flushRuntimeTasks()

    expect(recovered).toBe(true)
    expect(runtime.compactSession).toHaveBeenCalledWith('session-1', 'overflow-recovery')
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt.mock.calls[0]?.[1]).toBe('now compare with this new screenshot')
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toBeUndefined()
  })

  it('preserves linked PDF context when retrying after compaction', async () => {
    const pdfContext = {
      version: 1 as const,
      proseRegionsByBindingId: {
        'binding-1': [{ page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }]
      },
      bindings: [
        {
          version: 1 as const,
          bindingId: 'binding-1',
          sourceKind: 'artifact-version' as const,
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf' as const,
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }
    seedOverflowedConversation(false, pdfContext)
    usePreviewWorkbenchStore
      .getState()
      .setPdfProseRegions('binding-1', [
        { ...pdfContext.proseRegionsByBindingId['binding-1'][0], split: 0.6 }
      ])
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }

    expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1')).toBe(true)
    await flushRuntimeTasks()

    expect(runtime.sendPrompt.mock.calls[0]?.[4]).toEqual([
      expect.objectContaining({
        id: 'artifact-1',
        source: 'artifact',
        versionId: 'version-1',
        mimeType: 'application/pdf'
      })
    ])
    expect(useSessionStore.getState().sessions[0]?.messages.at(-1)?.pdfContext).toEqual(pdfContext)
  })

  it('preserves PDF region Evidence when retrying after compaction', async () => {
    const annotation = {
      id: 'pdf-region-1',
      kind: 'pdf' as const,
      target: 'agent' as const,
      source: {
        kind: 'upload-version' as const,
        projectId: 'default-project',
        sessionId: 'session-1',
        versionId: 'version-1',
        name: 'paper.pdf',
        path: 'upload-version:default-project/session-1/version-1',
        checksum: 'a'.repeat(64)
      },
      selector: {
        kind: 'region' as const,
        pageNumber: 2,
        rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
        pageRotation: 0,
        image: { mimeType: 'image/png' as const, data: 'AQID', byteLength: 3 }
      }
    }
    seedOverflowedConversation(false, undefined, [annotation])
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const compactedSnapshot = {
      ...nativeSnapshot,
      promptInFlight: false,
      promptInFlightSessionIds: []
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(compactedSnapshot),
      sendPrompt: vi.fn().mockResolvedValue(compactedSnapshot)
    }

    expect(await recoverContextOverflowWorkspaceSession(runtime, 'session-1', true)).toBe(true)
    await flushRuntimeTasks()

    expect(runtime.sendPrompt.mock.calls[0]?.[1]).toContain('"type":"pdf-region"')
    expect(runtime.sendPrompt.mock.calls[0]?.[14]).toEqual([
      { mimeType: 'image/png', data: 'AQID', byteLength: 3 }
    ])
    expect(useSessionStore.getState().sessions[0]?.messages.at(-1)?.annotations).toEqual([
      annotation
    ])
  })

  it('preserves the failed turn when compaction still reports runtime ownership', async () => {
    seedOverflowedConversation()
    const prematureSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1'],
      promptInFlight: true,
      promptInFlightSessionIds: ['session-1']
    }
    const runtime = {
      state: prematureSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(prematureSnapshot),
      sendPrompt: vi.fn()
    }

    const recovered = await recoverContextOverflowWorkspaceSession(runtime, 'session-1')

    expect(recovered).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]?.messages.at(-1)?.content).toBe(
      'now compare with this new screenshot'
    )
  })

  it('falls back to context reset and history replay when native compaction fails', async () => {
    const historyAttachments: UploadedAttachment[] = [
      {
        id: 'pdf',
        versionId: 'pdf-v2',
        versionNumber: 2,
        sessionId: 'session-1',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/private/INFLATED_BODY_MARKER',
        mimeType: 'application/pdf',
        size: 20
      },
      {
        id: 'data',
        versionId: 'data-v1',
        versionNumber: 1,
        sessionId: 'session-1',
        name: 'data.csv',
        originalName: 'data.csv',
        path: '/private/data',
        mimeType: 'text/csv',
        size: 30
      },
      {
        id: 'image',
        versionId: 'image-v3',
        versionNumber: 3,
        sessionId: 'session-1',
        name: 'figure.png',
        originalName: 'figure.png',
        path: '/private/figure',
        mimeType: 'image/png',
        size: 40
      }
    ]
    seedOverflowedConversation(false, undefined, undefined, historyAttachments)
    const before = useSessionStore.getState().sessions[0]
    const followUpId = before.messages.at(-1)!.id
    const frameId = before.conversationGraph?.activeFrameId
    const branchId = before.conversationGraph?.frames.find(
      (frame) => frame.id === frameId
    )?.activeBranchId
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(undefined),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      sendPrompt: vi.fn().mockResolvedValue(nativeSnapshot)
    }

    const recovered = await recoverContextOverflowWorkspaceSession(runtime, 'session-1')
    await flushRuntimeTasks()

    expect(recovered).toBe(true)
    expect(runtime.compactSession).toHaveBeenCalledWith('session-1', 'overflow-recovery')
    expect(runtime.resetSessionContext).toHaveBeenCalledTimes(1)
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('Analyze the first screenshot')
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual(
      historyAttachments.map((attachment) =>
        expect.objectContaining({
          id: attachment.id,
          versionId: attachment.versionId,
          versionNumber: attachment.versionNumber,
          path: `upload-version:default-project/session-1/${attachment.id}/${attachment.versionId}`
        })
      )
    )
    expect(JSON.stringify(runtime.sendPrompt.mock.calls[0])).not.toContain('INFLATED_BODY_MARKER')
    expect(JSON.stringify(runtime.sendPrompt.mock.calls[0])).not.toContain('/private/')
    const after = useSessionStore.getState().sessions[0]
    expect(after.id).toBe('session-1')
    expect(after.messages.filter((message) => message.id === followUpId)).toHaveLength(1)
    expect(after.conversationGraph?.activeFrameId).toBe(frameId)
    expect(
      after.conversationGraph?.frames.find((frame) => frame.id === frameId)?.activeBranchId
    ).toBe(branchId)
  })

  it.each([false, true])(
    'binds historical versions after native compaction with diagnostics=%s',
    async (diagnosticsEnabled) => {
      if (diagnosticsEnabled) {
        vi.stubGlobal('window', {
          api: { ...window.api, diagnostics: { reportRendererFailure: vi.fn() } }
        })
      }
      const attachment: UploadedAttachment = {
        id: 'paper',
        versionId: 'paper-v2',
        versionNumber: 2,
        sessionId: 'session-1',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/private/paper',
        mimeType: 'application/pdf',
        size: 20
      }
      const attachments = Array.from({ length: 10 }, (_, index) => ({
        ...attachment,
        id: `paper-${index}`,
        versionId: `paper-v${index}`,
        name: `${index}-${'x'.repeat(190)}.pdf`,
        originalName: `${index}-${'x'.repeat(190)}.pdf`
      }))
      seedOverflowedConversation(false, undefined, undefined, attachments)
      const snapshot = {
        ...createSnapshot(['session-1']),
        nativeContextCompactionSessionIds: ['session-1']
      }
      const runtime = {
        state: snapshot,
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        compactSession: vi.fn().mockResolvedValue(snapshot),
        sendPrompt: vi.fn().mockResolvedValue(snapshot)
      }
      const followUpId = useSessionStore.getState().sessions[0].messages.at(-1)!.id
      expect(
        await recoverContextOverflowWorkspaceSession(
          runtime,
          'session-1',
          false,
          undefined,
          { target: 'opencode', budget: 2000 },
          {
            frameworkId: 'opencode',
            providerId: 'provider',
            model: 'model',
            reasoningEffort: 'default'
          }
        )
      ).toBe(true)
      await flushRuntimeTasks()
      expect(runtime.resetSessionContext).not.toHaveBeenCalled()
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toBeUndefined()
      expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
      expect(runtime.sendPrompt.mock.calls[0]?.[17]).toEqual(
        diagnosticsEnabled
          ? expect.objectContaining({
              sendAttemptId: expect.any(String),
              promptMessageId: followUpId
            })
          : undefined
      )
      expect(runtime.sendPrompt.mock.calls[0]?.[18]).toEqual(
        attachments.map(({ id, versionId }) =>
          expect.objectContaining({
            id,
            versionId,
            path: `upload-version:default-project/session-1/${id}/${versionId}`
          })
        )
      )
      expect(
        useSessionStore
          .getState()
          .sessions[0].messages.filter((message) => message.id === followUpId)
      ).toHaveLength(1)
    }
  )

  it('does not reset or retry after native overflow recovery is cancelled', async () => {
    seedOverflowedConversation()
    const cancelledSessionIds = new Set<string>()
    const nativeSnapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    const runtime = {
      state: nativeSnapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      compactSession: vi.fn().mockImplementation(async () => {
        cancelledSessionIds.add('session-1')
        // Main treats the cancelled native control turn as a benign terminal response and the
        // coordinator therefore still returns a snapshot. Cancellation intent, not falsiness,
        // must prevent reset-and-retry.
        return nativeSnapshot
      }),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }

    const recovered = await recoverContextOverflowWorkspaceSession(
      runtime,
      'session-1',
      undefined,
      cancelledSessionIds
    )

    expect(recovered).toBe(false)
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      compacting: undefined
    })
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.content).toBe(
      'now compare with this new screenshot'
    )
  })

  it('keeps the error visible when the context reset itself fails', async () => {
    seedOverflowedConversation()

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockRejectedValue(new Error('ACP connection failed')),
      sendPrompt: vi.fn()
    }

    const recovered = await recoverContextOverflowWorkspaceSession(runtime, 'session-1')

    expect(recovered).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]?.status).toBe('error')
  })

  it('preserves Main failure state when overflow retry is cancelled during provider reattachment', async () => {
    seedOverflowedConversation()
    const before = useSessionStore.getState().sessions[0]
    const cancelledSessionIds = new Set<string>()
    const reattachment = createDeferred<{ sessionId: string }>()
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => reattachment.promise),
      resetSessionContext: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      sendPrompt: vi.fn()
    }
    const recovery = recoverContextOverflowWorkspaceSession(
      runtime,
      'session-1',
      undefined,
      cancelledSessionIds
    )
    await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())
    cancelledSessionIds.add('session-1')
    reattachment.resolve({ sessionId: 'session-1' })

    expect(await recovery).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    const current = useSessionStore.getState().sessions[0]
    expect(current.compacting).toBeUndefined()
    expect(current.status).toBe(before.status)
    expect(current.error).toBe(before.error)
    expect(current.failure).toBe(before.failure)
    expect(current.messages).toEqual(before.messages)
  })

  it('restores the overflowed user turn when retry preparation fails', async () => {
    seedOverflowedConversation()

    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockRejectedValue(new Error('adoption failed')),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      sendPrompt: vi.fn()
    }

    const recovered = await recoverContextOverflowWorkspaceSession(runtime, 'session-1')

    expect(recovered).toBe(false)
    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: 'now compare with this new screenshot'
        })
      ])
    )
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('triggers recovery once per overflow error event for an attached session', () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const recover = vi.fn().mockResolvedValue(true)
    const handled = new Set<string>()
    const cooldown = new Set<string>()
    const active = new Set<string>()
    const event = createEvent({
      id: 'overflow-1',
      kind: 'error',
      level: 'error',
      sessionId: 'session-1',
      title: 'Prompt failed',
      text: 'Internal error: Request too large (max 32MB).',
      failure: { category: 'input', reason: 'input/context-overflow', diagnostics: {} }
    })

    processContextOverflowRecovery(runtime, [event], handled, cooldown, active, recover)
    // A repeated snapshot delivering the same event must not recover twice.
    processContextOverflowRecovery(runtime, [event], handled, cooldown, active, recover)

    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith(runtime, 'session-1')
  })

  it('tracks only the live recovery separately from the cooldown', async () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    let finishRecovery!: () => void
    const recovery = new Promise<boolean>((resolve) => {
      finishRecovery = () => resolve(true)
    })
    const recover = vi.fn().mockReturnValue(recovery)
    const cooldown = new Set<string>()
    const active = new Set<string>()

    processContextOverflowRecovery(
      runtime,
      [
        createEvent({
          id: 'overflow-live',
          kind: 'error',
          level: 'error',
          sessionId: 'session-1',
          recoverable: 'context-overflow'
        })
      ],
      new Set(),
      cooldown,
      active,
      recover
    )

    expect(active).toEqual(new Set(['session-1']))
    finishRecovery()
    await recovery
    await Promise.resolve()

    expect(active).toEqual(new Set())
    expect(cooldown).toEqual(new Set(['session-1']))
  })

  it('triggers recovery from the recoverable marker even when the message does not match', () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const recover = vi.fn().mockResolvedValue(true)
    const event = createEvent({
      id: 'overflow-marker',
      kind: 'error',
      level: 'error',
      recoverable: 'context-overflow',
      sessionId: 'session-1',
      // An opaque wrapped message the text classifier would miss; the marker still drives recovery.
      text: 'Internal error: -32603'
    })

    processContextOverflowRecovery(runtime, [event], new Set(), new Set(), new Set(), recover)

    expect(recover).toHaveBeenCalledTimes(1)
  })

  it('ignores non-overflow errors, detached sessions, and sessions already recovering', () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const recover = vi.fn().mockResolvedValue(true)

    // An unrelated turn-level error is not a size overflow.
    processContextOverflowRecovery(
      runtime,
      [
        createEvent({
          id: 'e1',
          kind: 'error',
          level: 'error',
          sessionId: 'session-1',
          text: 'gateway 502'
        })
      ],
      new Set(),
      new Set(),
      new Set(),
      recover
    )
    // A detached session goes through the normal Resume path, not auto-recovery.
    processContextOverflowRecovery(
      runtime,
      [
        createEvent({
          id: 'e2',
          kind: 'error',
          level: 'error',
          sessionId: 'other-session',
          text: 'Request too large'
        })
      ],
      new Set(),
      new Set(),
      new Set(),
      recover
    )
    // A session already within its recovery cooldown is skipped.
    processContextOverflowRecovery(
      runtime,
      [
        createEvent({
          id: 'e3',
          kind: 'error',
          level: 'error',
          sessionId: 'session-1',
          text: 'Request too large'
        })
      ],
      new Set(),
      new Set(['session-1']),
      new Set(),
      recover
    )

    expect(recover).not.toHaveBeenCalled()
  })
})

describe('manual native context compaction', () => {
  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Preserve this conversation',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().finishRun('session-1')
  })

  it('invokes the attached framework capability without rewriting local messages', async () => {
    const snapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(snapshot),
      sendPrompt: vi.fn()
    }
    const before = useSessionStore.getState().sessions[0].messages

    await expect(compactWorkspaceSession(runtime, 'session-1')).resolves.toBe(true)

    expect(runtime.compactSession).toHaveBeenCalledWith('session-1')
    expect(useSessionStore.getState().sessions[0].messages).toEqual(before)
  })

  it('acquires a local compaction lock before the runtime snapshot returns', async () => {
    const snapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    let finishCompaction!: (value: AcpStateSnapshot) => void
    const pendingCompaction = new Promise<AcpStateSnapshot>((resolve) => {
      finishCompaction = resolve
    })
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockReturnValue(pendingCompaction),
      sendPrompt: vi.fn()
    }
    const messageCount = useSessionStore.getState().sessions[0].messages.length

    const compacting = compactWorkspaceSession(runtime, 'session-1')

    expect(useSessionStore.getState().sessions[0].compacting).toBe(true)
    await expect(
      sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'do not append while compacting',
        cwd: '/workspace/project'
      })
    ).resolves.toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages).toHaveLength(messageCount)

    finishCompaction(snapshot)
    await expect(compacting).resolves.toBe(true)
    expect(useSessionStore.getState().sessions[0].compacting).toBeUndefined()
  })

  it('surfaces a session failure when compaction returns no runtime snapshot', async () => {
    const snapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(undefined),
      sendPrompt: vi.fn()
    }

    await expect(compactWorkspaceSession(runtime, 'session-1')).resolves.toBe(false)

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      compacting: undefined
    })
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBe('Context compaction failed')
  })

  it('localizes the compaction failure with the existing activity catalog entry', async () => {
    await prepareI18nLocale('zh-Hans')
    initI18n('zh-Hans')
    try {
      const snapshot = {
        ...createSnapshot(['session-1']),
        nativeContextCompactionSessionIds: ['session-1']
      }
      await compactWorkspaceSession(
        {
          state: snapshot,
          createSession: vi.fn(),
          resumeSession: vi.fn(),
          resetSessionContext: vi.fn(),
          compactSession: vi.fn().mockResolvedValue(undefined),
          sendPrompt: vi.fn()
        },
        'session-1'
      )
      expect(
        useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
      ).toBe('上下文压缩失败')
    } finally {
      initI18n('en')
    }
  })

  it('refuses sessions whose framework does not expose native compaction', async () => {
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn(),
      sendPrompt: vi.fn()
    }

    await expect(compactWorkspaceSession(runtime, 'session-1')).resolves.toBe(false)
    expect(runtime.compactSession).not.toHaveBeenCalled()
  })

  it('refuses manual compaction for an errored session without clearing its failure', async () => {
    useSessionStore.getState().failRun('session-1', 'Preserve this failure')
    const snapshot = {
      ...createSnapshot(['session-1']),
      nativeContextCompactionSessionIds: ['session-1']
    }
    const runtime = {
      state: snapshot,
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      compactSession: vi.fn(),
      sendPrompt: vi.fn()
    }

    await expect(compactWorkspaceSession(runtime, 'session-1')).resolves.toBe(false)

    expect(runtime.compactSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      error: 'Preserve this failure',
      compacting: undefined
    })
  })

  it('keeps the local compaction lock until cancellation reaches a terminal response', async () => {
    useSessionStore.getState().beginCompaction('session-1')
    const cancelledSessionIds = new Set<string>()
    const runtime = { cancel: vi.fn().mockResolvedValue(createSnapshot(['session-1'])) }

    await cancelWorkspaceRun(runtime, 'session-1', cancelledSessionIds)

    expect(runtime.cancel).toHaveBeenCalledWith('session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      compacting: true
    })
    expect(cancelledSessionIds).toEqual(new Set(['session-1']))
  })

  it('rejects when runtime cancellation returns no terminal snapshot', async () => {
    const runtime = { cancel: vi.fn().mockResolvedValue(undefined) }

    await expect(cancelWorkspaceRun(runtime, 'session-1')).rejects.toThrow(
      'Agent cancellation failed'
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle'
    })
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toBeUndefined()
  })
})

describe('resendEditedWorkspaceMessage', () => {
  const baseTime = 1710000000000

  const createMessage = (
    id: string,
    role: 'user' | 'agent',
    content: string,
    createdAt: number,
    overrides: Partial<ChatMessage> = {}
  ): ChatMessage => ({
    id,
    role,
    content,
    status: 'complete' as const,
    eventIds: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides
  })

  const seedConversation = (): void => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            createMessage('user-1', 'user', 'first prompt', baseTime),
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200),
            createMessage('agent-2', 'agent', 'second answer', baseTime + 300),
            createMessage('user-3', 'user', 'third prompt', baseTime + 400)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 400
        }
      ],
      selectedSessionId: 'session-1'
    })
  }

  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([false, true])(
    'keeps the historical PDF reading policy on edited resend (prose areas: %s)',
    async (withProseAreas) => {
      seedConversation()
      const region = { page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
      const pdfContext: MessagePdfContextSnapshot = {
        version: 1,
        bindings: [
          {
            version: 1,
            bindingId: 'binding-1',
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceVersionId: 'version-1',
            sourceSessionId: 'source-session',
            name: 'paper.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 42,
            checksum: 'a'.repeat(64),
            linkedAt: 1
          }
        ],
        ...(withProseAreas ? { proseRegionsByBindingId: { 'binding-1': [region] } } : {})
      }
      useSessionStore.getState().replaceMessagePdfContext({
        sessionId: 'session-1',
        messageId: 'user-2',
        pdfContext
      })
      usePreviewWorkbenchStore
        .getState()
        .setPdfProseRegions('binding-1', [{ ...region, split: 0.6 }])
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      expect(
        await resendEditedWorkspaceMessage(runtime, {
          sessionId: 'session-1',
          messageId: 'user-2',
          text: 'Reconsider the paper'
        })
      ).toBe(true)
      await flushRuntimeTasks()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(useSessionStore.getState().sessions[0]?.messages.at(-1)?.pdfContext).toEqual(
        pdfContext
      )
    }
  )

  it('adopts the selected runtime before resetting and opening the edited run', async () => {
    seedConversation()
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        agentFrameworkId: 'claude-code',
        agentBackendId: 'claude-code:anthropic'
      }))
    }))

    const resumeGate = createDeferred<{
      sessionId: string
      cwd: string
      contextReset: boolean
      frameworkId: 'codex'
      backendId: string
    }>()
    const resetGate = createDeferred<{ sessionId: string; cwd: string; contextReset: boolean }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => resumeGate.promise),
      resetSessionContext: vi.fn(() => resetGate.promise),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }
    const preparationChanged = vi.fn()
    const drainRuntimeEvents = vi.fn().mockResolvedValue(undefined)
    const originalMessages = useSessionStore.getState().sessions[0]?.messages

    const resentPromise = resendEditedWorkspaceMessage(
      runtime,
      {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'second prompt, edited'
      },
      {
        supportsImageInput: true,
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:builtin-codex-subscription',
        onSendPreparationStateChange: preparationChanged,
        drainRuntimeEvents
      }
    )

    await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())
    expect(preparationChanged).toHaveBeenCalledWith('session-1', true)
    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(originalMessages)
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()

    resumeGate.resolve({
      sessionId: 'session-1',
      cwd: '/workspace/project',
      contextReset: false,
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    })
    await vi.waitFor(() => expect(runtime.resetSessionContext).toHaveBeenCalledOnce())
    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(originalMessages)
    expect(preparationChanged).not.toHaveBeenCalledWith('session-1', false)

    resetGate.resolve({ sessionId: 'session-1', cwd: '/workspace/project', contextReset: true })
    await expect(resentPromise).resolves.toBe(true)

    expect(runtime.resumeSession).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      'claude-code',
      'claude-code:anthropic',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    expect(runtime.resetSessionContext).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      true
    )
    expect(drainRuntimeEvents).toHaveBeenCalledOnce()
    expect(preparationChanged).toHaveBeenLastCalledWith('session-1', false)
    expect(
      useSessionStore.getState().sessions[0]?.messages.map((message) => message.content)
    ).toEqual(['first prompt', 'first answer', 'second prompt, edited'])
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('does not truncate or recreate an edited session deleted during adoption', async () => {
    seedConversation()
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        agentFrameworkId: 'claude-code',
        agentBackendId: 'claude-code:anthropic'
      }))
    }))

    const resumeGate = createDeferred<{
      sessionId: string
      cwd: string
      contextReset: boolean
      frameworkId: 'codex'
      backendId: string
    }>()
    const runtime = {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(() => resumeGate.promise),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const truncate = vi.spyOn(useSessionStore.getState(), 'truncateSessionFromMessage')
    const append = vi.spyOn(useSessionStore.getState(), 'appendUserMessage')

    const resent = resendEditedWorkspaceMessage(
      runtime,
      {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'second prompt, edited'
      },
      {
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:builtin-codex-subscription'
      }
    )
    await vi.waitFor(() => expect(runtime.resumeSession).toHaveBeenCalledOnce())

    useSessionStore.getState().deleteSession('session-1')
    resumeGate.resolve({
      sessionId: 'session-1',
      cwd: '/workspace/project',
      contextReset: true,
      frameworkId: 'codex',
      backendId: 'codex:builtin-codex-subscription'
    })

    await expect(resent).resolves.toBe(false)
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(truncate).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
    expect(runtime.createSession).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it.each(['claude-code', 'opencode', 'codebuddy', 'codex-response', 'codex-bridge'] as const)(
    'drains a prior stop before persistence can settle an edited %s run',
    async (target) => {
      seedConversation()
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }
      let pendingStop = true
      const drainRuntimeEvents = vi.fn(async () => {
        if (!pendingStop) return
        pendingStop = false
        await applyWorkspaceRuntimeEvent(
          createEvent({
            id: 'accepted-stop-before-edit',
            sessionId: 'session-1',
            kind: 'stop',
            promptMessageId: 'user-2'
          })
        )
      })
      const resent = await resendEditedWorkspaceMessage(
        runtime,
        { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
        {
          drainRuntimeEvents,
          // A pending Web stop can arrive while the save barrier yields, before provider dispatch.
          flushPersistence: drainRuntimeEvents,
          historyReplayDescriptor: { target }
        }
      )
      expect(resent).toBe(true)
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('first answer')
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).not.toContain('second prompt')
      expect(useSessionStore.getState().sessions[0]).toMatchObject({
        status: 'running',
        activeRun: { promptMessageId: expect.any(String) }
      })
    }
  )

  it('opens the resent run after reset, then replays the kept history', async () => {
    seedConversation()

    const resetGate = createDeferred<{ sessionId: string; cwd: string; contextReset: boolean }>()
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(() => resetGate.promise),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resentPromise = resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: 'user-2',
      text: 'second prompt, edited',
      parts: [{ type: 'text', text: 'second prompt, edited' }],
      forcedSkillIds: ['skill-forecast'],
      referencedArtifacts: []
    })
    await flushRuntimeTasks()

    // Keep the existing Branch visible until reset succeeds so a terminal event from the prior
    // runtime cannot settle the edited run.
    const duringReset = useSessionStore.getState().sessions[0]
    expect(duringReset?.messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      'user-2',
      'agent-2',
      'user-3'
    ])
    expect(duringReset?.status).toBe('idle')
    expect(duringReset?.activeRun).toBeUndefined()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()

    resetGate.resolve({ sessionId: 'session-1', cwd: '/workspace/project', contextReset: true })
    const resent = await resentPromise
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(runtime.resetSessionContext).toHaveBeenCalledWith(
      'session-1',
      '/workspace/project',
      'default-project',
      'ask',
      true
    )

    // The kept turns replay as a text preamble (the edited turn is not duplicated into it), and the
    // picked skill goes out as a forced skill on the resent prompt.
    expect(runtime.sendPrompt.mock.calls[0]?.[1]).toBe('second prompt, edited')
    const preamble = runtime.sendPrompt.mock.calls[0]?.[5]
    expect(preamble).toContain('first prompt')
    expect(preamble).toContain('first answer')
    expect(preamble).not.toContain('second prompt')
    expect(preamble).not.toContain('third prompt')
    expect(runtime.sendPrompt.mock.calls[0]?.[3]).toEqual(['skill-forecast'])
  })

  it.each([
    { text: 'second prompt, edited', taskInput: false },
    { text: '', taskInput: false },
    { text: 'second prompt, edited', taskInput: true }
  ])(
    'retains the source Upload Version on edit ($text, Task input $taskInput)',
    async ({ text, taskInput }) => {
      const sourceUpload = {
        id: 'upload-source',
        versionId: 'upload-version-source',
        versionNumber: 1,
        sessionId: 'source-session',
        name: taskInput ? 'measurements.png' : 'measurements.csv',
        originalName: taskInput ? 'measurements.png' : 'measurements.csv',
        mimeType: taskInput ? 'image/png' : 'text/csv',
        size: 24,
        sha256: 'source-checksum',
        ...(taskInput ? { taskInput: true as const } : {})
      }
      useSessionStore.setState({
        ...createInitialSessionState(),
        sessions: [
          {
            id: 'session-1',
            projectId: 'default-project',
            title: 'Conversation',
            cwd: '/workspace/project',
            status: 'idle' as const,
            messages: [
              createMessage('user-1', 'user', 'first prompt', baseTime),
              createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
              createMessage('user-2', 'user', 'second prompt', baseTime + 200, {
                uploads: [sourceUpload]
              }),
              createMessage('agent-2', 'agent', 'second answer', baseTime + 300)
            ],
            createdAt: baseTime,
            updatedAt: baseTime + 300
          }
        ],
        selectedSessionId: 'session-1'
      })
      const finalizeSession = vi.fn(
        async ({ attachments }: FinalizeUploadSessionRequest) => attachments
      )
      vi.stubGlobal('window', {
        api: { sessions: createSessionPolicyApi(), uploads: { finalizeSession } }
      })
      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }

      const resent = await resendEditedWorkspaceMessage(
        runtime,
        { sessionId: 'session-1', messageId: 'user-2', text },
        { agentFrameworkId: 'claude-code', supportsImageInput: false }
      )
      await flushRuntimeTasks()

      expect(resent).toBe(true)
      expect(finalizeSession).not.toHaveBeenCalled()
      expect(runtime.sendPrompt.mock.calls[0]?.[2]).toEqual([
        expect.objectContaining({
          id: 'upload-source',
          versionId: 'upload-version-source',
          path: 'upload-version:default-project/source-session/upload-source/upload-version-source',
          ...(taskInput ? { taskInput: true } : {})
        })
      ])
      expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()

      const editedSession = useSessionStore.getState().sessions[0]
      expect(editedSession.messages.at(-1)).toMatchObject({
        content: text,
        uploads: [
          expect.objectContaining({
            versionId: 'upload-version-source',
            sessionId: 'source-session',
            ...(taskInput ? { taskInput: true } : {})
          })
        ]
      })
      expect(
        editedSession.conversationGraph?.messages.find((message) => message.id === 'user-2')
          ?.uploads
      ).toEqual([expect.objectContaining({ versionId: 'upload-version-source' })])
      expect(editedSession.conversationGraph?.branches).toHaveLength(2)
    }
  )

  it('keeps edited attachments newest within the Composer replay limit', async () => {
    const versionedUpload = (id: string): NonNullable<ChatMessage['uploads']>[number] => ({
      id,
      versionId: `${id}-version`,
      versionNumber: 1,
      sessionId: 'source-session',
      name: `${id}.txt`,
      originalName: `${id}.txt`,
      mimeType: 'text/plain',
      size: 24
    })
    const historyUploads = Array.from({ length: MAX_COMPOSER_ATTACHMENTS }, (_, index) =>
      versionedUpload(`history-${index}`)
    )
    const editedUploads = [versionedUpload('edited-0'), versionedUpload('edited-1')]
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            createMessage('user-1', 'user', 'first prompt', baseTime, {
              uploads: historyUploads
            }),
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200, {
              uploads: editedUploads
            }),
            createMessage('agent-2', 'agent', 'second answer', baseTime + 300)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 300
        }
      ],
      selectedSessionId: 'session-1'
    })
    vi.stubGlobal('window', {
      api: { sessions: createSessionPolicyApi(), uploads: { finalizeSession: vi.fn() } }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await expect(
      resendEditedWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'second prompt, edited'
      })
    ).resolves.toBe(true)
    await flushRuntimeTasks()

    expect(
      runtime.sendPrompt.mock.calls[0]?.[2]?.map((attachment: UploadedAttachment) => attachment.id)
    ).toEqual(['edited-0', 'edited-1'])
    expect(
      runtime.sendPrompt.mock.calls[0]?.[6]?.map((attachment: UploadedAttachment) => attachment.id)
    ).toEqual([
      'history-2',
      'history-3',
      'history-4',
      'history-5',
      'history-6',
      'history-7',
      'history-8',
      'history-9'
    ])
    const editedSession = useSessionStore.getState().sessions[0]
    expect(editedSession.messages.at(-1)?.uploads).toHaveLength(editedUploads.length)
    const activeFrame = editedSession.conversationGraph?.frames.find(
      (frame) => frame.id === editedSession.conversationGraph?.activeFrameId
    )
    const activeBranch = editedSession.conversationGraph?.branches.find(
      (branch) => branch.id === activeFrame?.activeBranchId
    )
    const activeHead = editedSession.conversationGraph?.messages.find(
      (message) => message.id === activeBranch?.headMessageId
    )
    expect(activeHead).toMatchObject({
      content: 'second prompt, edited',
      uploads: editedUploads
    })
  })

  it('filters edited image uploads for a text-only runtime without a Vision relay', async () => {
    const versionedUpload = (
      id: string,
      name: string,
      mimeType: string
    ): NonNullable<ChatMessage['uploads']> => [
      {
        id,
        versionId: `${id}-version`,
        versionNumber: 1,
        sessionId: 'source-session',
        name,
        originalName: name,
        mimeType,
        size: 24
      }
    ]
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            createMessage('user-1', 'user', 'first prompt', baseTime),
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200, {
              uploads: [
                ...versionedUpload('photo', 'photo.png', 'application/octet-stream'),
                ...versionedUpload('notes', 'notes.txt', 'text/plain')
              ]
            })
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })
    vi.stubGlobal('window', {
      api: { sessions: createSessionPolicyApi(), uploads: { finalizeSession: vi.fn() } }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await expect(
      resendEditedWorkspaceMessage(
        runtime,
        { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
        { supportsImageInput: false }
      )
    ).resolves.toBe(true)
    await flushRuntimeTasks()

    expect(runtime.sendPrompt.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({ id: 'notes', name: 'notes.txt' })
    ])
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.uploads).toHaveLength(2)
  })

  it('upgrades a legacy source upload before cutting the edited Branch', async () => {
    const legacyUpload = {
      id: 'legacy-upload',
      sessionId: 'source-session',
      name: 'legacy.csv',
      originalName: 'legacy.csv',
      path: '/legacy/session-1/legacy.csv',
      mimeType: 'text/csv',
      size: 18,
      checksum: 'legacy-checksum'
    }
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            createMessage('user-1', 'user', 'first prompt', baseTime),
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200, {
              uploads: [legacyUpload]
            }),
            createMessage('agent-2', 'agent', 'second answer', baseTime + 300)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 300
        }
      ],
      selectedSessionId: 'session-1'
    })
    const finalizeSession = vi.fn(async ({ attachments }: FinalizeUploadSessionRequest) => [
      {
        ...attachments[0],
        versionId: 'legacy-upload-version-1',
        versionNumber: 1,
        path: '/durable/legacy-upload-version-1/content',
        checksum: 'legacy-checksum'
      }
    ])
    vi.stubGlobal('window', {
      api: { sessions: createSessionPolicyApi(), uploads: { finalizeSession } }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    await expect(
      resendEditedWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'second prompt, edited'
      })
    ).resolves.toBe(true)
    await flushRuntimeTasks()

    expect(finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'source-session' })
    )
    expect(runtime.sendPrompt.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({ versionId: 'legacy-upload-version-1' })
    ])
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()

    const editedSession = useSessionStore.getState().sessions[0]
    const originalRevision = editedSession.conversationGraph?.messages.find(
      (message) => message.id === 'user-2'
    )
    // The original Branch remains immutable; only the edited prompt receives the finalized Version.
    expect(originalRevision?.uploads).toEqual([
      expect.objectContaining({ path: legacyUpload.path })
    ])
    expect(editedSession.messages.at(-1)?.uploads).toEqual([
      expect.objectContaining({ versionId: 'legacy-upload-version-1' })
    ])
  })

  it('keeps the original Branch intact when source attachment finalization is incomplete', async () => {
    seedConversation()
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        messages: session.messages.map((message) =>
          message.id === 'user-2'
            ? {
                ...message,
                uploads: [
                  {
                    id: 'upload-source',
                    sessionId: 'session-1',
                    name: 'measurements.csv',
                    originalName: 'measurements.csv',
                    path: '/legacy/session-1/measurements.csv',
                    mimeType: 'text/csv',
                    size: 24,
                    checksum: 'source-checksum'
                  }
                ]
              }
            : message
        )
      }))
    }))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        uploads: { finalizeSession: vi.fn().mockResolvedValue([]) }
      }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn()
    }
    const originalMessageIds = useSessionStore.getState().sessions[0].messages.map(({ id }) => id)

    await expect(
      resendEditedWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'second prompt, edited'
      })
    ).resolves.toBe(false)

    expect(useSessionStore.getState().sessions[0].messages.map(({ id }) => id)).toEqual(
      originalMessageIds
    )
    expect(useSessionStore.getState().sessions[0].conversationGraph?.branches).toHaveLength(1)
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toContain('Upload finalization did not return the attachment: upload-source')
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('keeps the transcript intact when the context reset fails', async () => {
    seedConversation()

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockRejectedValue(new Error('ACP connection failed')),
      sendPrompt: vi.fn()
    }

    const resent = await resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: 'user-2',
      text: 'second prompt, edited'
    })

    expect(resent).toBe(false)
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]?.messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      'user-2',
      'agent-2',
      'user-3'
    ])
    expect(useSessionStore.getState().sessions[0]?.status).toBe('idle')
    expect(
      useWorkspaceOperationErrors.getState().errors[useSessionStore.getState().sessions[0].id]
    ).toEqual(expect.any(String))
  })

  it('refuses an edited resend before truncating while runtime compaction is in flight', async () => {
    seedConversation()

    const runtime = {
      state: {
        ...createSnapshot(['session-1']),
        promptInFlight: true,
        promptInFlightSessionIds: ['session-1']
      },
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const messagesBeforeResend = useSessionStore.getState().sessions[0]?.messages

    const resent = await resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: 'user-2',
      text: 'second prompt, edited'
    })

    expect(resent).toBe(false)
    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(messagesBeforeResend)
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
  })

  it('omits agent images when resending an edit into a text-only model', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              ...createMessage('user-1', 'user', 'first prompt', baseTime),
              images: [{ id: 'img-1', mimeType: 'image/png', data: 'AQID', byteLength: 3 }]
            },
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(
      runtime,
      { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
      { supportsImageInput: false }
    )
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('first prompt')
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toBeUndefined()
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
    const session = useSessionStore.getState().sessions[0]
    expect(session?.messages.slice(0, 2).map((message) => message.id)).toEqual([
      'user-1',
      'agent-1'
    ])
    expect(session?.messages.at(-1)?.content).toBe('second prompt, edited')
    expect(session?.error).toBeUndefined()
  })

  it('replays original session images when a text-only model has a Vision relay', async () => {
    const originalImage = {
      id: 'img-1',
      mimeType: 'image/png' as const,
      data: 'AQID',
      byteLength: 3
    }
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              ...createMessage('user-1', 'user', 'first prompt', baseTime),
              images: [originalImage]
            },
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(
      runtime,
      { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
      { supportsImageInput: true }
    )
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toEqual([
      { ...originalImage, sourceMessageId: 'user-1', sourceImageId: 'img-1' }
    ])
    expect(useSessionStore.getState().sessions[0].messages[0].images).toEqual([originalImage])
  })

  it('retains generic image references before a text-only edited resend', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              ...createMessage('user-1', 'user', 'first prompt', baseTime),
              uploads: [
                createAttachment({
                  id: 'photo',
                  name: 'photo.png',
                  mimeType: 'application/octet-stream'
                }),
                createAttachment({ id: 'notes', name: 'notes.txt', mimeType: 'text/plain' })
              ]
            },
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(
      runtime,
      { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
      { supportsImageInput: false }
    )
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual([
      expect.objectContaining({ id: 'photo', name: 'photo.png' }),
      expect.objectContaining({ id: 'notes', name: 'notes.txt' })
    ])
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
    const session = useSessionStore.getState().sessions[0]
    expect(session?.error).toBeUndefined()
  })

  it('replays earlier uploaded images with their Project-scoped Version locator after an edit', async () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              ...createMessage('user-1', 'user', 'first prompt', baseTime),
              uploads: [
                createAttachment({
                  id: 'upload-1',
                  sessionId: 'source-session',
                  versionId: 'upload-version-1',
                  versionNumber: 1,
                  name: 'photo.png',
                  originalName: 'photo.png',
                  mimeType: 'image/png'
                })
              ]
            },
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100),
            createMessage('user-2', 'user', 'second prompt', baseTime + 200)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(
      runtime,
      { sessionId: 'session-1', messageId: 'user-2', text: 'second prompt, edited' },
      { supportsImageInput: true }
    )
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual([
      expect.objectContaining({
        id: 'upload-1',
        path: 'upload-version:project-1/source-session/upload-1/upload-version-1'
      })
    ])
  })
})

describe('edit resend reply streaming', () => {
  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const seedEditableConversation = (): void => {
    const createdAt = 1710000000000
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle',
          messages: [
            {
              id: 'user-1',
              role: 'user',
              content: 'first prompt',
              status: 'complete',
              eventIds: [],
              createdAt,
              updatedAt: createdAt
            },
            {
              id: 'agent-1',
              role: 'agent',
              content: 'first answer',
              status: 'complete',
              eventIds: [],
              createdAt: createdAt + 100,
              updatedAt: createdAt + 100
            },
            {
              id: 'user-2',
              role: 'user',
              content: 'second prompt',
              status: 'complete',
              eventIds: [],
              createdAt: createdAt + 200,
              updatedAt: createdAt + 200
            }
          ],
          createdAt,
          updatedAt: createdAt + 200
        }
      ],
      selectedSessionId: 'session-1'
    })
  }

  it('grows an agent bubble from streamed reply events after the truncate-and-resend', async () => {
    const baseTime = 1710000000000
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              id: 'user-1',
              role: 'user' as const,
              content: 'first prompt',
              status: 'complete' as const,
              eventIds: [],
              createdAt: baseTime,
              updatedAt: baseTime
            },
            {
              id: 'agent-1',
              role: 'agent' as const,
              content: 'first answer',
              status: 'complete' as const,
              eventIds: [],
              createdAt: baseTime + 100,
              updatedAt: baseTime + 100
            },
            {
              id: 'user-2',
              role: 'user' as const,
              content: 'second prompt',
              status: 'complete' as const,
              eventIds: [],
              createdAt: baseTime + 200,
              updatedAt: baseTime + 200
            }
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 200
        }
      ],
      selectedSessionId: 'session-1'
    })

    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: 'user-2',
      text: 'second prompt, edited'
    })
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    const afterResend = useSessionStore.getState().sessions[0]
    // The adjusted prompt is appended as the latest user turn and the run is live.
    expect(afterResend?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: 'second prompt, edited'
    })
    expect(afterResend?.status).toBe('running')

    // The agent's streamed reply lands as a new bubble answering the resent prompt.
    await applyWorkspaceRuntimeEvent(
      createEvent({
        id: 'event-reply-1',
        sessionId: 'session-1',
        role: 'assistant',
        messageId: 'agent-reply-1',
        text: 'edited answer'
      })
    )

    const messages = useSessionStore.getState().sessions[0]?.messages ?? []
    expect(messages.at(-1)).toMatchObject({
      role: 'agent',
      content: 'edited answer',
      status: 'streaming',
      responseToMessageId: afterResend?.activeRun?.promptMessageId
    })
  })

  it('resends an annotation-only revision through the unified prompt pipeline', async () => {
    seedEditableConversation()
    const annotation = {
      id: 'quote-1',
      kind: 'text' as const,
      target: 'agent' as const,
      quote: 'Quoted evidence',
      note: 'Updated note',
      source: {
        kind: 'agent-message' as const,
        sessionId: 'session-1',
        messageId: 'agent-1'
      }
    }
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        cwd: '/workspace/project',
        contextReset: true
      }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const resent = await resendEditedWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      messageId: 'user-2',
      text: '',
      annotations: [annotation]
    })
    await flushRuntimeTasks()

    expect(resent).toBe(true)
    expect(useSessionStore.getState().sessions[0]?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: '',
      annotations: [annotation]
    })
    expect(runtime.sendPrompt.mock.calls[0]?.[1]).toContain(
      '"type":"quote","content":"Quoted evidence","source":{"kind":"agent-message","sessionId":"session-1","messageId":"agent-1"},"instruction":"Updated note"'
    )
  })

  it('revalidates a fixed image source before truncating an edited message branch', async () => {
    seedEditableConversation()
    const acquire = vi.fn().mockRejectedValue(new Error('missing fixed version'))
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        previewResources: { acquire, release: vi.fn().mockResolvedValue(undefined) }
      }
    })
    const runtime = {
      state: createSnapshot(['session-1']),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
    const messagesBefore = useSessionStore.getState().sessions[0]?.messages
    const annotation = {
      id: 'point-1',
      kind: 'image-point' as const,
      target: 'agent' as const,
      note: 'Inspect the fixed point.',
      source: {
        kind: 'artifact-version' as const,
        projectId: 'default-project',
        sessionId: 'session-1',
        versionId: 'deleted-version',
        name: 'figure.png',
        path: 'artifact-version:default-project/session-1/artifact-1/deleted-version',
        mimeType: 'image/png'
      },
      point: { x: 0.25, y: 0.75 },
      naturalSize: { width: 1200, height: 800 }
    }

    await expect(
      resendEditedWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        messageId: 'user-2',
        text: 'edited prompt',
        annotations: [annotation]
      })
    ).rejects.toThrow('An annotated image is no longer available')

    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'artifact',
        projectId: 'default-project',
        fileId: 'artifact-1',
        versionId: 'deleted-version'
      })
    )
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(runtime.sendPrompt).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]?.messages).toEqual(messagesBefore)
  })
})

describe('sendWorkspaceMessage replay image filtering', () => {
  const baseTime = 1710000000000

  const createMessage = (
    id: string,
    role: 'user' | 'agent',
    content: string,
    createdAt: number
  ): ChatMessage => ({
    id,
    role,
    content,
    status: 'complete',
    eventIds: [],
    createdAt,
    updatedAt: createdAt
  })

  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ['open-science-agent', true],
    ['claude-code', false]
  ] as const)(
    'handles image references for text-only %s replay',
    async (frameworkId, keepsImages) => {
      useSessionStore.setState({
        ...createInitialSessionState(),
        sessions: [
          {
            id: 'session-1',
            agentFrameworkId: frameworkId,
            projectId: 'default-project',
            title: 'Conversation',
            cwd: '/workspace/project',
            status: 'idle' as const,
            messages: [
              {
                ...createMessage('user-1', 'user', 'first prompt', baseTime),
                uploads: [
                  createAttachment({ id: 'photo', name: 'photo.png', mimeType: 'image/png' }),
                  createAttachment({
                    id: 'task-photo',
                    versionId: 'task-photo-v1',
                    versionNumber: 1,
                    sessionId: 'source-session',
                    name: 'task-photo.png',
                    mimeType: 'image/png',
                    taskInput: true
                  }),
                  createAttachment({ id: 'notes', name: 'notes.txt', mimeType: 'text/plain' })
                ]
              },
              createMessage('agent-1', 'agent', 'first answer', baseTime + 100)
            ],
            createdAt: baseTime,
            updatedAt: baseTime + 100
          }
        ],
        selectedSessionId: 'session-1'
      })

      const runtime = {
        state: createSnapshot(['session-1']),
        createSession: vi.fn(),
        resumeSession: vi.fn(),
        resetSessionContext: vi.fn(),
        sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
      }

      const sent = await sendWorkspaceMessage(runtime, {
        sessionId: 'session-1',
        text: 'follow up',
        cwd: '/workspace/project',
        forceHistoryReplay: true,
        supportsImageInput: false
      })
      await flushRuntimeTasks()

      expect(sent).toBeDefined()
      expect(runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(runtime.sendPrompt.mock.calls[0]?.[5]).toContain('first prompt')
      expect(runtime.sendPrompt.mock.calls[0]?.[6]).toEqual([
        ...(keepsImages ? [expect.objectContaining({ id: 'photo', name: 'photo.png' })] : []),
        expect.objectContaining({ id: 'task-photo', versionId: 'task-photo-v1', taskInput: true }),
        expect.objectContaining({ id: 'notes', name: 'notes.txt' })
      ])
      expect(runtime.sendPrompt.mock.calls[0]?.[7]).toBeUndefined()
      const session = useSessionStore.getState().sessions[0]
      expect(session?.error).toBeUndefined()
    }
  )

  it('resets native image context but replays originals through the Vision relay', async () => {
    const originalImage = {
      id: 'img-1',
      mimeType: 'image/png' as const,
      data: 'AQID',
      byteLength: 3
    }
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'Conversation',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            {
              ...createMessage('user-1', 'user', 'first prompt', baseTime),
              images: [originalImage]
            },
            createMessage('agent-1', 'agent', 'first answer', baseTime + 100)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 100
        }
      ],
      selectedSessionId: 'session-1'
    })
    const runtime = {
      state: createSnapshot([]),
      createSession: vi.fn(),
      resumeSession: vi.fn().mockResolvedValue({ contextReset: false }),
      resetSessionContext: vi.fn().mockResolvedValue({ contextReset: true }),
      sendPrompt: vi.fn().mockResolvedValue(createSnapshot(['session-1']))
    }

    const sent = await sendWorkspaceMessage(runtime, {
      sessionId: 'session-1',
      text: 'follow up',
      cwd: '/workspace/project',
      supportsImageInput: false,
      supportsImageRelay: true
    })
    await flushRuntimeTasks()

    expect(sent).toBeDefined()
    expect(runtime.resetSessionContext).toHaveBeenCalledOnce()
    expect(runtime.sendPrompt.mock.calls[0]?.[7]).toEqual([
      { ...originalImage, sourceMessageId: 'user-1', sourceImageId: 'img-1' }
    ])
  })
})

describe('Codex conversation recovery', () => {
  const sessionId = 'codex-mismatch'
  const priorProviderSessionId = 'original-provider-session'
  type RecoveryRuntime = Parameters<typeof recoverCodexWorkspaceSession>[0]
  const seed = (
    recoverableTransport?: 'auto'
  ): RecoveryRuntime & {
    resetSessionContext: Mock<RecoveryRuntime['resetSessionContext']>
  } => {
    useSessionStore.setState({ sessions: [] })
    useSessionStore.getState().appendUserMessage({
      sessionId,
      cwd: '/workspace/project',
      content: 'Existing conversation history',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:current-provider'
    })
    useSessionStore.getState().finishRun(sessionId)
    useSessionStore.getState().markResumed(sessionId, { providerSessionId: priorProviderSessionId })
    const rawError = {
      code: CODEX_SESSION_PROVIDER_MISMATCH,
      message: 'Provider mismatch details',
      parameters: {
        savedProvider: 'openai',
        currentProvider: recoverableTransport ? 'open-science-chatgpt-https' : 'imported',
        ...(recoverableTransport ? { recoverableTransport } : {})
      }
    }
    reportWorkspaceOperationError(sessionId, getResumeFailureMessage(rawError), { rawError })
    return {
      state: createSnapshot(),
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      resetSessionContext: vi.fn(),
      sendPrompt: vi.fn()
    }
  }

  it('waits for the connection change before resuming the original subscription thread', async () => {
    const runtime = seed('auto')
    const sequence: string[] = []
    const restore = vi.fn(async () => {
      sequence.push('restore')
    })
    const resume = vi.fn(async () => {
      sequence.push('resume')
    })
    vi.stubGlobal('window', {
      api: {
        sessions: createSessionPolicyApi(),
        settings: {
          restoreCodexSubscriptionTransport: restore
        }
      }
    })
    await recoverCodexWorkspaceSession(
      runtime,
      sessionId,
      'restore-transport',
      {
        frameworkId: 'codex',
        providerId: 'builtin-codex-subscription',
        reasoningEffort: 'default'
      },
      resume
    )
    expect(sequence).toEqual(['restore', 'resume'])
    expect(restore).toHaveBeenCalledWith({
      transport: 'auto',
      currentProvider: 'open-science-chatgpt-https'
    })
    expect(runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].providerSessionId).toBe(priorProviderSessionId)
  })

  it.each([true, false])(
    'updates history replay only after the user-approved reset succeeds (%s)',
    async (succeeds) => {
      const runtime = seed()
      const target = {
        frameworkId: 'codex',
        providerId: 'current-provider',
        reasoningEffort: 'default'
      } as const
      if (succeeds) {
        runtime.resetSessionContext.mockResolvedValueOnce({
          sessionId,
          frameworkId: 'codex',
          backendId: 'codex:current-provider',
          providerSessionId: 'replacement-provider-session'
        })
      } else runtime.resetSessionContext.mockRejectedValueOnce(new Error('Replacement failed'))

      const recover = recoverCodexWorkspaceSession(
        runtime,
        sessionId,
        'continue-with-current-setup',
        target,
        vi.fn()
      )
      if (succeeds) await recover
      else await expect(recover).rejects.toThrow('Replacement failed')

      expect(runtime.resetSessionContext).toHaveBeenCalledWith(
        sessionId,
        '/workspace/project',
        expect.any(String),
        expect.any(String),
        true,
        target,
        undefined,
        { persistAttachment: true }
      )
      const session = useSessionStore.getState().sessions[0]
      expect(session.providerSessionId).toBe(
        succeeds ? 'replacement-provider-session' : priorProviderSessionId
      )
      expect(session.pendingHistoryReplay).toEqual(succeeds ? { kind: 'all' } : undefined)
      expect(session.messages[0].content).toBe('Existing conversation history')
      expect(runtime.sendPrompt).not.toHaveBeenCalled()
    }
  )
})
