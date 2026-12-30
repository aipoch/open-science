import { afterEach, describe, expect, it, vi } from 'vitest'

import { AcpPermissionWaitOwner } from '../acp/permission-wait-owner'
import { continueInterruptedTurn } from '../acp/interrupted-turn-continuation'
import type { AcpRuntimeEvent } from '../../shared/acp'
import type { ArtifactFile } from '../../shared/artifacts'
import { synchronizeActiveConversationMessages } from '../../shared/conversation-graph'
import { applySessionConversationCommands } from '../../shared/session-conversation-command'
import {
  normalizeSessionFile,
  type DelegatedMessageCommand,
  type PersistedChatSession
} from '../../shared/session-persistence'
import {
  RuntimeSessionArtifactPublicationError,
  RuntimeSessionOwner,
  TERMINAL_COMMIT_INITIAL_BUDGET_MS,
  TERMINAL_COMMIT_RETRY_BUDGET_MS,
  type RuntimeSessionTurnScope
} from './runtime-session-owner'
import type { RuntimeSessionMutationOptions } from './runtime-session-mutation'

afterEach(() => vi.useRealTimers())

const scope = (suffix = '1'): RuntimeSessionTurnScope => ({
  projectId: 'project-1',
  sessionId: `session-${suffix}`,
  promptMessageId: `prompt-${suffix}`,
  agentFrameId: `frame-${suffix}`,
  messageBranchId: `branch-${suffix}`,
  runtimeSegmentId: `segment-${suffix}`,
  executionId: `execution-${suffix}`
})

const session = (turn = scope()): PersistedChatSession => ({
  id: turn.sessionId,
  projectId: turn.projectId,
  title: 'Session',
  cwd: '/workspace',
  status: 'running',
  messages: [
    {
      id: turn.promptMessageId,
      role: 'user',
      content: 'Prompt',
      status: 'complete',
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
  ],
  activeRun: { promptMessageId: turn.promptMessageId, startedAt: 1 },
  conversationGraph: {
    schemaVersion: 1,
    rootFrameId: turn.agentFrameId,
    activeFrameId: turn.agentFrameId,
    frames: [
      {
        id: turn.agentFrameId,
        originBindingState: 'root',
        kind: 'root',
        status: 'running',
        activeBranchId: turn.messageBranchId,
        createdAt: 1
      }
    ],
    branches: [
      {
        id: turn.messageBranchId,
        agentFrameId: turn.agentFrameId,
        headMessageId: turn.promptMessageId,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    messages: [
      {
        id: turn.promptMessageId,
        role: 'user',
        content: 'Prompt',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        agentFrameId: turn.agentFrameId,
        introducedOnBranchId: turn.messageBranchId,
        revisionRootMessageId: turn.promptMessageId,
        runtimeSegmentId: turn.runtimeSegmentId
      }
    ],
    activities: [],
    activityGroups: [],
    runtimeSegments: [
      {
        id: turn.runtimeSegmentId,
        agentFrameId: turn.agentFrameId,
        frameworkId: 'codex',
        startedAt: 1
      }
    ]
  },
  createdAt: 1,
  updatedAt: 1
})

const messageEvent = (
  turn: RuntimeSessionTurnScope,
  id: string,
  text: string
): AcpRuntimeEvent => ({
  id,
  timestamp: 2,
  kind: 'message',
  level: 'info',
  sessionId: turn.sessionId,
  promptMessageId: turn.promptMessageId,
  messageId: `stream-${turn.promptMessageId}`,
  role: 'assistant',
  text
})

const thoughtEvent = (turn: RuntimeSessionTurnScope, id: string): AcpRuntimeEvent => ({
  id,
  timestamp: 2,
  kind: 'thought',
  level: 'info',
  sessionId: turn.sessionId,
  promptMessageId: turn.promptMessageId,
  messageId: `thought-${turn.promptMessageId}`,
  role: 'assistant',
  text: 'private reasoning'
})

// The app-owned `ask_user_question` activity as it reaches the runtime: pending while the card
// waits, answered once the user submits an answer.
const questionEvent = (
  turn: RuntimeSessionTurnScope,
  state: 'pending' | 'answered',
  timestamp: number
): AcpRuntimeEvent => ({
  id: `question-${state}`,
  timestamp,
  kind: 'tool',
  level: 'info',
  sessionId: turn.sessionId,
  promptMessageId: turn.promptMessageId,
  toolCallId: 'call-ask-user-question',
  title: 'Ask the user to choose',
  status: state === 'pending' ? 'in_progress' : 'completed',
  providerToolName: 'ask_user_question',
  elicitation: {
    state,
    message: 'Which dataset?',
    fields: [{ id: 'answer', label: 'Dataset', kind: 'text' }],
    ...(state === 'answered' ? { respondedAt: timestamp } : {}),
    durable: {
      kind: 'agent-user-choice',
      requestId: 'request-1',
      promptMessageId: turn.promptMessageId
    }
  }
})

const stopEvent = (turn: RuntimeSessionTurnScope, timestamp: number): AcpRuntimeEvent => ({
  id: 'question-stop',
  timestamp,
  kind: 'stop',
  level: 'info',
  sessionId: turn.sessionId,
  promptMessageId: turn.promptMessageId,
  title: 'Prompt stopped',
  text: 'end_turn'
})

const artifact = (overrides: Partial<ArtifactFile> = {}): ArtifactFile => ({
  id: 'pending-version',
  projectId: 'project-1',
  sessionId: 'session-1',
  runId: 'run-1',
  name: 'result.txt',
  path: '/workspace/.pending/result.txt',
  fileUrl: 'artifact://pending-version',
  size: 5,
  mtimeMs: 3,
  ...overrides
})

const freezeDeep = (value: unknown): void => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
  for (const child of Object.values(value)) freezeDeep(child)
  Object.freeze(value)
}

// The inferred return preserves the concrete Vitest mock call signatures used by failure tests.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const harness = (initial = [session()]) => {
  const sessions = new Map(initial.map((value) => [value.id, structuredClone(value)]))
  const scheduled: Array<() => void> = []
  const changes: Array<ReturnType<NonNullable<RuntimeSessionMutationOptions['getChanges']>>> = []
  const mutateSession = vi.fn(
    async (
      turn: RuntimeSessionTurnScope,
      mutate: (latest: PersistedChatSession) => PersistedChatSession,
      options?: RuntimeSessionMutationOptions
    ) => {
      const latest = sessions.get(turn.sessionId)
      if (!latest) throw new Error('missing')
      const input = structuredClone(latest)
      if (options?.immutableCanonicalTranscript) freezeDeep(input)
      const next = mutate(input)
      if (options?.immutableCanonicalTranscript) expect(input).toEqual(latest)
      changes.push(options?.getChanges?.({ ...next, runtimeTranscriptOwner: 'main' }))
      sessions.set(turn.sessionId, structuredClone(next))
      return next
    }
  )
  const finalizeArtifacts = vi.fn(async () => [
    artifact({
      id: 'version-1',
      artifactId: 'artifact-1',
      versionId: 'version-1',
      path: '/workspace/result.txt',
      fileUrl: 'artifact://version-1'
    })
  ])
  const publishSessionUpdated = vi.fn()
  const owner = new RuntimeSessionOwner({
    loadSession: async (turn) => structuredClone(sessions.get(turn.sessionId)),
    mutateSession,
    finalizeArtifacts,
    publishSessionUpdated,
    scheduleFlush: (flush) => {
      scheduled.push(flush)
      return () => undefined
    },
    now: () => 10
  })
  return {
    owner,
    sessions,
    scheduled,
    mutateSession,
    finalizeArtifacts,
    publishSessionUpdated,
    changes
  }
}

describe('Runtime owner business changes', () => {
  it('binds a coalesced retry to the actual projected entities', async () => {
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    h.owner.accept(messageEvent(turn, 'first', 'First '))
    h.owner.accept(messageEvent(turn, 'second', 'answer'))
    h.mutateSession.mockRejectedValueOnce(new Error('temporary save failure'))
    await expect(h.owner.flush(turn.sessionId, turn.promptMessageId)).rejects.toThrow(
      'temporary save failure'
    )
    await h.owner.flush(turn.sessionId, turn.promptMessageId)
    expect(h.changes.at(-1)?.messages).toHaveLength(1)
    expect(h.changes.at(-1)?.messages[0]).toMatchObject({
      content: 'First answer',
      eventIds: ['first', 'second']
    })
    const durable = h.sessions.get(turn.sessionId)!
    const getChanges = h.mutateSession.mock.calls.at(-1)?.[2]?.getChanges
    expect(getChanges).toBeDefined()
    // A later/equivalent cloned transcript cannot reuse an earlier callback's after-images.
    expect(getChanges?.(durable)).toBeUndefined()
  })

  it('keeps terminal and replay-cleanup mutations on the complete-save path', async () => {
    const turn = scope()
    const initial = session(turn)
    initial.pendingHistoryReplay = { kind: 'all' }
    initial.branchContextResetRequired = true
    const h = harness([initial])
    await h.owner.begin(turn)
    h.owner.accept(messageEvent(turn, 'answer', 'Answer'))
    await h.owner.consumeReplay(turn.sessionId, turn.promptMessageId)
    expect(h.changes.at(-1)).toBeUndefined()
    expect(h.sessions.get(turn.sessionId)?.pendingHistoryReplay).toBeUndefined()
    await h.owner.commitTerminal(stopEvent(turn, 20), vi.fn())
    expect(h.changes.at(-1)).toBeUndefined()
    expect(h.sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
  })
})

describe('Main terminal commit recovery', () => {
  it('does not retry durable terminal writes when an observer throws', async () => {
    vi.useFakeTimers()
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    await h.owner.commitTerminal(stopEvent(turn, 20), () => {
      throw new Error('closed observer')
    })
    h.owner.retryTerminalCommits(turn.sessionId)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.mutateSession).toHaveBeenCalledTimes(2)
    expect(h.sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
  })
  it('admits a retry when a provider error predates the Web run timestamp', async () => {
    const { owner, sessions } = harness()
    const turn = scope()
    await owner.begin(turn)
    const publish = vi.fn()
    await owner.commitTerminal(
      {
        id: 'early-failure',
        kind: 'error',
        level: 'error',
        timestamp: 0,
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        promptExecutionId: turn.executionId,
        text: 'HTTP 400'
      },
      publish
    )
    const durable = sessions.get(turn.sessionId)!
    expect(durable.messages[0].turnOutcome).toMatchObject({ kind: 'failed', settledAt: 1 })
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ timestamp: 1 }))
    const run = { promptMessageId: turn.promptMessageId, startedAt: 10 }
    sessions.set(
      turn.sessionId,
      applySessionConversationCommands(durable, [
        { id: 'retry', kind: 'resume-run', timestamp: 10, run }
      ])
    )
    await owner.begin({ ...turn, executionId: 'retry' })
  })

  it('drops old cleanup terminals after a new execution resumes the same prompt', async () => {
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    await h.owner.commitTerminal(
      { ...stopEvent(turn, 20), promptExecutionId: turn.executionId },
      vi.fn()
    )
    const durable = h.sessions.get(turn.sessionId)!
    durable.status = 'running'
    durable.activeRun = { promptMessageId: turn.promptMessageId, startedAt: 30 }
    await h.owner.begin({ ...turn, executionId: 'resumed-execution' })
    const publish = vi.fn()
    await h.owner.commitTerminal(
      {
        id: 'late-cleanup',
        kind: 'error',
        level: 'error',
        timestamp: 40,
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        promptExecutionId: turn.executionId,
        artifactFailure: true,
        text: 'old cleanup error'
      },
      publish
    )
    expect(publish).not.toHaveBeenCalled()
    expect(h.sessions.get(turn.sessionId)?.activeRun?.startedAt).toBe(30)
    expect(h.sessions.get(turn.sessionId)?.error).toBeUndefined()
  })
  it('retries the exact terminal after release and publishes only after a durable commit', async () => {
    vi.useFakeTimers()
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    h.mutateSession.mockRejectedValueOnce(new Error('disk temporarily unavailable'))
    const publish = vi.fn()
    await h.owner.commitTerminal(stopEvent(turn, 20), publish)
    expect(publish).not.toHaveBeenCalled()
    expect(h.sessions.get(turn.sessionId)?.activeRun).toBeDefined()
    const scheduledCount = h.scheduled.length
    h.owner.accept({
      id: 'retry-receipt',
      kind: 'tool',
      level: 'info',
      timestamp: 25,
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      toolCallId: 'receipt',
      title: 'Tool receipt',
      status: 'completed'
    })
    expect(h.scheduled).toHaveLength(scheduledCount)
    h.owner.retryTerminalCommits(turn.sessionId)
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'question-stop',
        publicationOwner: 'main',
        terminalScope: expect.objectContaining({ executionId: turn.executionId, startedAt: 1 })
      })
    )
    expect(h.sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
  })

  it.each([
    ['Cannot update a missing runtime Session.', 'missing-record'],
    ['EIO: write failed', 'storage']
  ] as const)(
    'releases exhausted %s as a live interruption and retains explicit retry authority',
    async (message, failure) => {
      vi.useFakeTimers()
      const h = harness()
      const turn = scope()
      await h.owner.begin(turn)
      const mutate = h.mutateSession.getMockImplementation()!
      h.mutateSession.mockRejectedValue(new Error(message))
      const publish = vi.fn()
      await h.owner.commitTerminal(stopEvent(turn, 20), publish)
      h.owner.retryTerminalCommits(turn.sessionId)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.mutateSession).toHaveBeenCalledTimes(4) // admission and three terminal attempts
      expect(publish).toHaveBeenCalledOnce()
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          interruptionCause: 'terminal-commit-failed',
          terminalCommitFailure: failure,
          terminalCommitError: message,
          failure: { category: 'session' as const, reason: 'session/interrupted', diagnostics: {} }
        })
      )
      expect(h.sessions.get(turn.sessionId)?.status).toBe('running') // live result is never written
      const scheduledCount = h.scheduled.length
      h.owner.accept({
        id: 'late-tool',
        kind: 'tool',
        level: 'info',
        timestamp: 25,
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        toolCallId: 'late-tool',
        title: 'Final tool receipt',
        status: 'completed'
      })
      expect(h.scheduled).toHaveLength(scheduledCount)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h.mutateSession).toHaveBeenCalledTimes(4)
      await h.owner.retryTerminalCommitNow(turn.sessionId, turn.promptMessageId, 'wrong-execution')
      expect(h.mutateSession).toHaveBeenCalledTimes(4)
      h.mutateSession.mockImplementation(mutate)
      await h.owner.retryTerminalCommitNow(turn.sessionId, turn.promptMessageId, turn.executionId)
      expect(h.sessions.get(turn.sessionId)?.status).toBe('idle')
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'stop', id: 'question-stop' })
      )
    }
  )

  it('bounds a stalled first attempt and retries without waiting for its unresolved write', async () => {
    vi.useFakeTimers()
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    h.mutateSession.mockImplementationOnce(() => new Promise(() => undefined))
    const publish = vi.fn()
    const commit = h.owner.commitTerminal(stopEvent(turn, 20), publish)
    await vi.advanceTimersByTimeAsync(TERMINAL_COMMIT_INITIAL_BUDGET_MS)
    await commit
    h.owner.retryTerminalCommits(turn.sessionId)
    await vi.advanceTimersByTimeAsync(TERMINAL_COMMIT_RETRY_BUDGET_MS)
    expect(publish).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ terminalCommitFailure: 'storage' })
    )
  })

  it('admits a follow-up while retries are pending and never lets the old terminal clear its active run', async () => {
    vi.useFakeTimers()
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    h.owner.accept(messageEvent(turn, 'partial', 'partial response'))
    h.mutateSession.mockRejectedValueOnce(new Error('temporary disk error'))
    const publish = vi.fn()
    await h.owner.commitTerminal(stopEvent(turn, 20), publish)
    h.owner.retryTerminalCommits(turn.sessionId)
    const next = { ...turn, promptMessageId: 'follow-up', executionId: 'follow-up-execution' }
    await h.owner.begin(next, {
      applicationPrompt: {
        text: 'Next question',
        attribution: {
          kind: 'application',
          feature: 'background-results',
          purpose: 'agent-result-delivery',
          deliveryKey: 'next',
          deliveryIds: ['local-run:next']
        }
      }
    })
    await vi.advanceTimersByTimeAsync(10_000)
    const durable = h.sessions.get(turn.sessionId)!
    expect(durable.activeRun?.promptMessageId).toBe('follow-up')
    expect(durable.messages.find(({ content }) => content === 'partial response')?.status).toBe(
      'complete'
    )
    expect(durable.messages.find(({ id }) => id === turn.promptMessageId)).toBeDefined()
    expect(publish).toHaveBeenCalledOnce()
  })
  it.each(['before', 'during'])(
    'dispatches the new prompt with prior output committed %s admission',
    async (when) => {
      vi.useFakeTimers()
      const h = harness()
      const turn = scope()
      await h.owner.begin(turn)
      h.owner.accept(messageEvent(turn, 'partial', 'Delayed previous reply'))
      h.mutateSession.mockRejectedValueOnce(new Error('temporary disk error'))
      const publish = vi.fn()
      await h.owner.commitTerminal(stopEvent(turn, 20), publish)
      h.owner.retryTerminalCommits(turn.sessionId)

      const next = { ...turn, promptMessageId: 'follow-up', executionId: 'follow-up-execution' }
      const prepared = h.sessions.get(turn.sessionId)!
      const startedAt = 21
      prepared.messages.push({
        id: next.promptMessageId,
        role: 'user',
        content: 'Next question',
        status: 'complete',
        createdAt: startedAt,
        updatedAt: startedAt,
        eventIds: []
      })
      prepared.conversationGraph = synchronizeActiveConversationMessages(
        prepared.conversationGraph!,
        prepared.messages,
        startedAt
      )
      prepared.promptPreparation = {
        id: 'prepare-next',
        projectId: next.projectId,
        sessionId: next.sessionId,
        promptMessageId: next.promptMessageId,
        mode: 'new',
        preparedAt: startedAt,
        runStartedAt: startedAt,
        previousState: { status: 'idle' },
        expectedState: { status: 'running' }
      }
      prepared.activeRun = { promptMessageId: next.promptMessageId, startedAt }

      if (when === 'before') {
        await vi.advanceTimersByTimeAsync(0)
        expect(publish).toHaveBeenCalledOnce()
        const durable = h.sessions.get(turn.sessionId)!
        const head = durable.conversationGraph!.branches[0].headMessageId
        expect(durable.conversationGraph!.messages.find(({ id }) => id === head)).toMatchObject({
          role: 'agent',
          responseToMessageId: turn.promptMessageId
        })
        expect(durable.promptPreparation?.id).toBe('prepare-next')
        expect(durable.activeRun).toEqual({ promptMessageId: next.promptMessageId, startedAt })
      }

      const admitted = await h.owner.begin(next, {}, undefined, { assertCurrent: vi.fn() })
      expect(
        admitted.messages.find(({ content }) => content === 'Delayed previous reply')?.status
      ).toBe('complete')
      expect(admitted.conversationGraph?.branches[0].headMessageId).not.toBe(next.promptMessageId)
      await expect(h.owner.assertSendDispatchCurrent(next)).resolves.toBeUndefined()
    }
  )
})

const parentMessageSession = (): PersistedChatSession => {
  const turn = scope()
  const durable = session()
  delete durable.activeRun
  durable.status = 'idle'
  durable.runtimeContext = {
    version: 1,
    revision: 1,
    delegatedWork: {
      records: [],
      messageCommands: [
        {
          messageId: 'message-1',
          requestId: 'request-1',
          sourcePrincipal: 'child',
          canonicalDigest: 'digest',
          sourceFrameId: 'child-1',
          sourceAttemptId: 'attempt-1',
          targetFrameId: turn.agentFrameId,
          rootOriginMessageId: turn.promptMessageId,
          callerRootMessageId: turn.promptMessageId,
          rootBranchId: turn.messageBranchId,
          rootBranchRevision: 'branch-1:1',
          direction: 'to_parent',
          disposition: 'message',
          text: 'Child question',
          kind: 'question',
          laneSequence: 1,
          queuedAt: 2,
          receipt: { status: 'queued', dispatchStartedAt: 3, dispatchEpoch: 'epoch-1' }
        }
      ]
    }
  }
  return durable
}

describe('RuntimeSessionOwner', () => {
  it('marks only the named prompt uploads as unreadable in both transcript copies', async () => {
    const turn = scope()
    const initial = session(turn)
    const broken = {
      id: 'upload-broken',
      sessionId: turn.sessionId,
      name: 'p.png',
      originalName: 'p.png',
      mimeType: 'image/png',
      size: 47,
      versionId: 'version-broken',
      versionNumber: 1,
      sha256: 'a'.repeat(64)
    }
    const healthy = { ...broken, id: 'upload-healthy', name: 'q.jpg', originalName: 'q.jpg' }
    const newVersionOfSameFile = {
      ...broken,
      name: 'p.png',
      versionId: 'version-new',
      versionNumber: 2
    }
    initial.messages[0]!.uploads = [broken, healthy]
    initial.conversationGraph!.messages[0]!.uploads = [broken, healthy]
    initial.messages.push({
      id: 'earlier-message',
      role: 'user',
      content: 'Earlier',
      status: 'complete',
      eventIds: [],
      createdAt: 0,
      updatedAt: 0,
      uploads: [newVersionOfSameFile]
    })
    initial.conversationGraph!.messages.push({
      id: 'earlier-message',
      role: 'user',
      content: 'Earlier',
      status: 'complete',
      eventIds: [],
      createdAt: 0,
      updatedAt: 0,
      agentFrameId: turn.agentFrameId,
      introducedOnBranchId: turn.messageBranchId,
      revisionRootMessageId: 'earlier-message',
      runtimeSegmentId: turn.runtimeSegmentId,
      uploads: [newVersionOfSameFile]
    })
    initial.messages.push({
      id: 'older-message',
      role: 'user',
      content: 'Older',
      status: 'complete',
      eventIds: [],
      createdAt: -1,
      updatedAt: -1,
      uploads: [broken]
    })
    initial.conversationGraph!.messages.push({
      id: 'older-message',
      role: 'user',
      content: 'Older',
      status: 'complete',
      eventIds: [],
      createdAt: -1,
      updatedAt: -1,
      agentFrameId: turn.agentFrameId,
      introducedOnBranchId: turn.messageBranchId,
      revisionRootMessageId: 'older-message',
      runtimeSegmentId: turn.runtimeSegmentId,
      uploads: [broken]
    })
    const { owner, sessions, mutateSession, publishSessionUpdated } = harness([initial])

    await owner.markPromptUploadsUnreadable({
      projectId: turn.projectId,
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      uploads: [{ id: broken.id, versionId: broken.versionId }]
    })

    const durable = sessions.get(turn.sessionId)!
    const expected = [{ ...broken, imageUnreadable: true }, healthy]
    expect(durable.messages[0]!.uploads).toEqual(expected)
    expect(durable.conversationGraph!.messages[0]!.uploads).toEqual(expected)
    // The same logical upload at a newer Version is healthy and must not inherit the marker.
    expect(durable.messages[1]!.uploads).toEqual([newVersionOfSameFile])
    expect(durable.conversationGraph!.messages[1]!.uploads).toEqual([newVersionOfSameFile])
    // The same Version in another message is outside this prompt and must not be marked.
    expect(durable.messages[2]!.uploads).toEqual([broken])
    expect(durable.conversationGraph!.messages[2]!.uploads).toEqual([broken])
    expect(mutateSession).toHaveBeenCalledOnce()
    // The active renderer receives the Main-owned marker without waiting for a reload.
    expect(publishSessionUpdated).toHaveBeenCalledOnce()
    expect(publishSessionUpdated).toHaveBeenCalledWith(durable)

    await owner.markPromptUploadsUnreadable({
      projectId: turn.projectId,
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      uploads: []
    })
    expect(mutateSession).toHaveBeenCalledOnce()
    expect(publishSessionUpdated).toHaveBeenCalledOnce()
  })

  it('marks only the named prompt PDF uploads as requiring OCR', async () => {
    const turn = scope()
    const initial = session(turn)
    const scan = {
      id: 'upload-scan',
      sessionId: turn.sessionId,
      name: 'scan.pdf',
      originalName: 'scan.pdf',
      mimeType: 'application/pdf',
      size: 47,
      versionId: 'version-scan',
      versionNumber: 1,
      sha256: 'b'.repeat(64)
    }
    const other = { ...scan, id: 'upload-other', name: 'paper.pdf', originalName: 'paper.pdf' }
    initial.messages[0]!.uploads = [scan, other]
    initial.conversationGraph!.messages[0]!.uploads = [scan, other]
    const { owner, sessions, mutateSession, publishSessionUpdated } = harness([initial])

    await owner.markPromptUploadsOcrRequired({
      projectId: turn.projectId,
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      uploads: [{ id: scan.id, versionId: scan.versionId }]
    })

    const durable = sessions.get(turn.sessionId)!
    const expected = [{ ...scan, pdfOcrRequired: true }, other]
    expect(durable.messages[0]!.uploads).toEqual(expected)
    expect(durable.conversationGraph!.messages[0]!.uploads).toEqual(expected)
    expect(mutateSession).toHaveBeenCalledOnce()
    expect(publishSessionUpdated).toHaveBeenCalledWith(durable)
  })

  it('does not queue private thought chunks for durable runtime persistence', async () => {
    const turn = scope()
    const { owner, mutateSession } = harness()
    await owner.begin(turn)
    const mutationsAfterBegin = mutateSession.mock.calls.length

    for (let index = 0; index < 1_000; index += 1) {
      owner.accept(thoughtEvent(turn, `thought-${index}`))
    }
    await owner.flush(turn.sessionId, turn.promptMessageId)

    expect(mutateSession).toHaveBeenCalledTimes(mutationsAfterBegin)
  })

  it('rejects an execution identity already admitted on a different prompt path', async () => {
    const turn = scope()
    const durable = session(turn)
    durable.runtimeSessionAdmissions = [
      {
        executionId: turn.executionId,
        promptMessageId: 'different-prompt',
        promptRuntimeSegmentId: turn.runtimeSegmentId,
        rootFrameId: turn.agentFrameId,
        agentFrameId: turn.agentFrameId,
        messageBranchId: turn.messageBranchId,
        runtimeSegmentId: turn.runtimeSegmentId
      }
    ]
    const { owner, sessions } = harness([durable])
    await expect(owner.begin(turn)).rejects.toThrow('conflicts with its durable admission')
    expect(sessions.get(turn.sessionId)?.runtimeSessionAdmissions).toEqual(
      durable.runtimeSessionAdmissions
    )
  })

  it('fails closed on conflicting serialized admission identities', () => {
    const turn = scope()
    const admission = {
      executionId: turn.executionId,
      promptMessageId: turn.promptMessageId,
      promptRuntimeSegmentId: turn.runtimeSegmentId,
      rootFrameId: turn.agentFrameId,
      agentFrameId: turn.agentFrameId,
      messageBranchId: turn.messageBranchId,
      runtimeSegmentId: turn.runtimeSegmentId
    }
    const restored = normalizeSessionFile(
      JSON.parse(
        JSON.stringify({
          ...session(turn),
          runtimeTranscriptOwner: 'main',
          runtimeSessionAdmissions: [
            admission,
            { ...admission, runtimeSegmentId: 'conflicting-segment' },
            { ...admission, executionId: 'valid-history' },
            { ...admission, executionId: '', runtimeSegmentId: 'malformed' }
          ]
        })
      )
    )!
    expect(restored.runtimeSessionAdmissions).toEqual([
      { ...admission, executionId: 'valid-history' }
    ])
  })

  it('durably admits a fenced parent message without adding a user message', async () => {
    const turn = { ...scope(), runtimeSegmentId: 'delegated-message-message-1' }
    const durable = parentMessageSession()
    const { owner, sessions } = harness([durable])
    await owner.begin(turn, { delegatedMessageId: 'message-1', agentFrameworkId: 'opencode' })
    const admitted = sessions.get(turn.sessionId)!
    expect(admitted.activeRun).toEqual({ promptMessageId: turn.promptMessageId, startedAt: 10 })
    expect(admitted.conversationGraph!.runtimeSegments.at(-1)).toMatchObject({
      id: turn.runtimeSegmentId,
      frameworkId: 'opencode',
      startedAt: 10
    })
    expect(admitted.conversationGraph!.messages).toEqual(durable.conversationGraph!.messages)
    expect(admitted).not.toHaveProperty('delegatedMessageId')
    owner.accept({ ...messageEvent(turn, 'continued-message', 'Main answer'), timestamp: 11 })
    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(
      sessions.get(turn.sessionId)!.messages.some(({ content }) => content === 'Main answer')
    ).toBe(true)
    await expect(
      owner.begin({ ...turn, executionId: 'replay' }, { delegatedMessageId: 'message-1' })
    ).rejects.toThrow()
  })

  it.each(['missing', 'unfenced', 'accepted', 'uncertain', 'wrong-origin', 'inactive-branch'])(
    'rejects %s parent-message admission',
    async (scenario) => {
      const turn = { ...scope(), runtimeSegmentId: 'delegated-message-message-1' }
      const durable = parentMessageSession()
      const existing = durable.runtimeContext!.delegatedWork!.messageCommands![0]
      const command: DelegatedMessageCommand = {
        ...existing,
        rootOriginMessageId: scenario === 'wrong-origin' ? 'other' : turn.promptMessageId,
        receipt:
          scenario === 'accepted'
            ? { status: 'accepted', acceptedAt: 4, evidence: 'provider_prompt_accepted' }
            : scenario === 'uncertain'
              ? { status: 'uncertain', uncertainAt: 4, resolution: 'pending' }
              : scenario === 'unfenced'
                ? { status: 'queued' }
                : existing.receipt
      }
      durable.runtimeContext = {
        version: 1,
        revision: 1,
        delegatedWork: { records: [], messageCommands: scenario === 'missing' ? [] : [command] }
      }
      if (scenario === 'inactive-branch')
        durable.conversationGraph!.frames[0].activeBranchId = 'other'
      const { owner, mutateSession } = harness([durable])
      await expect(owner.begin(turn, { delegatedMessageId: 'message-1' })).rejects.toThrow()
      expect(mutateSession).not.toHaveBeenCalled()
    }
  )

  it('revalidates the parent branch in the serialized admission write', async () => {
    const turn = { ...scope(), runtimeSegmentId: 'delegated-message-message-1' }
    const { owner, sessions, mutateSession } = harness([parentMessageSession()])
    const mutate = mutateSession.getMockImplementation()!
    mutateSession.mockImplementationOnce(async (scope, update) => {
      sessions.get(scope.sessionId)!.conversationGraph!.frames[0].activeBranchId = 'other'
      return mutate(scope, update)
    })
    await expect(owner.begin(turn, { delegatedMessageId: 'message-1' })).rejects.toThrow(
      'no admissible parent message'
    )
    expect(sessions.get(turn.sessionId)!.activeRun).toBeUndefined()
    expect(sessions.get(turn.sessionId)!.conversationGraph!.runtimeSegments).toHaveLength(1)
  })

  describe('application turn admission', () => {
    const applicationPrompt = {
      text: 'Background result ready.',
      attribution: {
        kind: 'application' as const,
        feature: 'background-results' as const,
        purpose: 'agent-result-delivery' as const,
        deliveryKey: 'delivery-1',
        deliveryIds: ['local-run:run-1']
      }
    }
    const idle = (): PersistedChatSession => ({
      ...session(),
      status: 'idle',
      activeRun: undefined
    })
    const applicationScope = (): RuntimeSessionTurnScope => ({
      ...scope(),
      promptMessageId: 'application-prompt'
    })

    it('commits the replacement binding and segment together and consumes replay only on acceptance', async () => {
      const { owner, sessions } = harness([idle()])
      const turn = { ...applicationScope(), runtimeSegmentId: 'segment-next' }
      const admission = {
        providerSessionId: 'new-thread',
        agentFrameworkId: 'codex' as const,
        applicationPrompt: {
          ...applicationPrompt,
          reset: { previousSegmentId: scope().runtimeSegmentId, revision: 0 }
        }
      }
      await expect(
        owner.begin(turn, {
          ...admission,
          applicationPrompt: {
            ...applicationPrompt,
            reset: { ...admission.applicationPrompt.reset, revision: 1 }
          }
        })
      ).rejects.toThrow('conversation path changed')
      const saved = await owner.begin(turn, admission)
      expect(saved.providerSessionId).toBe('new-thread')
      expect(saved.conversationGraph?.messages.map((m) => m.runtimeSegmentId)).toEqual([
        scope().runtimeSegmentId,
        turn.runtimeSegmentId
      ])
      expect(saved.pendingHistoryReplay).toEqual({
        kind: 'before-message',
        messageId: turn.promptMessageId
      })
      await owner.consumeReplay(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.pendingHistoryReplay).toBeUndefined()
    })

    it('retries one saved delivery across replacements without moving its original message', async () => {
      const first = applicationScope()
      const seeded = await harness([idle()]).owner.begin(first, {
        providerSessionId: 'old',
        applicationPrompt
      })
      let saved: PersistedChatSession = {
        ...seeded,
        runtimeTranscriptOwner: 'main',
        activeRun: undefined,
        status: 'idle'
      }
      const original = saved.conversationGraph!.messages.at(-1)
      let previousSegmentId = first.runtimeSegmentId
      for (const id of ['next', 'again']) {
        const { owner } = harness([saved])
        const turn = { ...first, executionId: id, runtimeSegmentId: 'segment-' + id }
        const admission = {
          providerSessionId: id,
          agentFrameworkId: 'codex' as const,
          applicationPrompt: { ...applicationPrompt, reset: { previousSegmentId, revision: 0 } }
        }
        saved = await owner.begin(turn, admission)
        expect(saved.providerSessionId).toBe(id)
        expect(
          saved.conversationGraph!.messages.filter((m) => m.id === first.promptMessageId)
        ).toEqual([original])
        expect(saved.runtimeSessionAdmissions?.at(-1)).toMatchObject({
          promptRuntimeSegmentId: first.runtimeSegmentId,
          runtimeSegmentId: turn.runtimeSegmentId
        })
        expect(saved.pendingHistoryReplay).toEqual({
          kind: 'before-message',
          messageId: first.promptMessageId
        })
        saved = normalizeSessionFile(
          JSON.parse(JSON.stringify({ ...saved, activeRun: undefined, status: 'idle' }))
        )!
        previousSegmentId = turn.runtimeSegmentId
      }
    })

    it('blocks a background retry if a completed reply arrived before admission', async () => {
      const turn = applicationScope()
      const { owner, sessions } = harness([idle()])
      await owner.begin(turn, { applicationPrompt })
      owner.accept({ ...messageEvent(turn, 'reply', 'Delivered'), timestamp: 20 })
      owner.accept(stopEvent(turn, 21))
      await owner.flush(turn.sessionId, turn.promptMessageId)
      const completed = sessions.get(turn.sessionId)!
      const retry = harness([completed])
      await expect(
        retry.owner.begin(
          { ...turn, executionId: 'retry', runtimeSegmentId: 'next' },
          {
            providerSessionId: 'new',
            agentFrameworkId: 'codex',
            applicationPrompt: {
              ...applicationPrompt,
              reset: { previousSegmentId: turn.runtimeSegmentId, revision: 0 }
            }
          }
        )
      ).rejects.toThrow('no longer matches')
      expect(retry.mutateSession).not.toHaveBeenCalled()
    })

    it('rejects an unprepared Reviewer replay and preserves a newer marker on acceptance', async () => {
      const { owner, sessions } = harness([{ ...idle(), pendingHistoryReplay: { kind: 'all' } }])
      const turn = applicationScope()
      const prompt = {
        text: 'Correct',
        attribution: {
          kind: 'application',
          feature: 'reviewer',
          purpose: 'correction',
          causeReviewId: 'review'
        } as const
      }
      await expect(owner.begin(turn, { applicationPrompt: prompt })).rejects.toThrow(
        'pending conversation history'
      )
      await owner.begin(turn, {
        applicationPrompt: {
          ...prompt,
          reset: { previousSegmentId: turn.runtimeSegmentId, revision: 0 }
        }
      })
      const newer = { kind: 'before-message', messageId: turn.promptMessageId } as const
      sessions.get(turn.sessionId)!.pendingHistoryReplay = newer
      await owner.consumeReplay(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.pendingHistoryReplay).toEqual(newer)
    })

    it('rejects a scheduled wake if permission becomes pending at the write boundary', async () => {
      const turn = applicationScope()
      const { owner, sessions } = harness([idle()])
      const attribution = {
        kind: 'application',
        feature: 'schedule',
        purpose: 'scheduled-wake',
        scheduleId: 'check',
        occurrenceId: 'slot',
        scheduledAt: 1
      } as const
      const prompt = { text: 'Check progress', attribution }
      await expect(
        owner.begin(turn, {
          applicationPrompt: {
            ...prompt,
            beforeSessionWrite: async () => {
              sessions.get(turn.sessionId)!.status = 'waiting-permission'
            }
          }
        })
      ).rejects.toThrow('needs attention')
      expect(
        sessions.get(turn.sessionId)?.messages.some((m) => m.id === turn.promptMessageId)
      ).toBe(false)
      sessions.get(turn.sessionId)!.status = 'idle'
      const saved = await owner.begin(turn, { applicationPrompt: prompt })
      expect(saved.messages.find((m) => m.id === turn.promptMessageId)?.attribution).toEqual(
        attribution
      )
      expect(saved.activeRun?.promptMessageId).toBe(turn.promptMessageId)
    })

    it.each(['background-results', 'reviewer'] as const)(
      'atomically admits %s prompts and completes their durable reply',
      async (feature) => {
        const { owner, sessions, mutateSession } = harness([
          { ...idle(), error: 'Previous failure' }
        ])
        const turn = applicationScope()
        const prompt =
          feature === 'background-results'
            ? applicationPrompt
            : {
                text: 'Correct the reviewed finding.',
                attribution: {
                  kind: 'application' as const,
                  feature: 'reviewer' as const,
                  purpose: 'correction' as const,
                  causeReviewId: 'review-1'
                }
              }
        const saved = await owner.begin(turn, { applicationPrompt: prompt })
        expect(mutateSession).toHaveBeenCalledOnce()
        expect(saved.activeRun?.promptMessageId).toBe(turn.promptMessageId)
        expect(saved.messages.find(({ id }) => id === turn.promptMessageId)).toMatchObject({
          content: prompt.text,
          attribution: prompt.attribution
        })
        expect(saved).not.toHaveProperty('applicationPrompt')
        expect(saved.error).toBeUndefined()
        owner.accept({ ...messageEvent(turn, 'reply', 'Result received.'), timestamp: 20 })
        owner.accept(stopEvent(turn, 21))
        await owner.flush(turn.sessionId, turn.promptMessageId)
        expect(sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
        expect(
          sessions.get(turn.sessionId)?.messages.find(({ id }) => id === turn.promptMessageId)
            ?.turnOutcome
        ).toEqual({ kind: 'completed', settledAt: 21 })
        expect(sessions.get(turn.sessionId)?.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'agent',
              status: 'complete',
              responseToMessageId: turn.promptMessageId
            })
          ])
        )
      }
    )

    it('leaves no partial prompt when the single admission write fails, and permits retry', async () => {
      const { owner, sessions, mutateSession } = harness([idle()])
      const turn = applicationScope()
      mutateSession.mockRejectedValueOnce(new Error('disk unavailable'))
      await expect(owner.begin(turn, { applicationPrompt })).rejects.toThrow('disk unavailable')
      expect(sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
      expect(
        sessions.get(turn.sessionId)?.messages.some(({ id }) => id === turn.promptMessageId)
      ).toBe(false)
      await owner.begin(turn, { applicationPrompt })
      await owner.begin(turn, { applicationPrompt })
      expect(
        sessions.get(turn.sessionId)?.messages.filter(({ id }) => id === turn.promptMessageId)
      ).toHaveLength(1)
    })

    it.each(['archived', 'busy', 'branch', 'segment', 'identity'] as const)(
      'rejects %s changes without overwriting the Session',
      async (change) => {
        const durable = idle()
        const turn = applicationScope()
        if (change === 'archived') durable.archivedAt = 2
        if (change === 'busy') durable.activeRun = { promptMessageId: 'other', startedAt: 2 }
        if (change === 'branch') turn.messageBranchId = 'other-branch'
        if (change === 'segment') turn.runtimeSegmentId = 'other-segment'
        if (change === 'identity') turn.promptMessageId = scope().promptMessageId
        const { owner, mutateSession } = harness([durable])
        await expect(owner.begin(turn, { applicationPrompt })).rejects.toThrow()
        expect(mutateSession).not.toHaveBeenCalled()
      }
    )

    it('rechecks the path under the persistence lane after a concurrent branch switch', async () => {
      const { owner, sessions, mutateSession } = harness([idle()])
      const original = mutateSession.getMockImplementation()!
      mutateSession.mockImplementationOnce(async (turn, mutate) => {
        sessions.get(turn.sessionId)!.conversationGraph!.activeFrameId = 'other-frame'
        return original(turn, mutate)
      })
      await expect(owner.begin(applicationScope(), { applicationPrompt })).rejects.toThrow(
        'path changed'
      )
      expect(sessions.get(scope().sessionId)?.activeRun).toBeUndefined()
    })
  })

  it('rejects a turn whose exact durable prompt path is missing', async () => {
    const turn = scope()
    const malformed = session(turn)
    malformed.conversationGraph!.runtimeSegments = []
    const { owner } = harness([malformed])

    await expect(owner.begin(turn)).rejects.toThrow('no durable prompt path')
  })

  it('commits provider binding at admission and consumes replay only after acceptance', async () => {
    const turn = scope()
    const durable = session(turn)
    durable.pendingHistoryReplay = { kind: 'all' }
    durable.branchContextResetRequired = true
    const { owner, sessions } = harness([durable])

    await owner.begin(turn, {
      providerSessionId: 'provider-1',
      providerContinuityToken: 'continuity-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'backend-1',
      agentModel: 'model-1',
      reviewOwner: 'task'
    })
    expect(sessions.get(turn.sessionId)).toMatchObject({
      providerSessionId: 'provider-1',
      providerContinuityToken: 'continuity-1',
      agentFrameworkId: 'codex',
      agentBackendId: 'backend-1',
      agentModel: 'model-1',
      runtimeTranscriptReviewOwner: {
        promptMessageId: turn.promptMessageId,
        owner: 'task'
      },
      pendingHistoryReplay: { kind: 'all' },
      branchContextResetRequired: true
    })

    await owner.consumeReplay(turn.sessionId, turn.promptMessageId)
    expect(sessions.get(turn.sessionId)?.pendingHistoryReplay).toBeUndefined()
    expect(sessions.get(turn.sessionId)?.branchContextResetRequired).toBeUndefined()
  })

  it('defaults direct runtime turns to renderer review ownership', async () => {
    const turn = scope()
    const { owner, sessions } = harness()

    await owner.begin(turn)

    expect(sessions.get(turn.sessionId)?.runtimeTranscriptReviewOwner).toEqual({
      promptMessageId: turn.promptMessageId,
      owner: 'renderer'
    })
  })

  it('retains a failed replay-consumption intent until the terminal transcript flush', async () => {
    const turn = scope()
    const durable = session(turn)
    durable.pendingHistoryReplay = { kind: 'all' }
    durable.branchContextResetRequired = true
    const { owner, mutateSession, sessions } = harness([durable])
    await owner.begin(turn)
    mutateSession.mockRejectedValueOnce(new Error('temporary Session write failure'))

    await expect(owner.consumeReplay(turn.sessionId, turn.promptMessageId)).rejects.toThrow(
      'temporary Session write failure'
    )
    owner.accept({
      id: 'terminal-after-accepted-provider',
      timestamp: 5,
      kind: 'stop',
      level: 'info',
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      title: 'Prompt stopped',
      text: 'end_turn'
    })
    await owner.flush(turn.sessionId, turn.promptMessageId)

    expect(sessions.get(turn.sessionId)?.pendingHistoryReplay).toBeUndefined()
    expect(sessions.get(turn.sessionId)?.branchContextResetRequired).toBeUndefined()
    expect(sessions.get(turn.sessionId)?.status).toBe('idle')
  })

  it('batches, deduplicates, and isolates events by registered turn', async () => {
    const first = scope('1')
    const second = scope('2')
    const { owner, mutateSession, sessions } = harness([session(first), session(second)])
    await owner.begin(first)
    await owner.begin(second)

    owner.accept(messageEvent(first, 'event-1', 'a'))
    owner.accept(messageEvent(first, 'event-1', 'a'))
    owner.accept(messageEvent(first, 'event-2', 'b'))
    owner.accept(messageEvent({ ...first, promptMessageId: 'stale' }, 'stale', 'no'))
    owner.accept(messageEvent(second, 'event-3', 'other'))

    await owner.flush(first.sessionId, first.promptMessageId)
    expect(mutateSession).toHaveBeenCalledTimes(3)
    expect(sessions.get(first.sessionId)?.messages.at(-1)?.content).toBe('ab')
    expect(sessions.get(second.sessionId)?.messages).toHaveLength(1)

    await owner.flush(second.sessionId, second.promptMessageId)
    expect(mutateSession).toHaveBeenCalledTimes(4)
    expect(sessions.get(second.sessionId)?.messages.at(-1)?.content).toBe('other')
  })

  it('releases streaming event identities after their durable batch commits', async () => {
    const turn = scope()
    const { owner, mutateSession } = harness()
    await owner.begin(turn)
    for (let index = 0; index < 1_000; index += 1) {
      owner.accept(messageEvent(turn, `event-${index}`, 'x'))
    }

    await owner.flush(turn.sessionId, turn.promptMessageId)

    expect(mutateSession).toHaveBeenCalledTimes(2)
    const retained = owner as unknown as {
      turns: Map<string, { acceptedEventIds: Set<string> }>
    }
    expect([...retained.turns.values()][0]?.acceptedEventIds.size).toBe(0)
  })

  it('ignores a republished main-owned terminal after flush when a newer durable run begins', async () => {
    const first = scope()
    const second: RuntimeSessionTurnScope = {
      ...first,
      promptMessageId: 'prompt-2',
      executionId: 'execution-2'
    }
    const { owner, sessions, mutateSession } = harness()
    const terminal: AcpRuntimeEvent = {
      id: 'terminal-1',
      timestamp: 5,
      kind: 'stop',
      level: 'info',
      sessionId: first.sessionId,
      promptMessageId: first.promptMessageId,
      title: 'Prompt stopped',
      text: 'end_turn'
    }
    await owner.begin(first)
    owner.accept(terminal)
    await owner.flush(first.sessionId, first.promptMessageId)
    expect(mutateSession).toHaveBeenCalledTimes(2)

    // A transport that preserves the original identity but omits the ownership marker must still
    // not enqueue the already-durable terminal after streaming IDs have been released.
    owner.accept(terminal)
    await owner.flush(first.sessionId, first.promptMessageId)
    expect(mutateSession).toHaveBeenCalledTimes(2)

    // Coordinator publication scopes the already-durable event with a runtime-specific identity.
    // Main ownership, rather than the transport ID, fences it from durability a second time.
    owner.accept({
      ...terminal,
      id: `runtime-2:${terminal.id}`,
      publicationOwner: 'main'
    })
    const durable = sessions.get(first.sessionId)!
    const secondPrompt = {
      id: second.promptMessageId,
      role: 'user' as const,
      content: 'Next prompt',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 10,
      updatedAt: 10
    }
    durable.messages.push(secondPrompt)
    durable.conversationGraph!.messages.push({
      ...secondPrompt,
      agentFrameId: second.agentFrameId,
      introducedOnBranchId: second.messageBranchId,
      revisionRootMessageId: second.promptMessageId,
      runtimeSegmentId: second.runtimeSegmentId
    })
    durable.conversationGraph!.branches[0].headMessageId = second.promptMessageId
    durable.activeRun = { promptMessageId: second.promptMessageId, startedAt: 10 }
    durable.status = 'running'

    await expect(owner.begin(second)).resolves.toMatchObject({
      activeRun: { promptMessageId: second.promptMessageId }
    })
    await owner.flush(first.sessionId, first.promptMessageId)
    expect(sessions.get(first.sessionId)?.activeRun?.promptMessageId).toBe(second.promptMessageId)
  })

  it('retains the same failed batch for an explicit flush replay', async () => {
    const turn = scope()
    const { owner, mutateSession, sessions } = harness()
    await owner.begin(turn)
    owner.accept(messageEvent(turn, 'event-1', 'kept'))
    const failure = new Error('disk unavailable')
    mutateSession.mockRejectedValueOnce(failure)

    await expect(owner.flush(turn.sessionId, turn.promptMessageId)).rejects.toBe(failure)
    expect(sessions.get(turn.sessionId)?.messages).toHaveLength(1)

    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(mutateSession).toHaveBeenCalledTimes(3)
    expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe('kept')
  })

  it('stages proof, finalizes once, and reports a committed fact when final projection fails', async () => {
    const turn = scope()
    const { owner, mutateSession, finalizeArtifacts, sessions } = harness()
    await owner.begin(turn)
    mutateSession.mockImplementationOnce(mutateSession.getMockImplementation()!)
    mutateSession.mockRejectedValueOnce(new Error('index unavailable'))
    const publication = {
      appSessionId: turn.sessionId,
      artifactClaimId: 'claim-1',
      runId: 'run-1',
      executionId: turn.executionId,
      promptMessageId: turn.promptMessageId,
      artifacts: [artifact()]
    }

    const first = owner.publish(publication, { eventId: 'artifact-event', timestamp: 4 })
    await expect(first).rejects.toMatchObject({
      committed: {
        artifactClaimId: 'claim-1',
        runId: 'run-1',
        messageId: expect.any(String),
        artifacts: [expect.objectContaining({ versionId: 'version-1' })]
      }
    })
    await expect(first).rejects.toBeInstanceOf(RuntimeSessionArtifactPublicationError)
    await expect(first).rejects.toThrow(
      'Artifacts were finalized; Session attachment is unconfirmed. Recovery identities: runId="run-1", messageId='
    )

    const receipt = await owner.publish(publication, { eventId: 'artifact-event', timestamp: 4 })
    expect(finalizeArtifacts).toHaveBeenCalledExactlyOnceWith({
      claimId: 'claim-1',
      messageId: receipt.messageId
    })
    const durableAfterRetry = sessions.get(turn.sessionId)!
    expect(durableAfterRetry.artifacts).toContainEqual(
      expect.objectContaining({ id: 'version-1', artifactId: 'artifact-1' })
    )
    expect(
      durableAfterRetry.messages.find(({ id }) => id === receipt.messageId)?.artifactIds
    ).toEqual(expect.arrayContaining(['version-1']))
    expect(durableAfterRetry.messages.find(({ id }) => id === receipt.messageId)?.eventIds).toEqual(
      expect.arrayContaining(['artifact-claim:claim-1', 'artifact-event'])
    )
  })

  it('rejects in-flight and completed claim replays with different descriptor facts', async () => {
    const turn = scope()
    const { owner, finalizeArtifacts } = harness()
    await owner.begin(turn)
    let releaseFinalization!: () => void
    finalizeArtifacts.mockImplementationOnce(
      () =>
        new Promise<ArtifactFile[]>((resolve) => {
          releaseFinalization = () => resolve([artifact({ id: 'version-1' })])
        })
    )
    const publication = {
      appSessionId: turn.sessionId,
      artifactClaimId: 'claim-collision',
      runId: 'run-1',
      executionId: turn.executionId,
      promptMessageId: turn.promptMessageId,
      artifacts: [artifact()]
    }

    const pending = owner.publish(publication)
    await vi.waitFor(() => expect(finalizeArtifacts).toHaveBeenCalledOnce())
    await expect(
      owner.publish({
        ...publication,
        artifacts: [artifact({ checksum: 'different-checksum' })]
      })
    ).rejects.toThrow('different publication facts')

    releaseFinalization()
    await pending
    await expect(
      owner.publish({
        ...publication,
        artifacts: [artifact({ path: '/workspace/other.txt' })]
      })
    ).rejects.toThrow('different publication facts')
    expect(finalizeArtifacts).toHaveBeenCalledOnce()
  })

  it('does not let observer notification failure erase a commit', async () => {
    const turn = scope()
    const durable = session(turn)
    const owner = new RuntimeSessionOwner({
      loadSession: async () => durable,
      mutateSession: async (_scope, mutate) => {
        Object.assign(durable, mutate(durable))
        return durable
      },
      finalizeArtifacts: async () => [],
      onCommitted: () => {
        throw new Error('observer failed')
      }
    })
    await owner.begin(turn)
    owner.accept(messageEvent(turn, 'event-1', 'committed'))

    await expect(owner.flush(turn.sessionId, turn.promptMessageId)).resolves.toBe(durable)
    expect(durable.messages.at(-1)?.content).toBe('committed')
  })

  it('keeps the registered scope usable for an artifact that arrives after cancellation', async () => {
    const turn = scope()
    const { owner, sessions } = harness()
    await owner.begin(turn)
    owner.accept({
      id: 'cancelled',
      timestamp: 5,
      kind: 'stop',
      level: 'info',
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      title: 'Prompt stopped',
      text: 'cancelled'
    })
    await owner.flush(turn.sessionId, turn.promptMessageId)

    const receipt = await owner.publish({
      appSessionId: turn.sessionId,
      artifactClaimId: 'late-claim',
      runId: 'run-1',
      executionId: turn.executionId,
      promptMessageId: turn.promptMessageId,
      artifacts: [artifact()]
    })

    expect(sessions.get(turn.sessionId)?.status).toBe('idle')
    expect(receipt.messageId).toBeTruthy()
    expect(receipt.artifacts).toContainEqual(expect.objectContaining({ versionId: 'version-1' }))
  })

  it('rejects replacing a live execution even when a newer durable run exists', async () => {
    const first = scope()
    const { owner, sessions } = harness()
    await owner.begin(first)
    sessions.get(first.sessionId)!.activeRun = {
      promptMessageId: first.promptMessageId,
      startedAt: 10
    }

    await expect(owner.begin({ ...first, executionId: 'rival-execution' })).rejects.toThrow(
      'Runtime Session turn is already owned by another execution.'
    )
    expect(sessions.get(first.sessionId)?.runtimeSessionAdmissions).toHaveLength(1)
  })

  it('admits a resumed execution only after a newer durable run and fences stale output', async () => {
    const first = scope()
    const { owner, sessions } = harness()
    await owner.begin(first)
    owner.accept({
      id: 'cancelled',
      timestamp: 5,
      kind: 'stop',
      level: 'info',
      sessionId: first.sessionId,
      promptMessageId: first.promptMessageId,
      title: 'Prompt stopped',
      text: 'cancelled'
    })
    await owner.flush(first.sessionId, first.promptMessageId)

    const durable = sessions.get(first.sessionId)!
    durable.status = 'running'
    durable.activeRun = { promptMessageId: first.promptMessageId, startedAt: 10 }
    const resumed = {
      ...first,
      runtimeSegmentId: 'segment-resumed',
      executionId: 'execution-resumed'
    }
    durable.conversationGraph!.runtimeSegments.push({
      id: resumed.runtimeSegmentId,
      agentFrameId: resumed.agentFrameId,
      frameworkId: 'codex',
      startedAt: 10
    })
    durable.conversationGraph!.messages.find(
      ({ id }) => id === resumed.promptMessageId
    )!.runtimeSegmentId = resumed.runtimeSegmentId
    expect(durable.messages[0].turnOutcome?.kind).toBe('cancelled')
    expect(durable.messages[0].interrupted).toBe(true)
    await owner.begin(resumed)
    expect(sessions.get(first.sessionId)?.messages[0].turnOutcome).toBeUndefined()
    expect(sessions.get(first.sessionId)?.messages[0].interrupted).toBeUndefined()

    owner.accept(messageEvent(first, 'stale-chunk', 'stale'))
    owner.accept({ ...messageEvent(resumed, 'current-chunk', 'current'), timestamp: 11 })
    await owner.flush(resumed.sessionId, resumed.promptMessageId)
    expect(
      sessions
        .get(resumed.sessionId)
        ?.conversationGraph?.messages.find(
          ({ responseToMessageId }) => responseToMessageId === resumed.promptMessageId
        )?.content
    ).toBe('current')
    owner.accept(stopEvent(resumed, 12))
    await owner.flush(resumed.sessionId, resumed.promptMessageId)
    expect(sessions.get(first.sessionId)?.messages[0].turnOutcome).toEqual({
      kind: 'completed',
      settledAt: 12
    })
    expect(sessions.get(first.sessionId)?.messages[0].interrupted).toBeUndefined()
    await expect(
      owner.publish({
        appSessionId: first.sessionId,
        promptMessageId: first.promptMessageId,
        artifactClaimId: 'stale-claim',
        runId: 'stale-run',
        executionId: first.executionId,
        artifacts: [artifact()]
      })
    ).rejects.toThrow('superseded Runtime Session execution')
  })

  it.each([
    {
      recoverable: 'context-overflow' as const,
      text: 'request too large',
      failure: {
        category: 'input' as const,
        reason: 'input/context-overflow' as const,
        diagnostics: {}
      },
      contextReset: false
    },
    {
      recoverable: undefined,
      text: 'API Error: Connection closed mid-response',
      failure: {
        category: 'service' as const,
        reason: 'service/response-interrupted' as const,
        diagnostics: {}
      },
      contextReset: false
    },
    {
      recoverable: undefined,
      text: 'API Error: Connection closed mid-response',
      failure: {
        category: 'service' as const,
        reason: 'service/response-interrupted' as const,
        diagnostics: {}
      },
      contextReset: true
    }
  ])(
    'persists a recoverable attempt before admitting its retry: $text reset=$contextReset',
    async (failure) => {
      const turn = scope()
      const { owner, sessions } = harness()
      await owner.begin(turn)
      owner.accept(messageEvent(turn, 'partial', 'partial output'))
      owner.accept({
        id: 'recoverable-failure',
        timestamp: 5,
        kind: 'error',
        level: 'error',
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        title: 'Prompt failed',
        ...failure
      })
      await owner.flush(turn.sessionId, turn.promptMessageId)
      const interrupted = sessions.get(turn.sessionId)!
      expect(interrupted.activeRun).toBeUndefined()
      expect(interrupted.messages.at(-1)?.status).toBe('error')
      if (failure.failure.category === 'service') {
        expect(interrupted.resumeRecovery).toEqual({
          kind: 'resume-required',
          cause: 'connection-lost',
          promptMessageId: turn.promptMessageId
        })
      }
      const withSegment = failure.contextReset
        ? applySessionConversationCommands(interrupted, [
            {
              id: 'replacement-segment',
              kind: 'open-segment',
              timestamp: 9,
              segment: { id: 'segment-replacement', frameworkId: 'codex', startedAt: 9 }
            }
          ])
        : interrupted
      const prepared = applySessionConversationCommands(withSegment, [
        {
          id: 'retry-command',
          kind: 'start-run',
          timestamp: 10,
          run: { promptMessageId: turn.promptMessageId, startedAt: 10 }
        }
      ])
      if (failure.failure.category === 'service')
        expect(prepared.resumeRecovery).toEqual(interrupted.resumeRecovery)
      sessions.set(turn.sessionId, prepared)
      const admitRetry = async (): Promise<void> => {
        await owner.begin({
          ...turn,
          runtimeSegmentId: failure.contextReset ? 'segment-replacement' : turn.runtimeSegmentId,
          executionId: 'retry-execution'
        })
      }
      if (failure.failure.category === 'service') {
        await continueInterruptedTurn(
          {
            loadSession: async () => structuredClone(sessions.get(turn.sessionId)),
            runtime: {
              getState: () => ({
                status: 'connected',
                cwd: '/workspace',
                sessionIds: [turn.sessionId],
                pendingPermissions: [],
                permissionProfiles: {},
                permissionGrants: {},
                contextUsageBySession: {},
                promptInFlight: false,
                promptInFlightSessionIds: []
              }),
              getLatestUserPrompt: () => undefined,
              startContinuation: admitRetry
            },
            startDispatchAdmittedContinuation: async (_request, validate) => {
              await validate()
              await admitRetry()
            }
          },
          {
            sessionId: turn.sessionId,
            projectId: turn.projectId,
            promptMessageId: turn.promptMessageId,
            ...(failure.contextReset
              ? {
                  contextReset: {
                    runtimeSegmentId: 'segment-replacement',
                    historyReplayTarget: 'codex-response' as const
                  }
                }
              : {})
          }
        )
      } else {
        await admitRetry()
      }
      if (failure.contextReset) {
        const receipt = await owner.publish({
          appSessionId: turn.sessionId,
          promptMessageId: turn.promptMessageId,
          artifactClaimId: 'resumed-claim',
          runId: 'resumed-run',
          executionId: 'retry-execution',
          artifacts: [artifact()]
        })
        const graph = sessions.get(turn.sessionId)!.conversationGraph!
        expect(graph.messages.find(({ id }) => id === receipt.messageId)?.runtimeSegmentId).toBe(
          'segment-replacement'
        )
        expect(graph.messages.find(({ id }) => id === turn.promptMessageId)?.runtimeSegmentId).toBe(
          turn.runtimeSegmentId
        )
      }
      owner.accept({ ...messageEvent(turn, 'late-old-output', 'stale'), timestamp: 4 })
      owner.accept({
        ...messageEvent(turn, 'retry-output', 'recovered'),
        messageId: 'retry-stream',
        timestamp: 11
      })
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe('recovered')
      expect(
        sessions
          .get(turn.sessionId)
          ?.conversationGraph?.messages.find((message) => message.content === 'recovered')
          ?.runtimeSegmentId
      ).toBe(failure.contextReset ? 'segment-replacement' : turn.runtimeSegmentId)
      expect(
        sessions.get(turn.sessionId)?.messages.some(({ content }) => content.includes('stale'))
      ).toBe(false)
      expect(sessions.get(turn.sessionId)?.resumeRecovery).toBeUndefined()
      const durable = sessions.get(turn.sessionId)!
      const restoredAdmission = normalizeSessionFile(
        JSON.parse(
          JSON.stringify({
            ...durable,
            runtimeTranscriptOwner: 'main'
          })
        )
      )!
      expect(restoredAdmission.runtimeSessionAdmissions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            executionId: turn.executionId,
            runtimeSegmentId: turn.runtimeSegmentId
          }),
          {
            executionId: 'retry-execution',
            promptMessageId: turn.promptMessageId,
            promptRuntimeSegmentId: turn.runtimeSegmentId,
            rootFrameId: turn.agentFrameId,
            agentFrameId: turn.agentFrameId,
            messageBranchId: turn.messageBranchId,
            runtimeSegmentId: failure.contextReset ? 'segment-replacement' : turn.runtimeSegmentId
          }
        ])
      )
      await expect(
        owner.publish({
          appSessionId: turn.sessionId,
          promptMessageId: turn.promptMessageId,
          artifactClaimId: 'old-claim',
          runId: 'old-run',
          executionId: turn.executionId,
          artifacts: [artifact()]
        })
      ).rejects.toThrow('superseded Runtime Session execution')
    }
  )

  it.each(['missing-marker', 'old-segment', 'different-branch'])(
    'rejects an unauthorized recovery Segment: %s',
    async (invalid) => {
      const turn = scope()
      const durable = session(turn)
      durable.resumeRecovery = {
        kind: 'resume-required',
        cause: 'connection-lost',
        promptMessageId: turn.promptMessageId
      }
      durable.conversationGraph!.runtimeSegments.push(
        {
          id: 'older-replacement',
          agentFrameId: turn.agentFrameId,
          frameworkId: 'codex',
          startedAt: 5,
          endedAt: 9
        },
        {
          id: 'current-replacement',
          agentFrameId: turn.agentFrameId,
          frameworkId: 'codex',
          startedAt: 9
        }
      )
      if (invalid === 'missing-marker') delete durable.resumeRecovery
      if (invalid === 'different-branch') {
        durable.conversationGraph!.branches.push({
          id: 'other-branch',
          agentFrameId: turn.agentFrameId,
          createdAt: 9,
          updatedAt: 9
        })
        durable.conversationGraph!.frames[0].activeBranchId = 'other-branch'
      }
      const { owner } = harness([durable])
      await expect(
        owner.begin({
          ...turn,
          runtimeSegmentId: invalid === 'old-segment' ? 'older-replacement' : 'current-replacement'
        })
      ).rejects.toThrow('no durable recovery Segment binding')
    }
  )

  it('flushes late chunks after terminal commit without reopening the run', async () => {
    const turn = scope()
    const { owner, sessions } = harness()
    await owner.begin(turn)
    owner.accept({
      id: 'stopped',
      timestamp: 5,
      kind: 'stop',
      level: 'info',
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      title: 'Prompt stopped',
      text: 'end_turn'
    })
    await owner.flush(turn.sessionId, turn.promptMessageId)
    owner.accept(messageEvent(turn, 'late-chunk', 'late'))
    await owner.flush(turn.sessionId, turn.promptMessageId)

    expect(sessions.get(turn.sessionId)?.status).toBe('idle')
    expect(sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
    expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe('late')
  })

  it('admits the answer to a pending user choice as the continuation of the same turn', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(sessions.get(turn.sessionId)?.status).toBe('waiting-for-user')
    expect(sessions.get(turn.sessionId)?.activeRun).toBeUndefined()

    // The user's answer arrives as Main's own continuation prompt for the same Conversation Turn.
    const continuation: RuntimeSessionTurnScope = {
      ...turn,
      executionId: 'execution-answer'
    }
    await owner.begin(continuation, { reviewOwner: 'renderer' })

    const durable = sessions.get(turn.sessionId)!
    expect(durable.status).toBe('running')
    expect(durable.activeRun).toEqual({
      promptMessageId: turn.promptMessageId,
      startedAt: expect.any(Number)
    })

    // The admitted continuation owns the provider stream, so its output commits to the turn.
    owner.accept({
      id: 'continuation-chunk',
      timestamp: 11,
      kind: 'message',
      level: 'info',
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      messageId: 'stream-continuation',
      role: 'assistant',
      text: 'Continuing with the chosen dataset.'
    })
    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe(
      'Continuing with the chosen dataset.'
    )
  })

  it.each([false, true])(
    'continues a resumed Segment after recovery was consumed; restored=%s',
    async (restored) => {
      const original = scope()
      const resumed = {
        ...original,
        runtimeSegmentId: 'segment-resumed',
        executionId: 'execution-resumed'
      }
      const initial = session(original)
      initial.runtimeTranscriptOwner = 'main'
      initial.resumeRecovery = {
        kind: 'resume-required',
        cause: 'connection-lost',
        promptMessageId: original.promptMessageId
      }
      initial.conversationGraph!.runtimeSegments.push({
        id: resumed.runtimeSegmentId,
        agentFrameId: resumed.agentFrameId,
        frameworkId: 'codex',
        startedAt: 9
      })
      initial.activeRun = { promptMessageId: original.promptMessageId, startedAt: 10 }
      const first = harness([initial])
      await first.owner.begin(resumed)
      expect(first.sessions.get(original.sessionId)?.resumeRecovery).toBeUndefined()
      first.owner.accept(questionEvent(resumed, 'pending', 11))
      first.owner.accept(stopEvent(resumed, 12))
      await first.owner.flush(original.sessionId, original.promptMessageId)
      const answer = questionEvent(resumed, 'answered', 13)
      answer.elicitation!.continuationPending = true
      first.owner.accept(answer)
      await first.owner.flush(original.sessionId, original.promptMessageId)
      const durable = first.sessions.get(original.sessionId)!
      // The production persistence coordinator stamps the settled run before its next admission.
      durable.runtimeTranscriptLastRun = {
        promptMessageId: original.promptMessageId,
        startedAt: 10
      }
      for (const field of [
        'rootFrameId',
        'agentFrameId',
        'messageBranchId',
        'runtimeSegmentId',
        'promptMessageId',
        'promptRuntimeSegmentId'
      ] as const) {
        const invalid = structuredClone(durable)
        invalid.runtimeSessionAdmissions![0][field] = 'unrelated'
        await expect(
          harness([invalid]).owner.begin({ ...resumed, executionId: 'rejected-choice' })
        ).rejects.toThrow('no durable recovery Segment binding')
      }
      await expect(
        harness([{ ...durable, runtimeTranscriptOwner: undefined }]).owner.begin({
          ...resumed,
          executionId: 'untrusted-choice'
        })
      ).rejects.toThrow('no durable recovery Segment binding')
      const active = restored
        ? harness([normalizeSessionFile(JSON.parse(JSON.stringify(durable)))!])
        : first
      const continued = await active.owner.begin({
        ...resumed,
        executionId: 'execution-after-choice'
      })
      expect(continued.activeRun?.startedAt).toBeGreaterThan(10)
      expect(continued.runtimeSessionAdmissions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            executionId: 'execution-after-choice',
            promptRuntimeSegmentId: original.runtimeSegmentId,
            runtimeSegmentId: resumed.runtimeSegmentId
          })
        ])
      )
      expect(
        continued.conversationGraph!.messages.find(({ id }) => id === original.promptMessageId)
          ?.runtimeSegmentId
      ).toBe(original.runtimeSegmentId)
    }
  )

  it('admits the answer after the question is recorded as answered', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)

    // The answer is durable before the continuation is dispatched: Main records the decision, then
    // restarts the turn. The parked Session therefore still waits on the user while its question is
    // already answered.
    owner.accept(questionEvent(turn, 'answered', 4))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(sessions.get(turn.sessionId)?.status).toBe('waiting-for-user')
    expect(
      sessions
        .get(turn.sessionId)
        ?.conversationGraph?.activities.find(({ id }) => id === 'call-ask-user-question')
        ?.elicitation?.state
    ).toBe('answered')

    await owner.begin({ ...turn, executionId: 'execution-answer' }, { reviewOwner: 'renderer' })

    expect(sessions.get(turn.sessionId)?.activeRun).toEqual({
      promptMessageId: turn.promptMessageId,
      startedAt: expect.any(Number)
    })
  })

  it('rejects a late continuation after the saved question wait has ended', async () => {
    const turn = scope()
    const { owner, sessions } = harness([{ ...session(turn), runtimeTranscriptOwner: 'main' }])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    owner.accept(questionEvent(turn, 'answered', 4))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    const ended = sessions.get(turn.sessionId)!
    ended.status = 'idle'
    ended.runtimeTranscriptLastRun = { promptMessageId: turn.promptMessageId, startedAt: 1 }
    // Ending preserves the answer and timestamp but revokes its continuation receipt.
    for (const activity of [
      ...(ended.activities ?? []),
      ...(ended.conversationGraph?.activities ?? [])
    ]) {
      if (activity.elicitation) delete activity.elicitation.continuationPending
    }
    await expect(owner.begin({ ...turn, executionId: 'late-after-end' })).rejects.toThrow()
    expect(sessions.get(turn.sessionId)?.status).toBe('idle')
    expect(sessions.get(turn.sessionId)?.activeRun).toBeUndefined()
  })

  it('flushes an answer queued after terminal settlement before admitting its continuation', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    owner.accept(questionEvent(turn, 'answered', 4))

    await owner.begin({ ...turn, executionId: 'execution-answer' })

    expect(sessions.get(turn.sessionId)?.status).toBe('running')
    expect(sessions.get(turn.sessionId)?.activities?.[0].elicitation?.state).toBe('answered')
  })

  it('settles only the answer delivered by the accepted continuation', async () => {
    const turn = scope()
    const { owner, sessions } = harness([{ ...session(turn), runtimeTranscriptOwner: 'main' }])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    const answer = questionEvent(turn, 'answered', 4)
    answer.elicitation!.answers = [{ fieldId: 'answer', value: 'Saved dataset' }]
    answer.elicitation!.continuationPending = true
    owner.accept(answer)
    await owner.begin({ ...turn, executionId: 'execution-answer' })

    const notAccepted = normalizeSessionFile(structuredClone(sessions.get(turn.sessionId)))!
    expect(notAccepted.status).toBe('waiting-for-user')
    expect(notAccepted.activities?.[0].elicitation).toMatchObject({
      state: 'answered',
      answers: answer.elicitation!.answers,
      respondedAt: answer.elicitation!.respondedAt,
      continuationPending: true,
      continuationRecovery: { error: 'The task could not continue. Your response is saved.' }
    })

    const nextAnswer = questionEvent(turn, 'answered', 11)
    nextAnswer.id = 'next-answer'
    nextAnswer.toolCallId = 'next-choice'
    nextAnswer.elicitation!.continuationPending = true
    owner.accept(nextAnswer)
    await owner.consumeReplay(turn.sessionId, turn.promptMessageId)
    const accepted = sessions.get(turn.sessionId)!
    expect(
      accepted.activities?.find(({ id }) => id === 'next-choice')?.elicitation?.continuationPending
    ).toBe(true)
    expect(accepted.activities?.[0].elicitation?.state).toBe('answered')
    expect(accepted.activities?.[0].elicitation?.continuationPending).toBeUndefined()
    expect(accepted.conversationGraph?.activities[0].elicitation).toEqual(
      accepted.activities?.[0].elicitation
    )
    expect(normalizeSessionFile(accepted)?.activities?.[0].elicitation?.state).toBe('answered')
  })

  it('retains the unanswered card through disk decoding and admits its restored turn', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    const restored = normalizeSessionFile(JSON.parse(JSON.stringify(sessions.get(turn.sessionId))))!
    expect(restored.activities?.[0].elicitation?.state).toBe('pending')
    expect(restored.status).toBe('waiting-for-user')
    const restarted = harness([restored])
    await restarted.owner.begin({ ...turn, executionId: 'restarted' })
    expect(restarted.sessions.get(turn.sessionId)?.status).toBe('running')
  })

  it('does not replay an answer without a continuation receipt after disk normalization', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(stopEvent(turn, 3))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    owner.accept(questionEvent(turn, 'answered', 4))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    const value = sessions.get(turn.sessionId)!
    value.runtimeTranscriptOwner = 'main'
    value.runtimeTranscriptLastRun = { promptMessageId: turn.promptMessageId, startedAt: 1 }
    const restored = normalizeSessionFile(JSON.parse(JSON.stringify(value)))!
    expect(restored.status).toBe('idle')
    const restarted = harness([restored])
    await expect(restarted.owner.begin({ ...turn, executionId: 'restarted' })).rejects.toThrow()
    expect(restarted.sessions.get(turn.sessionId)?.status).toBe('idle')
  })

  it.each([
    ['approved-plan', 'approved'],
    ['rejected-plan', 'rejected'],
    ['review-feedback', 'pending']
  ] as const)(
    'resumes a restarted Plan %s delivery after the decision is committed',
    async (kind, approval) => {
      const turn = scope()
      const restored = session(turn)
      delete restored.activeRun
      restored.status = approval === 'pending' ? 'waiting-plan-approval' : 'idle'
      restored.runtimeContext = {
        version: 1,
        revision: 1,
        plan: {
          artifactId: 'plan-artifact',
          artifactVersionId: 'plan-version',
          artifactChecksum: 'a'.repeat(64),
          approval,
          originatingPromptMessageId:
            kind === 'review-feedback' ? 'earlier-plan-prompt' : turn.promptMessageId,
          ...(kind === 'review-feedback' ? { reviewFeedbackMessageId: turn.promptMessageId } : {}),
          stepStatuses: {},
          delivery: {
            commandId: 'plan-delivery',
            kind,
            state: 'delivering',
            originatingPromptMessageId: turn.promptMessageId,
            createdAt: 3
          }
        }
      }
      for (const state of ['queued', 'accepted', 'interrupted'] as const) {
        const stale = structuredClone(restored)
        stale.runtimeContext = {
          ...stale.runtimeContext!,
          plan: {
            ...stale.runtimeContext!.plan!,
            delivery: { ...stale.runtimeContext!.plan!.delivery!, state }
          }
        }
        await expect(
          harness([stale]).owner.begin(turn, {
            planDeliveryCommandId: 'plan-delivery'
          })
        ).rejects.toThrow('unknown or superseded')
      }
      await expect(
        harness([restored]).owner.begin(turn, {
          planDeliveryCommandId: 'another-command'
        })
      ).rejects.toThrow('unknown or superseded')
      const { owner, sessions } = harness([restored])
      await owner.begin(turn, { planDeliveryCommandId: 'plan-delivery' })
      expect(sessions.get(turn.sessionId)?.status).toBe('running')
      owner.accept({
        ...messageEvent(turn, 'plan-response', 'Continuing after review'),
        timestamp: 11
      })
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe('Continuing after review')
      owner.accept(stopEvent(turn, 12))
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.messages[0].turnOutcome).toEqual(
        kind === 'review-feedback' ? undefined : { kind: 'completed', settledAt: 12 }
      )
    }
  )

  it.each(['cancelled', 'failed'] as const)(
    'clears the real %s outcome when admitting a new rejection delivery execution',
    async (terminal) => {
      const turn = scope()
      const initial = session(turn)
      initial.runtimeContext = {
        version: 1,
        revision: 1,
        plan: {
          artifactId: 'plan-artifact',
          artifactVersionId: 'plan-version',
          artifactChecksum: 'a'.repeat(64),
          approval: 'rejected',
          originatingPromptMessageId: turn.promptMessageId,
          stepStatuses: {},
          delivery: {
            commandId: 'rejection-delivery',
            kind: 'rejected-plan',
            state: 'delivering',
            originatingPromptMessageId: turn.promptMessageId,
            createdAt: 2
          }
        }
      }
      const { owner, sessions } = harness([initial])
      const admission = { planDeliveryCommandId: 'rejection-delivery' }
      await owner.begin(turn, admission)
      owner.accept(
        terminal === 'cancelled'
          ? { ...stopEvent(turn, 3), text: 'cancelled' }
          : {
              id: 'provider-failure',
              kind: 'error',
              level: 'error',
              sessionId: turn.sessionId,
              promptMessageId: turn.promptMessageId,
              timestamp: 3,
              text: 'Provider unavailable',
              failure: { category: 'service' as const, diagnostics: {} }
            }
      )
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.messages[0].turnOutcome?.kind).toBe(terminal)

      const resumed = { ...turn, executionId: 'resumed-rejection-delivery' }
      await owner.begin(resumed, admission)
      const running = sessions.get(turn.sessionId)!
      expect(running.status).toBe('running')
      expect(running.messages[0].turnOutcome).toBeUndefined()
      expect(running.conversationGraph?.messages[0].turnOutcome).toBeUndefined()
      expect(running.resumeRecovery).toBeUndefined()
      expect(running.runtimeContext?.plan?.approval).toBe('rejected')
      owner.accept({ ...messageEvent(resumed, 'rejection-ack', 'Plan dismissed.'), timestamp: 11 })
      owner.accept(stopEvent(resumed, 12))
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(sessions.get(turn.sessionId)?.messages[0].turnOutcome).toEqual({
        kind: 'completed',
        settledAt: 12
      })
      expect(sessions.get(turn.sessionId)?.messages.at(-1)?.content).toBe('Plan dismissed.')
    }
  )

  it.each(['end_turn', 'cancelled', 'flush-failure'] as const)(
    'flushes terminal-turn feedback before admitting its new Plan continuation after %s',
    async (terminal) => {
      const original = scope()
      const { owner, sessions, mutateSession } = harness([session(original)])
      await owner.begin(original)
      owner.accept({
        ...stopEvent(original, 3),
        text: terminal === 'cancelled' ? 'cancelled' : 'end_turn'
      })
      await owner.flush(original.sessionId, original.promptMessageId)

      const durable = sessions.get(original.sessionId)!
      const feedback = {
        ...durable.conversationGraph!.messages[0],
        id: 'feedback-1',
        content: 'Split the analysis by cohort.',
        revisionRootMessageId: 'feedback-1',
        parentMessageId: original.promptMessageId,
        responseToMessageId: original.promptMessageId,
        createdAt: 4,
        updatedAt: 4
      }
      durable.messages.push(feedback)
      durable.conversationGraph!.messages.push(feedback)
      durable.conversationGraph!.branches[0].headMessageId = feedback.id
      durable.status = 'waiting-plan-approval'
      durable.runtimeContext = {
        version: 1,
        revision: 2,
        plan: {
          artifactId: 'plan-artifact',
          artifactVersionId: 'plan-version',
          artifactChecksum: 'a'.repeat(64),
          approval: 'pending',
          stepStatuses: {},
          originatingPromptMessageId: original.promptMessageId,
          reviewFeedbackMessageId: feedback.id,
          delivery: {
            commandId: 'feedback-delivery',
            kind: 'review-feedback',
            state: 'delivering',
            originatingPromptMessageId: feedback.id,
            createdAt: 4
          }
        }
      }
      // The response publishes its durable user Message against the original interaction.
      // Do not run the batch timer: admission must drain that old turn itself.
      owner.accept({
        id: 'feedback-event',
        timestamp: 4,
        kind: 'message',
        level: 'info',
        sessionId: original.sessionId,
        promptMessageId: original.promptMessageId,
        messageId: feedback.id,
        role: 'user',
        text: feedback.content
      })
      const continuation = {
        ...original,
        promptMessageId: feedback.id,
        executionId: 'feedback-turn'
      }
      if (terminal === 'flush-failure') {
        mutateSession.mockRejectedValueOnce(new Error('feedback flush failed'))
        await expect(
          owner.begin(continuation, { planDeliveryCommandId: 'feedback-delivery' })
        ).rejects.toThrow('feedback flush failed')
        expect(sessions.get(original.sessionId)?.activeRun).toBeUndefined()
      }
      await owner.begin(continuation, { planDeliveryCommandId: 'feedback-delivery' })
      expect(sessions.get(original.sessionId)?.activeRun?.promptMessageId).toBe(feedback.id)
      expect(
        sessions.get(original.sessionId)?.messages.filter(({ id }) => id === feedback.id)
      ).toHaveLength(1)
      owner.accept({
        ...messageEvent(continuation, 'revised-answer', 'Revising the Plan.'),
        timestamp: 11
      })
      await owner.flush(original.sessionId, feedback.id)
      expect(sessions.get(original.sessionId)?.messages.at(-1)?.content).toBe('Revising the Plan.')
    }
  )

  it.each([
    'shutdown',
    'end_turn',
    'cancelled',
    'flush-failure',
    'permission-before-tool',
    'credential-preview',
    'oversized-preview'
  ] as const)('restores a Main-projected pending MCP permission after %s', async (terminal) => {
    const turn = scope()
    const initial = session(turn)
    initial.runtimeTranscriptOwner = 'main'
    const { owner, sessions, mutateSession } = harness([initial])
    await owner.begin(turn)
    if (!['permission-before-tool', 'credential-preview', 'oversized-preview'].includes(terminal))
      owner.accept({
        id: 'permission-tool',
        kind: 'tool',
        level: 'info',
        timestamp: 2,
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        toolCallId: 'permission-tool-call',
        title: 'Run command',
        providerToolName: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'echo permission' }
      })
    owner.accept({
      id: 'unrelated-tool',
      kind: 'tool',
      level: 'info',
      timestamp: 2,
      sessionId: turn.sessionId,
      promptMessageId: turn.promptMessageId,
      toolCallId: 'unrelated-tool-call',
      title: 'Read file',
      status: 'in_progress'
    })
    // The batching timer has deliberately not run when permission admission starts.
    expect(sessions.get(turn.sessionId)?.activities).toBeUndefined()
    const publish = vi.fn()
    const permissionOwner = new AcpPermissionWaitOwner(
      {
        containsMessageOnActiveBranch: async () => true,
        loadSessionForContinuation: async () => structuredClone(sessions.get(turn.sessionId)!),
        readSessionRuntimeContext: async () =>
          sessions.get(turn.sessionId)!.runtimeContext ?? { version: 1, revision: 0 },
        patchSessionRuntimeContext: async (command) => {
          const latest = sessions.get(turn.sessionId)!
          const context = {
            ...latest.runtimeContext,
            version: 1 as const,
            revision: (latest.runtimeContext?.revision ?? 0) + 1,
            ...command.patch
          }
          sessions.set(turn.sessionId, {
            ...latest,
            status: command.sessionStatus ?? latest.status,
            runtimeContext: context
          })
          return context
        }
      },
      publish,
      (candidate) =>
        owner.preparePermissionTranscript(candidate.request, candidate.promptMessageId!)
    )
    if (terminal === 'flush-failure')
      mutateSession.mockRejectedValueOnce(new Error('transcript unavailable'))
    const persistence = permissionOwner.persist({
      projectId: turn.projectId,
      promptMessageId: turn.promptMessageId,
      fingerprint: 'a'.repeat(64),
      request: {
        requestId: 'permission-request',
        sessionId: turn.sessionId,
        toolCallId: 'permission-tool-call',
        title: 'Run command',
        isMcp: true,
        providerToolName: 'Bash',
        rawInput:
          terminal === 'credential-preview'
            ? { query: 'safe input', connection: { password: 'test-password-secret' } }
            : terminal === 'oversized-preview'
              ? { content: 'x'.repeat(9_000) }
              : { command: 'echo permission' },
        options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once', scope: 'once' }]
      }
    })
    if (terminal === 'flush-failure') {
      await expect(persistence).rejects.toThrow('transcript unavailable')
      expect(sessions.get(turn.sessionId)?.runtimeContext?.permission).toBeUndefined()
      expect(publish).not.toHaveBeenCalled()
      return
    }
    await expect(persistence).resolves.toBe(true)
    const waiting = sessions.get(turn.sessionId)!
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        activities: expect.arrayContaining([
          expect.objectContaining({ id: 'permission-tool-call', status: 'in_progress' })
        ])
      })
    )
    const witness = waiting.conversationGraph!.activities.find(
      ({ id }) => id === 'permission-tool-call'
    )!
    if (terminal === 'credential-preview') {
      expect(witness.rawInput).toEqual({
        query: 'safe input',
        connection: { password: '[redacted]' }
      })
      expect(JSON.stringify(witness)).not.toContain('test-password-secret')
    }
    if (terminal === 'oversized-preview') expect(witness.rawInput).toBeUndefined()
    expect(waiting.runtimeContext?.permission?.fingerprint).toBe('a'.repeat(64))
    expect(waiting.activities?.[0].promptMessageId).toBeUndefined()
    if (terminal === 'end_turn' || terminal === 'cancelled') {
      owner.accept({ ...stopEvent(turn, 4), text: terminal })
      await owner.flush(turn.sessionId, turn.promptMessageId)
    }
    const stored = sessions.get(turn.sessionId)!
    expect(
      stored.conversationGraph?.activities.find(({ id }) => id === 'permission-tool-call')?.status
    ).toBe('in_progress')
    const restored = normalizeSessionFile(JSON.parse(JSON.stringify(stored)))!
    expect(restored.status).toBe('waiting-permission')
    expect(restored.runtimeContext?.permission?.state).toBe('pending')
    expect(restored.activities?.find(({ id }) => id === 'permission-tool-call')?.status).toBe(
      'in_progress'
    )
    if (terminal === 'permission-before-tool') {
      owner.accept({
        id: 'delayed-permission-tool',
        kind: 'tool',
        level: 'info',
        timestamp: 11,
        sessionId: turn.sessionId,
        promptMessageId: turn.promptMessageId,
        toolCallId: 'permission-tool-call',
        title: 'Run command',
        status: 'pending',
        rawInput: { command: 'echo permission' }
      })
      await owner.flush(turn.sessionId, turn.promptMessageId)
      expect(
        sessions
          .get(turn.sessionId)
          ?.conversationGraph?.activities.filter(({ id }) => id === 'permission-tool-call')
      ).toHaveLength(1)
    }
    expect(restored.resumeRecovery).toBeUndefined()
    expect(restored.activities?.find(({ id }) => id === 'unrelated-tool-call')?.status).toBe(
      terminal === 'end_turn' ? 'completed' : 'failed'
    )
  })

  it.each([
    'terminal',
    'other-prompt',
    'other-branch',
    'superseded-run',
    'missing-execution'
  ] as const)(
    'refuses to create permission authority over a conflicting tool witness: %s',
    async (conflict) => {
      const turn = scope()
      const { owner, sessions } = harness()
      if (conflict !== 'missing-execution') {
        await owner.begin(turn)
        owner.accept({
          id: 'existing-tool',
          kind: 'tool',
          level: 'info',
          timestamp: 2,
          sessionId: turn.sessionId,
          promptMessageId: turn.promptMessageId,
          toolCallId: 'tool-1',
          title: 'Existing call',
          status: 'in_progress'
        })
        await owner.flush(turn.sessionId, turn.promptMessageId)
        const durable = sessions.get(turn.sessionId)!
        const activity = durable.conversationGraph!.activities[0]
        if (conflict === 'terminal') activity.status = 'completed'
        if (conflict === 'other-prompt') activity.promptMessageId = 'other-prompt'
        if (conflict === 'other-branch') activity.messageBranchId = 'other-branch'
        if (conflict === 'superseded-run') durable.activeRun!.startedAt += 1
      }
      const before = structuredClone(sessions.get(turn.sessionId))
      await expect(
        owner.preparePermissionTranscript(
          {
            requestId: 'permission-1',
            sessionId: turn.sessionId,
            toolCallId: 'tool-1',
            title: 'Permission',
            isMcp: true,
            options: []
          },
          turn.promptMessageId
        )
      ).rejects.toThrow(/conflicts|superseded|no registered/)
      expect(sessions.get(turn.sessionId)).toEqual(before)
    }
  )

  it('does not create a restorable MCP tool witness for a non-MCP request', async () => {
    const turn = scope()
    const { owner, sessions } = harness()
    await owner.begin(turn)
    await owner.preparePermissionTranscript(
      {
        requestId: 'non-mcp',
        sessionId: turn.sessionId,
        toolCallId: 'tool-1',
        title: 'Native permission',
        isMcp: false,
        options: []
      },
      turn.promptMessageId
    )
    expect(sessions.get(turn.sessionId)?.conversationGraph?.activities).toEqual([])
  })

  it('admits a restored permission continuation only for the turn that owns the approval', async () => {
    const turn = scope()
    const continuingPermission = (
      originatingPromptMessageId: string
    ): NonNullable<PersistedChatSession['runtimeContext']> => ({
      version: 1,
      revision: 1,
      permission: {
        state: 'continuing',
        request: {
          requestId: 'permission-1',
          sessionId: turn.sessionId,
          toolCallId: 'tool-1',
          title: 'Run npm test',
          providerToolName: 'Bash',
          rawInput: { command: 'npm test' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once', scope: 'once' }
          ]
        },
        originatingPromptMessageId,
        fingerprint: 'a'.repeat(64),
        createdAt: 2
      }
    })
    const owned = session(turn)
    // Main records the approval and reports the Session running before restarting the turn.
    owned.status = 'running'
    owned.activeRun = undefined
    owned.runtimeContext = continuingPermission(turn.promptMessageId)
    const { owner, sessions } = harness([owned])

    await owner.begin({ ...turn, executionId: 'execution-continuation' })

    expect(sessions.get(turn.sessionId)?.activeRun?.promptMessageId).toBe(turn.promptMessageId)

    const other = session(turn)
    other.status = 'running'
    other.activeRun = undefined
    other.runtimeContext = continuingPermission('prompt-other')
    const refused = harness([other])

    await expect(
      refused.owner.begin({ ...turn, executionId: 'execution-continuation' })
    ).rejects.toThrow('Runtime Session turn is unknown or superseded.')
  })

  it('refuses to continue a turn whose pending question is already settled', async () => {
    const turn = scope()
    const { owner, sessions } = harness([session(turn)])
    await owner.begin(turn)
    owner.accept(questionEvent(turn, 'pending', 2))
    owner.accept(questionEvent(turn, 'answered', 3))
    owner.accept(stopEvent(turn, 4))
    await owner.flush(turn.sessionId, turn.promptMessageId)
    expect(sessions.get(turn.sessionId)?.status).toBe('idle')

    await expect(owner.begin({ ...turn, executionId: 'execution-answer' })).rejects.toThrow(
      'Runtime Session turn is unknown or superseded.'
    )
  })

  it('refuses to continue a turn while another turn owns the pending interaction', async () => {
    const turn = scope()
    const durable = session(turn)
    durable.status = 'waiting-plan-approval'
    durable.activeRun = undefined
    durable.runtimeContext = {
      version: 1,
      revision: 1,
      plan: {
        artifactId: 'plan-artifact',
        artifactVersionId: 'plan-version',
        artifactChecksum: 'plan-checksum',
        originatingPromptMessageId: 'prompt-other',
        approval: 'pending',
        stepStatuses: {}
      }
    }
    const { owner } = harness([durable])

    await expect(owner.begin({ ...turn, executionId: 'execution-answer' })).rejects.toThrow(
      'Runtime Session turn is unknown or superseded.'
    )
  })
})

describe('approved Handoff turn ownership', () => {
  const failureEvent = (turn: RuntimeSessionTurnScope): AcpRuntimeEvent => ({
    id: 'approved-handoff-failure',
    timestamp: 30,
    kind: 'error',
    level: 'error',
    sessionId: turn.sessionId,
    promptMessageId: turn.promptMessageId,
    promptExecutionId: turn.executionId,
    title: 'Specialist handoff failed',
    text: 'handoff failed'
  })

  // Mirrors state-owner's last-run witness after draining the original provider Attempt.
  const cancelledTurn = async (): Promise<ReturnType<typeof harness>> => {
    const h = harness()
    const turn = scope()
    await h.owner.begin(turn)
    await h.owner.commitTerminal(
      { ...stopEvent(turn, 20), text: 'cancelled', promptExecutionId: turn.executionId },
      () => undefined
    )
    h.sessions.get(turn.sessionId)!.runtimeTranscriptLastRun = {
      promptMessageId: turn.promptMessageId,
      startedAt: 1
    }
    return h
  }

  it('only the approved Main failure replaces the exact original cancellation', async () => {
    const h = await cancelledTurn()
    const turn = scope()
    await h.owner.commitTerminal(
      { ...failureEvent(turn), id: 'late-provider-error' },
      () => undefined
    )
    expect(h.sessions.get(turn.sessionId)?.messages[0].turnOutcome?.kind).toBe('cancelled')
    await h.owner.commitApprovedHandoffFailure(
      failureEvent(turn),
      () => undefined,
      () => true,
      1
    )
    expect(h.sessions.get(turn.sessionId)?.messages[0].turnOutcome?.kind).toBe('failed')
    expect(h.sessions.get(turn.sessionId)?.resumeRecovery).toBeUndefined()
  })

  it.each([
    'unadmitted',
    'cancelled-receipt',
    'other-execution',
    'newer-run',
    'newer-prompt',
    'other-branch',
    'other-segment'
  ])('refuses stale Handoff authority: %s', async (scenario) => {
    const h = await cancelledTurn()
    const turn = scope()
    const current = h.sessions.get(turn.sessionId)!
    if (scenario === 'unadmitted') current.runtimeSessionAdmissions = []
    if (scenario === 'newer-run')
      current.activeRun = { promptMessageId: turn.promptMessageId, startedAt: 25 }
    if (scenario === 'newer-prompt')
      current.activeRun = { promptMessageId: 'newer-prompt', startedAt: 25 }
    if (scenario === 'other-branch') {
      current.conversationGraph!.branches.push({
        id: 'new-branch',
        agentFrameId: turn.agentFrameId,
        headMessageId: turn.promptMessageId,
        createdAt: 25,
        updatedAt: 25
      })
      current.conversationGraph!.frames[0].activeBranchId = 'new-branch'
    }
    if (scenario === 'other-segment')
      current.conversationGraph!.runtimeSegments.push({
        id: 'new-segment',
        agentFrameId: turn.agentFrameId,
        frameworkId: 'codex',
        startedAt: 25
      })
    const before = structuredClone(current)
    await h.owner.commitApprovedHandoffFailure(
      {
        ...failureEvent(turn),
        ...(scenario === 'other-execution' ? { promptExecutionId: 'unknown' } : {})
      },
      () => undefined,
      () => scenario !== 'cancelled-receipt',
      1
    )
    expect(h.sessions.get(turn.sessionId)).toEqual(before)
  })

  it('retains bounded terminal retry and the exact approved result through a write failure', async () => {
    vi.useFakeTimers()
    const h = await cancelledTurn()
    const publish = vi.fn()
    h.mutateSession.mockRejectedValueOnce(new Error('storage unavailable'))
    await h.owner.commitApprovedHandoffFailure(failureEvent(scope()), publish, () => true, 1)
    expect(h.sessions.get(scope().sessionId)?.messages[0].turnOutcome?.kind).toBe('cancelled')
    await vi.advanceTimersByTimeAsync(TERMINAL_COMMIT_RETRY_BUDGET_MS)
    expect(h.sessions.get(scope().sessionId)?.messages[0].turnOutcome?.kind).toBe('failed')
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        publicationOwner: 'main',
        promptExecutionId: scope().executionId,
        text: 'handoff failed'
      })
    )
  })

  it('rejects the captured failure after a same-token approved continuation re-arms', async () => {
    const h = await cancelledTurn()
    const turn = scope()
    const originalStartedAt = h.owner.authorizeApprovedHandoffContinuation(
      turn.sessionId,
      turn.promptMessageId,
      turn.executionId,
      () => true
    )!
    await h.owner.begin(turn, { approvedHandoffContinuation: true })
    const resumed = structuredClone(h.sessions.get(turn.sessionId))
    expect(resumed?.activeRun?.startedAt).toBeGreaterThan(originalStartedAt)
    await h.owner.commitApprovedHandoffFailure(
      failureEvent(turn),
      () => undefined,
      () => true,
      originalStartedAt
    )
    expect(h.sessions.get(turn.sessionId)).toEqual(resumed)
  })

  it('rechecks user cancellation inside the serialized durable mutation', async () => {
    const h = await cancelledTurn()
    const mutate = h.mutateSession.getMockImplementation()!
    let current = true
    h.mutateSession.mockImplementationOnce(async (turn, update) => {
      current = false
      return mutate(turn, update)
    })
    const cancelled = structuredClone(h.sessions.get(scope().sessionId))
    await h.owner.commitApprovedHandoffFailure(
      failureEvent(scope()),
      () => undefined,
      () => current,
      1
    )
    expect(h.sessions.get(scope().sessionId)).toEqual(cancelled)
  })

  it('consumes replay without mutating authority when an approved failure becomes stale', async () => {
    const h = await cancelledTurn()
    const turn = scope()
    const cancelled = h.sessions.get(turn.sessionId)!
    cancelled.pendingHistoryReplay = { kind: 'all' }
    cancelled.branchContextResetRequired = true
    const previousMessages = structuredClone(cancelled.conversationGraph!.messages)
    h.mutateSession.mockRejectedValueOnce(new Error('replay write unavailable'))
    await expect(h.owner.consumeReplay(turn.sessionId, turn.promptMessageId)).rejects.toThrow(
      'replay write unavailable'
    )
    const mutate = h.mutateSession.getMockImplementation()!
    let current = true
    h.mutateSession.mockImplementationOnce(async (turn, update, options) => {
      current = false
      return mutate(turn, update, options)
    })
    await h.owner.commitApprovedHandoffFailure(
      failureEvent(turn),
      () => undefined,
      () => current,
      1
    )
    const result = h.sessions.get(turn.sessionId)!
    expect(result.pendingHistoryReplay).toBeUndefined()
    expect(result.branchContextResetRequired).toBeUndefined()
    expect(result.conversationGraph!.messages).toEqual(previousMessages)
    expect(result.messages[0].turnOutcome?.kind).toBe('cancelled')
  })

  it.each(['cancelled', 'failed'] as const)(
    'only a current approved app continuation re-arms %s',
    async (outcome) => {
      const h = await cancelledTurn()
      const turn = scope()
      let current = true
      h.owner.authorizeApprovedHandoffContinuation(
        turn.sessionId,
        turn.promptMessageId,
        turn.executionId,
        () => current
      )
      if (outcome === 'failed')
        await h.owner.commitApprovedHandoffFailure(
          failureEvent(turn),
          () => undefined,
          () => true,
          1
        )
      const next = { ...turn, executionId: 'handoff-continuation' }
      await expect(h.owner.begin(next)).rejects.toThrow('unknown or superseded')
      current = false
      await expect(h.owner.begin(next, { approvedHandoffContinuation: true })).rejects.toThrow(
        'unknown or superseded'
      )
      current = true
      await h.owner.begin(next, { approvedHandoffContinuation: true })
      expect(h.sessions.get(turn.sessionId)?.activeRun?.startedAt).toBeGreaterThan(1)
      expect(h.sessions.get(turn.sessionId)?.messages[0].turnOutcome).toBeUndefined()
      const active = structuredClone(h.sessions.get(turn.sessionId))
      await h.owner.commitApprovedHandoffFailure(
        failureEvent(turn),
        () => undefined,
        () => true,
        1
      )
      expect(h.sessions.get(turn.sessionId)).toEqual(active)
      // The old approved lease is consumed; a later ordinary cancellation cannot reuse it.
      await h.owner.commitTerminal(
        {
          ...stopEvent(next, 40),
          id: 'continuation-cancel',
          text: 'cancelled',
          promptExecutionId: next.executionId
        },
        () => undefined
      )
      const stopped = h.sessions.get(turn.sessionId)!
      stopped.runtimeTranscriptLastRun = active!.activeRun
      await expect(
        h.owner.begin(
          { ...next, executionId: 'third-attempt' },
          { approvedHandoffContinuation: true }
        )
      ).rejects.toThrow('unknown or superseded')
    }
  )
})
