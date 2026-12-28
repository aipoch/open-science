import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { continueInterruptedTurn } from '../../../../main/acp/interrupted-turn-continuation'
import { RuntimeSessionOwner } from '../../../../main/session-persistence/runtime-session-owner'
import { SessionPersistenceStateOwner } from '../../../../main/session-persistence/state-owner'
import type {
  AcpContinueInterruptedTurnRequest,
  AcpPromptRequest,
  AcpStateSnapshot
} from '../../../../shared/acp'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession,
  type SaveSessionOptions
} from '../../../../shared/session-persistence'
import {
  acknowledgeSessionConversationCommands,
  pendingSessionConversationCommands,
  resetSessionConversationIntentsForTests
} from '../../stores/session-conversation-intents'
import { toPersistedSession, useSessionStore, type ChatSession } from '../../stores/session-store'
import { ensureSessionContentLoaded } from '../session-persistence/session-history'
import { resetWorkspacePromptRollbacksForTests } from './workspace-prompt-preparation'
import { useWorkspaceOperationErrors } from './workspace-operation-error'
import { createWorkspaceRuntimeSessionLifecycleOwner } from './workspace-runtime-session-lifecycle-owner'
import { sendWorkspaceMessage } from './workspace-runtime-command-owner'
import { resetSessionPersistenceWriteFailuresForTests } from '../session-persistence/session-persistence'

// Exercise the renderer intent boundary and Main admission against the same durable authority.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const harness = (contextReset = false, withRoutedMessages = false) => {
  let durable: PersistedChatSession = materializeSessionConversationGraph({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Interrupted',
    cwd: '/workspace',
    status: 'error',
    agentFrameworkId: 'codex',
    providerSessionId: 'provider-old',
    runtimeTranscriptOwner: 'main',
    revision: 1,
    resumeRecovery: { kind: 'resume-required', cause: 'app-restart', promptMessageId: 'prompt-1' },
    messages: [
      {
        id: 'prompt-1',
        role: 'user',
        content: 'Continue research',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      ...(withRoutedMessages
        ? ['steering-1', 'steering-2'].map((id, index) => ({
            id,
            role: 'user' as const,
            content: 'Additional instruction',
            responseToMessageId: 'prompt-1',
            status: 'complete' as const,
            eventIds: [],
            createdAt: 2 + index,
            updatedAt: 2 + index
          }))
        : [])
    ],
    createdAt: 1,
    updatedAt: 2
  } satisfies PersistedChatSession)
  const originalSegment = durable.conversationGraph!.messages[0].runtimeSegmentId
  useSessionStore.setState({
    sessions: [structuredClone(durable) as ChatSession],
    selectedSessionId: durable.id
  })
  const saveSession = vi.fn(async (candidate: PersistedChatSession) => {
    durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
    return structuredClone(durable)
  })
  const persistence = new SessionPersistenceStateOwner({
    repository: {
      loadSessionWithDiagnostics: async () => ({
        status: 'found',
        session: structuredClone(durable)
      }),
      saveSession
    },
    fileIndex: { syncSession: vi.fn(async () => []) },
    assertMutable: vi.fn(),
    notifyFilesChanged: vi.fn(),
    notifyRuntimeContextSessionUpdated: vi.fn(),
    notifyRuntimeTranscriptSessionUpdated: vi.fn(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  })
  vi.stubGlobal('window', {
    api: {
      sessions: {
        saveSession: (session: PersistedChatSession, options?: SaveSessionOptions) =>
          persistence.saveSession(session, options),
        loadOne: async () => structuredClone(durable)
      }
    }
  })
  const admission = new RuntimeSessionOwner({
    loadSession: async () => structuredClone(durable),
    mutateSession: (scope, mutate) => persistence.mutateRuntimeSession(scope, mutate),
    finalizeArtifacts: vi.fn(async () => [])
  })
  const providerDispatch = vi.fn<(request: AcpPromptRequest) => Promise<void>>(
    async () => undefined
  )
  const state: AcpStateSnapshot = {
    status: 'connected',
    cwd: '/workspace',
    sessionIds: [],
    events: [],
    pendingPermissions: [],
    permissionProfiles: {},
    permissionGrants: {},
    contextUsageBySession: {},
    promptInFlight: false,
    promptInFlightSessionIds: [],
    agentPromptInFlightSessionIds: []
  }
  const continuation = vi.fn(async (request: AcpContinueInterruptedTurnRequest) =>
    continueInterruptedTurn(
      {
        loadSession: async () => structuredClone(durable),
        runtime: {
          getState: () => state,
          getLatestUserPrompt: () => undefined,
          startContinuation: async (prompt) => {
            await admission.begin({
              promptMessageId: prompt.provenanceContext!.promptMessageId,
              agentFrameId: prompt.provenanceContext!.agentFrameId!,
              messageBranchId: prompt.provenanceContext!.messageBranchId!,
              runtimeSegmentId: prompt.provenanceContext!.runtimeSegmentId!,
              projectId: durable.projectId!,
              sessionId: durable.id,
              executionId: 'recovery-execution'
            })
            await providerDispatch(prompt)
          }
        }
      },
      request
    )
  )
  const flush = vi.fn(async () => {
    const current = useSessionStore.getState().sessions[0]
    const saved = await persistence.saveSession(toPersistedSession(current), {
      conversationCommands: pendingSessionConversationCommands(current.id)
    })
    await receiveSaveResponse()
    acknowledgeSessionConversationCommands(saved)
    useSessionStore.getState().applyDurableSessionProjection({
      source: current,
      session: saved,
      mode: 'runtime-transcript-authority'
    })
  })
  const receiveSaveResponse = vi.fn(async () => {})
  const runtime = {
    state,
    createSession: vi.fn(),
    resetSessionContext: vi.fn(),
    sendPrompt: vi.fn(),
    resumeSession: vi.fn(async () => ({
      sessionId: durable.id,
      frameworkId: 'codex',
      providerSessionId: contextReset ? 'provider-new' : 'provider-old',
      contextReset
    })),
    continueInterruptedTurn: continuation
  }
  const owner = createWorkspaceRuntimeSessionLifecycleOwner()
  return {
    runtime,
    durable: () => durable,
    originalSegment,
    providerDispatch,
    continuation,
    flush,
    saveSession,
    receiveSaveResponse,
    admission,
    retry: (promptMessageId = 'prompt-1') =>
      owner.resume(runtime as never, 'session-1', async () => {}, {
        flushPersistence: flush,
        promptMessageId,
        rejectOnFailure: true
      }),
    resume: (drain = async (): Promise<void> => {}) =>
      owner.resume(runtime as never, 'session-1', drain, { flushPersistence: flush })
  }
}

const showIndexedHistoryPage = (): ChatSession => {
  const source = useSessionStore.getState().sessions[0]
  const graph = source.conversationGraph!
  const partial: ChatSession = {
    ...source,
    contentLoaded: false,
    conversationGraph: undefined,
    historyPage: {
      revision: source.revision ?? 0,
      messageBranchId: graph.frames.find(({ id }) => id === graph.activeFrameId)!.activeBranchId,
      hasMore: false,
      totalItems: source.messages.length
    }
  }
  useSessionStore.setState({ sessions: [partial] })
  return partial
}

describe('interrupted workspace recovery across renderer and Main authority', () => {
  beforeEach(() => {
    resetSessionPersistenceWriteFailuresForTests()
    resetWorkspacePromptRollbacksForTests()
    resetSessionConversationIntentsForTests()
    useWorkspaceOperationErrors.setState({ errors: {} })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    { phase: 'prepare-prompt', expires: false },
    { phase: 'prepare-prompt', expires: true },
    { phase: 'flush-before-dispatch', expires: false },
    { phase: 'flush-before-dispatch', expires: true }
  ])(
    'dispatches only after a timely interrupted-turn acknowledgement %j',
    async ({ phase, expires }) => {
      const h = harness()
      const hold = Promise.withResolvers<void>()
      const reached = vi.fn()
      const save = window.api.sessions.saveSession
      window.api.sessions.saveSession = async (session, options) => {
        const saved = await save(session, options)
        if (
          phase === 'prepare-prompt' &&
          options?.conversationCommands?.some((command) => command.kind === 'prepare-prompt')
        ) {
          reached()
          await hold.promise
        }
        return saved
      }
      if (phase === 'flush-before-dispatch') {
        h.receiveSaveResponse
          .mockImplementationOnce(async () => {})
          .mockImplementationOnce(() => {
            reached()
            return hold.promise
          })
      }
      vi.useFakeTimers()
      try {
        const retry = h.retry()
        await vi.advanceTimersByTimeAsync(89_999)
        expect(reached).toHaveBeenCalledOnce()
        expect(h.providerDispatch).not.toHaveBeenCalled()
        if (expires) {
          const rejected = expect(retry).rejects.toThrow(
            'Saving the message before sending timed out'
          )
          await vi.advanceTimersByTimeAsync(1)
          await rejected
          hold.resolve()
          await vi.advanceTimersByTimeAsync(0)
          expect(h.providerDispatch).not.toHaveBeenCalled()
          return
        }
        hold.resolve()
        await expect(retry).resolves.toMatchObject({ continued: true })
        expect(h.providerDispatch).toHaveBeenCalledOnce()
      } finally {
        hold.resolve()
        vi.useRealTimers()
      }
    }
  )

  it('releases an explicit Retry after an earlier Session save stops responding', async () => {
    const h = harness()
    const earlierSave = Promise.withResolvers<void>()
    h.flush.mockImplementationOnce(() => earlierSave.promise)
    vi.useFakeTimers()
    try {
      const rejected = expect(h.retry()).rejects.toThrow('Waiting for earlier conversation changes')
      await vi.advanceTimersByTimeAsync(15_000)
      await rejected
      expect(h.runtime.resumeSession).not.toHaveBeenCalled()
      expect(h.durable().messages.map(({ id }) => id)).toEqual(['prompt-1'])
    } finally {
      earlierSave.resolve()
      vi.useRealTimers()
    }
    await expect(h.retry()).resolves.toMatchObject({ continued: true })
    expect(h.providerDispatch).toHaveBeenCalledOnce()
  })

  it.each([
    { contextReset: false, alreadyAttached: false },
    { contextReset: true, alreadyAttached: false },
    { contextReset: false, alreadyAttached: true },
    { contextReset: true, alreadyAttached: true }
  ])('hydrates an indexed recovery page before capturing its identity: %j', async (options) => {
    const h = harness(options.contextReset)
    showIndexedHistoryPage()
    if (options.alreadyAttached) h.runtime.state.sessionIds = ['session-1']
    const loadOne = vi.spyOn(window.api.sessions, 'loadOne')
    const drain = vi.fn(async () => {
      // Attachment can publish the full authority after the initial indexed view was displayed.
      useSessionStore.getState().upsertPersistedSession(structuredClone(h.durable()))
    })

    await h.resume(drain)

    expect(loadOne).toHaveBeenCalledWith({ projectId: 'project-1', sessionId: 'session-1' })
    expect(loadOne.mock.invocationCallOrder[0]).toBeLessThan(drain.mock.invocationCallOrder[0])
    expect(h.runtime.resumeSession).toHaveBeenCalledTimes(options.alreadyAttached ? 0 : 1)
    if (!options.alreadyAttached)
      expect(loadOne.mock.invocationCallOrder[0]).toBeLessThan(
        h.runtime.resumeSession.mock.invocationCallOrder[0]
      )
    expect(h.continuation).toHaveBeenCalledOnce()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.providerDispatch.mock.calls[0][0].provenanceContext?.promptMessageId).toBe('prompt-1')
    expect(
      h
        .durable()
        .messages.filter(({ role }) => role === 'user')
        .map(({ id }) => id)
    ).toEqual(['prompt-1'])
    expect(h.durable().messages.find(({ id }) => id === 'prompt-1')?.content).toBe(
      'Continue research'
    )
    expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
    expect(useSessionStore.getState().sessions[0].contentLoaded).toBeUndefined()
  })

  it('reports a failed recovery history read without attaching or dispatching', async () => {
    const h = harness()
    const partial = showIndexedHistoryPage()
    const loadOne = vi
      .spyOn(window.api.sessions, 'loadOne')
      .mockRejectedValueOnce(new Error('Recovery history unavailable'))

    await h.resume()

    expect(loadOne).toHaveBeenCalledOnce()
    expect(h.runtime.resumeSession).not.toHaveBeenCalled()
    expect(h.continuation).not.toHaveBeenCalled()
    expect(h.providerDispatch).not.toHaveBeenCalled()
    expect(h.flush).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toBe(partial)
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toContain(
      'Recovery history unavailable'
    )
  })

  it.each(['deleted', 'replaced', 'branch', 'prompt'] as const)(
    'does not install stale recovery history or resume when the indexed Session is %s during loading',
    async (changed) => {
      const h = harness()
      const partial = showIndexedHistoryPage()
      const replacement: ChatSession = {
        ...partial,
        ...(changed === 'replaced' ? { createdAt: partial.createdAt + 1 } : {}),
        ...(changed === 'branch'
          ? { historyPage: { ...partial.historyPage!, messageBranchId: 'another-branch' } }
          : {}),
        ...(changed === 'prompt'
          ? { resumeRecovery: { ...partial.resumeRecovery!, promptMessageId: 'another-prompt' } }
          : {})
      }
      const current = changed === 'deleted' ? [] : [replacement]
      const loadOne = vi.spyOn(window.api.sessions, 'loadOne').mockImplementationOnce(async () => {
        useSessionStore.setState({ sessions: current })
        return structuredClone(h.durable())
      })

      await h.resume()

      expect(loadOne).toHaveBeenCalledOnce()
      expect(h.runtime.resumeSession).not.toHaveBeenCalled()
      expect(h.continuation).not.toHaveBeenCalled()
      expect(h.providerDispatch).not.toHaveBeenCalled()
      expect(h.flush).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions).toEqual(current)
      if (changed !== 'deleted') {
        expect(useSessionStore.getState().sessions[0]).toBe(replacement)
        expect(replacement.contentLoaded).toBe(false)
        expect(replacement.conversationGraph).toBeUndefined()
      }
    }
  )

  it.each(['replaced', 'prompt'] as const)(
    'does not resume an invalidated indexed Session after a shared history read restores its old %s identity',
    async (changed) => {
      const h = harness()
      const partial = showIndexedHistoryPage()
      let resolveHistory!: (authority: PersistedChatSession) => void
      const loadOne = vi.spyOn(window.api.sessions, 'loadOne').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveHistory = resolve
          })
      )
      const loading = ensureSessionContentLoaded({ projectId: 'project-1', sessionId: 'session-1' })
      const resuming = h.resume()
      useSessionStore.setState({
        sessions: [
          {
            ...partial,
            ...(changed === 'replaced'
              ? { createdAt: partial.createdAt + 1 }
              : {
                  resumeRecovery: { ...partial.resumeRecovery!, promptMessageId: 'another-prompt' }
                })
          }
        ]
      })

      resolveHistory(structuredClone(h.durable()))
      await Promise.all([loading, resuming])

      expect(loadOne).toHaveBeenCalledOnce()
      expect(h.runtime.resumeSession).not.toHaveBeenCalled()
      expect(h.continuation).not.toHaveBeenCalled()
      expect(h.providerDispatch).not.toHaveBeenCalled()
      expect(h.flush).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'resumes the owning prompt after routed replies with contextReset=%s',
    async (contextReset) => {
      const h = harness(contextReset, true)
      await h.resume()
      expect(h.continuation).toHaveBeenCalledOnce()
      expect(h.providerDispatch).toHaveBeenCalledOnce()
      expect(h.providerDispatch.mock.calls[0][0].provenanceContext?.promptMessageId).toBe(
        'prompt-1'
      )
      expect(
        h
          .durable()
          .messages.filter(({ role }) => role === 'user')
          .map(({ id }) => id)
      ).toEqual(['prompt-1', 'steering-1', 'steering-2'])
      expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
      expect(h.durable().promptPreparation).toBeUndefined()
    }
  )

  it('releases an abandoned Resume preparation before the next stable submission', async () => {
    const h = harness()
    const originalSave = window.api.sessions.saveSession
    let editedBranchId: string | undefined
    window.api.sessions.saveSession = async (session, options) => {
      const saved = await originalSave(session, options)
      if (options?.conversationCommands?.some((command) => command.kind === 'prepare-prompt')) {
        useSessionStore.getState().truncateSessionFromMessage('session-1', 'prompt-1')
        const graph = useSessionStore.getState().sessions[0].conversationGraph!
        editedBranchId = graph.frames.find(({ id }) => id === graph.activeFrameId)!.activeBranchId
        window.api.sessions.saveSession = originalSave
      }
      return saved
    }

    await h.resume()
    expect(h.continuation).not.toHaveBeenCalled()
    h.runtime.state.sessionIds = ['session-1']
    h.runtime.sendPrompt.mockImplementationOnce(async (...args: unknown[]) => {
      const provenance = args[9] as NonNullable<AcpPromptRequest['provenanceContext']>
      await h.admission.begin({
        projectId: 'project-1',
        sessionId: 'session-1',
        promptMessageId: provenance.promptMessageId,
        agentFrameId: provenance.agentFrameId!,
        messageBranchId: provenance.messageBranchId!,
        runtimeSegmentId: provenance.runtimeSegmentId!,
        executionId: 'next-execution'
      })
    })
    // Application-owned stable submissions do not rely on an unrelated metadata preflush.
    const submitted = await sendWorkspaceMessage(
      h.runtime as never,
      {
        sessionId: 'session-1',
        projectId: 'project-1',
        messageId: 'next-prompt',
        text: 'Revised research question'
      },
      { flushPersistence: h.flush, awaitPromptAdmission: true }
    )
    expect(submitted).toEqual({ sessionId: 'session-1', messageId: 'next-prompt' })
    expect(h.runtime.sendPrompt).toHaveBeenCalledOnce()
    expect(h.durable().activeRun?.promptMessageId).toBe('next-prompt')
    expect(h.durable().promptPreparation).toBeUndefined()
    const graph = h.durable().conversationGraph!
    expect(graph.frames.find(({ id }) => id === graph.activeFrameId)!.activeBranchId).toBe(
      editedBranchId
    )
    expect(graph.messages.some(({ id }) => id === 'prompt-1')).toBe(true)
    expect(h.durable().messages.map(({ id }) => id)).toEqual(['next-prompt'])
  })

  it.each(['attach', 'drain', 'attached'] as const)(
    'recovers the prompt restored after a stale metadata acknowledgement during %s',
    async (phase) => {
      const h = harness(true)
      useSessionStore.setState({
        sessions: [{ ...useSessionStore.getState().sessions[0], interrupted: true }]
      })
      useSessionStore.getState().upsertPersistedSession({
        ...h.durable(),
        revision: 2,
        updatedAt: 3,
        resumeRecovery: undefined,
        status: 'running',
        activeRun: { promptMessageId: 'prompt-1', startedAt: 1 }
      })
      expect(useSessionStore.getState().sessions[0].interrupted).toBe(true)
      expect(useSessionStore.getState().sessions[0].resumeRecovery).toBeUndefined()
      const restore = (): void => {
        Object.assign(h.durable(), {
          revision: 3,
          updatedAt: 4,
          pendingHistoryReplay: { kind: 'all' }
        })
        useSessionStore.getState().applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          mode: 'runtime-transcript-authority',
          session: structuredClone(h.durable())
        })
      }
      if (phase === 'attach')
        h.runtime.resumeSession.mockImplementationOnce(async () => {
          restore()
          return {
            sessionId: 'session-1',
            frameworkId: 'codex',
            providerSessionId: 'provider-new',
            contextReset: true
          }
        })
      if (phase === 'attached') h.runtime.state.sessionIds = ['session-1']
      await h.resume(async () => {
        if (phase !== 'attach') restore()
      })
      expect(h.providerDispatch).toHaveBeenCalledOnce()
      expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
    }
  )

  it.each(['frame', 'branch', 'prompt'] as const)(
    'does not continue or clear recovery when the selected %s changes while attaching',
    async (changed) => {
      const h = harness(true)
      await h.resume(async () => {
        const current = structuredClone(useSessionStore.getState().sessions[0])
        if (changed === 'frame') current.conversationGraph!.activeFrameId = 'another-frame'
        if (changed === 'branch')
          current.conversationGraph!.frames[0].activeBranchId = 'another-branch'
        if (changed === 'prompt') current.resumeRecovery!.promptMessageId = 'another-prompt'
        useSessionStore.setState({ sessions: [current] })
      })
      expect(h.continuation).not.toHaveBeenCalled()
      // Only the pre-attachment preference barrier ran; the changed branch cannot dispatch.
      expect(h.flush.mock.calls).toEqual([['session:session-1']])
      expect(useSessionStore.getState().sessions[0].resumeRecovery?.promptMessageId).toBe(
        changed === 'prompt' ? 'another-prompt' : 'prompt-1'
      )
      expect(useSessionStore.getState().sessions[0].status).toBe('error')
    }
  )

  it.each([false, true])(
    'records reset context after truncation without clearing a newer error: %s',
    async (newError) => {
      const h = harness(true)
      await h.resume(async () => {
        useSessionStore.getState().truncateSessionFromMessage('session-1', 'prompt-1')
        if (newError) useSessionStore.getState().failRun('session-1', 'New unrelated error')
      })
      expect(h.continuation).not.toHaveBeenCalled()
      const current = useSessionStore.getState().sessions[0]
      if (newError) {
        expect(current.status).toBe('error')
        expect(current.error).toBe('New unrelated error')
      } else {
        expect(current.status).toBe('idle')
        expect(current.pendingHistoryReplay).toEqual({ kind: 'all' })
        expect(current.providerSessionId).toBe('provider-new')
      }
    }
  )

  it('recovers a legacy failed turn when attachment has no recovery marker', async () => {
    const h = harness(true)
    delete h.durable().resumeRecovery
    useSessionStore.setState({
      sessions: [{ ...useSessionStore.getState().sessions[0], resumeRecovery: undefined }]
    })
    const call = h.continuation.getMockImplementation()!
    h.continuation.mockImplementationOnce(async (request) => {
      expect(h.durable().messages[0].turnOutcome).toMatchObject({ kind: 'failed' })
      return call(request)
    })
    await h.resume()
    expect(h.runtime.resumeSession).toHaveBeenCalledOnce()
    expect(h.continuation).toHaveBeenCalledOnce()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    expect(h.providerDispatch.mock.calls[0][0].text).toContain('Continue the interrupted turn')
  })

  it.each([false, true])(
    'coalesces concurrent recovery requests until dispatch settles (indexed=%s)',
    async (indexed) => {
      const h = harness(true)
      if (indexed) showIndexedHistoryPage()
      let release!: () => void
      h.providerDispatch.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          })
      )
      const first = h.resume()
      const second = h.resume()
      expect(second).toBe(first)
      await vi.waitFor(() => expect(h.providerDispatch).toHaveBeenCalledOnce())
      expect(h.flush.mock.calls).toEqual([['session:session-1'], ['session:session-1']])
      release()
      await Promise.all([first, second])
      expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    }
  )

  it('admits context reset even when the clock has not advanced past the old segment', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1)
    const h = harness(true)
    h.durable().runtimeTranscriptLastRun = { promptMessageId: 'prompt-1', startedAt: 1 }
    useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
    await h.resume()
    expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.durable().activeRun!.startedAt).toBeGreaterThan(1)
    expect(h.durable().conversationGraph!.runtimeSegments.at(-1)!.startedAt).toBeGreaterThan(1)
  })

  it.each([false, true])(
    'persists run admission before provider dispatch (context reset: %s)',
    async (contextReset) => {
      const h = harness(contextReset)
      await h.resume()
      expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
      expect(h.providerDispatch).toHaveBeenCalledOnce()
      const provenance = h.providerDispatch.mock.calls[0][0].provenanceContext!
      expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
      expect(
        h
          .durable()
          .conversationGraph!.runtimeSegments.some(({ id }) => id === provenance.runtimeSegmentId)
      ).toBe(true)
      expect(h.durable().conversationGraph!.messages[0].runtimeSegmentId).toBe(h.originalSegment)
      if (contextReset) expect(provenance.runtimeSegmentId).not.toBe(h.originalSegment)
      else expect(provenance.runtimeSegmentId).toBe(h.originalSegment)
      expect(h.durable().runtimeConversationCommandIds?.length).toBeGreaterThan(0)
      expect(pendingSessionConversationCommands('session-1')).toEqual([])
      expect(h.flush.mock.invocationCallOrder[0]).toBeLessThan(
        h.providerDispatch.mock.invocationCallOrder[0]
      )
    }
  )

  it('resumes after a terminal projection opened a renderer-only Runtime Segment', async () => {
    const h = harness(true)
    const session = h.durable()
    session.agentModel = 'deepseek-v4-flash'
    session.pendingHistoryReplay = { kind: 'all' }
    useSessionStore.setState({
      sessions: [
        {
          ...useSessionStore.getState().sessions[0],
          agentModel: session.agentModel,
          pendingHistoryReplay: session.pendingHistoryReplay,
          status: 'running',
          activeRun: { promptMessageId: 'prompt-1', startedAt: 1 }
        }
      ]
    })
    useSessionStore.getState().interruptRun('session-1', 'app-restart', 'Interrupted', 'prompt-1')
    const localSegment = useSessionStore
      .getState()
      .sessions[0].conversationGraph!.runtimeSegments.at(-1)!.id
    expect(session.conversationGraph!.runtimeSegments.some(({ id }) => id === localSegment)).toBe(
      false
    )
    await h.resume()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    const admittedSegment =
      h.providerDispatch.mock.calls[0]?.[0].provenanceContext?.runtimeSegmentId
    expect(admittedSegment).not.toBe(localSegment)
    expect(
      h.durable().conversationGraph!.runtimeSegments.some(({ id }) => id === admittedSegment)
    ).toBe(true)
    expect(h.providerDispatch).toHaveBeenCalledOnce()
  })

  it('releases the rejected run segment and reuses its durable segment on retry', async () => {
    const h = harness(true)
    h.continuation.mockRejectedValueOnce(new Error('Continuation rejected'))
    await h.resume()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toContain(
      'Continuation rejected'
    )
    expect(useSessionStore.getState().sessions[0].activeRunRuntimeSegmentId).toBeUndefined()
    const segmentId = h.continuation.mock.calls[0][0].contextReset!.runtimeSegmentId
    await h.resume()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.providerDispatch.mock.calls[0][0].provenanceContext?.runtimeSegmentId).toBe(segmentId)
  })

  it('keeps failed persistence retryable and never dispatches before admission commits', async () => {
    const h = harness(true)
    h.saveSession.mockRejectedValueOnce(new Error('disk full'))
    await h.resume()
    expect(h.providerDispatch).not.toHaveBeenCalled()
    expect(h.continuation).not.toHaveBeenCalled()
    expect(h.durable().activeRun).toBeUndefined()
    expect(pendingSessionConversationCommands('session-1')).toEqual([])
    expect(useSessionStore.getState().sessions[0].resumeRecovery?.promptMessageId).toBe('prompt-1')
    await h.resume()
    expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(pendingSessionConversationCommands('session-1')).toEqual([])
  })

  it('retries after a committed save loses its response without dispatching the failed attempt', async () => {
    const h = harness(true)
    h.receiveSaveResponse.mockRejectedValueOnce(new Error('response lost'))
    await h.resume()
    expect(h.durable().activeRun).toBeUndefined()
    expect(h.providerDispatch).not.toHaveBeenCalled()
    expect(h.continuation).not.toHaveBeenCalled()
    expect(h.durable().resumeRecovery?.promptMessageId).toBe('prompt-1')
    expect(h.durable().promptPreparation).toBeUndefined()
    expect(pendingSessionConversationCommands('session-1')).toEqual([])
    await h.resume()
    expect(useSessionStore.getState().sessions[0].error).toBeUndefined()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(pendingSessionConversationCommands('session-1')).toEqual([])
    expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
    expect(useSessionStore.getState().sessions[0].activeRun).toEqual(h.durable().activeRun)
  })

  it('keeps the original Resume failure when its rollback also fails and retries the exact rollback', async () => {
    const h = harness()
    h.continuation.mockRejectedValueOnce(new Error('Provider unreachable'))
    const originalSave = window.api.sessions.saveSession
    let failRollback = true
    window.api.sessions.saveSession = async (session, options) => {
      if (
        failRollback &&
        options?.conversationCommands?.some((command) => command.kind === 'rollback-prompt')
      ) {
        throw new Error('No space left on device')
      }
      return originalSave(session, options)
    }
    await h.resume()
    const reported = useWorkspaceOperationErrors.getState().errors['session-1']
    expect(reported).toContain('Provider unreachable')
    expect(reported).not.toContain('No space left on device')
    expect(reported).not.toMatch(/rolled back/i)
    expect(h.durable().promptPreparation).toBeDefined()
    failRollback = false
    await h.resume()
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    expect(h.durable().promptPreparation).toBeUndefined()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
  })

  it('does not report an admitted Resume as failed when only the authority refresh fails', async () => {
    const h = harness()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const originalSave = window.api.sessions.saveSession
    const rollbackCommands: string[] = []
    window.api.sessions.saveSession = async (session, options) => {
      for (const command of options?.conversationCommands ?? [])
        if (command.kind === 'rollback-prompt') rollbackCommands.push(command.id)
      return originalSave(session, options)
    }
    window.api.sessions.loadOne = async () => {
      throw new Error('Session read unavailable')
    }
    await h.resume()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.durable().activeRun?.promptMessageId).toBe('prompt-1')
    expect(useWorkspaceOperationErrors.getState().errors['session-1']).toBeUndefined()
    expect(rollbackCommands).toEqual([])
    expect(h.durable().promptPreparation).toBeUndefined()
  })
})

describe('ordinary failure recovery uses durable execution evidence', () => {
  beforeEach(() => {
    resetSessionPersistenceWriteFailuresForTests()
    resetWorkspacePromptRollbacksForTests()
    resetSessionConversationIntentsForTests()
    useWorkspaceOperationErrors.setState({ errors: {} })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const fail = (h: ReturnType<typeof harness>, notStarted = false): void => {
    delete h.durable().resumeRecovery
    for (const prompt of [h.durable().messages[0], h.durable().conversationGraph!.messages[0]])
      prompt.turnOutcome = {
        kind: 'failed',
        settledAt: 2,
        error: 'Internal error',
        ...(notStarted ? { execution: 'not-started' } : {})
      }
    useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
  }

  it.each([false, true])(
    'keeps original message and branch while recovering (safe resend=%s)',
    async (notStarted) => {
      const h = harness()
      fail(h, notStarted)
      const branch = h.durable().conversationGraph!.branches[0].id
      await h.retry()
      expect(h.providerDispatch).toHaveBeenCalledOnce()
      const dispatched = h.providerDispatch.mock.calls[0][0]
      expect(dispatched.text).toBe(
        notStarted
          ? 'Continue research'
          : 'Continue the interrupted turn from where it stopped. Do not repeat completed work or completed tool calls unless needed to finish the original request. If any operations were denied permission in this turn, continue only with independent work that is already permitted. Do not retry the denied operations or use another tool or route to perform them. Explain what could not be completed.\n\nOriginal user request:\nContinue research'
      )
      expect(dispatched.provenanceContext?.promptMessageId).toBe('prompt-1')
      expect(dispatched.suppressUserMessage).toBe(true)
      expect(h.durable().conversationGraph!.branches.map(({ id }) => id)).toEqual([branch])
      expect(h.durable().messages.map(({ id }) => id)).toEqual(['prompt-1'])
    }
  )

  it('retains original upload and image bytes when a safe resend replaces its provider context', async () => {
    const h = harness(true)
    fail(h, true)
    for (const prompt of [h.durable().messages[0], h.durable().conversationGraph!.messages[0]]) {
      prompt.uploads = [
        {
          id: 'input-data',
          sessionId: 'session-1',
          name: 'data.csv',
          originalName: 'data.csv',
          size: 12,
          versionId: 'data-version',
          versionNumber: 1
        }
      ]
      prompt.images = [{ id: 'input-image', mimeType: 'image/png', data: 'YQ==', byteLength: 1 }]
    }
    useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
    await h.retry()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.providerDispatch.mock.calls[0][0]).toMatchObject({
      text: 'Continue research',
      attachments: [{ id: 'input-data', versionId: 'data-version' }],
      historyImages: [{ mimeType: 'image/png', data: 'YQ==', byteLength: 1 }],
      contextReset: true
    })
  })

  it('reconstructs the authored Save as skill instruction after a pre-dispatch failure', async () => {
    const h = harness()
    fail(h, true)
    for (const prompt of [h.durable().messages[0], h.durable().conversationGraph!.messages[0]]) {
      prompt.turnIntent = 'save-as-skill'
      prompt.content = 'Save as skill'
    }
    useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
    await h.retry()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
    expect(h.providerDispatch.mock.calls[0][0].text).toContain(
      'Distill this session into a reusable Skill'
    )
    expect(h.providerDispatch.mock.calls[0][0].text).toContain('evidence')
  })

  it('rejects stale Retry identities without attaching or dispatching', async () => {
    const h = harness()
    fail(h)
    await expect(h.retry('old-prompt')).rejects.toThrow('Recovery no longer matches')
    expect(h.runtime.resumeSession).not.toHaveBeenCalled()
    expect(h.providerDispatch).not.toHaveBeenCalled()
  })

  it('coalesces Retry only when the requested prompt matches the in-flight recovery', async () => {
    const h = harness()
    fail(h)
    const first = h.retry()
    expect(h.retry()).toBe(first)
    await expect(h.retry('old-prompt')).resolves.toMatchObject({ continued: false })
    await expect(first).resolves.toMatchObject({ continued: true })
    expect(h.providerDispatch).toHaveBeenCalledOnce()
  })

  it('preserves the failure and rejects ordinary recovery errors without resetting context', async () => {
    const h = harness()
    fail(h)
    h.runtime.resumeSession.mockRejectedValueOnce(new Error('temporary transport failure'))
    await expect(h.retry()).rejects.toThrow('temporary transport failure')
    expect(h.runtime.resetSessionContext).not.toHaveBeenCalled()
    expect(h.durable().messages[0].turnOutcome?.kind).toBe('failed')
    expect(h.providerDispatch).not.toHaveBeenCalled()
    await h.retry()
    expect(h.providerDispatch).toHaveBeenCalledOnce()
  })
})

it('retains one accepted new instruction and its attachment across a lost acknowledgement and restart', async () => {
  resetSessionPersistenceWriteFailuresForTests()
  resetWorkspacePromptRollbacksForTests()
  resetSessionConversationIntentsForTests()
  const h = harness()
  delete h.durable().resumeRecovery
  for (const message of [h.durable().messages[0], h.durable().conversationGraph!.messages[0]])
    message.turnOutcome = { kind: 'failed', settledAt: 2, error: 'Unknown failure' }
  useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
  h.runtime.resumeSession.mockRejectedValueOnce(new Error('ordinary recovery failure'))
  await expect(h.retry()).rejects.toThrow('ordinary recovery failure')
  expect(h.runtime.resetSessionContext).not.toHaveBeenCalled()
  h.runtime.sendPrompt.mockImplementationOnce(async (...args: unknown[]) => {
    const provenance = args[9] as NonNullable<AcpPromptRequest['provenanceContext']>
    await h.admission.begin({
      projectId: 'project-1',
      sessionId: 'session-1',
      executionId: 'instruction-execution',
      promptMessageId: provenance.promptMessageId,
      agentFrameId: provenance.agentFrameId!,
      messageBranchId: provenance.messageBranchId!,
      runtimeSegmentId: provenance.runtimeSegmentId!
    })
    throw new Error('Accepted response was lost')
  })
  const branch = h.durable().conversationGraph!.branches[0].id
  const appended = vi.fn()
  const accepted = vi.fn()
  const attachment = {
    id: 'data',
    sessionId: 'session-1',
    name: 'data.csv',
    originalName: 'data.csv',
    path: 'upload-version:project-1/session-1/data/version-1',
    fileUrl: '',
    size: 10,
    mimeType: 'text/csv',
    versionId: 'version-1',
    versionNumber: 1
  }
  const instruction = {
    sessionId: 'session-1',
    projectId: 'project-1',
    messageId: 'instruction-1',
    text: 'Use the second dataset instead',
    attachments: [attachment],
    onMessageAppended: appended,
    onPromptAccepted: accepted
  }
  await sendWorkspaceMessage(h.runtime as never, instruction, {
    flushPersistence: h.flush,
    awaitPromptAdmission: true
  })
  // Rehydrate only durable state: no in-memory draft or optimistic identity can authorize a replay.
  useSessionStore.setState({ sessions: [structuredClone(h.durable()) as ChatSession] })
  await sendWorkspaceMessage(h.runtime as never, instruction, {
    flushPersistence: h.flush,
    awaitPromptAdmission: true
  })
  expect(h.runtime.sendPrompt).toHaveBeenCalledOnce()
  expect(appended).toHaveBeenCalledOnce()
  expect(accepted).not.toHaveBeenCalled() // a lost response never clears the unsent draft on speculation
  expect(h.durable().messages.filter(({ id }) => id === 'instruction-1')).toHaveLength(1)
  expect(h.durable().messages.find(({ id }) => id === 'instruction-1')?.uploads).toMatchObject([
    { id: 'data', versionId: 'version-1' }
  ])
  expect(h.durable().conversationGraph!.branches.map(({ id }) => id)).toEqual([branch])
})
