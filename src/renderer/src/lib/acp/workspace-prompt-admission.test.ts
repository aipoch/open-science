import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApplicationCommandError,
  MODEL_HTTP_DESTINATION_NOT_ALLOWED
} from '../../../../shared/application-command-contract'
import { sanitizeSessionConversationCommands } from '../../../../shared/session-conversation-command'
import { SessionPromptPreparationOwner } from '../../../../main/session-persistence/prompt-preparation-owner'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../../../shared/session-persistence'
import type {
  AcpStateSnapshot,
  AcpCreateSessionResponse,
  AcpRuntimeState
} from '../../../../shared/acp'
import type { UploadedAttachment } from '../../../../shared/uploads'
import { resetSessionConversationIntentsForTests } from '../../stores/session-conversation-intents'
import {
  createInitialPreviewWorkbenchState,
  usePreviewWorkbenchStore
} from '../../stores/preview-workbench-store'
import {
  createInitialSessionState,
  hydrateSession,
  hydrateSessionSummary,
  toPersistedSession,
  useSessionStore
} from '../../stores/session-store'
import {
  createOrderedSessionPersistence,
  resetSessionPersistenceWriteFailuresForTests,
  saveSessionInOrder,
  type SessionPersistenceApi
} from '../session-persistence/session-persistence'
import {
  sendWorkspaceMessage,
  type SendWorkspaceMessageIntent
} from './workspace-runtime-command-owner'
import { cancelWorkspaceRun } from './workspace-runtime-session-lifecycle-owner'
import {
  hasPendingWorkspacePromptRollback,
  resetWorkspacePromptRollbacksForTests
} from './workspace-prompt-preparation'
import {
  finalizeWorkspaceAttachments,
  partitionWorkspacePromptAttachments
} from './workspace-runtime-attachment-owner'
import { initI18n, prepareI18nLocale } from '../../i18n'
import {
  clearWorkspaceOperationError,
  useWorkspaceOperationErrors
} from './workspace-operation-error'

describe('upload reference partition', () => {
  it.each(['opencode', 'open-science-agent', 'codex'] as const)(
    'handles mixed uploads for %s',
    (agentFrameworkId) => {
      const image = {
        id: 'image',
        name: 'image.png',
        originalName: 'image.png',
        mimeType: 'image/png'
      } as UploadedAttachment
      const text = {
        id: 'text',
        name: 'note.txt',
        originalName: 'note.txt',
        mimeType: 'text/plain'
      } as UploadedAttachment
      const result = partitionWorkspacePromptAttachments({
        latestAttachments: [image, text],
        supportsImageInput: false,
        supportsImageRelay: false,
        agentFrameworkId
      })
      expect(result.currentAttachments).toEqual(
        agentFrameworkId === 'codex' ? [text] : [image, text]
      )
    }
  )
})

const gate = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  return {
    promise: new Promise<void>((done) => {
      resolve = done
    }),
    resolve: () => resolve()
  }
}
const snapshot = {
  sessionIds: ['bound-session'],
  status: 'connected',
  events: [],
  permissions: [],
  pendingPermissions: [],
  pendingElicitations: [],
  promptInFlightSessionIds: []
} as unknown as AcpStateSnapshot
const runtime = (): {
  state: AcpStateSnapshot
  createSession: ReturnType<
    typeof vi.fn<() => Promise<{ sessionId: string; cwd: string; frameworkId: 'codex' }>>
  >
  resumeSession: ReturnType<typeof vi.fn<() => Promise<AcpCreateSessionResponse>>>
  resetSessionContext: ReturnType<typeof vi.fn<() => Promise<AcpCreateSessionResponse>>>
  sendPrompt: ReturnType<typeof vi.fn<() => Promise<AcpStateSnapshot>>>
  cancel: ReturnType<typeof vi.fn<() => Promise<AcpRuntimeState | undefined>>>
} => ({
  state: snapshot,
  createSession: vi.fn(async () => ({
    sessionId: 'bound-session',
    cwd: '/workspace',
    frameworkId: 'codex' as const
  })),
  resumeSession: vi.fn(async () => ({ sessionId: 'bound-session', cwd: '/workspace' })),
  resetSessionContext: vi.fn(async () => ({ sessionId: 'bound-session', cwd: '/workspace' })),
  cancel: vi.fn(async () => undefined),
  sendPrompt: vi.fn(async () => snapshot)
})
const mainBoundary = (
  pause?: 'seed' | 'prepare',
  publish = true,
  failPrepare = false
): {
  waiting: ReturnType<typeof gate>
  saveSession: ReturnType<typeof vi.fn<SessionPersistenceApi['saveSession']>>
  deleteSession: ReturnType<typeof vi.fn>
  read: (id?: string) => PersistedChatSession | undefined
} => {
  const owner = new SessionPromptPreparationOwner()
  const caller = new AbortController()
  const waiting = gate()
  const durable = new Map<string, PersistedChatSession>()
  const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (candidate, options) => {
    const commands = options?.conversationCommands ?? []
    if (failPrepare && commands.some(({ kind }) => kind === 'prepare-prompt')) {
      throw new Error('Preparation write failed')
    }
    if (
      (pause === 'seed' && !durable.has(candidate.id)) ||
      (pause === 'prepare' && commands.some(({ kind }) => kind === 'prepare-prompt'))
    )
      await waiting.promise
    const authority = durable.get(candidate.id) ?? materializeSessionConversationGraph(candidate)
    // The production sanitizer requires every append's exact Message in its submitted payload.
    for (const command of commands)
      if (command.kind === 'append-user')
        expect(
          candidate.conversationGraph?.messages.some(({ id }) => id === command.message.id)
        ).toBe(true)
    const applied = owner.apply(
      authority,
      sanitizeSessionConversationCommands(commands, candidate),
      caller.signal
    )
    const saved = {
      ...applied,
      revision: (authority.revision ?? 0) + 1,
      runtimeTranscriptOwner: 'main' as const
    }
    durable.set(candidate.id, saved)
    owner.observe(saved)
    if (publish) useSessionStore.getState().upsertPersistedSession(structuredClone(saved))
    return structuredClone(saved)
  })
  const deleteSession = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    durable.delete(sessionId)
    return { status: 'deleted', runtimeDetached: true }
  })
  vi.stubGlobal('window', {
    api: {
      sessions: {
        saveSession,
        deleteSession,
        saveManifest: vi.fn(async () => undefined),
        loadOne: async ({ sessionId }: { sessionId: string }) =>
          structuredClone(durable.get(sessionId))
      }
    }
  })
  return {
    waiting,
    saveSession,
    deleteSession,
    read: (id = 'bound-session') => durable.get(id)
  }
}

beforeEach(() => {
  resetWorkspacePromptRollbacksForTests()
  resetSessionConversationIntentsForTests()
  resetSessionPersistenceWriteFailuresForTests()
  useSessionStore.setState(createInitialSessionState())
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  useWorkspaceOperationErrors.setState({ errors: {} })
})
afterEach(() => vi.unstubAllGlobals())

const settleCleanup = async (): Promise<void> => {
  for (let index = 0; index < 150; index += 1) await Promise.resolve()
}

describe('prompt admission across Main preparation and pending binding', () => {
  it('loads complete history before sending from a display-only page', async () => {
    const main = mainBoundary()
    const authority = await main.saveSession({
      id: 'bound-session',
      projectId: 'project',
      title: 'History',
      cwd: '/workspace',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: [1, 2].map((index) => ({
        id: `history-${index}`,
        role: 'user',
        content: `Past ${index}`,
        status: 'complete',
        createdAt: index,
        updatedAt: index,
        eventIds: []
      }))
    })
    useSessionStore.setState({
      sessions: [
        {
          ...hydrateSession(authority),
          conversationGraph: undefined,
          messages: authority.messages.slice(-1),
          contentLoaded: false,
          historyPage: {
            revision: authority.revision ?? 0,
            totalItems: 2,
            hasMore: true,
            beforeCursor: 'earlier'
          }
        }
      ]
    })
    window.api.sessions.loadOne = vi.fn().mockResolvedValue(authority)
    main.saveSession.mockClear()
    const agent = runtime()
    Object.assign(agent.state, { promptInFlightSessionIds: [], pendingPermissions: [] })
    await sendWorkspaceMessage(agent, {
      sessionId: 'bound-session',
      text: 'Continue',
      projectId: 'project',
      cwd: '/workspace'
    })
    expect(window.api.sessions.loadOne).toHaveBeenCalledWith({
      projectId: 'project',
      sessionId: 'bound-session'
    })
    expect(main.saveSession.mock.calls[0][0].messages.map(({ id }) => id)).toContain('history-1')
    expect(main.read()?.messages.map(({ id }) => id)).toContain('history-1')
    expect(agent.sendPrompt).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions[0].contentLoaded).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].historyPage).toBeUndefined()
  })

  it('keeps uploads publishing and binds the prepared prompt if the seed becomes a summary', async () => {
    const main = mainBoundary()
    const agent = runtime()
    const staged: UploadedAttachment = {
      id: 'pdf-upload',
      sessionId: '.pending',
      path: '/uploads/.pending/paper.pdf',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      mimeType: 'application/pdf',
      size: 3
    }
    let releaseFinalize!: () => void
    const finalizeGate = new Promise<void>((resolve) => {
      releaseFinalize = resolve
    })
    const finalizeSession = vi.fn(async () => {
      await finalizeGate
      return [
        {
          ...staged,
          sessionId: 'bound-session',
          path: 'upload-version:project/bound-session/pdf-upload/pdf-v1',
          versionId: 'pdf-v1',
          versionNumber: 1,
          checksum: 'a'.repeat(64)
        }
      ]
    })
    Object.assign(window.api, { uploads: { finalizeSession } })
    const sending = sendWorkspaceMessage(
      agent,
      {
        text: 'Read my PDF',
        attachments: [staged],
        projectId: 'project',
        cwd: '/workspace'
      },
      { awaitPendingPreparation: true }
    )

    await vi.waitFor(() => expect(finalizeSession).toHaveBeenCalledOnce())
    expect(usePreviewWorkbenchStore.getState().publishingUploadIds).toContain('pdf-upload')

    // The pending row is selected, so the idle seed can be unloaded while uploads finalize.
    const seed = main.read()!
    const summary = hydrateSessionSummary({
      ...seed,
      presentedStatus: seed.status,
      pinned: false,
      revision: seed.revision!,
      filesRevision: 0,
      activeMessageCount: 0,
      artifactCount: 0,
      needsStartupRecovery: false
    })
    useSessionStore.setState(({ sessions }) => ({
      sessions: sessions.map((session) => (session.id === seed.id ? summary : session))
    }))
    releaseFinalize()
    const sent = await sending
    expect(sent?.sessionId).toBe(seed.id)
    expect(useSessionStore.getState().selectedSessionId).toBe(seed.id)
    expect(main.read()?.messages).toMatchObject([{ id: sent?.messageId }])
    expect(agent.sendPrompt).toHaveBeenCalledOnce()
    await vi.waitFor(() =>
      expect(usePreviewWorkbenchStore.getState().publishingUploadIds).not.toContain('pdf-upload')
    )
  })

  it('deduplicates a Main seed push before binding and dispatches the exact tagged prompt', async () => {
    const main = mainBoundary()
    const agent = runtime()
    const result = await sendWorkspaceMessage(
      agent,
      { text: 'New question', projectId: 'project', cwd: '/workspace' },
      { awaitPendingPreparation: true }
    )
    expect(result?.sessionId).toBe('bound-session')
    expect(
      useSessionStore.getState().sessions.filter(({ id }) => id === 'bound-session')
    ).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe('New question')
    expect(main.read()?.messages[0].id).toBe(result?.messageId)
    expect(agent.sendPrompt).toHaveBeenCalledOnce()
    expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
  })

  it.each(['seed', 'prepare'] as const)(
    'does not bind or publish an unadmitted prompt after cancellation during %s persistence',
    async (phase) => {
      const main = mainBoundary(phase)
      const agent = runtime()
      const sending = sendWorkspaceMessage(
        agent,
        { text: 'Cancelled question', projectId: 'project', cwd: '/workspace' },
        { awaitPendingPreparation: true }
      )
      await vi.waitFor(() =>
        expect(main.saveSession.mock.calls.length).toBe(phase === 'seed' ? 1 : 2)
      )
      const pending = useSessionStore.getState().sessions.find(({ isPending }) => isPending)!
      await cancelWorkspaceRun(agent, pending.id)
      if (phase === 'prepare') {
        await vi.waitFor(() => expect(main.deleteSession).toHaveBeenCalledOnce())
      }
      main.waiting.resolve()
      expect(await sending).toBeUndefined()
      await settleCleanup()
      expect(agent.sendPrompt).not.toHaveBeenCalled()
      expect(main.read()).toBeUndefined()
      expect(main.deleteSession).toHaveBeenCalledExactlyOnceWith({
        projectId: 'project',
        sessionId: 'bound-session'
      })
      // This boundary fake does not broadcast native deletion; any cached seed must stay idle.
      const cachedSeed = useSessionStore
        .getState()
        .sessions.find(({ id }) => id === 'bound-session')
      expect(cachedSeed?.messages ?? []).toEqual([])
      expect(cachedSeed?.activeRun).toBeUndefined()
      expect(useSessionStore.getState().sessions.find(({ id }) => id === pending.id)).toMatchObject(
        {
          messages: [],
          status: 'idle',
          activeRun: undefined
        }
      )
    }
  )

  it.each(['seed', 'prepare-prompt'] as const)(
    'resends a stopped first message while its %s acknowledgement is missing',
    async (phase) => {
      const main = mainBoundary()
      const agent = runtime()
      agent.createSession.mockResolvedValueOnce({
        sessionId: 'stopped-session',
        cwd: '/workspace',
        frameworkId: 'codex'
      })
      const release = gate()
      const entered = gate()
      const save = main.saveSession.getMockImplementation()!
      main.saveSession.mockImplementation(async (session, options) => {
        const saved = await save(session, options)
        if (
          session.id === 'stopped-session' &&
          (phase === 'seed' || options?.conversationCommands?.some(({ kind }) => kind === phase))
        ) {
          entered.resolve()
          await release.promise
        }
        return saved
      })
      const input = { text: 'First question', projectId: 'project', cwd: '/workspace' }
      const lifecycle = { awaitPendingPreparation: true }
      try {
        const sending = sendWorkspaceMessage(agent, input, lifecycle)
        await entered.promise
        const pendingId = useSessionStore.getState().sessions.find(({ isPending }) => isPending)!.id
        await cancelWorkspaceRun(agent, pendingId)
        expect(await sending).toBeUndefined()
        await vi.waitFor(() =>
          expect(
            useSessionStore.getState().sessions.find(({ id }) => id === pendingId)
          ).toMatchObject({
            pendingRetryable: true,
            pendingBindingSessionId: undefined
          })
        )
        const retry = await sendWorkspaceMessage(
          agent,
          { ...input, sessionId: pendingId },
          lifecycle
        )
        expect(retry?.sessionId).toBe('bound-session')
        expect(main.read('stopped-session')).toBeUndefined()
        expect(main.read()?.messages.map(({ content }) => content)).toEqual([input.text])
        expect(agent.sendPrompt).toHaveBeenCalledOnce()
      } finally {
        release.resolve()
        await settleCleanup()
      }
    }
  )

  it('returns immutable finalized attachment identities when dispatch is rejected, reusable in another new Session', async () => {
    const main = mainBoundary()
    const staged: UploadedAttachment = {
      id: 'pdf-upload',
      sessionId: '.pending',
      path: '/uploads/.pending/paper.pdf',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      mimeType: 'application/pdf',
      size: 3
    }
    const finalized: UploadedAttachment = {
      ...staged,
      sessionId: 'bound-session',
      path: 'upload-version:project/bound-session/pdf-upload/pdf-v1',
      versionId: 'pdf-v1',
      versionNumber: 1,
      checksum: 'a'.repeat(64)
    }
    const finalizeSession = vi.fn(async () => [finalized])
    Object.assign(window.api, { uploads: { finalizeSession } })
    const agent = runtime()
    agent.sendPrompt.mockRejectedValueOnce(new Error('Admission rejected'))
    const rejected = vi.fn<NonNullable<SendWorkspaceMessageIntent['onPreparationRejected']>>()
    await sendWorkspaceMessage(
      agent,
      {
        text: 'Read my PDF',
        attachments: [staged],
        projectId: 'project',
        cwd: '/workspace',
        onPreparationRejected: rejected
      },
      { awaitPendingPreparation: true }
    )
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce())
    expect(rejected).toHaveBeenCalledWith('Admission rejected', 'bound-session', [finalized])
    expect(main.read()?.messages).toEqual([])
    // A newer draft can retain the rejected snapshot in the new-conversation slot. Native Upload
    // Versions are stable cross-Session references, and retry must never republish their identities.
    expect(
      await finalizeWorkspaceAttachments({
        sessionId: 'another-new-session',
        projectId: 'project',
        attachments: rejected.mock.calls[0][2]!
      })
    ).toEqual([finalized])
    expect(finalizeSession).toHaveBeenCalledOnce()
  })

  it.each(['seed', 'prepare-prompt', 'append-user'] as const)(
    'continues the first send once after a slow %s acknowledgement',
    async (phase) => {
      vi.useFakeTimers()
      const main = mainBoundary()
      const agent = runtime()
      const rejected = vi.fn<NonNullable<SendWorkspaceMessageIntent['onPreparationRejected']>>()
      const entered = gate()
      const release = gate()
      let held = false
      const save = main.saveSession.getMockImplementation()!
      main.saveSession.mockImplementation(async (session, options) => {
        const result = await save(session, options)
        if (
          !held &&
          (phase === 'seed' ||
            options?.conversationCommands?.some((command) => command.kind === phase))
        ) {
          held = true
          entered.resolve()
          await release.promise
        }
        return result
      })
      const input = { projectId: 'project', cwd: '/workspace', text: 'Keep this first question' }
      const lifecycle = { awaitPendingPreparation: true }
      try {
        const sending = sendWorkspaceMessage(
          agent,
          {
            ...input,
            onPreparationRejected: rejected
          },
          lifecycle
        )
        await entered.promise
        await vi.advanceTimersByTimeAsync(15_001)
        expect(rejected).not.toHaveBeenCalled()
        expect(agent.sendPrompt).not.toHaveBeenCalled()
        release.resolve()
        const result = await sending
        expect(result?.sessionId).toBe('bound-session')
        expect(main.read()?.messages.map(({ content }) => content)).toEqual([input.text])
        expect(agent.sendPrompt).toHaveBeenCalledOnce()
      } finally {
        release.resolve()
        vi.useRealTimers()
      }
    }
  )

  it('discards the persisted seed and runtime Session when preparation fails, so a retry adds no ghost', async () => {
    const main = mainBoundary(undefined, true, true)
    const agent = runtime()
    const rejected = vi.fn<NonNullable<SendWorkspaceMessageIntent['onPreparationRejected']>>()
    await sendWorkspaceMessage(
      agent,
      {
        text: 'Unprepared question',
        projectId: 'project',
        cwd: '/workspace',
        onPreparationRejected: rejected
      },
      { awaitPendingPreparation: true }
    )
    expect(rejected).toHaveBeenCalledOnce()
    expect(rejected.mock.calls[0][0]).toBe('Preparation write failed')
    expect(main.deleteSession).toHaveBeenCalledWith({
      projectId: 'project',
      sessionId: 'bound-session'
    })
    expect(main.read()).toBeUndefined()
    expect(agent.sendPrompt).not.toHaveBeenCalled()
    expect(useWorkspaceOperationErrors.getState().errors[rejected.mock.calls[0][1]!]).toBe(
      'Preparation write failed'
    )
  })

  it('reports the original Operation Error independently of failed seed cleanup', async () => {
    const main = mainBoundary(undefined, true, true)
    main.deleteSession.mockResolvedValueOnce({
      status: 'failed',
      reason: 'persistence',
      runtimeDetached: true
    })
    const agent = runtime()
    await sendWorkspaceMessage(
      agent,
      { text: 'Unprepared question', projectId: 'project', cwd: '/workspace' },
      { awaitPendingPreparation: true }
    )
    const reported = Object.values(useWorkspaceOperationErrors.getState().errors)
    expect(reported).toHaveLength(1)
    expect(reported[0]).toContain('Preparation write failed')
    expect(reported[0]).toBe('Preparation write failed')
    expect(main.deleteSession).toHaveBeenCalledTimes(1)
    expect(main.deleteSession.mock.calls[0][0].sessionId).toBe('bound-session')
  })

  it('preserves the original preparation failure in a translated locale when cleanup fails', async () => {
    await prepareI18nLocale('zh-Hans')
    initI18n('zh-Hans')
    try {
      const main = mainBoundary(undefined, true, true)
      main.deleteSession.mockResolvedValueOnce({
        status: 'failed',
        reason: 'persistence',
        runtimeDetached: true
      })
      await sendWorkspaceMessage(
        runtime(),
        { text: 'Unprepared question', projectId: 'project', cwd: '/workspace' },
        { awaitPendingPreparation: true }
      )
      const reported = Object.values(useWorkspaceOperationErrors.getState().errors)
      expect(reported).toHaveLength(1)
      expect(reported[0]).toContain('Preparation write failed')
      expect(reported[0]).toBe('Preparation write failed')
      expect(reported[0]).not.toMatch(/could not be removed/i)
    } finally {
      initI18n('en')
    }
  })

  it('keeps a rejected Branch draft sendable after its Operation Error is cleared elsewhere', async () => {
    mainBoundary()
    const source = materializeSessionConversationGraph({
      id: 'source-session',
      projectId: 'project',
      title: 'Source',
      cwd: '/workspace',
      status: 'idle',
      agentFrameworkId: 'codex',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'source-prompt',
          role: 'user',
          content: 'Source question',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([structuredClone(source)])
    const agent = runtime()
    agent.createSession.mockRejectedValueOnce(new Error('Agent unavailable'))
    const rejected = vi.fn<NonNullable<SendWorkspaceMessageIntent['onPreparationRejected']>>()
    await sendWorkspaceMessage(
      agent,
      {
        text: 'Branch draft',
        projectId: 'project',
        cwd: '/workspace',
        branchSourceSessionId: 'source-session',
        onPreparationRejected: rejected
      },
      { awaitPendingPreparation: true }
    )
    expect(rejected).toHaveBeenCalledOnce()
    const pendingId = rejected.mock.calls[0][1]!
    const pending = useSessionStore.getState().sessions.find(({ id }) => id === pendingId)!
    expect(pending.isPending).toBe(true)
    expect(pending.branchSource).toBeDefined()
    // Cancel and unrelated retries clear Operation Errors; the retained draft must stay sendable.
    clearWorkspaceOperationError(pendingId)
    const retried = await sendWorkspaceMessage(
      agent,
      { sessionId: pendingId, text: 'Branch draft', projectId: 'project', cwd: '/workspace' },
      { awaitPendingPreparation: true }
    )
    expect(retried).toBeDefined()
    expect(agent.createSession).toHaveBeenCalledTimes(2)
    expect(agent.sendPrompt).toHaveBeenCalledOnce()
  })

  it('removes only the new Session when a Branch seed fails, leaving its source untouched', async () => {
    const main = mainBoundary(undefined, true, true)
    const source = materializeSessionConversationGraph({
      id: 'source-session',
      projectId: 'project',
      title: 'Source',
      cwd: '/workspace',
      status: 'idle',
      agentFrameworkId: 'codex',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'source-prompt',
          role: 'user',
          content: 'Source question',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([structuredClone(source)])
    await sendWorkspaceMessage(
      runtime(),
      {
        text: 'Branch draft',
        projectId: 'project',
        cwd: '/workspace',
        branchSourceSessionId: 'source-session'
      },
      { awaitPendingPreparation: true }
    )
    expect(main.deleteSession.mock.calls.map(([{ sessionId }]) => sessionId)).toEqual([
      'bound-session'
    ])
    const sourceAfter = useSessionStore
      .getState()
      .sessions.find(({ id }) => id === 'source-session')
    expect(sourceAfter?.messages.map(({ id }) => id)).toEqual(['source-prompt'])
    expect(main.read('source-session')).toBeUndefined()
  })
})

describe('Stop before an existing Session prompt reaches Main', () => {
  const existing = async (
    pause?: 'prepare'
  ): Promise<{ main: ReturnType<typeof mainBoundary>; agent: ReturnType<typeof runtime> }> => {
    const main = mainBoundary(pause)
    const seed = materializeSessionConversationGraph({
      id: 'bound-session',
      projectId: 'project',
      title: 'Existing Session',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    })
    await saveSessionInOrder(seed)
    useSessionStore.getState().hydrateSessions([main.read()!])
    const agent = runtime()
    agent.cancel.mockResolvedValue(snapshot as unknown as AcpRuntimeState)
    return { main, agent }
  }
  const input = {
    sessionId: 'bound-session',
    text: 'Stopped question',
    cwd: '/workspace',
    projectId: 'project'
  }
  const saveCurrent = async (): Promise<void> => {
    await saveSessionInOrder(toPersistedSession(useSessionStore.getState().sessions[0]))
  }

  it.each(['confirm', 'stop', 'replace', 'discard', 'timeout'] as const)(
    'dispatches a waiting question only after its exact previous save is confirmed (%s)',
    async (outcome) => {
      const { main, agent } = await existing()
      if (outcome === 'timeout') vi.useFakeTimers()
      const saved = { ...main.read()!, pinned: true }
      const lostReply = Promise.withResolvers<PersistedChatSession>()
      const persistence = createOrderedSessionPersistence({
        saveSession: () => lostReply.promise,
        saveManifest: vi.fn()
      })
      persistence.seedAcknowledgedSessions([main.read()!])
      const prior = persistence.saveSession(saved, { conflictRebaseFields: ['pinned'] })
      const failed = expect(prior).rejects.toMatchObject({ code: 'payload-write-unconfirmed' })
      const sending = sendWorkspaceMessage(agent, input, { flushPersistence: persistence.flush })
      lostReply.reject(new ApplicationCommandError('payload-write-unconfirmed', 'Reply lost'))
      await failed
      await settleCleanup()
      expect(agent.sendPrompt).not.toHaveBeenCalled()
      if (outcome === 'stop') await cancelWorkspaceRun(agent, input.sessionId)
      if (outcome === 'discard')
        persistence.recovery.forget(`session:${input.sessionId}`, 'explicit-discard')
      if (outcome === 'timeout') {
        try {
          await vi.advanceTimersByTimeAsync(30_001)
        } finally {
          vi.useRealTimers()
        }
      }
      if (outcome === 'replace') {
        const target = `session:${input.sessionId}`
        const retained = persistence.recovery.get(target)!
        persistence.recovery.retainChanges(target, () => retained.intent!)
      }
      await persistence.recovery.reconcile(
        async () => saved,
        {},
        () => true
      )
      await sending
      expect(agent.sendPrompt).toHaveBeenCalledTimes(outcome === 'confirm' ? 1 : 0)
    }
  )

  it('passes a human submission time through delayed dispatch without persisting it', async () => {
    const { main, agent } = await existing()
    const notebookSubmission = { refusalId: 'refusal', sessionId: 'bound-session' }
    const result = await sendWorkspaceMessage(
      agent,
      { ...input, notebookSubmission },
      { flushPersistence: saveCurrent }
    )
    expect(result).toBeDefined()
    expect(agent.sendPrompt.mock.calls[0]?.at(-1)).toEqual(notebookSubmission)
    expect(main.read()?.conversationGraph?.messages.at(-1)?.content).toBe(input.text)
    expect(JSON.stringify(main.read())).not.toContain('notebookSubmission')
  })

  it('preserves a model HTTP denial when a fresh Notebook submission is rejected', async () => {
    const { agent } = await existing()
    const notebookSubmission = { refusalId: 'refusal', sessionId: input.sessionId }
    agent.sendPrompt.mockRejectedValueOnce(
      new ApplicationCommandError(MODEL_HTTP_DESTINATION_NOT_ALLOWED, 'Destination blocked')
    )

    const result = await sendWorkspaceMessage(
      agent,
      { ...input, notebookSubmission },
      { flushPersistence: saveCurrent, awaitPromptAdmission: true }
    )

    expect(result).toBeUndefined()
    expect(agent.sendPrompt.mock.calls[0]?.at(-1)).toEqual(notebookSubmission)
    expect(useWorkspaceOperationErrors.getState().failures[input.sessionId]).toMatchObject({
      reason: 'configuration/model-http-destination-not-allowed',
      diagnostics: { code: MODEL_HTTP_DESTINATION_NOT_ALLOWED }
    })
  })

  it.each(['prepare', 'flush'] as const)(
    'rolls back an exact unsent preparation after Stop during %s',
    async (phase) => {
      const { main, agent } = await existing(phase === 'prepare' ? 'prepare' : undefined)
      const waiting = gate()
      const flush = vi.fn(async () => {
        await saveCurrent()
        if (phase === 'flush' && useSessionStore.getState().sessions[0].activeRun)
          await waiting.promise
      })
      vi.useFakeTimers()
      const sending = sendWorkspaceMessage(agent, input, { flushPersistence: flush })
      await vi.waitFor(() =>
        phase === 'prepare'
          ? expect(
              main.saveSession.mock.calls.some(([, options]) =>
                options?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt')
              )
            ).toBe(true)
          : expect(useSessionStore.getState().sessions[0].activeRun).toBeDefined()
      )
      try {
        await vi.advanceTimersByTimeAsync(15_001)
        expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
      } finally {
        vi.useRealTimers()
      }
      const stopping = cancelWorkspaceRun(agent, input.sessionId)
      main.waiting.resolve()
      waiting.resolve()
      await stopping
      expect(await sending).toBeUndefined()
      await settleCleanup()
      expect(agent.sendPrompt).not.toHaveBeenCalled()
      expect(agent.cancel).not.toHaveBeenCalled()
      expect(main.read()?.messages).toEqual([])
      expect(main.read()?.activeRun).toBeUndefined()
      expect(main.read()?.promptPreparation).toBeUndefined()
      expect(
        main.saveSession.mock.calls.filter(([, options]) =>
          options?.conversationCommands?.some(({ kind }) => kind === 'rollback-prompt')
        )
      ).toHaveLength(1)
      expect(useSessionStore.getState().sessions[0].activeRun).toBeUndefined()
      expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
    }
  )

  it('keeps Main cancellation after the prompt IPC was dispatched', async () => {
    const { agent } = await existing()
    const response = gate()
    agent.sendPrompt.mockImplementation(async () => {
      await response.promise
      return snapshot
    })
    const sending = sendWorkspaceMessage(agent, input, {
      flushPersistence: saveCurrent,
      awaitPromptAdmission: true
    })
    await vi.waitFor(() => expect(agent.sendPrompt).toHaveBeenCalledOnce())
    await cancelWorkspaceRun(agent, input.sessionId)
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith(input.sessionId)
    response.resolve()
    expect(await sending).toBeDefined()
  })

  it('still cancels the active Main run when another local send has not passed admission', async () => {
    const { agent } = await existing()
    useSessionStore
      .getState()
      .appendUserMessage({ sessionId: input.sessionId, content: 'Running question' })
    const sending = sendWorkspaceMessage(agent, input)
    await cancelWorkspaceRun(agent, input.sessionId)
    await sending
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith(input.sessionId)
    expect(agent.sendPrompt).not.toHaveBeenCalled()
  })

  it('retains a failed Stop rollback and retries it without dispatch or a Main cancellation', async () => {
    const { main, agent } = await existing()
    const save = main.saveSession.getMockImplementation()!
    let failRollback = true
    main.saveSession.mockImplementation(async (candidate, options) => {
      if (
        failRollback &&
        options?.conversationCommands?.some(({ kind }) => kind === 'rollback-prompt')
      )
        throw new Error('Disk full')
      return save(candidate, options)
    })
    const waiting = gate()
    const sending = sendWorkspaceMessage(agent, input, {
      flushPersistence: async () => {
        await saveCurrent()
        if (useSessionStore.getState().sessions[0].activeRun) await waiting.promise
      }
    })
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].activeRun).toBeDefined())
    const stopped = expect(cancelWorkspaceRun(agent, input.sessionId)).resolves.toBeUndefined()
    waiting.resolve()
    await Promise.all([sending, stopped])
    await settleCleanup()
    expect(hasPendingWorkspacePromptRollback(input.sessionId)).toBe(true)
    expect(agent.sendPrompt).not.toHaveBeenCalled()
    expect(agent.cancel).not.toHaveBeenCalled()
    failRollback = false
    await cancelWorkspaceRun(agent, input.sessionId)
    expect(hasPendingWorkspacePromptRollback(input.sessionId)).toBe(false)
    expect(main.read()?.messages).toEqual([])
    expect(main.read()?.activeRun).toBeUndefined()
    expect(agent.cancel).not.toHaveBeenCalled()
  })

  it('compensates the exact preparation when a flush rejects after its write reached Main', async () => {
    const { main, agent } = await existing()
    const waiting = gate()
    const sending = sendWorkspaceMessage(agent, input, {
      flushPersistence: async () => {
        await saveCurrent()
        if (useSessionStore.getState().sessions[0].activeRun) {
          await waiting.promise
          throw new Error('Save response lost')
        }
      }
    })
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].activeRun).toBeDefined())
    const stopping = cancelWorkspaceRun(agent, input.sessionId)
    waiting.resolve()
    await Promise.all([sending, stopping])
    await settleCleanup()
    expect(main.read()?.messages).toEqual([])
    expect(main.read()?.promptPreparation).toBeUndefined()
    expect(agent.sendPrompt).not.toHaveBeenCalled()
    expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
  })

  it.each(['before commit', 'after commit'])(
    'sends again after Stop while the original prepare acknowledgement is missing %s',
    async (timing) => {
      const { main, agent } = await existing()
      const entered = gate()
      const release = gate()
      const save = main.saveSession.getMockImplementation()!
      let first = true
      main.saveSession.mockImplementation(async (candidate, options) => {
        if (!first || !options?.conversationCommands?.some(({ kind }) => kind === 'prepare-prompt'))
          return save(candidate, options)
        first = false
        if (timing === 'after commit') {
          const saved = await save(candidate, options)
          entered.resolve()
          await release.promise
          return saved
        }
        entered.resolve()
        await release.promise
        return save(candidate, options)
      })
      try {
        const sending = sendWorkspaceMessage(agent, input, { flushPersistence: saveCurrent })
        await entered.promise
        await cancelWorkspaceRun(agent, input.sessionId)
        expect(await sending).toBeUndefined()
        await vi.waitFor(() => {
          expect(
            main.saveSession.mock.calls.some(([, options]) =>
              options?.conversationCommands?.some(
                (command) => command.kind === 'rollback-prompt' && command.cancelUnconfirmed
              )
            )
          ).toBe(true)
          expect(main.read()?.promptPreparation).toBeUndefined()
        })
        const next = await sendWorkspaceMessage(
          agent,
          { ...input, text: 'Later question' },
          {
            flushPersistence: saveCurrent
          }
        )
        expect(next).toBeDefined()
        release.resolve()
        await settleCleanup()
        expect(agent.sendPrompt).toHaveBeenCalledOnce()
        expect(main.read()?.messages.map(({ content }) => content)).toEqual(['Later question'])
      } finally {
        release.resolve()
        await settleCleanup()
      }
    }
  )

  it('settles the old Stop before a later send and never cancels the later prompt', async () => {
    const { main, agent } = await existing()
    const waiting = gate()
    const sending = sendWorkspaceMessage(agent, input, {
      flushPersistence: async () => {
        await saveCurrent()
        if (useSessionStore.getState().sessions[0].activeRun) await waiting.promise
      }
    })
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].activeRun).toBeDefined())
    const stopping = cancelWorkspaceRun(agent, input.sessionId)
    waiting.resolve()
    await Promise.all([sending, stopping])
    await settleCleanup()
    const next = await sendWorkspaceMessage(
      agent,
      { ...input, text: 'Later question' },
      { flushPersistence: saveCurrent }
    )
    expect(next).toBeDefined()
    expect(agent.sendPrompt).toHaveBeenCalledOnce()
    expect(agent.cancel).not.toHaveBeenCalled()
    expect(main.read()?.messages.map(({ content }) => content)).toEqual(['Later question'])
  })
})
