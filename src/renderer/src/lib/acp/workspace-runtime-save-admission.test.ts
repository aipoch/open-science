import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AcpNativeFollowUpWorkflow,
  nativeFollowUpMessageEvent,
  type NativeFollowUpUserMessage
} from '../../../../main/acp/native-follow-up-workflow'
import { CODEBUDDY_STEER_METHOD } from '../../../../main/acp/native-follow-up'
import { HARNESS_STEERING_RECEIPT } from '../../../../main/harness-acp/config'
import { SessionPersistenceOperationScheduler } from '../../../../main/session-persistence/operation-scheduler'
import { RuntimeSessionOwner } from '../../../../main/session-persistence/runtime-session-owner'
import { SessionPersistenceStateOwner } from '../../../../main/session-persistence/state-owner'
import type {
  AcpRuntimeEvent,
  AcpStateSnapshot,
  AcpSteerFollowUpRequest
} from '../../../../shared/acp'
import type { AgentFrameworkId } from '../../../../shared/settings'
import {
  createSessionFile,
  decodeSessionFile
} from '../../../../shared/session-persistence/file-codec'
import type {
  PersistedChatSession,
  SaveSessionOptions
} from '../../../../shared/session-persistence'
import {
  pendingSessionConversationCommands,
  resetSessionConversationIntentsForTests
} from '../../stores/session-conversation-intents'
import {
  createInitialSessionState,
  toPersistedSession,
  useSessionStore
} from '../../stores/session-store'
import {
  createOrderedSessionPersistence,
  flushSessionPersistence,
  saveSessionInOrder
} from '../session-persistence/session-persistence'
import { readWorkspaceSendPreview, sendWorkspaceMessage } from './workspace-runtime-command-owner'
import { applyWorkspaceRuntimeEvent } from './workspace-events'

// Join the public renderer send/intent boundary to Main's actual save and runtime writers.
// Only storage I/O, provider dispatch, and the existing runtime flush scheduler are controlled.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const harness = async (agentFrameworkId: AgentFrameworkId = 'codex', scheduled = false) => {
  const scheduler = new SessionPersistenceOperationScheduler()
  const beforeWrite = vi.fn(async () => {})
  const appended = useSessionStore.getState().appendUserMessage({
    sessionId: 'session-1',
    projectId: 'project-1',
    cwd: '/workspace',
    content: 'First question',
    agentFrameworkId
  })!
  let durable: PersistedChatSession = {
    ...toPersistedSession(useSessionStore.getState().sessions[0]),
    revision: 1
  }
  const persistence = new SessionPersistenceStateOwner({
    repository: {
      loadSessionWithDiagnostics: async () => ({
        status: 'found',
        session: structuredClone(durable)
      }),
      saveSession: async (candidate, expected) => {
        await beforeWrite()
        expect(expected ?? candidate.revision).toBe(durable.revision)
        durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
        return structuredClone(durable)
      }
    },
    fileIndex: { syncSession: vi.fn(async () => []) },
    assertMutable: vi.fn(),
    notifyFilesChanged: vi.fn(),
    notifyRuntimeContextSessionUpdated: vi.fn(),
    notifyRuntimeTranscriptSessionUpdated: (session) => {
      useSessionStore.getState().applyDurableSessionProjection({
        source: useSessionStore.getState().sessions[0],
        session,
        mode: 'runtime-transcript-authority'
      })
    },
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
  const transcript = new RuntimeSessionOwner({
    loadSession: async () => structuredClone(durable),
    mutateSession: (scope, mutate, options) =>
      scheduler.runSession(scope.projectId, scope.sessionId, () =>
        persistence.mutateRuntimeSession(scope, mutate, options)
      ),
    finalizeArtifacts: vi.fn(async () => []),
    onTerminalCommitExhausted: (_scope, event, retry, wait) =>
      persistence.recordRuntimeTerminalFailure(event, retry, wait),
    ...(scheduled ? {} : { scheduleFlush: () => () => {} })
  })
  const projections: Promise<unknown>[] = []
  const publishUserMessage = (message: NativeFollowUpUserMessage): void => {
    const event: AcpRuntimeEvent = {
      ...nativeFollowUpMessageEvent(message),
      id: `steering:${message.messageId}`,
      timestamp: Date.now(),
      level: 'info'
    }
    transcript.accept(event)
    projections.push(applyWorkspaceRuntimeEvent(event))
  }
  const ordered = createOrderedSessionPersistence({
    saveSession: (session, options) =>
      scheduler.runSession(session.projectId, session.id, () =>
        persistence.saveSession(session, options)
      ),
    saveManifest: vi.fn(async () => {})
  })
  const graph = durable.conversationGraph!
  const frame = graph.frames.find(({ id }) => id === graph.activeFrameId)!
  const prompt = graph.messages.find(({ id }) => id === appended.messageId)!
  const scope = {
    projectId: durable.projectId,
    sessionId: durable.id,
    promptMessageId: appended.messageId,
    agentFrameId: frame.id,
    messageBranchId: frame.activeBranchId,
    runtimeSegmentId: prompt.runtimeSegmentId!,
    executionId: 'first-execution'
  }
  await transcript.begin(scope)
  useSessionStore.getState().hydrateSessions([durable])
  const state: AcpStateSnapshot = {
    status: 'connected',
    cwd: '/workspace',
    sessionIds: [durable.id],
    events: [],
    pendingPermissions: [],
    permissionProfiles: {},
    permissionGrants: {},
    contextUsageBySession: {},
    promptInFlight: false,
    promptInFlightSessionIds: []
  }
  const runtime = {
    state,
    createSession: vi.fn(),
    resumeSession: vi.fn(),
    resetSessionContext: vi.fn(),
    sendPrompt: vi.fn(async () => {})
  }
  const saveErrors: string[] = []
  const flushTargets: Array<string | undefined> = []
  const flush = async (target?: string): Promise<void> => {
    flushTargets.push(target)
    const source = useSessionStore.getState().sessions[0]
    try {
      const saved = await ordered.saveSession(toPersistedSession(source), {
        conversationCommands: pendingSessionConversationCommands(source.id)
      })
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: saved,
        mode: 'runtime-transcript-authority'
      })
      await ordered.flush(target)
    } catch (error) {
      saveErrors.push((error as Error).message)
      throw error
    }
  }
  return {
    transcript,
    projections,
    publishUserMessage,
    scope,
    beforeWrite,
    persistence,
    promptMessageId: appended.messageId,
    runtime,
    saveErrors,
    flushTargets,
    flush,
    durable: () => durable,
    terminal: async (kind: 'error' | 'stop', reason = 'end_turn') => {
      const event: AcpRuntimeEvent = {
        id: 'terminal-event',
        kind,
        level: kind === 'error' ? 'error' : 'info',
        timestamp: Date.now(),
        sessionId: durable.id,
        promptMessageId: appended.messageId,
        text: kind === 'error' ? 'Provider connection failed' : reason
      }
      transcript.accept(event)
      await applyWorkspaceRuntimeEvent(event)
    },
    commitTerminal: () => transcript.flush(durable.id, appended.messageId),
    ordered,
    send: () =>
      sendWorkspaceMessage(
        runtime as never,
        { sessionId: durable.id, projectId: durable.projectId, text: 'Next question' },
        { flushPersistence: flush }
      )
  }
}

describe('workspace send while the previous Main terminal projection is queued', () => {
  beforeEach(() => {
    resetSessionConversationIntentsForTests()
    useSessionStore.setState(createInitialSessionState())
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    ['codebuddy', 'codebuddy-acp-steer', ''],
    ['codebuddy', 'acp-steering', ''],
    ['claude-code', 'acp-steering', ''],
    ['codex', 'acp-steering', ''],
    ['pi', 'acp-steering', ''],
    ['opencode', 'opencode-http', 1],
    ['opencode', 'opencode-http', 2],
    ['opencode', 'acp-steering', ''],
    ['open-science-agent', 'acp-steering', '']
  ] as const)(
    'persists %s %s%s follow-up through delayed terminal commit, next send and reload',
    async (frameworkId, transport, version) => {
      const test = await harness(frameworkId, true)
      const sessionId = test.durable().id
      const providerSessionId = 'provider-1'
      const text = 'Change request'
      const request = vi.fn(async (method: string, params: { _meta: Record<string, string> }) => {
        if (frameworkId === 'open-science-agent') {
          workflow.acceptBuiltInReceipt(sessionId, {
            sessionId: providerSessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: params._meta[HARNESS_STEERING_RECEIPT],
              content: { type: 'text', text: '' },
              _meta: { [HARNESS_STEERING_RECEIPT]: true }
            }
          })
        }
        return method === CODEBUDDY_STEER_METHOD ? { steered: true } : { outcome: 'injected' }
      })
      const fetchImpl = vi.fn(async () =>
        Response.json(
          version === 2
            ? {
                data: {
                  type: 'user',
                  id: 'msg_1',
                  sessionID: providerSessionId,
                  delivery: 'steer',
                  payload: { text }
                }
              }
            : {
                info: { id: 'msg_1', role: 'user', sessionID: providerSessionId },
                parts: [{ type: 'text', text }]
              }
        )
      )
      const { projections, publishUserMessage } = test
      const workflow = new AcpNativeFollowUpWorkflow({
        connection: () => ({ agent: { request } }) as never,
        capabilities: () => ({
          close: true,
          delete: true,
          resume: true,
          steering: transport === 'acp-steering'
        }),
        frameworkId: () => frameworkId,
        openCodeUsageApi: () =>
          frameworkId === 'opencode'
            ? {
                baseUrl: 'http://127.0.0.1/',
                authorization: 'test',
                version: version === 2 ? 2 : undefined
              }
            : undefined,
        activeProviderSessionId: () => providerSessionId,
        hasLivePrompt: () => true,
        hasPendingPermission: () => false,
        livePrompt: () => ({
          turnToken: 'first-execution',
          promptMessageId: test.promptMessageId,
          signal: new AbortController().signal
        }),
        sessionCwd: () => '/workspace',
        fetchImpl,
        runtimeSessions: test.transcript,
        publishUserMessage
      })
      vi.useFakeTimers()
      const result = await workflow.steerFollowUp({ sessionId, text })
      expect(result).toMatchObject({ injected: true, transport })
      if (!result.injected) throw new Error(result.reason)
      await Promise.all(projections)
      expect(projections).toHaveLength(1)
      expect(request.mock.calls.length + fetchImpl.mock.calls.length).toBe(1)
      expect(useSessionStore.getState().sessions[0].messages.at(-1)?.id).toBe(result.messageId)
      const writing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      test.beforeWrite.mockImplementationOnce(() => {
        writing.resolve()
        return release.promise
      })
      await test.terminal('stop', frameworkId === 'pi' ? 'end_turn' : 'cancelled')
      await vi.advanceTimersToNextTimerAsync()
      await writing.promise
      const sending = test.send()
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(test.durable().messages).toHaveLength(1)
        expect(test.runtime.sendPrompt).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        await sending
      }
      expect(test.saveErrors).toEqual([])
      expect(test.runtime.sendPrompt).toHaveBeenCalledOnce()
      const loaded = decodeSessionFile(
        JSON.parse(JSON.stringify(createSessionFile(test.durable())))
      )
      if (loaded.status !== 'ok') throw new Error(loaded.status)
      expect(loaded.session.messages).toMatchObject([
        { id: test.promptMessageId, content: 'First question' },
        { id: result.messageId, content: text, responseToMessageId: test.promptMessageId },
        { content: 'Next question' }
      ])
      expect(loaded.session.conversationGraph?.messages).toMatchObject([
        { id: test.promptMessageId },
        { id: result.messageId, parentMessageId: test.promptMessageId },
        { id: loaded.session.messages[2].id, parentMessageId: result.messageId }
      ])
    }
  )

  it('refuses steering if the durable branch changes while files are prepared', async () => {
    const test = await harness()
    const { scope } = test
    const request = vi.fn(async () => ({ outcome: 'injected' }))
    const workflow = new AcpNativeFollowUpWorkflow({
      connection: () => ({ agent: { request } }) as never,
      capabilities: () => ({ close: true, delete: true, resume: true, steering: true }),
      frameworkId: () => 'codex',
      openCodeUsageApi: () => undefined,
      activeProviderSessionId: () => 'provider-1',
      hasLivePrompt: () => true,
      hasPendingPermission: () => false,
      livePrompt: () => ({
        turnToken: scope.executionId,
        promptMessageId: scope.promptMessageId,
        signal: new AbortController().signal
      }),
      sessionCwd: () => '/workspace',
      runtimeSessions: test.transcript,
      prepareFollowUp: async () => {
        const graph = test.durable().conversationGraph!
        graph.branches.push({ ...graph.branches[0], id: 'different-branch' })
        graph.frames[0].activeBranchId = 'different-branch'
        return { prompt: [{ type: 'text', text: 'B' }] }
      },
      publishUserMessage: vi.fn()
    })
    await expect(
      workflow.steerFollowUp({ sessionId: scope.sessionId, text: 'B' })
    ).resolves.toEqual({
      injected: false,
      reason: 'no-live-turn'
    })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    'stop',
    'resume',
    'new prompt',
    'failed save',
    'late save failure',
    'deferred fork'
  ] as const)(
    'reconciles an injection after %s with the original execution',
    async (transition) => {
      const test = await harness()
      const { scope, transcript } = test
      const sent = Promise.withResolvers<void>()
      const receipt = Promise.withResolvers<{ outcome: string }>()
      const request = vi.fn(() => {
        sent.resolve()
        return receipt.promise
      })
      let live: typeof scope | undefined = scope
      const { projections, publishUserMessage } = test
      const workflow = new AcpNativeFollowUpWorkflow({
        connection: () => ({ agent: { request } }) as never,
        capabilities: () => ({ close: true, delete: true, resume: true, steering: true }),
        frameworkId: () => 'codex',
        openCodeUsageApi: () => undefined,
        activeProviderSessionId: () => 'provider-1',
        hasLivePrompt: () => !!live,
        hasPendingPermission: () => false,
        livePrompt: () =>
          live && {
            turnToken: live.executionId,
            promptMessageId: live.promptMessageId,
            signal: new AbortController().signal
          },
        sessionCwd: () => '/workspace',
        runtimeSessions: transcript,
        publishUserMessage
      })
      const followUp = workflow.steerFollowUp({ sessionId: scope.sessionId, text: 'Late B' })
      await sent.promise
      if (transition === 'deferred fork') {
        const saved = await test.ordered.saveSession(
          toPersistedSession(useSessionStore.getState().sessions[0]),
          {
            conversationCommands: [
              {
                kind: 'fork-message',
                id: 'fork-during-steering',
                timestamp: Date.now(),
                messageId: scope.promptMessageId,
                parentBranchId: scope.messageBranchId,
                branchId: 'new-branch'
              }
            ]
          }
        )
        expect(saved.activeRun?.promptMessageId).toBe(scope.promptMessageId)
        expect(saved.conversationGraph?.branches.some(({ id }) => id === 'new-branch')).toBe(false)
        receipt.resolve({ outcome: 'injected' })
        const result = await followUp
        if (!result.injected) throw new Error(result.reason)
        await Promise.all(projections)
        await transcript.flush(scope.sessionId, scope.promptMessageId)
        const graph = test.durable().conversationGraph!
        expect(graph.activeFrameId).toBe(scope.agentFrameId)
        expect(graph.frames.find((frame) => frame.id === scope.agentFrameId)?.activeBranchId).toBe(
          scope.messageBranchId
        )
        expect(graph.messages.filter((message) => message.content === 'Late B')).toMatchObject([
          {
            id: result.messageId,
            responseToMessageId: scope.promptMessageId,
            introducedOnBranchId: scope.messageBranchId
          }
        ])
        return
      }
      if (transition === 'failed save') {
        receipt.resolve({ outcome: 'injected' })
        expect((await followUp).injected).toBe(true)
        await Promise.all(projections)
        vi.useFakeTimers()
        test.beforeWrite.mockRejectedValue(new Error('disk unavailable'))
        await transcript.commitTerminal(
          {
            id: 'failed-terminal',
            kind: 'stop',
            level: 'info',
            timestamp: Date.now(),
            sessionId: scope.sessionId,
            promptMessageId: scope.promptMessageId,
            text: 'cancelled'
          },
          vi.fn()
        )
        transcript.retryTerminalCommits(scope.sessionId)
        await vi.advanceTimersByTimeAsync(0)
        expect(test.persistence.listRuntimeTerminalFailures()).toMatchObject([
          { terminalCommitFailure: 'storage', terminalCommitError: 'disk unavailable' }
        ])
        const draft = {
          draftKey: scope.sessionId,
          version: 1,
          doc: { nodes: [{ type: 'text' as const, text: 'Next question' }] },
          annotations: [],
          attachments: []
        }
        const persisted = vi.fn()
        const sending = sendWorkspaceMessage(
          test.runtime as never,
          {
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            text: 'Next question',
            composerSnapshot: draft,
            onMessagePersisted: persisted
          },
          { flushPersistence: test.flush }
        )
        await vi.advanceTimersByTimeAsync(0)
        expect(readWorkspaceSendPreview(scope.projectId, scope.sessionId)?.snapshot).toBe(draft)
        await vi.advanceTimersByTimeAsync(15_001)
        await expect(sending).resolves.toBeUndefined()
        expect(persisted).not.toHaveBeenCalled()
        expect(test.runtime.sendPrompt).not.toHaveBeenCalled()
        expect(useSessionStore.getState().sessions[0].messages.at(-1)?.content).toBe('Late B')
        test.beforeWrite.mockResolvedValue(undefined)
        await test.persistence.retryRuntimeTerminalCommit(scope)
        await test.send()
        expect(request).toHaveBeenCalledOnce()
        expect(test.runtime.sendPrompt).toHaveBeenCalledOnce()
        expect(test.durable().messages.map(({ content }) => content)).toEqual([
          'First question',
          'Late B',
          'Next question'
        ])
        return
      }
      await test.terminal('stop', 'cancelled')
      await test.commitTerminal()
      live = undefined
      if (transition === 'late save failure') {
        test.beforeWrite.mockRejectedValue(new Error('disk unavailable'))
      } else if (transition !== 'stop') {
        if (transition === 'new prompt') await test.send()
        const durable = test.durable()
        const prompt = durable.conversationGraph!.messages.at(-1)!
        durable.status = 'running'
        durable.activeRun = { promptMessageId: prompt.id, startedAt: Date.now() + 1 }
        live = {
          ...scope,
          executionId: 'next-execution',
          promptMessageId: prompt.id,
          runtimeSegmentId: prompt.runtimeSegmentId!
        }
        await transcript.begin(live)
      }
      receipt.resolve({ outcome: 'injected' })
      const result = await followUp
      await Promise.all(projections)
      expect(request).toHaveBeenCalledOnce()
      if (transition === 'stop') {
        expect(result.injected).toBe(true)
        expect(projections).toHaveLength(0)
        const messages = useSessionStore.getState().sessions[0].messages
        expect(messages.filter((message) => message.content === 'Late B')).toHaveLength(1)
        await test.send()
        expect(test.runtime.sendPrompt).toHaveBeenCalledOnce()
        expect(test.durable().messages).toMatchObject([
          { id: scope.promptMessageId },
          { content: 'Late B', responseToMessageId: scope.promptMessageId },
          { content: 'Next question' }
        ])
      } else {
        expect(result).toMatchObject({ injected: false, reason: 'delivery-unconfirmed' })
        expect(projections).toHaveLength(0)
        expect(test.durable().messages.map(({ content }) => content)).not.toContain('Late B')
      }
    }
  )

  it('exposes the original composer snapshot until the append write is acknowledged', async () => {
    const h = await harness()
    await h.terminal('stop')
    await h.commitTerminal()
    const snapshot = {
      draftKey: 'session-1',
      version: 1,
      doc: { nodes: [{ type: 'text' as const, text: 'Next question' }] },
      annotations: [],
      attachments: []
    }
    const acknowledged = Promise.withResolvers<void>()
    const stored = Promise.withResolvers<void>()
    const onPersisted = vi.fn()
    let flushCount = 0
    vi.useFakeTimers()
    const send = sendWorkspaceMessage(
      h.runtime as never,
      {
        sessionId: 'session-1',
        projectId: 'project-1',
        text: 'Next question',
        composerSnapshot: snapshot,
        onMessagePersisted: onPersisted
      },
      {
        flushPersistence: async (target) => {
          await h.flush(target)
          if (++flushCount === 2) {
            stored.resolve()
            await acknowledged.promise
          }
        }
      }
    )
    try {
      await stored.promise
      const preview = readWorkspaceSendPreview('project-1', 'session-1')
      expect(preview?.snapshot).toBe(snapshot)
      expect(preview?.messageId).toBe(h.durable().messages.at(-1)?.id)
      expect(preview?.storageSlow).toBeFalsy()
      await vi.advanceTimersByTimeAsync(15_001)
      expect(readWorkspaceSendPreview('project-1', 'session-1')?.storageSlow).toBe(true)
      expect(readWorkspaceSendPreview('project-1', 'session-2')).toBeUndefined()
      expect(readWorkspaceSendPreview('project-2', 'session-1')).toBeUndefined()
      expect(onPersisted).not.toHaveBeenCalled()
      expect(h.runtime.sendPrompt).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      acknowledged.resolve()
      await send
    }
    expect(readWorkspaceSendPreview('project-1', 'session-1')).toBeUndefined()
    expect(onPersisted).toHaveBeenCalledOnce()
    expect(h.runtime.sendPrompt).toHaveBeenCalledOnce()
  })

  it('keeps the persisted history when admission rejects after the snapshot is released', async () => {
    const h = await harness()
    await h.terminal('stop')
    await h.commitTerminal()
    h.runtime.sendPrompt.mockRejectedValueOnce(new Error('Fixture admission rejection'))
    const onPersisted = vi.fn()
    const result = await sendWorkspaceMessage(
      h.runtime as never,
      {
        sessionId: 'session-1',
        projectId: 'project-1',
        text: 'Next question',
        composerSnapshot: {
          draftKey: 'session-1',
          version: 1,
          doc: { nodes: [{ type: 'text', text: 'Next question' }] },
          annotations: [],
          attachments: []
        },
        onMessagePersisted: onPersisted
      },
      { flushPersistence: h.flush, awaitPromptAdmission: true }
    )
    expect(result).toBeUndefined()
    expect(onPersisted).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(h.durable().promptPreparation).toBeUndefined())
    expect(h.durable().messages.filter(({ content }) => content === 'Next question')).toHaveLength(
      1
    )
    expect(readWorkspaceSendPreview('project-1', 'session-1')).toBeUndefined()
  })

  it('keeps a pending user intent retryable when it meets Main activeRun', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000)
    const h = await harness()
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      projectId: 'project-1',
      cwd: '/workspace',
      content: 'Next question',
      agentFrameworkId: 'codex'
    })!
    // The renderer can settle its local copy while the resumed Main runtime still owns the prior run.
    useSessionStore.getState().finishRun('session-1')
    expect(pendingSessionConversationCommands('session-1')).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'append-user' })])
    )

    await expect(h.flush()).rejects.toMatchObject({ code: 'session-conversation-deferred' })
    expect(h.saveErrors).toEqual([
      'Session conversation changes are waiting for the active run to finish.'
    ])
    await expect(h.send()).resolves.toBeUndefined()
    expect(h.runtime.sendPrompt).not.toHaveBeenCalled()
    expect(h.flushTargets).toContain('session:session-1')
  })

  it.each([0, -1000])(
    'retries a deferred command after Main finishes with a clock offset of %s ms',
    async (offset) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000)
      const h = await harness()
      clock.mockReturnValue(1_790_000_000_000 + offset)
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace',
        content: 'Next question',
        agentFrameworkId: 'codex'
      })!
      useSessionStore.getState().finishRun('session-1')
      const deferredCommand = pendingSessionConversationCommands('session-1')[0]
      const saveSession = vi.fn((session: PersistedChatSession, options?: SaveSessionOptions) =>
        h.ordered.saveSession(session, options)
      )
      vi.stubGlobal('window', { api: { sessions: { saveSession } } })

      try {
        await expect(
          saveSessionInOrder(toPersistedSession(useSessionStore.getState().sessions[0]))
        ).rejects.toMatchObject({ code: 'session-conversation-deferred' })
        // Only prompt creation is under clock skew; the terminal event follows the prior run.
        clock.mockReturnValue(1_790_000_000_100)
        await h.terminal('stop')
        await h.commitTerminal()
        await expect(flushSessionPersistence('session:session-1')).resolves.toBeUndefined()
        expect(h.durable().runtimeConversationCommandIds).toContain(deferredCommand.id)
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )

  it.each(['stop', 'error'] as const)(
    'does not create a storage failure when the %s event arrives before its durable projection',
    async (kind) => {
      const h = await harness()
      await h.terminal(kind)
      await h.send()
      expect(h.saveErrors).toEqual([])
      await h.commitTerminal()
      await h.send()
      expect(h.runtime.sendPrompt).toHaveBeenCalledOnce()
      expect(h.durable().messages.at(-1)?.content).toBe('Next question')
    }
  )

  it('keeps distinct follow-ups through receipts, echoes, natural completion, next send and reload', async () => {
    const test = await harness()
    const sessionId = test.durable().id
    const request = vi.fn(async () => ({ outcome: 'injected' }))
    const projections: Promise<unknown>[] = []
    const workflow = new AcpNativeFollowUpWorkflow({
      connection: () => ({ agent: { request } }) as never,
      capabilities: () => ({ close: true, delete: true, resume: true, steering: true }),
      frameworkId: () => 'codex',
      openCodeUsageApi: () => undefined,
      activeProviderSessionId: () => 'provider-1',
      hasLivePrompt: () => true,
      hasPendingPermission: () => false,
      livePrompt: () => ({
        turnToken: 'first-execution',
        promptMessageId: test.promptMessageId,
        signal: new AbortController().signal
      }),
      sessionCwd: () => '/workspace',
      runtimeSessions: test.transcript,
      prepareFollowUp: async ({ text, attachments }) => ({
        prompt:
          attachments?.[0]?.mimeType === 'image/png'
            ? [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]
            : [{ type: 'text', text: text || 'Prepared reference, skill or file' }],
        uploads: attachments
      }),
      publishUserMessage: (message) => {
        const event: AcpRuntimeEvent = {
          ...nativeFollowUpMessageEvent(message),
          id: `receipt-${message.messageId}`,
          timestamp: Date.now(),
          level: 'info'
        }
        for (const receipt of [event, { ...event, id: `repeat-${message.messageId}` }]) {
          test.transcript.accept(receipt)
          projections.push(applyWorkspaceRuntimeEvent(receipt))
        }
      }
    })
    const skill = { type: 'skill' as const, id: 'research', name: 'Research' }
    const reference = {
      type: 'artifact' as const,
      source: 'artifact' as const,
      id: 'file',
      name: 'notes.md',
      path: '/workspace/notes.md',
      versionId: 'notes-v1'
    }
    const file = {
      sessionId,
      id: 'upload',
      versionId: 'upload-v1',
      name: 'data.csv',
      originalName: 'data.csv',
      size: 42,
      path: '/managed/data.csv'
    }
    const image = {
      ...file,
      id: 'image',
      versionId: 'image-v1',
      name: 'plot.png',
      originalName: 'plot.png',
      path: '/managed/plot.png',
      mimeType: 'image/png'
    }
    const followUps: Omit<AcpSteerFollowUpRequest, 'sessionId'>[] = [
      { text: 'Again' },
      { text: 'Again' },
      { text: '', parts: [skill] },
      { text: '', parts: [reference] },
      { text: '', parts: [{ type: 'session', sessionId: 'other', title: 'Notes' }] },
      { text: '', parts: [{ type: 'literature-scope', scope: 'project' }] },
      {
        text: '',
        parts: [
          {
            type: 'literature',
            itemId: 'paper',
            metadataRevision: 1,
            item: {
              itemType: 'journalArticle',
              title: 'Study',
              abstract: '',
              issuedText: '',
              containerTitle: '',
              shortTitle: '',
              language: '',
              rights: '',
              url: '',
              extra: '',
              typeFields: {},
              creators: [],
              identifiers: []
            }
          }
        ]
      },
      {
        text: '',
        forcedSkillIds: ['research'],
        referencedArtifacts: [reference],
        parts: [skill, reference]
      },
      { text: '', attachments: [image] },
      { text: '', attachments: [file] },
      { text: 'Compare', attachments: [{ ...file, versionId: 'upload-v2' }] }
    ]
    const ids: string[] = []
    for (const followUp of followUps) {
      const result = await workflow.steerFollowUp({ sessionId, ...followUp })
      if (!result.injected) throw new Error(result.reason)
      ids.push(result.messageId)
    }
    await Promise.all(projections)
    const echo: AcpRuntimeEvent = {
      kind: 'message',
      role: 'user',
      text: 'Again',
      sessionId,
      messageId: ids[0],
      id: 'provider-echo',
      timestamp: Date.now(),
      level: 'info'
    }
    test.transcript.accept(echo)
    await applyWorkspaceRuntimeEvent(echo)
    expect(request).toHaveBeenCalledTimes(followUps.length)
    expect(new Set(ids).size).toBe(followUps.length)
    const expected = followUps.map(({ text, parts, attachments }, index) => ({
      id: ids[index],
      content: text,
      responseToMessageId: test.promptMessageId,
      ...(parts ? { parts } : {}),
      ...(attachments
        ? { uploads: attachments.map(({ id, versionId, name }) => ({ id, versionId, name })) }
        : {})
    }))
    expect(useSessionStore.getState().sessions[0].messages.slice(1)).toMatchObject(expected)
    await test.terminal('stop')
    await test.commitTerminal()
    expect(test.durable().messages.slice(1)).toMatchObject(expected)
    await test.send()
    const loaded = decodeSessionFile(JSON.parse(JSON.stringify(createSessionFile(test.durable()))))
    if (loaded.status !== 'ok') throw new Error(loaded.status)
    expect(loaded.session.messages.slice(1)).toMatchObject([
      ...expected,
      { content: 'Next question' }
    ])
    expect(loaded.session.conversationGraph?.messages).toMatchObject([
      { id: test.promptMessageId },
      ...ids.map((id, index) => ({ id, parentMessageId: ids[index - 1] ?? test.promptMessageId })),
      { id: loaded.session.messages.at(-1)!.id, parentMessageId: ids.at(-1) }
    ])
  })

  it('admits a new prompt when the error projection has already committed', async () => {
    const h = await harness()
    await h.terminal('error')
    await h.commitTerminal()
    await h.send()
    expect(h.saveErrors).toEqual([])
    expect(h.runtime.sendPrompt).toHaveBeenCalledOnce()
  })
})
