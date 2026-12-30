import { useDesktopRuntimeRecoveryStore } from '../../stores/desktop-runtime-recovery-store'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hydrateSession } from '../../stores/session-store-persistence-owner'
import { usePackageOperationStore } from '../../stores/package-operation-store'

import { AcpPermissionWaitOwner } from '../../../../main/acp/permission-wait-owner'
import { SessionPersistenceStateOwner } from '../../../../main/session-persistence/state-owner'
import { sanitizeRendererSaveSessionOptions } from '../../../../main/session-persistence/renderer-save-options'
import { preserveImportedSession } from '../../../../main/session-persistence/imported-session'
import { ARTIFACT_FINALIZATION_INVALID_PROOF } from '../../../../shared/artifacts'
import { DesktopRuntimeWriteNotSubmittedError } from '../../../../shared/desktop-runtime-recovery'
import { useWorkspaceOperationErrors } from '../acp/workspace-operation-error'
import {
  activateConversationBranch,
  createLinearConversationGraph,
  forkEditedConversationMessage,
  getActiveConversationContext,
  projectConversationMessage,
  resolveActiveConversationMessages,
  synchronizeActiveConversationMessages
} from '../../../../shared/conversation-graph'
import {
  materializeSessionConversationGraph,
  sessionMetadataReceipt,
  SESSION_MANIFEST_VERSION,
  SessionRevisionConflictError,
  type LoadAllSessionsResult,
  type ListSessionSummariesResult,
  type PersistedChatSession,
  type SessionSummary
} from '../../../../shared/session-persistence'
import type { ActivePlanProjection } from '../../../../shared/session-plan/contract'
import { toRuntimeUploadedAttachment } from '../../../../shared/uploads'
import {
  createInitialSessionState,
  getExternallyHydratedSessionAuthority,
  isExternallyHydratedSession,
  toPersistedSession,
  useSessionStore
} from '../../stores/session-store'
import {
  acknowledgeSessionConversationCommands,
  pendingSessionConversationCommands,
  resetSessionConversationIntentsForTests
} from '../../stores/session-conversation-intents'
import {
  MAX_SESSION_REVISION_REBASE_ATTEMPTS,
  applySessionMetadataReceipt,
  createOrderedSessionPersistence,
  createStoreSaver,
  deriveSessionCatalogRecovery,
  flushSessionPersistence,
  loadPersistedSession,
  loadPersistedSessions,
  resetSessionContentCacheForTests,
  resetSessionPersistenceWriteFailuresForTests,
  retryPendingArtifactFinalization,
  saveSessionInOrder,
  type SessionPersistenceApi
} from './session-persistence'

const createPersistedSession = (
  overrides: Partial<PersistedChatSession> = {}
): PersistedChatSession => ({
  id: 'session-1',
  projectId: 'default',
  title: 'Restored',
  cwd: '/workspace/project',
  status: 'idle',
  messages: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

const createCompletedTaskReplyConflict = (
  agentFrameworkId: PersistedChatSession['agentFrameworkId'] = 'opencode'
): {
  base: PersistedChatSession
  submitted: PersistedChatSession
  latest: PersistedChatSession
} => {
  const prompt = {
    id: 'cli-prompt',
    role: 'user' as const,
    content: 'CLI request',
    status: 'complete' as const,
    eventIds: [],
    createdAt: 1,
    updatedAt: 1
  }
  const base = materializeSessionConversationGraph(
    createPersistedSession({
      revision: 2,
      agentFrameworkId,
      status: 'running',
      activeRun: { promptMessageId: prompt.id, startedAt: 1 },
      messages: [prompt]
    })
  )
  const reply = {
    id: 'renderer-stream',
    role: 'agent' as const,
    content: 'Same runtime reply',
    status: 'streaming' as const,
    streamId: 'provider-stream',
    responseToMessageId: prompt.id,
    eventIds: ['runtime-event'],
    createdAt: 3,
    updatedAt: 3
  }
  const submitted = materializeSessionConversationGraph({
    ...base,
    messages: [prompt, reply],
    title: 'Local title'
  })
  const latest = materializeSessionConversationGraph({
    ...base,
    revision: 3,
    taskRunCommitId: 'completed-task',
    status: 'idle',
    activeRun: undefined,
    messages: [
      prompt,
      {
        ...reply,
        id: 'durable-task-reply',
        streamId: undefined,
        status: 'complete',
        createdAt: 2,
        updatedAt: 2,
        completedAt: 2,
        turnUsageUnavailable: true
      }
    ]
  })
  return { base, submitted, latest }
}

const createHistoricalPlan = (
  artifactVersionId: string,
  revision: number
): ActivePlanProjection => ({
  artifactId: `artifact-${artifactVersionId}`,
  artifactVersionId,
  artifactChecksum: 'b'.repeat(64),
  originatingPromptMessageId: `prompt-${artifactVersionId}`,
  revision,
  approval: 'approved',
  lifecycle: 'completed',
  document: {
    schema_version: 1,
    task_summary: `Plan ${artifactVersionId}`,
    phases: [
      {
        name: 'Execution',
        delegations: [
          {
            name: 'Primary agent',
            steps: [{ title: `Step ${artifactVersionId}`, description: 'Complete the work.' }]
          }
        ]
      }
    ],
    desired_outputs: [],
    feasibility: { confidence: 'high', rationale: 'Inputs are available.' }
  },
  stepStatuses: {
    [`Step ${artifactVersionId}`]: { status: 'completed', updatedAt: revision }
  },
  stepStates: { [`Step ${artifactVersionId}`]: { status: 'completed' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 1, inProgress: 0 }
})

const createLoadResult = (
  sessions: PersistedChatSession[] = [createPersistedSession()],
  lastSessionId: string | undefined = 'session-1'
): LoadAllSessionsResult => ({
  sessions,
  manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId }
})

const createApi = (overrides: Partial<SessionPersistenceApi> = {}): SessionPersistenceApi => ({
  loadAll: vi.fn().mockResolvedValue(createLoadResult()),
  loadOne: vi.fn().mockResolvedValue(undefined),
  saveSession: vi.fn(async (session: PersistedChatSession) => session),
  deleteSession: vi.fn().mockResolvedValue(undefined),
  saveManifest: vi.fn().mockResolvedValue(undefined),
  ...overrides
})

beforeEach(() => {
  useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
  resetSessionConversationIntentsForTests()
  resetSessionContentCacheForTests()
  useWorkspaceOperationErrors.setState({ errors: {} })
  useSessionStore.setState(createInitialSessionState())
})

describe('deriveSessionCatalogRecovery', () => {
  it('preserves the affected Session file identities after corrupt authority is quarantined', () => {
    expect(
      deriveSessionCatalogRecovery({
        isComplete: true,
        warnings: [
          {
            kind: 'corrupt',
            projectId: 'project-a',
            fileName: 'session-1.json',
            recovered: true
          },
          {
            kind: 'corrupt',
            projectId: 'project-b',
            fileName: 'session-2.json',
            recovered: true
          }
        ]
      })
    ).toEqual({
      kind: 'damaged-authority',
      affectedFiles: [
        { projectId: 'project-a', fileName: 'session-1.json' },
        { projectId: 'project-b', fileName: 'session-2.json' }
      ]
    })
  })

  it('preserves oversized Session files as distinct recovery authority', () => {
    expect(
      deriveSessionCatalogRecovery({
        isComplete: false,
        warnings: [
          {
            kind: 'too-large',
            projectId: 'project-a',
            fileName: 'session-1.json',
            recovered: false
          }
        ]
      })
    ).toEqual({
      kind: 'oversized-authority',
      affectedFiles: [{ projectId: 'project-a', fileName: 'session-1.json' }]
    })
  })
})

describe('Main Artifact publication retry', () => {
  const pendingSession = (): PersistedChatSession =>
    createPersistedSession({
      projectId: 'proj-1',
      status: 'running',
      activeRun: { promptMessageId: 'prompt', startedAt: 1 },
      messages: [
        {
          id: 'message-1',
          role: 'agent',
          content: 'Partial reply',
          status: 'streaming',
          eventIds: [],
          artifactIds: ['pending'],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      artifacts: [
        {
          id: 'pending',
          kind: 'managed-file',
          path: '/data/.pending/run/chart.png',
          name: 'chart.png',
          mimeType: 'image/png'
        }
      ]
    })

  it('refreshes Main committed references instead of constructing a renderer settlement', async () => {
    const source = pendingSession()
    useSessionStore.getState().hydrateSessions([source])
    const finalized = {
      id: 'finalized',
      projectId: 'proj-1',
      sessionId: source.id,
      fileUrl: 'artifact://chart.png',
      size: 1,
      mtimeMs: 1,
      kind: 'managed-file' as const,
      path: '/data/chart.png',
      name: 'chart.png',
      mimeType: 'image/png'
    }
    const authority = {
      ...source,
      revision: 2,
      artifacts: [finalized],
      messages: source.messages.map((message) => ({ ...message, artifactIds: [finalized.id] }))
    }
    vi.stubGlobal('window', { api: { sessions: { loadOne: vi.fn(async () => authority) } } })
    const reconcilePendingArtifacts = vi.fn(async () => [finalized])
    await retryPendingArtifactFinalization(source.id, { reconcilePendingArtifacts })
    expect(reconcilePendingArtifacts).toHaveBeenCalledWith({
      projectId: source.projectId,
      sessionId: source.id,
      messageId: 'message-1',
      pendingPaths: ['/data/.pending/run/chart.png']
    })
    expect(useSessionStore.getState().sessions[0].messages[0].artifactIds).toEqual([finalized.id])
    expect(useSessionStore.getState().sessions[0].status).toBe('running')
  })

  const scopedSession = (): PersistedChatSession => {
    const source = pendingSession()
    const prompt: PersistedChatSession['messages'][number] = {
      id: 'prompt',
      role: 'user',
      content: 'Make a chart',
      status: 'complete',
      eventIds: [],
      createdAt: 1,
      updatedAt: 1,
      turnOutcome: {
        kind: 'failed',
        settledAt: 2,
        recovery: 'retry-artifact-publication'
      }
    }
    return {
      ...source,
      messages: [prompt, { ...source.messages[0], responseToMessageId: prompt.id }]
    }
  }

  it('retries only the captured turn, including native Versions without pending paths, while a later turn runs', async () => {
    const source = scopedSession()
    source.artifacts![0] = {
      ...source.artifacts![0],
      path: '/data/chart.png',
      versionId: 'native-version'
    }
    const laterPrompt = { ...source.messages[0], id: 'later-prompt', turnOutcome: undefined }
    const laterResponse = {
      ...source.messages[1],
      id: 'later-response',
      responseToMessageId: laterPrompt.id,
      artifactIds: ['later-pending']
    }
    source.messages.push(laterPrompt, laterResponse)
    source.artifacts!.push({
      ...source.artifacts![0],
      id: 'later-pending',
      path: '/data/.pending/later/later.png',
      versionId: 'later-version'
    })
    source.activeRun = { promptMessageId: laterPrompt.id, startedAt: 3 }
    const authority = {
      ...source,
      revision: 2,
      messages: source.messages.map((message) =>
        message.id === 'prompt'
          ? { ...message, turnOutcome: { kind: 'completed' as const, settledAt: 4 } }
          : message
      )
    }
    useSessionStore.getState().hydrateSessions([source])
    const loadOne = vi.fn(async () => authority)
    vi.stubGlobal('window', { api: { sessions: { loadOne } } })
    const reconcilePendingArtifacts = vi.fn(async () => [])

    await retryPendingArtifactFinalization(
      source.id,
      { reconcilePendingArtifacts },
      {
        promptMessageId: 'prompt'
      }
    )

    expect(reconcilePendingArtifacts.mock.calls).toEqual([
      [
        {
          projectId: source.projectId,
          sessionId: source.id,
          messageId: 'message-1',
          pendingPaths: [],
          artifactVersionIds: ['native-version']
        }
      ]
    ])
    expect(loadOne).toHaveBeenCalledWith({ projectId: source.projectId, sessionId: source.id })
    const current = useSessionStore.getState().sessions[0]
    expect(current.messages[0].turnOutcome?.kind).toBe('completed')
    expect(current.activeRun).toEqual(source.activeRun)
    expect(current.artifacts?.find(({ id }) => id === 'later-pending')?.path).toContain('.pending')
    expect(useWorkspaceOperationErrors.getState().errors[source.id]).toBeUndefined()
  })

  it('bounds latest legacy replies at the next user message, including advisory relays', async () => {
    const source = scopedSession()
    delete source.messages[0].turnOutcome
    delete source.messages[1].responseToMessageId
    source.messages.push(
      {
        ...source.messages[0],
        id: 'relay',
        relayedFrom: { kind: 'side-chat', direction: 'to-main' }
      },
      { ...source.messages[1], id: 'relay-response', artifactIds: ['relay-pending'] }
    )
    source.artifacts!.push({
      ...source.artifacts![0],
      id: 'relay-pending',
      path: '/data/.pending/relay/chart.png'
    })
    const authority = {
      ...source,
      revision: 2,
      artifacts: source.artifacts!.map((artifact) =>
        artifact.id === 'pending' ? { ...artifact, path: '/data/chart.png' } : artifact
      )
    }
    useSessionStore.getState().hydrateSessions([source])
    vi.stubGlobal('window', { api: { sessions: { loadOne: vi.fn(async () => authority) } } })
    const reconcilePendingArtifacts = vi.fn(async () => [])

    await retryPendingArtifactFinalization(
      source.id,
      { reconcilePendingArtifacts },
      {
        promptMessageId: 'prompt'
      }
    )

    expect(reconcilePendingArtifacts).toHaveBeenCalledTimes(1)
    expect(reconcilePendingArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'message-1' })
    )
    expect(useSessionStore.getState().sessions[0].messages[2].id).toBe('relay')
  })

  it('keeps a legacy turn after its own routed reply as the latest retry anchor', async () => {
    const source = scopedSession()
    delete source.messages[0].turnOutcome
    delete source.messages[1].responseToMessageId
    source.messages.splice(1, 0, {
      ...source.messages[0],
      id: 'steering',
      content: 'Use a log scale',
      responseToMessageId: 'prompt'
    })
    source.messages.push({
      ...source.messages[2],
      id: 'late-response',
      artifactIds: ['late-pending']
    })
    source.artifacts!.push({
      ...source.artifacts![0],
      id: 'late-pending',
      path: '/data/.pending/run/late.png'
    })
    const authority = {
      ...source,
      revision: 2,
      artifacts: source.artifacts!.map((artifact) => ({ ...artifact, path: '/data/chart.png' }))
    }
    useSessionStore.getState().hydrateSessions([source])
    vi.stubGlobal('window', { api: { sessions: { loadOne: vi.fn(async () => authority) } } })
    const reconcilePendingArtifacts = vi.fn(async () => [])

    await retryPendingArtifactFinalization(
      source.id,
      { reconcilePendingArtifacts },
      { promptMessageId: 'prompt' }
    )

    expect(
      (reconcilePendingArtifacts.mock.calls as unknown as Array<[{ messageId: string }]>).map(
        ([request]) => request.messageId
      )
    ).toEqual(['message-1', 'late-response'])
  })

  it.each(['prompt', 'missing-prompt'])(
    'does not borrow untagged replies for a historical or absent prompt (%s)',
    async (promptMessageId) => {
      const source = scopedSession()
      delete source.messages[1].responseToMessageId
      source.messages.push({ ...source.messages[0], id: 'later-prompt' })
      useSessionStore.getState().hydrateSessions([source])
      const reconcilePendingArtifacts = vi.fn(async () => [])

      await expect(
        retryPendingArtifactFinalization(
          source.id,
          { reconcilePendingArtifacts },
          {
            promptMessageId
          }
        )
      ).rejects.toThrow('No pending Artifact references are available to retry.')
      expect(reconcilePendingArtifacts).not.toHaveBeenCalled()
    }
  )

  it('still rejects unresolved captured legacy files after a newer prompt appears during retry', async () => {
    const source = scopedSession()
    delete source.messages[0].turnOutcome
    delete source.messages[1].responseToMessageId
    const authority = {
      ...source,
      revision: 2,
      messages: [...source.messages, { ...source.messages[0], id: 'later-prompt' }],
      activeRun: { promptMessageId: 'later-prompt', startedAt: 3 }
    }
    useSessionStore.getState().hydrateSessions([source])
    vi.stubGlobal('window', { api: { sessions: { loadOne: vi.fn(async () => authority) } } })

    await expect(
      retryPendingArtifactFinalization(
        source.id,
        {
          reconcilePendingArtifacts: vi.fn(async () => [])
        },
        { promptMessageId: 'prompt' }
      )
    ).rejects.toThrow('Artifact finalization did not resolve all pending files.')

    expect(useSessionStore.getState().sessions[0].activeRun).toEqual(authority.activeRun)
    expect(useWorkspaceOperationErrors.getState().errors[source.id]).toBe(
      'Artifact finalization did not resolve all pending files.'
    )
  })

  it.each([
    new Error('publication unavailable'),
    Object.assign(new Error('invalid publication proof'), {
      code: ARTIFACT_FINALIZATION_INVALID_PROOF
    })
  ])('keeps the active turn untouched when retry rejects: %s', async (error) => {
    useSessionStore.getState().hydrateSessions([pendingSession()])
    const before = useSessionStore.getState().sessions[0]
    await expect(
      retryPendingArtifactFinalization(before.id, {
        reconcilePendingArtifacts: vi.fn(async () => {
          throw error
        })
      })
    ).rejects.toBe(error)
    expect(useSessionStore.getState().sessions[0]).toBe(before)
    expect(useWorkspaceOperationErrors.getState().errors[before.id]).toBe(error.message)
  })
})

describe('renderer session persistence bridge', () => {
  it('flushes after discarding an exported Session save from an older hydration generation', async () => {
    const source = createPersistedSession()
    usePackageOperationStore.getState().receive({
      id: 'export-old',
      kind: 'export',
      state: 'running',
      progress: { phase: 'copying' },
      session: { projectId: source.projectId, sessionId: source.id }
    })
    const persistence = createOrderedSessionPersistence(createApi())
    const saving = persistence
      .saveLatestSession(`session:${source.id}`, async () => source)
      .catch((error) => error)
    await flushMicrotasks()
    persistence.seedAcknowledgedSessions([source])
    const flushing = persistence.flush()
    await flushMicrotasks()
    usePackageOperationStore.getState().receive(null)
    await expect(saving).resolves.toMatchObject({
      name: 'SessionPersistenceGenerationChangedError'
    })
    await expect(flushing).resolves.toBeUndefined()
  })
  it('keeps another Session writable while an exported Session has a delayed save', async () => {
    const source = createPersistedSession()
    usePackageOperationStore.getState().receive({
      id: 'export-1',
      kind: 'export',
      state: 'running',
      progress: { phase: 'copying' },
      session: { projectId: source.projectId, sessionId: source.id }
    })
    const saveSession = vi.fn(async (session: PersistedChatSession) => session)
    const persistence = createOrderedSessionPersistence(createApi({ saveSession }))
    const first = persistence.saveSession(source)
    const second = persistence.saveSession(createPersistedSession({ id: 'other-session' }))
    try {
      await second
      expect(saveSession.mock.calls.map(([session]) => session.id)).toEqual(['other-session'])
    } finally {
      usePackageOperationStore.getState().receive(null)
      await first
    }
    expect(saveSession.mock.calls.map(([session]) => session.id)).toEqual([
      'other-session',
      source.id
    ])
    await expect(persistence.flush()).resolves.toBeUndefined()
  })
  it('falls back to the existing Web load-all path when load-one is unavailable', async () => {
    const selected = createPersistedSession({ id: 'session-1', projectId: 'project-1' })
    const loadAll = vi.fn().mockResolvedValue(createLoadResult([selected]))

    await expect(
      loadPersistedSession({ projectId: selected.projectId, sessionId: selected.id }, { loadAll })
    ).resolves.toEqual(selected)
    expect(loadAll).toHaveBeenCalledOnce()
  })

  it('bypasses cached content for an authoritative reload', async () => {
    const cached = materializeSessionConversationGraph(
      createPersistedSession({ revision: 2, title: 'Cached title' })
    )
    const fresh = materializeSessionConversationGraph({
      ...cached,
      revision: 3,
      title: 'Fresh title'
    })
    useSessionStore.getState().hydrateSessions([cached])
    const loadOne = vi.fn().mockResolvedValueOnce(cached).mockResolvedValueOnce(fresh)
    const api = createApi({ loadOne })
    const request = { projectId: cached.projectId, sessionId: cached.id }

    await expect(loadPersistedSession(request, api)).resolves.toBe(cached)
    await expect(loadPersistedSession(request, api)).resolves.toBe(cached)
    expect(loadOne).toHaveBeenCalledOnce()
    await expect(loadPersistedSession(request, api, { bypassCache: true })).resolves.toBe(fresh)
    expect(loadOne).toHaveBeenCalledTimes(2)
  })

  it('hydrates a newer catalog revision instead of the retained content cache', async () => {
    const cached = materializeSessionConversationGraph(
      createPersistedSession({ revision: 2, title: 'Old', status: 'running' })
    )
    const fresh = materializeSessionConversationGraph({ ...cached, revision: 3, title: 'New' })
    useSessionStore.getState().hydrateSessions([cached])
    const loadOne = vi.fn().mockResolvedValueOnce(cached).mockResolvedValue(fresh)
    const summary: SessionSummary = {
      number: 1,
      id: fresh.id,
      projectId: fresh.projectId,
      title: fresh.title,
      status: 'idle',
      presentedStatus: 'idle',
      pinned: false,
      revision: 3,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: fresh.createdAt,
      updatedAt: fresh.updatedAt,
      needsStartupRecovery: false
    }
    const api = createApi({
      loadOne,
      loadHistoryPage: vi.fn(),
      list: vi.fn().mockResolvedValue({
        sessions: [summary],
        manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: fresh.id }
      })
    })
    await loadPersistedSession({ projectId: cached.projectId, sessionId: cached.id }, api)
    // A regular catalog refresh should preserve paging, even with a selected live Session.
    await loadPersistedSessions(api, () => true, { sessionId: cached.id }, true)
    expect(loadOne).toHaveBeenCalledTimes(1)
    await loadPersistedSessions(
      api,
      () => true,
      { sessionId: cached.id },
      true,
      undefined,
      undefined,
      true
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ revision: 3, title: 'New' })
    expect(loadOne).toHaveBeenCalledTimes(2)
  })

  it('hydrates the store from the per-session load result', async () => {
    const api = createApi()

    await loadPersistedSessions(api)

    expect(api.loadAll).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ id: 'session-1' })
    expect(useSessionStore.getState().selectedSessionId).toBe('session-1')
  })

  it('hydrates the SQLite summary list without opening Session JSON', async () => {
    const list = vi.fn().mockResolvedValue({
      sessions: [
        {
          number: 1,
          id: 'session-1',
          projectId: 'project-1',
          title: 'Selected',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 1,
          updatedAt: 2,
          needsStartupRecovery: false
        },
        {
          number: 2,
          id: 'session-2',
          projectId: 'project-1',
          title: 'Unopened',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 12,
          artifactCount: 3,
          filesRevision: 2,
          createdAt: 2,
          updatedAt: 1,
          needsStartupRecovery: false
        }
      ],
      manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: 'session-1' }
    })
    const loadOne = vi.fn().mockResolvedValue(undefined)
    const api = createApi({ list, loadOne })

    await loadPersistedSessions(api)

    expect(api.loadAll).not.toHaveBeenCalled()
    expect(loadOne).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toMatchObject([
      { id: 'session-1', contentLoaded: false, messages: [] },
      { id: 'session-2', contentLoaded: false, activeMessageCount: 12, messages: [] }
    ])
  })

  it.each(['bound', 'completed', 'newer summary'])(
    'discards a delayed first-send catalog read after %s',
    async (state) => {
      const seed = materializeSessionConversationGraph(createPersistedSession({ revision: 3 }))
      const pending = useSessionStore.getState().appendPendingUserMessage({
        projectId: seed.projectId,
        cwd: seed.cwd,
        content: 'First message'
      })!
      useSessionStore.setState(({ sessions }) => ({
        sessions: sessions.map((session) => ({ ...session, pendingBindingSessionId: seed.id }))
      }))
      let summary: SessionSummary = {
        ...seed,
        number: 1,
        presentedStatus: 'idle',
        pinned: false,
        revision: 3,
        activeMessageCount: 0,
        artifactCount: 0,
        filesRevision: 0,
        needsStartupRecovery: false
      }
      const read = createDeferred<PersistedChatSession>()
      const loadOne = vi.fn().mockReturnValueOnce(read.promise).mockRejectedValue(new Error('Busy'))
      const api = createApi({
        list: async (): Promise<ListSessionSummariesResult> => ({
          sessions: [summary],
          manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: seed.id }
        }),
        loadHistoryPage: vi.fn(),
        loadOne
      })
      const refresh = (): ReturnType<typeof loadPersistedSessions> =>
        loadPersistedSessions(
          api,
          () => true,
          () => ({ sessionId: useSessionStore.getState().selectedSessionId }),
          true
        )
      const delayed = refresh()
      await flushMicrotasks()
      expect(loadOne).toHaveBeenCalledOnce()
      if (state === 'newer summary') {
        summary = { ...summary, revision: 4 }
        await refresh()
        read.resolve(seed)
        await delayed
        const target = useSessionStore.getState().sessions.find(({ id }) => id === seed.id)
        expect(target).toMatchObject({ revision: 4, contentLoaded: false })
        loadOne.mockResolvedValueOnce({ ...seed, revision: 4 })
        await refresh()
        const loaded = useSessionStore.getState().sessions.find(({ id }) => id === seed.id)
        expect(loaded).toMatchObject({ revision: 4, cwd: seed.cwd })
        expect(loaded?.contentLoaded).not.toBe(false)
        return
      }
      useSessionStore.getState().bindPendingSession({
        pendingSessionId: pending.sessionId,
        sessionId: seed.id,
        preparationBaseline: seed
      })
      if (state === 'completed') {
        const current = useSessionStore.getState().sessions[0]
        useSessionStore.getState().upsertPersistedSession({
          ...toPersistedSession(current),
          revision: 4,
          activeRun: undefined,
          status: 'idle'
        })
      }
      read.resolve(seed)
      await delayed
      expect(useSessionStore.getState().sessions).toMatchObject([
        {
          id: seed.id,
          revision: state === 'bound' ? 3 : 4,
          status: state === 'bound' ? 'running' : 'idle',
          messages: [{ id: pending.messageId }]
        }
      ])
    }
  )

  it('uses the current selection when a summary refresh resolves after navigation', async () => {
    const deferred = createDeferred<ListSessionSummariesResult>()
    const first = createPersistedSession({ id: 'session-1' })
    const second = createPersistedSession({ id: 'session-2' })
    const summary = (session: PersistedChatSession, number: number): SessionSummary => ({
      number,
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: session.status,
      pinned: false,
      revision: 1,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      needsStartupRecovery: false
    })
    const api = createApi({ list: vi.fn().mockReturnValue(deferred.promise) })
    useSessionStore.setState({ selectedSessionId: first.id })

    const load = loadPersistedSessions(
      api,
      () => true,
      () => ({ sessionId: useSessionStore.getState().selectedSessionId }),
      true
    )
    useSessionStore.setState({ selectedSessionId: second.id })
    deferred.resolve({
      sessions: [summary(first, 1), summary(second, 2)],
      manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: first.id }
    })

    await load

    expect(useSessionStore.getState().selectedSessionId).toBe(second.id)
  })

  it('also hydrates unopened Sessions that require startup recovery', async () => {
    const selected = createPersistedSession({ id: 'session-1', projectId: 'project-1' })
    const recovering = createPersistedSession({ id: 'session-2', projectId: 'project-1' })
    const summary = (
      session: PersistedChatSession,
      needsStartupRecovery: boolean
    ): SessionSummary => ({
      number: session.id === selected.id ? 1 : 2,
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: session.status,
      pinned: false,
      revision: 1,
      activeMessageCount: session.messages.length,
      artifactCount: session.artifacts?.length ?? 0,
      filesRevision: 0,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      needsStartupRecovery
    })
    const list = vi.fn().mockResolvedValue({
      sessions: [summary(selected, false), summary(recovering, true)],
      manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: selected.id }
    })
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) =>
      sessionId === selected.id ? selected : recovering
    )

    await loadPersistedSessions(createApi({ list, loadOne }))

    expect(loadOne).toHaveBeenCalledOnce()
    expect(loadOne).toHaveBeenCalledWith({
      projectId: recovering.projectId,
      sessionId: recovering.id,
      reportReadFailure: true
    })
    expect(useSessionStore.getState().sessions).toMatchObject([
      { id: selected.id, contentLoaded: false },
      { id: recovering.id }
    ])
    expect(useSessionStore.getState().sessions[1]?.contentLoaded).not.toBe(false)
  })

  it('keeps the catalog usable when one selected Session body cannot be read', async () => {
    const selected = createPersistedSession({ id: 'broken', projectId: 'project-1' })
    const healthy = createPersistedSession({ id: 'healthy', projectId: 'project-1' })
    const summary = (session: PersistedChatSession): SessionSummary => ({
      number: session.id === selected.id ? 1 : 2,
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: session.status,
      pinned: false,
      revision: 1,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      needsStartupRecovery: session.id === selected.id
    })
    const api = createApi({
      list: vi.fn().mockResolvedValue({
        sessions: [summary(selected), summary(healthy)],
        manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: selected.id }
      }),
      loadOne: vi.fn().mockRejectedValue(new Error('corrupt body'))
    })
    const errors: string[] = []

    await loadPersistedSessions(
      api,
      () => true,
      { sessionId: selected.id },
      false,
      new Set(),
      (failed, error) => errors.push(`${failed.projectId}\0${failed.id}:${String(error)}`)
    )

    expect(errors).toEqual(['project-1\0broken:Error: corrupt body'])
    expect(useSessionStore.getState().sessions).toMatchObject([
      { id: selected.id, contentLoaded: false },
      { id: healthy.id, contentLoaded: false }
    ])
  })

  it('opens the explicitly selected Session again during a recovery retry', async () => {
    const selected = createPersistedSession({ id: 'session-1', projectId: 'project-1' })
    const list = vi.fn().mockResolvedValue({
      sessions: [
        {
          number: 1,
          id: selected.id,
          projectId: selected.projectId,
          title: selected.title,
          status: selected.status,
          presentedStatus: selected.status,
          pinned: false,
          revision: 1,
          activeMessageCount: selected.messages.length,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: selected.createdAt,
          updatedAt: selected.updatedAt,
          needsStartupRecovery: false
        }
      ],
      manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: selected.id }
    })
    const loadOne = vi.fn().mockResolvedValue(selected)

    await loadPersistedSessions(createApi({ list, loadOne }), () => true, {
      sessionId: selected.id
    })

    expect(loadOne).toHaveBeenCalledWith({
      projectId: selected.projectId,
      sessionId: selected.id,
      reportReadFailure: true
    })
    expect(useSessionStore.getState().sessions[0]?.contentLoaded).not.toBe(false)
  })

  it('does not hydrate a recovery Session after its startup JSON load is cancelled', async () => {
    const selected = createPersistedSession({ id: 'session-1', projectId: 'project-1' })
    const lazyLoad = createDeferred<PersistedChatSession | undefined>()
    const api = createApi({
      list: vi.fn().mockResolvedValue({
        sessions: [
          {
            number: 1,
            id: selected.id,
            projectId: selected.projectId,
            title: selected.title,
            status: 'idle',
            presentedStatus: 'idle',
            pinned: false,
            revision: 1,
            activeMessageCount: 0,
            artifactCount: 0,
            filesRevision: 0,
            createdAt: 1,
            updatedAt: 2,
            needsStartupRecovery: true
          }
        ],
        manifest: { version: SESSION_MANIFEST_VERSION, lastSessionId: selected.id }
      }),
      loadOne: vi.fn(() => lazyLoad.promise)
    })
    let active = true

    const loading = loadPersistedSessions(api, () => active)
    await vi.waitFor(() => expect(api.loadOne).toHaveBeenCalledOnce())
    active = false
    lazyLoad.resolve(selected)
    await loading

    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('loads authority before persisting metadata edits to an unopened Session', async () => {
    const authority = createPersistedSession({
      id: 'session-2',
      projectId: 'project-1',
      pinned: true,
      updatedAt: 2_000_000_000_000
    })
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 2,
          id: authority.id,
          projectId: authority.projectId,
          title: authority.title,
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 0,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: authority.createdAt,
          updatedAt: authority.updatedAt,
          needsStartupRecovery: false
        }
      ],
      undefined
    )
    const loadOne = vi.fn().mockResolvedValue(authority)
    const saveSession = vi.fn(async (session: PersistedChatSession) => session)
    const api = createApi({ loadOne, saveSession })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession(authority.id, 'Renamed while unopened')
    await save(useSessionStore.getState())

    expect(loadOne).toHaveBeenCalledWith({ projectId: 'project-1', sessionId: 'session-2' })
    expect(saveSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-2',
        title: 'Renamed while unopened',
        pinned: true,
        updatedAt: authority.updatedAt
      }),
      { conflictRebaseFields: ['title'] }
    )
    expect(useSessionStore.getState().sessions[0]?.contentLoaded).not.toBe(false)
  })

  it('uses the latest received title for unopened metadata edits without echoing it', async () => {
    const authority = createPersistedSession({
      id: 'session-2',
      projectId: 'project-1',
      pinned: true
    })
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 2,
          id: authority.id,
          projectId: authority.projectId,
          title: authority.title,
          status: 'idle',
          presentedStatus: 'idle',
          pinned: true,
          revision: 0,
          activeMessageCount: 1000,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: authority.createdAt,
          updatedAt: authority.updatedAt,
          needsStartupRecovery: false
        }
      ],
      undefined
    )
    const rename = vi.fn(async () =>
      sessionMetadataReceipt({ ...authority, title: 'Renamed', pinned: false, revision: 2 })
    )
    const setPinned = vi.fn(async () =>
      sessionMetadataReceipt({ ...authority, title: 'Renamed', pinned: true, revision: 3 })
    )
    const api = createApi({ rename, setPinned })
    const save = createStoreSaver(api, useSessionStore.getState())
    // The incoming snapshot already reflects the unpin, omitting the optional false value.
    useSessionStore.getState().togglePinned(authority.id)
    useSessionStore.getState().applyDurableSessionProjection({
      source: useSessionStore.getState().sessions[0],
      session: {
        ...authority,
        title: 'Generated',
        pinned: undefined,
        revision: 1,
        sessionDetailsSource: 'generated'
      },
      mode: 'session-details-authority'
    })
    await save(useSessionStore.getState())
    expect(rename).not.toHaveBeenCalled()
    expect(setPinned).not.toHaveBeenCalled()

    useSessionStore.getState().renameSession(authority.id, 'Renamed')
    useSessionStore.getState().togglePinned(authority.id)
    await save(useSessionStore.getState())
    expect(rename).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'session-2',
      expectedTitle: 'Generated',
      title: 'Renamed'
    })
    expect(setPinned).toHaveBeenCalledWith({
      projectId: 'project-1',
      sessionId: 'session-2',
      expectedPinned: false,
      pinned: true
    })
    expect(api.loadOne).not.toHaveBeenCalled()
    expect(api.saveSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Renamed',
      pinned: true,
      contentLoaded: false,
      messages: [],
      revision: 3
    })
    await save(useSessionStore.getState())
    expect(rename).toHaveBeenCalledTimes(1)
    expect(setPinned).toHaveBeenCalledTimes(1)
  })

  it('does not let a metadata receipt acknowledge unrelated transcript content or a newer local edit', () => {
    const original = hydrateSession(createPersistedSession({ revision: 3, title: 'Before' }))
    useSessionStore.setState({ sessions: [original] })
    useSessionStore.getState().renameSession(original.id, 'Newer local title')
    applySessionMetadataReceipt(
      original,
      sessionMetadataReceipt({
        ...toPersistedSession(original),
        title: 'Older receipt',
        revision: 7
      }),
      ['title']
    )
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Newer local title',
      unsavedTitle: true,
      revision: 3
    })
    useSessionStore.getState().deleteSession(original.id)
    applySessionMetadataReceipt(
      original,
      sessionMetadataReceipt({ ...toPersistedSession(original), title: 'Deleted', revision: 8 }),
      ['title']
    )
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('does not hydrate a session snapshot after its startup effect is cancelled', async () => {
    const deferred = createDeferred<LoadAllSessionsResult>()
    const api = createApi({ loadAll: vi.fn().mockReturnValue(deferred.promise) })
    const load = loadPersistedSessions(api, () => false)

    deferred.resolve(createLoadResult())
    await load

    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('keeps selection empty when a retry target no longer exists', async () => {
    const manifestSession = createPersistedSession({ id: 'manifest-session' })
    const observedSelections: Array<string | undefined> = []
    const unsubscribe = useSessionStore.subscribe((state) => {
      observedSelections.push(state.selectedSessionId)
    })
    const api = createApi({
      loadAll: vi.fn().mockResolvedValue(createLoadResult([manifestSession], manifestSession.id))
    })

    try {
      await loadPersistedSessions(api, () => true, { sessionId: 'deleted-session' })
    } finally {
      unsubscribe()
    }

    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
    expect(observedSelections).toEqual([undefined])
  })

  it('keeps a newer durable pin through lazy hydration and an unrelated title save', async () => {
    const authority = createPersistedSession({
      title: 'Remote title',
      pinned: true,
      archivedAt: 3,
      revision: 2,
      createdAt: 1,
      updatedAt: 3
    })
    const write = vi.fn(async (candidate: PersistedChatSession, expectedRevision?: number) => ({
      ...candidate,
      revision: (expectedRevision ?? 0) + 1
    }))
    const main = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({ status: 'found', session: authority }),
        saveSession: write
      },
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((session, options) =>
      main.saveSession(session, options)
    )
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: authority.id,
          projectId: authority.projectId,
          title: 'Old summary title',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: authority.createdAt,
          updatedAt: 2,
          needsStartupRecovery: false
        }
      ],
      undefined
    )
    const save = createStoreSaver(createApi({ saveSession }), useSessionStore.getState())

    // This is the full-snapshot boundary used by another window's Session update event.
    useSessionStore.getState().upsertPersistedSession(authority)
    await save(useSessionStore.getState())
    expect(saveSession).not.toHaveBeenCalled()
    useSessionStore.getState().renameSession(authority.id, 'Local title edit')
    await save(useSessionStore.getState())

    expect(saveSession).toHaveBeenCalledOnce()
    expect(saveSession.mock.calls[0][0].revision).toBe(2)
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][1]).toBe(2)
    const durable = await saveSession.mock.results[0].value
    expect(durable.archivedAt).toBe(3)
    expect(durable.title).toBe('Local title edit')
    expect(durable.pinned, 'An unrelated title save must not undo the newer durable pin.').toBe(
      true
    )
  })

  it('does not invalidate a fresh archive action by saving the conflict refresh back', async () => {
    let durable = createPersistedSession({ revision: 1 })
    useSessionStore.getState().upsertPersistedSession(durable)
    const api = createApi({
      loadOne: vi.fn(async () => durable),
      saveSession: vi.fn(async (session) => {
        durable = { ...session, revision: (durable.revision ?? 0) + 1 }
        return durable
      })
    })
    const updateArchive = vi.fn(async (request: { expectedRevision: number }) => {
      if (request.expectedRevision !== durable.revision) {
        throw new SessionRevisionConflictError(request.expectedRevision, durable.revision ?? 0)
      }
      durable = { ...durable, revision: durable.revision + 1, archivedAt: 10 }
      return durable
    })
    vi.stubGlobal('window', { api: { sessions: { ...api, updateArchive } } })
    const save = createStoreSaver(api, useSessionStore.getState())
    const request = { projectId: durable.projectId, sessionId: durable.id, archived: true }
    try {
      // Another client's edit makes the first menu snapshot stale.
      durable = { ...durable, revision: 2 }
      await expect(
        useSessionStore.getState().updateSessionArchive({ ...request, expectedRevision: 1 })
      ).rejects.toThrow('Session revision conflict')

      // A newly opened menu captures the refreshed revision. Let the persistence subscriber
      // drain while it is open, as happens on a slower desktop before the user clicks Archive.
      const fresh = useSessionStore.getState().sessions[0]
      await save(useSessionStore.getState())
      await expect(
        useSessionStore.getState().updateSessionArchive({
          ...request,
          expectedRevision: fresh.revision ?? 0
        })
      ).resolves.toMatchObject({ archivedAt: 10 })
      expect(api.saveSession).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still saves local content when archive authority refreshes before the saver drains', async () => {
    const durable = createPersistedSession({ revision: 1 })
    useSessionStore.getState().upsertPersistedSession(durable)
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().appendUserMessage({
      sessionId: durable.id,
      content: 'Keep this unsaved message',
      cwd: durable.cwd,
      projectId: durable.projectId
    })
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: { ...durable, revision: 2 },
      mode: 'archive-authority'
    })
    await save(useSessionStore.getState())

    expect(api.saveSession).toHaveBeenCalledOnce()
    expect(api.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [expect.objectContaining({ content: 'Keep this unsaved message' })]
      })
    )
  })

  it.each([undefined, true])(
    'does not resave a same-client metadata receipt (context reset: %s)',
    async (branchContextResetRequired) => {
      vi.useFakeTimers()
      let durable = createPersistedSession({
        revision: 1,
        selectedComputeHosts: [],
        branchContextResetRequired,
        conversationGraph: createLinearConversationGraph({
          sessionId: 'session-1',
          messages: [],
          createdAt: 1710000000000,
          updatedAt: 1710000000000
        }),
        runtimeContext: { version: 1, revision: 1 },
        packageOrigin: {
          importId: 'import-1',
          sourceProjectId: 'source-project',
          sourceSessionId: 'source-session',
          importedAt: 1,
          manifestChecksum: 'a'.repeat(64)
        }
      })
      useSessionStore.getState().upsertPersistedSession(durable)
      const saveSession = vi.fn(async (submitted: PersistedChatSession) => {
        durable = {
          ...preserveImportedSession(durable, submitted),
          revision: (durable.revision ?? 0) + 1
        }
        // The same-client lifecycle event arrives before the invoke response, as in Electron.
        useSessionStore.getState().applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          session: durable,
          mode: 'archive-authority'
        })
        return durable
      })
      const api = createApi({ saveSession })
      const persistence = createOrderedSessionPersistence(api)
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      const unsubscribe = useSessionStore.subscribe((state) => {
        void save(state)
      })
      try {
        useSessionStore.getState().setBranchSwitchBlocked(durable.id, true)
        await vi.advanceTimersByTimeAsync(500)

        expect(saveSession).not.toHaveBeenCalled()
        await persistence.flush()
        expect(useSessionStore.getState().sessions[0].branchSwitchBlocked).toBe(true)

        useSessionStore.getState().renameSession(durable.id, 'A real local edit')
        await persistence.flush()
        expect(saveSession).toHaveBeenCalledOnce()
        expect(durable.title).toBe('A real local edit')
        expect(durable.branchContextResetRequired).toBe(branchContextResetRequired)
      } finally {
        unsubscribe()
        await vi.runAllTimersAsync()
        await persistence.flush()
        vi.useRealTimers()
      }
    }
  )

  it.each([true, false])(
    'checks a skipped retry against fresh storage (committed: %s)',
    async (committed) => {
      const original = createPersistedSession({
        revision: 1,
        runtimeTranscriptOwner: 'main',
        artifacts: [],
        filesRevision: 0
      })
      vi.stubGlobal('window', { api: { lifecycle: { claimRuntimeWriter: vi.fn() } } })
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      const desired = { ...original, title: 'Saved elsewhere', revision: 2 }
      useSessionStore.getState().upsertPersistedSession(original)
      const api = createApi({
        saveSession: vi.fn().mockRejectedValueOnce(new Error('Save response missing')),
        loadOne: vi.fn(async () => (committed ? desired : original))
      })
      const persistence = createOrderedSessionPersistence(api)
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      await expect(
        persistence.saveSession(desired, { conflictRebaseFields: ['title'] })
      ).rejects.toThrow()
      useSessionStore.getState().upsertPersistedSession(desired)
      const target = `session:${desired.id}`
      // An incoming projection makes the reader skip echoing its cached snapshot on Retry.
      const retry = save(useSessionStore.getState(), { forceTargets: new Set([target]) })
      if (committed) await expect(retry).resolves.toBeUndefined()
      else await expect(retry).rejects.toMatchObject({ code: 'session-save-unconfirmed' })
      expect(api.loadOne).toHaveBeenCalledOnce()
      expect(api.saveSession).toHaveBeenCalledOnce()
      if (committed) await expect(persistence.flush(target)).resolves.toBeUndefined()
      else await expect(persistence.flush(target)).rejects.toThrow()
    }
  )

  it('does not echo an externally hydrated session back to persistence', async () => {
    const api = createApi()
    const save = createStoreSaver(api)

    useSessionStore.getState().upsertPersistedSession(createPersistedSession())
    await save(useSessionStore.getState())

    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it.each([undefined, 100])(
    'does not echo archive authority (archivedAt=%s) back to persistence',
    async (archivedAt) => {
      const base = createPersistedSession({ revision: 42 })
      useSessionStore.getState().hydrateSessions([base])
      let durable = { ...base, revision: 43, archivedAt }
      const api = createApi({
        loadOne: vi.fn(async () => durable),
        saveSession: vi.fn(async (submitted: PersistedChatSession) => {
          if (submitted.revision !== durable.revision) {
            throw new SessionRevisionConflictError(submitted.revision ?? 0, durable.revision)
          }
          durable = {
            ...submitted,
            revision: durable.revision + 1,
            archivedAt: submitted.archivedAt
          }
          return durable
        })
      })
      const save = createStoreSaver(api, useSessionStore.getState())
      const source = useSessionStore.getState().sessions[0]

      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: durable,
        mode: 'archive-authority'
      })
      await save(useSessionStore.getState())

      expect(
        durable.revision,
        'Refreshing archive authority must not create another revision'
      ).toBe(43)
      expect(api.saveSession).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions[0].revision).toBe(43)
    }
  )

  it('still saves a local edit after refreshing archive authority', async () => {
    const base = createPersistedSession({ revision: 42 })
    useSessionStore.getState().hydrateSessions([base])
    const api = createApi({ loadOne: vi.fn(async () => ({ ...base, revision: 43 })) })
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().renameSession(base.id, 'Local edit')
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: { ...base, revision: 43 },
      mode: 'archive-authority'
    })

    expect(isExternallyHydratedSession(useSessionStore.getState().sessions[0])).toBe(false)
    await save(useSessionStore.getState())
    expect(api.saveSession).toHaveBeenCalledWith(expect.objectContaining({ title: 'Local edit' }), {
      conflictRebaseFields: ['title']
    })
  })

  it.each([false, true])(
    'persists a pin-only edit after fallback hydration (refresh=%s)',
    async (refresh) => {
      const base = createPersistedSession({ revision: 42, pinned: false })
      useSessionStore.getState().hydrateSessions([base])
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      const hydrated = useSessionStore.getState().sessions[0]
      expect(isExternallyHydratedSession(hydrated)).toBe(true)

      useSessionStore.getState().togglePinned(base.id)
      if (refresh) {
        useSessionStore.getState().applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          session: { ...base, revision: 43 },
          mode: 'archive-authority'
        })
      }
      expect(useSessionStore.getState().sessions[0]).not.toBe(hydrated)
      expect(isExternallyHydratedSession(useSessionStore.getState().sessions[0])).toBe(false)
      await save(useSessionStore.getState())

      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(api.saveSession).toHaveBeenCalledWith(expect.objectContaining({ pinned: true }), {
        conflictRebaseFields: ['pinned']
      })
      const durable = await vi.mocked(api.saveSession).mock.results[0].value
      useSessionStore.getState().hydrateSessions([durable])
      expect(useSessionStore.getState().sessions[0].pinned).toBe(true)
    }
  )

  it('does not echo archive refresh for the full session loaded with startup summaries', async () => {
    const base = createPersistedSession({ revision: 42 })
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          id: base.id,
          projectId: base.projectId!,
          title: base.title,
          number: 1,
          status: 'idle',
          presentedStatus: 'idle',
          revision: 42,
          pinned: false,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt,
          needsStartupRecovery: false
        }
      ],
      base
    )
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().applyDurableSessionProjection({
      source: useSessionStore.getState().sessions[0],
      session: { ...base, revision: 43 },
      mode: 'archive-authority'
    })
    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it.each([
    'setBranchSwitchBlocked',
    'setAgentPromptInFlight',
    'setAwaitingFirstAgentOutput',
    'finishRun'
  ] as const)('does not republish a passive window Branch after %s', async (action) => {
    const original = {
      id: 'original-prompt',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        revision: 8,
        messages: [original],
        branchContextResetRequired: true
      })
    )
    const edited = {
      ...original,
      id: 'edited-prompt',
      content: 'Edited in another window',
      createdAt: 2,
      updatedAt: 2
    }
    const reply = {
      ...original,
      id: 'remote-reply',
      role: 'agent' as const,
      content: 'Remote result',
      responseToMessageId: edited.id,
      status: 'streaming' as const,
      createdAt: 3,
      updatedAt: 3
    }
    const remoteMessages = action === 'finishRun' ? [edited, reply] : [edited]
    const remote = {
      ...base,
      revision: 9,
      branchContextResetRequired: undefined,
      messages: remoteMessages,
      status: action === 'finishRun' ? ('running' as const) : ('idle' as const),
      conversationGraph: synchronizeActiveConversationMessages(
        forkEditedConversationMessage(base.conversationGraph, original.id, 'remote-branch', 2),
        remoteMessages,
        3
      )
    }
    useSessionStore.getState().hydrateSessions([base])
    let durable: PersistedChatSession = remote
    let receiptGate: Promise<void> | undefined
    const api = createApi({
      saveSession: vi.fn(async (submitted) => {
        await receiptGate
        durable = { ...submitted, revision: (durable.revision ?? 0) + 1 }
        return durable
      })
    })
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().upsertPersistedSession(remote)
    // Receiving another client's edit retains this window's selected path and reset requirement.
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(original.content)
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
    await save(useSessionStore.getState())
    // Background persistence must not replace the other client's explicit durable selection.
    expect(durable.messages[0].content).toBe(edited.content)
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(original.content)
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)

    // Passive windows receive both transient running indicators and terminal events.
    if (action === 'finishRun') useSessionStore.getState().finishRun(base.id, undefined, edited.id)
    else useSessionStore.getState()[action](base.id, true)
    await save(useSessionStore.getState())
    expect(durable.messages[0].content).toBe(edited.content)
    if (action === 'finishRun') {
      expect(durable.status).toBe('idle')
      expect(durable.messages.find((message) => message.id === reply.id)?.status).toBe('complete')
      expect(
        durable.conversationGraph?.messages.find((message) => message.id === reply.id)?.status
      ).toBe('complete')
    } else useSessionStore.getState()[action](base.id, false)
    await save(useSessionStore.getState())
    expect(durable.messages[0].content).toBe(edited.content)

    // An explicit navigation still saves this window's chosen Branch and its reset requirement.
    useSessionStore.getState().activateMessageBranch(base.id, 'remote-branch')
    await save(useSessionStore.getState())
    const callsBeforeSelection = vi.mocked(api.saveSession).mock.calls.length
    const earlierReceipt = createDeferred<void>()
    receiptGate = earlierReceipt.promise
    useSessionStore
      .getState()
      .activateMessageBranch(base.id, base.conversationGraph.frames[0].activeBranchId)
    const firstSelectionSave = save(useSessionStore.getState())
    await vi.waitFor(() => expect(api.saveSession).toHaveBeenCalledTimes(callsBeforeSelection + 1))
    useSessionStore.getState().activateMessageBranch(base.id, 'remote-branch')
    const latestSelectionSave = save(useSessionStore.getState())
    receiptGate = undefined
    earlierReceipt.resolve()
    await Promise.all([firstSelectionSave, latestSelectionSave])
    expect(durable.messages[0].content).toBe(edited.content)
    // The older receipt must not clear the newer selection before a subsequent save coalesces it.
    useSessionStore.getState().renameSession(base.id, 'Keep my latest selection')
    await Promise.all([latestSelectionSave, save(useSessionStore.getState())])
    expect(durable.messages[0].content).toBe(edited.content)
    expect(durable.branchContextResetRequired).toBe(true)
  })

  it('retains the local root Branch when Main publishes another client selection', () => {
    const original = {
      id: 'original-prompt',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        revision: 8,
        runtimeTranscriptOwner: 'main',
        messages: [original]
      })
    )
    const revised = {
      ...original,
      id: 'revised-prompt',
      content: 'Revised prompt',
      createdAt: 2,
      updatedAt: 2
    }
    const revisedGraph = synchronizeActiveConversationMessages(
      forkEditedConversationMessage(base.conversationGraph, original.id, 'revised-branch', 2),
      [revised],
      2
    )
    const local = {
      ...base,
      revision: 9,
      messages: [revised],
      conversationGraph: revisedGraph,
      updatedAt: 2
    }
    const remote = {
      ...local,
      revision: 10,
      title: 'Remote branch selected',
      messages: [original],
      conversationGraph: activateConversationBranch(
        revisedGraph,
        base.conversationGraph.frames[0].activeBranchId
      ),
      updatedAt: 3
    }
    useSessionStore.getState().hydrateSessions([local])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: remote,
      mode: 'runtime-transcript-authority'
    })

    const projected = useSessionStore.getState().sessions[0]
    expect(projected.title).toBe(remote.title)
    expect(projected.messages[0].content).toBe(revised.content)
    expect(projected.conversationGraph?.messages.map(({ id }) => id)).toEqual(
      expect.arrayContaining([original.id, revised.id])
    )
  })

  it('persists explicit descendant navigation after another client selects a root revision', async () => {
    const rootPrompt = {
      id: 'root-prompt',
      role: 'user' as const,
      content: 'Root prompt',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const linear = materializeSessionConversationGraph(
      createPersistedSession({ revision: 8, messages: [rootPrompt] })
    )
    const childPrompt = { ...rootPrompt, id: 'child-prompt', content: 'Child prompt' }
    const graph = structuredClone(linear.conversationGraph)
    graph.frames.push({
      id: 'child-frame',
      parentFrameId: graph.rootFrameId,
      originMessageId: rootPrompt.id,
      originBindingState: 'validated',
      kind: 'delegate',
      status: 'completed',
      activeBranchId: 'child-original',
      createdAt: 1,
      completedAt: 2
    })
    graph.branches.push({
      id: 'child-original',
      agentFrameId: 'child-frame',
      headMessageId: childPrompt.id,
      createdAt: 1,
      updatedAt: 2
    })
    graph.messages.push({
      ...childPrompt,
      agentFrameId: 'child-frame',
      introducedOnBranchId: 'child-original'
    })
    graph.activeFrameId = 'child-frame'
    const childEdit = { ...childPrompt, id: 'child-edited-prompt', content: 'Edited child prompt' }
    const childGraph = synchronizeActiveConversationMessages(
      forkEditedConversationMessage(graph, childPrompt.id, 'child-edited', 3),
      [childEdit],
      3
    )
    const base = {
      ...linear,
      conversationGraph: activateConversationBranch(childGraph, 'child-original'),
      messages: [childPrompt]
    }
    const rootEdit = { ...rootPrompt, id: 'root-edited-prompt', content: 'Remote root edit' }
    const remote = {
      ...linear,
      revision: 9,
      messages: [rootEdit],
      conversationGraph: synchronizeActiveConversationMessages(
        forkEditedConversationMessage(
          { ...childGraph, activeFrameId: graph.rootFrameId },
          rootPrompt.id,
          'root-edited',
          4
        ),
        [rootEdit],
        4
      )
    }
    useSessionStore.getState().hydrateSessions([base])
    let durable: PersistedChatSession = remote
    const api = createApi({
      saveSession: vi.fn(async (submitted) => {
        durable = { ...submitted, revision: (durable.revision ?? 0) + 1 }
        return durable
      })
    })
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().upsertPersistedSession(remote)
    await save(useSessionStore.getState())
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(childEdit.content)
    expect(api.saveSession).not.toHaveBeenCalled()
    useSessionStore.getState().activateMessageBranch(base.id, 'child-original')
    await save(useSessionStore.getState())
    expect(durable.messages[0].content).toBe(childPrompt.content)
    expect(durable.conversationGraph?.activeFrameId).toBe('child-frame')
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(childPrompt.content)
    useSessionStore.getState().hydrateSessions([durable])
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(childPrompt.content)
  })

  it.each(['queued', 'in-flight'] as const)(
    'preserves a remote Branch created while a passive save is %s',
    async (phase) => {
      const original = {
        id: 'original-prompt',
        role: 'user' as const,
        content: 'Original prompt',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
      const base = materializeSessionConversationGraph(
        createPersistedSession({ revision: 8, messages: [original] })
      )
      const edited = { ...original, id: 'remote-prompt', content: 'Latest remote edit' }
      const remote = {
        ...base,
        revision: 9,
        messages: [edited],
        conversationGraph: synchronizeActiveConversationMessages(
          forkEditedConversationMessage(base.conversationGraph, original.id, 'remote-branch', 2),
          [edited],
          2
        )
      }
      useSessionStore.getState().hydrateSessions([base])
      let durable: PersistedChatSession = base
      const blocker = createDeferred<PersistedChatSession>()
      const inFlight = createDeferred<void>()
      const api = createApi({
        loadOne: vi.fn(async () => durable),
        saveSession: vi.fn(async (submitted) => {
          if (phase === 'in-flight') await inFlight.promise
          if (submitted.revision !== durable.revision) {
            throw new SessionRevisionConflictError(submitted.revision ?? 0, durable.revision ?? 0)
          }
          durable = { ...submitted, revision: (durable.revision ?? 0) + 1 }
          return durable
        })
      })
      const persistence = createOrderedSessionPersistence(api)
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      const blocked =
        phase === 'queued'
          ? persistence.saveLatestSession('session:other-session', () => blocker.promise)
          : Promise.resolve()
      await flushMicrotasks()
      // A terminal runtime event queues the old graph before another client's edit arrives.
      useSessionStore.getState().finishRun(base.id)
      const queued = save(useSessionStore.getState())
      await flushMicrotasks()
      if (phase === 'in-flight') expect(api.saveSession).toHaveBeenCalledOnce()
      durable = remote
      useSessionStore.getState().upsertPersistedSession(remote)
      await save(useSessionStore.getState())
      blocker.resolve(createPersistedSession({ id: 'other-session' }))
      inFlight.resolve()
      await Promise.all([blocked, queued])
      expect(durable.messages[0].content).toBe(edited.content)
      expect(durable.conversationGraph?.messages.map((message) => message.id)).toContain(edited.id)
      expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(original.content)
    }
  )

  it.each(['terminal', 'archived'] as const)(
    'retains a new run until an authoritative %s snapshot can settle it',
    (completion) => {
      const original = {
        id: 'original-prompt',
        role: 'user' as const,
        content: 'Original prompt',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
      const base = materializeSessionConversationGraph(
        createPersistedSession({ revision: 8, messages: [original] })
      )
      useSessionStore.getState().hydrateSessions([base])
      useSessionStore.getState().truncateSessionFromMessage(base.id, original.id)
      const appended = useSessionStore.getState().appendUserMessage({
        sessionId: base.id,
        messageId: 'edited-prompt',
        content: 'Unsaved edit',
        cwd: base.cwd,
        projectId: base.projectId
      })!
      const source = useSessionStore.getState().sessions[0]
      expect(source.activeRun?.promptMessageId).toBe(appended.messageId)
      // Another window completes a save captured before this client appended the edited prompt.
      useSessionStore.getState().upsertPersistedSession({ ...base, revision: 9 })
      const merged = useSessionStore.getState().sessions[0]
      expect(merged.messages[0].content).toBe('Unsaved edit')
      expect(merged.activeRun).toBe(source.activeRun)
      expect(merged.status).toBe('running')

      // A terminal snapshot can acknowledge a prompt outside its flat selected transcript.
      // An archive also remains authoritative even when it predates this pending prompt.
      useSessionStore.getState().upsertPersistedSession(
        completion === 'terminal'
          ? {
              ...toPersistedSession(merged),
              conversationGraph: activateConversationBranch(
                merged.conversationGraph!,
                base.conversationGraph.frames[0].activeBranchId
              ),
              messages: base.messages,
              revision: 10,
              status: 'idle',
              activeRun: undefined
            }
          : { ...base, revision: 10, archivedAt: Date.now() }
      )
      expect(useSessionStore.getState().sessions[0].activeRun).toBeUndefined()
      expect(useSessionStore.getState().sessions[0].status).toBe('idle')
    }
  )

  it('still saves an unsaved title on an externally hydrated archive projection', async () => {
    const base = createPersistedSession({ revision: 42 })
    useSessionStore.getState().hydrateSessions([base])
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().renameSession(base.id, 'Local edit')
    useSessionStore.getState().upsertPersistedSession({ ...base, revision: 43 })
    const source = useSessionStore.getState().sessions[0]
    expect(isExternallyHydratedSession(source)).toBe(true)
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: { ...base, revision: 44 },
      mode: 'archive-authority'
    })
    await save(useSessionStore.getState())
    expect(api.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Local edit', revision: 44 }),
      { conflictRebaseFields: ['title'] }
    )
  })

  it.each([undefined, 'main'] as const)(
    'retains newer authority while persisting a context reset from a delayed archive receipt (owner=%s)',
    async (runtimeTranscriptOwner) => {
      const base = createPersistedSession({ revision: 43, runtimeTranscriptOwner })
      useSessionStore.getState().hydrateSessions([base])
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      const source = useSessionStore.getState().sessions[0]
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: { ...base, revision: 42, archivedAt: 100, branchContextResetRequired: true },
        mode: 'archive-authority'
      })
      const projected = useSessionStore.getState().sessions[0]
      expect(projected.archivedAt).toBeUndefined()
      expect(getExternallyHydratedSessionAuthority(projected)?.revision).toBe(43)
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledWith(
        expect.objectContaining({ revision: 43, branchContextResetRequired: true })
      )
    }
  )

  it('honors a forced save after archive authority refresh', async () => {
    const base = createPersistedSession({ revision: 42 })
    useSessionStore.getState().hydrateSessions([base])
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: { ...base, revision: 43 },
      mode: 'archive-authority'
    })
    await save(useSessionStore.getState(), { forceTargets: new Set(['session:session-1']) })
    expect(api.saveSession).toHaveBeenCalledWith(expect.objectContaining({ revision: 43 }))
  })

  it('keeps a refreshed archive retry valid when the persistence subscriber observes it', async () => {
    const base = createPersistedSession({ revision: 3 })
    let durable = { ...base, revision: 4 }
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (submitted) => {
      if (submitted.revision !== durable.revision)
        throw new SessionRevisionConflictError(submitted.revision ?? 0, durable.revision)
      durable = { ...submitted, revision: durable.revision + 1 }
      return durable
    })
    const loadOne = vi.fn(async () => durable)
    const updateArchive = vi.fn(async (request: { expectedRevision: number }) => {
      if (request.expectedRevision !== durable.revision)
        throw new SessionRevisionConflictError(request.expectedRevision, durable.revision)
      durable = { ...durable, revision: durable.revision + 1, archivedAt: 10 }
      return durable
    })
    vi.stubGlobal('window', { api: { sessions: { updateArchive, loadOne } } })
    try {
      useSessionStore.getState().hydrateSessions([base])
      const save = createStoreSaver(createApi({ saveSession, loadOne }), useSessionStore.getState())
      const request = { projectId: base.projectId, sessionId: base.id, archived: true }
      await expect(
        useSessionStore.getState().updateSessionArchive({ ...request, expectedRevision: 3 })
      ).rejects.toThrow('Session revision conflict')

      // The fresh menu captures the refreshed authority. A persistence observation must not write
      // that authority back and invalidate the new user action before it reaches Main.
      const refreshed = useSessionStore.getState().sessions[0]
      expect(refreshed.revision).toBe(4)
      await save(useSessionStore.getState())
      await expect(
        useSessionStore.getState().updateSessionArchive({
          ...request,
          expectedRevision: refreshed.revision!
        })
      ).resolves.toMatchObject({ archivedAt: 10, revision: 5 })
      expect(saveSession).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('saves only the session whose reference changed', async () => {
    const api = createApi()
    const save = createStoreSaver(api)

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })

    await save(useSessionStore.getState())

    expect(api.saveSession).toHaveBeenCalledTimes(1)
    expect(api.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'session-1', projectId: 'project-a' })
    )
  })

  it.each([false, true])(
    'persists identity-stable streaming text after hydration=%s',
    async (hydrate) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Stream a response',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'session-1',
        streamId: 'assistant-1',
        eventId: 'event-1',
        content: 'Hello'
      })
      if (hydrate) {
        useSessionStore
          .getState()
          .hydrateSessions([toPersistedSession(useSessionStore.getState().sessions[0])])
      }
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())

      // Pure text-growth ticks hold the new text in the streaming slice only; the Session object,
      // its messages array, and the saver's identity diff all stay unchanged.
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'session-1',
        streamId: 'assistant-1',
        eventId: 'event-2',
        content: ' world'
      })
      const state = useSessionStore.getState()
      expect(state.sessions[0].messages.at(-1)?.content).toBe('Hello')
      await save(state)

      expect(api.saveSession).toHaveBeenCalledTimes(1)
      const persisted = vi.mocked(api.saveSession).mock.calls[0][0]
      expect(persisted.messages.find((message) => message.role === 'agent')).toMatchObject({
        content: 'Hello world',
        eventIds: ['event-1', 'event-2']
      })

      // A crash after the turn ends must still find the complete terminal Message on disk.
      useSessionStore.getState().finishRun('session-1')
      await save(useSessionStore.getState())
      const terminal = vi.mocked(api.saveSession).mock.calls.at(-1)![0]
      expect(terminal.messages.find((message) => message.role === 'agent')).toMatchObject({
        content: 'Hello world',
        status: 'complete',
        eventIds: ['event-1', 'event-2']
      })
    }
  )

  describe('Main-owned transcript observations', () => {
    const hydrateMainStream = (): PersistedChatSession => {
      const base = {
        ...createCompletedTaskReplyConflict().submitted,
        runtimeTranscriptOwner: 'main' as const
      }
      useSessionStore.getState().hydrateSessions([base])
      return base
    }

    const appendChunk = (): void => {
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'session-1',
        streamId: 'provider-stream',
        eventId: 'next-runtime-event',
        content: ' more output'
      })
    }

    it('does not echo streaming text or a Main receipt back as a snapshot', async () => {
      const base = hydrateMainStream()
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      const source = useSessionStore.getState().sessions[0]
      appendChunk()
      expect(useSessionStore.getState().sessions[0]).toBe(source)
      const streamed = toPersistedSession(source, useSessionStore.getState().streamingMessages)
      expect(streamed.messages.at(-1)?.content).toBe('Same runtime reply more output')
      await save(useSessionStore.getState())
      expect(api.saveSession).not.toHaveBeenCalled()

      const durable = materializeSessionConversationGraph({
        ...streamed,
        // Main appends its reply to the durable prompt, not to the renderer's temporary reply.
        conversationGraph: createCompletedTaskReplyConflict().base.conversationGraph,
        revision: (base.revision ?? 0) + 1,
        updatedAt: Date.now() + 1,
        status: 'idle',
        activeRun: undefined,
        runtimeTranscriptLastRun: base.activeRun,
        messages: streamed.messages.map((message) =>
          message.role === 'agent'
            ? { ...message, id: 'durable-reply', streamId: undefined, status: 'complete' }
            : message
        )
      })
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: durable,
        mode: 'runtime-transcript-authority'
      })
      expect(useSessionStore.getState().streamingMessages).toEqual({})
      expect(useSessionStore.getState().sessions[0].messages.at(-1)).toMatchObject({
        content: 'Same runtime reply more output',
        status: 'complete'
      })
      await save(useSessionStore.getState())
      expect(api.saveSession).not.toHaveBeenCalled()
    })

    it.each([
      'title',
      'permissionProfile',
      'autoReviewEnabled',
      'memoryEnabled',
      'agentConfiguration',
      'pinned'
    ] as const)('still saves the user preference %s', async (field) => {
      hydrateMainStream()
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      const store = useSessionStore.getState()
      switch (field) {
        case 'title':
          store.renameSession('session-1', 'User title')
          break
        case 'permissionProfile':
          store.setPermissionProfile('session-1', 'full')
          break
        case 'autoReviewEnabled':
          store.setAutoReviewEnabled('session-1', true)
          break
        case 'memoryEnabled':
          store.setMemoryEnabled('session-1', true)
          break
        case 'agentConfiguration':
          store.setAgentConfiguration('session-1', {
            providerId: 'test-provider',
            model: 'test-model',
            reasoningEffort: 'high'
          })
          break
        case 'pinned':
          store.togglePinned('session-1')
      }
      const edited = useSessionStore.getState().sessions[0]
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(api.saveSession).toHaveBeenCalledWith(
        expect.objectContaining({ [field]: edited[field] }),
        { conflictRebaseFields: [field] }
      )
    })

    it('preserves a queued preference edit when later chunks contain no new user intent', async () => {
      hydrateMainStream()
      const api = createApi()
      const persistence = createOrderedSessionPersistence(api)
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      const blocker = createDeferred<PersistedChatSession>()
      const blocked = persistence.saveLatestSession('session:other-session', () => blocker.promise)
      await flushMicrotasks()
      useSessionStore.getState().setMemoryEnabled('session-1', true)
      const editedSave = save(useSessionStore.getState())
      appendChunk()
      const observedSave = save(useSessionStore.getState())
      expect(api.saveSession).not.toHaveBeenCalled()
      blocker.resolve(createPersistedSession({ id: 'other-session' }))
      await Promise.all([blocked, editedSave, observedSave])
      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(api.saveSession).toHaveBeenCalledWith(
        expect.objectContaining({ memoryEnabled: true }),
        {
          conflictRebaseFields: ['memoryEnabled']
        }
      )
      expect(useSessionStore.getState().sessions[0].memoryEnabled).toBe(true)
    })

    it('still saves a cleared context reset', async () => {
      const base = hydrateMainStream()
      useSessionStore.getState().hydrateSessions([{ ...base, branchContextResetRequired: true }])
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      useSessionStore.getState().clearBranchContextReset('session-1')
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(vi.mocked(api.saveSession).mock.calls[0][0].branchContextResetRequired).toBeUndefined()
    })

    it('still saves explicit branch selection', async () => {
      const base = {
        ...createCompletedTaskReplyConflict().latest,
        runtimeTranscriptOwner: 'main' as const
      }
      const graph = forkEditedConversationMessage(
        base.conversationGraph!,
        'cli-prompt',
        'edited-branch',
        4
      )
      useSessionStore
        .getState()
        .hydrateSessions([
          { ...base, conversationGraph: graph, messages: resolveActiveConversationMessages(graph) }
        ])
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      const originalBranchId = base.conversationGraph!.frames[0].activeBranchId
      useSessionStore.getState().activateMessageBranch('session-1', originalBranchId)
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(
        vi.mocked(api.saveSession).mock.calls[0][0].conversationGraph?.frames[0].activeBranchId
      ).toBe(originalBranchId)
    })

    it('still honors a forced transcript save', async () => {
      hydrateMainStream()
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      appendChunk()
      await save(useSessionStore.getState(), { forceTargets: new Set(['session:session-1']) })
      expect(api.saveSession).toHaveBeenCalledOnce()
      expect(vi.mocked(api.saveSession).mock.calls[0][0].messages.at(-1)?.content).toBe(
        'Same runtime reply more output'
      )
    })

    it.each(['current', 'acknowledged'] as const)(
      'requires Main ownership of both snapshots when only %s is Main-owned',
      async (mainOwned) => {
        const base = hydrateMainStream()
        if (mainOwned === 'current') {
          useSessionStore
            .getState()
            .hydrateSessions([{ ...base, runtimeTranscriptOwner: undefined }])
        }
        const api = createApi()
        const save = createStoreSaver(api, useSessionStore.getState())
        useSessionStore.setState((state) => ({
          sessions: state.sessions.map((session) => ({
            ...session,
            runtimeTranscriptOwner: mainOwned === 'current' ? 'main' : undefined
          }))
        }))
        appendChunk()
        await save(useSessionStore.getState())
        expect(api.saveSession).toHaveBeenCalledOnce()
        expect(vi.mocked(api.saveSession).mock.calls[0][0].messages.at(-1)?.content).toBe(
          'Same runtime reply more output'
        )
      }
    )
  })

  it('reports only changed safe fields for stale-graph conflict rebasing', async () => {
    const persisted = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        title: 'Original',
        pinned: false,
        messages: [
          {
            id: 'stale-message',
            role: 'user',
            content: 'Stale graph',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    )
    const durable = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        title: 'Local rename',
        pinned: true,
        messages: [
          {
            id: 'durable-message',
            role: 'agent',
            content: 'Artifact finalized',
            status: 'complete',
            eventIds: [],
            createdAt: 2,
            updatedAt: 2
          }
        ],
        updatedAt: 2
      })
    )
    useSessionStore.getState().hydrateSessions([persisted])
    const api = createApi({ saveSession: vi.fn().mockResolvedValue(durable) })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'Local rename')
    useSessionStore.getState().togglePinned('session-1')
    await save(useSessionStore.getState())

    expect(api.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Local rename', pinned: true }),
      { conflictRebaseFields: ['title', 'pinned'] }
    )
    expect(useSessionStore.getState().sessions[0].messages).toEqual(durable.messages)
    expect(useSessionStore.getState().sessions[0].conversationGraph).toEqual(
      durable.conversationGraph
    )
  })

  it('preserves first-output waiting when a durable conflict projection replaces the session', async () => {
    const persisted = createPersistedSession({
      projectId: 'project-a',
      title: 'Original'
    })
    const durable = createPersistedSession({
      projectId: 'project-a',
      title: 'Local rename',
      updatedAt: persisted.updatedAt + 1
    })
    useSessionStore.getState().hydrateSessions([persisted])
    const api = createApi({ saveSession: vi.fn().mockResolvedValue(durable) })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'Local rename')
    useSessionStore.getState().setAwaitingFirstAgentOutput('session-1', true)
    await save(useSessionStore.getState())

    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBe(true)
  })

  it.each([undefined, 'main'] as const)(
    'retains safe-field rebase intent for a forced retry after a failed write (owner=%s)',
    async (runtimeTranscriptOwner) => {
      const persisted = createPersistedSession({
        projectId: 'project-a',
        title: 'Original',
        runtimeTranscriptOwner
      })
      useSessionStore.getState().hydrateSessions([persisted])
      const saveSession = vi
        .fn()
        .mockRejectedValueOnce(new Error('database busy'))
        .mockImplementation(async (session: PersistedChatSession) => session)
      const failedFields = new Map<string, readonly ['title']>()
      const api = createApi({ saveSession })
      const save = createStoreSaver(api, useSessionStore.getState(), {
        onFailure: (target, _error, context) => {
          if (context.conflictRebaseFields?.includes('title')) {
            failedFields.set(target, ['title'])
          }
        }
      })

      useSessionStore.getState().renameSession('session-1', 'Local rename')
      const state = useSessionStore.getState()
      await expect(save(state)).rejects.toThrow('database busy')
      await save(state, {
        forceTargets: new Set(['session:session-1']),
        conflictRebaseFieldsByTarget: failedFields
      })

      expect(saveSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: 'Local rename' }),
        { conflictRebaseFields: ['title'] }
      )
    }
  )

  it('recovers a forced revision conflict without re-entering the ordered save queue', async () => {
    const persisted = materializeSessionConversationGraph(
      createPersistedSession({ projectId: 'project-a', revision: 1, title: 'Original' })
    )
    useSessionStore.getState().hydrateSessions([persisted])
    const durableBase = toPersistedSession(useSessionStore.getState().sessions[0])
    const remoteMessage = {
      id: 'remote-message',
      role: 'agent' as const,
      content: 'Saved in another window',
      status: 'complete' as const,
      eventIds: [],
      createdAt: persisted.updatedAt + 1,
      updatedAt: persisted.updatedAt + 1
    }
    const authoritative = materializeSessionConversationGraph({
      ...durableBase,
      revision: 2,
      messages: [remoteMessage],
      updatedAt: persisted.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(1, 2))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 3 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'Local rename')
    await expect(
      save(useSessionStore.getState(), {
        forceTargets: new Set(['session:session-1'])
      })
    ).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1]).toEqual([
      expect.objectContaining({ revision: 2, title: 'Local rename' }),
      { conflictRebaseFields: ['title'] }
    ])
    expect(useSessionStore.getState().sessions[0].messages).toEqual([remoteMessage])
    expect(useSessionStore.getState().sessions[0].conversationGraph?.messages).toEqual([
      expect.objectContaining(remoteMessage)
    ])
  })

  it('keeps latest Main-owned Plan history when rebasing a revision conflict', async () => {
    const baseHistory = createHistoricalPlan('plan-a', 1)
    const localHistory = createHistoricalPlan('renderer-plan', 2)
    const mainHistory = createHistoricalPlan('plan-a', 3)
    const base = createPersistedSession({ revision: 1, planHistoryProjections: [baseHistory] })
    const latest = createPersistedSession({
      ...base,
      revision: 2,
      planHistoryProjections: [mainHistory],
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(1, 2))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 3 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(latest),
      saveSession
    })
    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        title: 'Local edit',
        planHistoryProjections: [localHistory]
      }))
    }))

    await expect(
      save(useSessionStore.getState(), { forceTargets: new Set(['session:session-1']) })
    ).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 2,
      title: 'Local edit',
      planHistoryProjections: [mainHistory]
    })
  })

  it('does not persist unbound pending sessions', async () => {
    const api = createApi()
    const save = createStoreSaver(api)

    useSessionStore.getState().appendPendingUserMessage({
      content: 'Save after ACP creates the session',
      cwd: '/workspace/project'
    })

    await save(useSessionStore.getState())

    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it('does not overwrite the last durable graph after terminal graph synchronization fails', async () => {
    const api = createApi()
    useSessionStore
      .getState()
      .hydrateSessions([createPersistedSession({ id: 'session-1', projectId: 'project-a' })])
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1'
          ? {
              ...session,
              status: 'error',
              error: 'Conversation history could not be finalized safely.',
              conversationGraphSyncBlocked: true
            }
          : session
      )
    }))

    await save(useSessionStore.getState())

    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it('waits for staged uploads to acquire an immutable Version before saving the Session', async () => {
    const api = createApi()
    const save = createStoreSaver(api)
    const appended = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Analyze this upload',
      cwd: '/workspace/project',
      projectId: 'project-a',
      attachments: [
        {
          id: 'upload-1',
          sessionId: '.pending',
          name: 'sample.csv',
          originalName: 'sample.csv',
          path: '/data/uploads/default-project/.pending/sample.csv',
          mimeType: 'text/csv',
          size: 12
        }
      ]
    })

    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()

    useSessionStore.getState().replaceMessageUploads({
      sessionId: 'session-1',
      messageId: appended?.messageId ?? '',
      uploads: [
        {
          id: 'upload-1',
          versionId: 'upload-version-1',
          versionNumber: 1,
          sessionId: 'session-1',
          name: 'sample.csv',
          originalName: 'sample.csv',
          mimeType: 'text/csv',
          size: 12,
          sha256: 'abc123'
        }
      ]
    })

    await save(useSessionStore.getState())
    expect(api.saveSession).toHaveBeenCalledOnce()
    expect(api.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            uploads: [expect.objectContaining({ versionId: 'upload-version-1' })]
          })
        ]
      })
    )
  })

  it('applies the path-free durable projection returned by a live save to the originating store', async () => {
    const legacyPath = '/data/uploads/default-project/session-1/legacy.csv'
    const legacySession = createPersistedSession({
      projectId: 'project-a',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Analyze this upload',
          status: 'complete',
          eventIds: [],
          uploads: [
            {
              id: 'upload-1',
              sessionId: 'session-1',
              name: 'legacy.csv',
              originalName: 'legacy.csv',
              path: legacyPath,
              size: 12
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([legacySession])
    const saveSession = vi.fn(async (submitted: PersistedChatSession) => {
      const durable = structuredClone(submitted)
      const versionedUpload = {
        id: 'upload-1',
        versionId: 'upload-version-1',
        versionNumber: 1,
        sessionId: 'session-1',
        name: 'legacy.csv',
        originalName: 'legacy.csv',
        size: 12,
        sha256: 'a'.repeat(64)
      }
      durable.messages[0].uploads = [versionedUpload]
      const graphMessage = durable.conversationGraph?.messages.find(
        (message) => message.id === 'message-1'
      )
      if (graphMessage) graphMessage.uploads = [versionedUpload]
      return durable
    })
    const save = createStoreSaver(createApi({ saveSession }), useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'Persist upgraded upload')
    await save(useSessionStore.getState())

    const stored = useSessionStore.getState().sessions[0]
    const upload = stored.messages[0].uploads?.[0]
    expect(upload).toMatchObject({ id: 'upload-1', versionId: 'upload-version-1' })
    expect(upload).not.toHaveProperty('path')
    expect(toRuntimeUploadedAttachment(upload!, stored.projectId).path).toBe(
      'upload-version:project-a/session-1/upload-1/upload-version-1'
    )
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('keeps the readable legacy projection in the live store when durable propagation fails', async () => {
    const legacyPath = '/data/uploads/default-project/session-1/legacy.csv'
    useSessionStore.getState().hydrateSessions([
      createPersistedSession({
        projectId: 'project-a',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'Analyze this upload',
            status: 'complete',
            eventIds: [],
            uploads: [
              {
                id: 'upload-1',
                sessionId: 'session-1',
                name: 'legacy.csv',
                originalName: 'legacy.csv',
                path: legacyPath,
                size: 12
              }
            ],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    ])
    const save = createStoreSaver(
      createApi({ saveSession: vi.fn().mockRejectedValue(new Error('IPC propagation failed')) }),
      useSessionStore.getState()
    )

    useSessionStore.getState().renameSession('session-1', 'Save will fail')
    await expect(save(useSessionStore.getState())).rejects.toThrow('IPC propagation failed')

    const upload = useSessionStore.getState().sessions[0].messages[0].uploads?.[0]
    expect(upload).toMatchObject({ path: legacyPath })
    expect(upload).not.toHaveProperty('versionId')
  })

  it('merges a delayed durable Upload identity without overwriting a newer live message', () => {
    const legacyPath = '/data/uploads/default-project/session-1/legacy.csv'
    const persisted = createPersistedSession({
      projectId: 'project-a',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Analyze this upload',
          status: 'complete',
          eventIds: [],
          uploads: [
            {
              id: 'upload-1',
              sessionId: 'session-1',
              name: 'legacy.csv',
              originalName: 'legacy.csv',
              path: legacyPath,
              size: 12
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([persisted])
    const source = useSessionStore.getState().sessions[0]
    const durable = structuredClone(persisted)
    durable.messages[0].uploads = [
      {
        id: 'upload-1',
        versionId: 'upload-version-1',
        versionNumber: 1,
        sessionId: 'session-1',
        name: 'legacy.csv',
        originalName: 'legacy.csv',
        size: 12,
        sha256: 'a'.repeat(64)
      }
    ]

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Newer live message',
      projectId: 'project-a'
    })
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: durable,
      mode: 'replace-persisted-if-current'
    })

    const projected = useSessionStore.getState().sessions[0]
    expect(projected.messages.map((message) => message.content)).toEqual([
      'Analyze this upload',
      'Newer live message'
    ])
    expect(projected.messages[0].uploads?.[0]).toMatchObject({
      versionId: 'upload-version-1'
    })
    expect(
      projected.conversationGraph?.messages.find((message) => message.id === 'message-1')
        ?.uploads?.[0]
    ).toMatchObject({ versionId: 'upload-version-1' })
    expect(isExternallyHydratedSession(projected)).toBe(true)
  })

  it('accepts an equal-revision Upload Version from another lifecycle client', () => {
    const persisted = createPersistedSession({
      projectId: 'project-a',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Analyze this upload',
          status: 'complete',
          eventIds: [],
          uploads: [
            {
              id: 'upload-1',
              sessionId: 'session-1',
              name: 'legacy.csv',
              originalName: 'legacy.csv',
              path: '/data/uploads/default-project/session-1/legacy.csv',
              size: 12
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([persisted])
    const durable = structuredClone(persisted)
    durable.messages[0].uploads = [
      {
        id: 'upload-1',
        versionId: 'upload-version-1',
        versionNumber: 1,
        sessionId: 'session-1',
        name: 'legacy.csv',
        originalName: 'legacy.csv',
        size: 12,
        sha256: 'a'.repeat(64)
      }
    ]

    useSessionStore.getState().upsertPersistedSession(durable)

    expect(useSessionStore.getState().sessions[0].messages[0].uploads?.[0]).toMatchObject({
      versionId: 'upload-version-1'
    })
  })

  it('does not infer durable deletion from sessions removed from the store', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })

    const api = createApi()
    // Baseline snapshot already contains session-1, so the next diff sees its removal.
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().deleteSession('session-1')

    await save(useSessionStore.getState())

    expect(api.deleteSession).not.toHaveBeenCalled()
  })

  it('writes the manifest when the selection changes to a persisted session', async () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })

    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-2',
      content: 'Second',
      cwd: '/workspace/project',
      projectId: 'project-b'
    })

    await save(useSessionStore.getState())

    expect(api.saveManifest).toHaveBeenCalledWith({
      lastSessionId: 'session-2'
    })
  })

  it('queues writes so later snapshots do not resolve before earlier ones', async () => {
    const firstSave = createDeferred<PersistedChatSession>()
    const secondSave = createDeferred<PersistedChatSession>()
    const saveSession = vi
      .fn()
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(secondSave.promise)
    const api = createApi({ saveSession })

    // Select a session first so the baseline already knows the selection; later saves only change
    // content, keeping the queue free of interleaved manifest writes for this ordering assertion.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Second',
      cwd: '/workspace/project'
    })
    void save(useSessionStore.getState())
    await flushMicrotasks()
    expect(saveSession).toHaveBeenCalledTimes(1)

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Third',
      cwd: '/workspace/project'
    })
    void save(useSessionStore.getState())

    await flushMicrotasks()
    expect(saveSession).toHaveBeenCalledTimes(1)

    firstSave.resolve(saveSession.mock.calls[0][0])
    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledTimes(2))

    secondSave.resolve(saveSession.mock.calls[1][0])
    await flushMicrotasks()
  })

  it('does not attach later conversation commands to an older queued Session snapshot', async () => {
    resetSessionConversationIntentsForTests()
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'First turn',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    let durable: PersistedChatSession = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 5,
        runtimeTranscriptOwner: 'main',
        messages: [prompt],
        updatedAt: 2
      })
    )
    const main = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({ status: 'found', session: durable }),
        saveSession: async (candidate) => {
          durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
          return durable
        }
      },
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const manifest = createDeferred<void>()
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((submitted, options) =>
      main.saveSession(submitted, sanitizeRendererSaveSessionOptions(options, submitted))
    )
    const persistence = createOrderedSessionPersistence(
      createApi({ saveManifest: vi.fn(() => manifest.promise), saveSession })
    )
    useSessionStore.getState().hydrateSessions([durable])

    const blocking = persistence.saveManifest({ lastSessionId: durable.id })
    const queued = persistence.saveSessionWithRecovery(
      structuredClone(durable),
      undefined,
      (error) => Promise.reject(error)
    )
    useSessionStore.getState().appendUserMessage({
      sessionId: durable.id,
      content: 'Second turn'
    })
    expect(pendingSessionConversationCommands(durable.id)).toHaveLength(2)
    manifest.resolve()

    try {
      await blocking
      await queued
      expect(saveSession.mock.calls[0]?.[1]?.conversationCommands).toBeUndefined()
    } finally {
      resetSessionConversationIntentsForTests()
    }
  })

  it('retains captured conversation commands when a recovery retry adds save options', async () => {
    resetSessionConversationIntentsForTests()
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'First turn',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const durable = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 5,
        runtimeTranscriptOwner: 'main',
        messages: [prompt],
        updatedAt: 2
      })
    )
    useSessionStore.getState().hydrateSessions([durable])
    useSessionStore.getState().appendUserMessage({
      sessionId: durable.id,
      content: 'Second turn'
    })
    const submitted = toPersistedSession(useSessionStore.getState().sessions[0])
    const conflict = new SessionRevisionConflictError(5, 6)
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(conflict)
      .mockImplementationOnce(async (candidate) => ({ ...candidate, revision: 7 }))
    const persistence = createOrderedSessionPersistence(createApi({ saveSession }))

    try {
      await persistence.saveSessionWithRecovery(
        submitted,
        undefined,
        async (error, rejected, retry) => {
          expect(error).toBe(conflict)
          return retry(rejected, { conflictRebaseFields: ['title'] })
        }
      )

      expect(saveSession).toHaveBeenCalledTimes(2)
      const firstCommandIds =
        saveSession.mock.calls[0]?.[1]?.conversationCommands?.map(({ id }) => id) ?? []
      const retryCommandIds =
        saveSession.mock.calls[1]?.[1]?.conversationCommands?.map(({ id }) => id) ?? []
      expect(firstCommandIds).toHaveLength(2)
      expect(retryCommandIds).toEqual(firstCommandIds)
      expect(saveSession.mock.calls[1]?.[1]?.conflictRebaseFields).toEqual(['title'])
      expect(saveSession.mock.calls[1]?.[1]?.conversationCommands?.map(({ kind }) => kind)).toEqual(
        ['append-user', 'start-run']
      )
    } finally {
      resetSessionConversationIntentsForTests()
    }
  })

  it('coalesces backpressured Store writes to the latest Session snapshot', async () => {
    const firstSave = createDeferred<void>()
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (submitted) => {
      if (submitted.title === 'First queued') await firstSave.promise
      return submitted
    })
    const api = createApi({ saveSession })

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'First queued')
    const first = save(useSessionStore.getState())
    await flushMicrotasks()

    useSessionStore.getState().renameSession('session-1', 'Latest')
    const renamed = save(useSessionStore.getState())
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Keep only this pending snapshot',
      cwd: '/workspace/project'
    })
    const latest = save(useSessionStore.getState())

    await flushMicrotasks()
    expect(saveSession).toHaveBeenCalledOnce()

    firstSave.resolve()
    await Promise.all([first, renamed, latest])

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0].title).toBe('Latest')
    expect(saveSession.mock.calls[1][1]).toMatchObject({ conflictRebaseFields: ['title'] })
  })

  it.each(['full', 'metadata'] as const)(
    'retains all %s edits when a coalesced save is rejected before its task starts',
    async (mode) => {
      const authority = createPersistedSession({
        title: 'Original',
        pinned: false,
        runtimeTranscriptOwner: 'main',
        revision: 1
      })
      useSessionStore.getState().hydrateSessions([authority])
      if (mode === 'metadata') {
        useSessionStore.setState((state) => ({
          sessions: state.sessions.map((session) => ({ ...session, contentLoaded: false }))
        }))
      }
      const api = createApi({ loadOne: vi.fn(async () => authority) })
      const persistence = createOrderedSessionPersistence(api)
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      useSessionStore.getState().togglePinned(authority.id)
      const pinned = save(useSessionStore.getState())
      useSessionStore.getState().renameSession(authority.id, 'Renamed')
      const renamed = save(useSessionStore.getState())
      const settled = Promise.allSettled([pinned, renamed])
      useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected' })
      await settled

      expect(api.saveSession).not.toHaveBeenCalled()
      expect(persistence.recovery.get(`session:${authority.id}`)?.intent).toMatchObject(
        mode === 'full'
          ? {
              kind: 'fields',
              changes: {
                title: { before: 'Original', after: 'Renamed' },
                pinned: { before: false, after: true }
              },
              options: { conflictRebaseFields: ['pinned', 'title'] }
            }
          : {
              base: { title: 'Original', pinned: false },
              session: { title: 'Renamed', pinned: true },
              options: { conflictRebaseFields: ['pinned', 'title'] }
            }
      )
      useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' })
      await persistence.recovery.reconcile(
        async () => authority,
        {},
        () => true
      )
      expect(persistence.recovery.getSnapshot()).toEqual([
        expect.objectContaining({ state: 'failed', kind: 'connection', reviewRequired: true })
      ])
    }
  )

  it('retains earlier coalesced commands after their pending buffer has been acknowledged', async () => {
    const authority = materializeSessionConversationGraph(
      createPersistedSession({ runtimeTranscriptOwner: 'main', revision: 1 })
    )
    useSessionStore.getState().hydrateSessions([authority])
    const api = createApi({
      saveSession: vi.fn().mockRejectedValue(new DesktopRuntimeWriteNotSubmittedError())
    })
    const persistence = createOrderedSessionPersistence(api)
    const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
    useSessionStore.getState().appendUserMessage({
      sessionId: authority.id,
      content: 'Keep this command in the failed write'
    })
    const commands = pendingSessionConversationCommands(authority.id)
    expect(commands).toHaveLength(2)
    const appended = save(useSessionStore.getState())
    acknowledgeSessionConversationCommands({
      ...authority,
      runtimeConversationCommandIds: commands.map(({ id }) => id)
    })
    expect(pendingSessionConversationCommands(authority.id)).toEqual([])
    useSessionStore.getState().renameSession(authority.id, 'Renamed')
    const renamed = save(useSessionStore.getState())
    await Promise.allSettled([appended, renamed])

    expect(api.saveSession).toHaveBeenCalledOnce()
    expect(persistence.recovery.get(`session:${authority.id}`)?.intent?.options).toEqual({
      conversationCommands: commands,
      conflictRebaseFields: ['title']
    })
    await persistence.recovery.reconcile(
      async () => authority,
      {},
      () => true
    )
    expect(persistence.recovery.getSnapshot()).toEqual([
      expect.objectContaining({ state: 'failed', kind: 'connection' })
    ])
  })

  it('bounds fast whole-Session writes during a 30 fps live stream', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const session = createPersistedSession()
      const writeLatest = vi.fn(async () => session)
      const persistence = createOrderedSessionPersistence(createApi())
      const writes: Promise<PersistedChatSession>[] = []

      for (let frame = 0; frame < 30; frame += 1) {
        writes.push(persistence.saveLatestSession('session:session-1', writeLatest))
        await vi.advanceTimersByTimeAsync(33)
      }

      await persistence.flush()
      await Promise.all(writes)

      expect(writeLatest).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not carry a stale runtime-writer lease into the latest explicit save', async () => {
    vi.useFakeTimers()
    try {
      const session = createPersistedSession()
      const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (saved) => saved)
      const api = createApi({ saveSession })
      const persistence = createOrderedSessionPersistence(api)
      const target = 'session:session-1'

      const queued = persistence.saveLatestSession(
        target,
        async (options) => {
          const saved = await api.saveSession(session, options)
          return saved
        },
        { runtimeWriterToken: 'expired-token' }
      )
      const explicit = persistence.saveLatestSession(target, async (options) => {
        const saved = await api.saveSession({ ...session, title: 'Explicit edit' }, options)
        return saved
      })

      await vi.advanceTimersByTimeAsync(500)
      await Promise.all([queued, explicit])

      expect(saveSession).toHaveBeenCalledOnce()
      expect(saveSession.mock.calls[0][0].title).toBe('Explicit edit')
      expect(saveSession.mock.calls[0][1]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not carry a stale runtime-writer lease into an explicit command save', async () => {
    vi.useFakeTimers()
    try {
      const session = createPersistedSession()
      const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (saved) => saved)
      const api = createApi({ saveSession })
      const persistence = createOrderedSessionPersistence(api)
      const target = 'session:session-1'

      void persistence.saveLatestSession(
        target,
        async (options) => api.saveSession(session, options),
        { runtimeWriterToken: 'expired-token' }
      )
      const explicit = persistence.saveLatestSession(
        target,
        async (options) => api.saveSession(session, options),
        {
          conversationCommands: [
            {
              id: 'command-1',
              kind: 'select-branch',
              timestamp: 1,
              branchId: 'branch-1',
              previousBranchId: 'branch-0'
            }
          ]
        }
      )

      await vi.advanceTimersByTimeAsync(500)
      await explicit

      expect(saveSession).toHaveBeenCalledOnce()
      expect(saveSession.mock.calls[0][1]?.runtimeWriterToken).toBeUndefined()
      expect(saveSession.mock.calls[0][1]?.conversationCommands).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes a fast alternating multi-Session stream without draining cadence timers', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let flushing: Promise<void> | undefined
    try {
      const sessions = [
        createPersistedSession({ id: 'session-1' }),
        createPersistedSession({ id: 'session-2' })
      ]
      const writeLatest = vi.fn(async (session: PersistedChatSession) => session)
      const persistence = createOrderedSessionPersistence(createApi())

      for (let frame = 0; frame < 30; frame += 1) {
        const session = sessions[frame % sessions.length]
        void persistence.saveLatestSession(`session:${session.id}`, () => writeLatest(session))
        await vi.advanceTimersByTimeAsync(33)
      }

      let flushed = false
      flushing = persistence.flush().then(() => {
        flushed = true
      })
      await vi.advanceTimersByTimeAsync(0)

      expect(flushed).toBe(true)
      expect(writeLatest.mock.calls.length).toBeLessThanOrEqual(5)
    } finally {
      await vi.runAllTimersAsync()
      await flushing
      vi.useRealTimers()
    }
  })

  it('flushes snapshots admitted during an in-flight write without waiting for cadence', async () => {
    vi.useFakeTimers()
    const firstWrite = createDeferred<PersistedChatSession>()
    const session = createPersistedSession()
    let flushing: Promise<void> | undefined
    try {
      const persistence = createOrderedSessionPersistence(createApi())
      const saving = persistence.saveLatestSession('session:session-1', () => firstWrite.promise)
      await vi.advanceTimersByTimeAsync(0)

      let flushed = false
      flushing = persistence.flush().then(() => {
        flushed = true
      })
      const writeLatest = vi.fn(async () => session)
      const savingLatest = persistence.saveLatestSession('session:session-1', writeLatest)
      firstWrite.resolve(session)
      await saving
      await vi.advanceTimersByTimeAsync(0)

      expect(writeLatest).toHaveBeenCalledOnce()
      expect(flushed).toBe(true)
      await savingLatest
    } finally {
      firstWrite.resolve(session)
      await vi.runAllTimersAsync()
      await flushing
      vi.useRealTimers()
    }
  })

  it('waits for a snapshot enqueued by the final in-flight save before completing flush', async () => {
    vi.useFakeTimers()
    const session = createPersistedSession()
    const firstWrite = createDeferred<PersistedChatSession>()
    const secondWrite = createDeferred<PersistedChatSession>()
    const finalWrite = createDeferred<PersistedChatSession>()
    let flushing: Promise<void> | undefined
    try {
      const persistence = createOrderedSessionPersistence(createApi())
      void persistence.saveLatestSession('session:session-1', () => firstWrite.promise)
      await vi.advanceTimersByTimeAsync(0)

      let flushed = false
      flushing = persistence.flush().then(() => {
        flushed = true
      })
      void persistence.saveLatestSession('session:session-1', async () => {
        await secondWrite.promise
        void persistence.saveLatestSession('session:session-1', () => finalWrite.promise)
        return session
      })
      firstWrite.resolve(session)
      // Start B even on the original cadence implementation, isolating the queue-tail race.
      await vi.advanceTimersByTimeAsync(500)
      secondWrite.resolve(session)
      await vi.advanceTimersByTimeAsync(0)

      expect(flushed).toBe(false)
      finalWrite.resolve(session)
      await vi.advanceTimersByTimeAsync(0)
      expect(flushed).toBe(true)
    } finally {
      firstWrite.resolve(session)
      secondWrite.resolve(session)
      finalWrite.resolve(session)
      await vi.runAllTimersAsync()
      await flushing
      vi.useRealTimers()
    }
  })

  it.each([false, true])(
    'restores save cadence after flush settles (failed: %s)',
    async (failed) => {
      vi.useFakeTimers()
      try {
        const session = createPersistedSession()
        const persistence = createOrderedSessionPersistence(createApi())
        const failure = new Error('Disk write failed')
        const saving = persistence.saveLatestSession('session:session-1', async () => {
          if (failed) throw failure
          return session
        })
        if (failed) {
          await expect(saving).rejects.toBe(failure)
          await expect(persistence.flush()).rejects.toBe(failure)
        } else {
          await saving
          await persistence.flush()
        }

        const writeLatest = vi.fn(async () => session)
        const nextSave = persistence.saveLatestSession('session:session-1', writeLatest)
        await vi.advanceTimersByTimeAsync(499)
        expect(writeLatest).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await nextSave
        expect(writeLatest).toHaveBeenCalledOnce()
      } finally {
        await vi.runAllTimersAsync()
        vi.useRealTimers()
      }
    }
  )

  it('relaxes the flush cadence while streaming and flushes the terminal commit promptly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const api = createApi()
      const save = createStoreSaver(api)
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'Hi',
        cwd: '/workspace/project',
        projectId: 'project-a'
      })
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledTimes(1)

      const baseState = useSessionStore.getState()
      const streamingState = (content: string, updatedAt: number): Parameters<typeof save>[0] => ({
        sessions: baseState.sessions,
        selectedSessionId: baseState.selectedSessionId,
        streamingMessages: {
          'message-1': { sessionId: 'session-1', content, eventIds: [], updatedAt }
        }
      })

      void save(streamingState('chunk-1', 1))
      await vi.advanceTimersByTimeAsync(300)
      void save(streamingState('chunk-2', 2))
      await vi.advanceTimersByTimeAsync(300)

      // The relaxed streaming cadence (2s) has not elapsed; the normal 500ms cadence would have
      // flushed by now.
      expect(api.saveSession).toHaveBeenCalledTimes(1)

      const terminalSave = save({
        sessions: baseState.sessions,
        selectedSessionId: baseState.selectedSessionId,
        streamingMessages: {}
      })
      await vi.advanceTimersByTimeAsync(0)
      await terminalSave

      expect(api.saveSession).toHaveBeenCalledTimes(2)
    } finally {
      await vi.runAllTimersAsync()
      vi.useRealTimers()
    }
  })

  it('releases acknowledged bodies only after writes settle and retains the revision watermark', async () => {
    const session = createPersistedSession({ revision: 4 })
    const writing = createDeferred<PersistedChatSession>()
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockImplementationOnce(() => writing.promise)
      .mockImplementation(async (submitted) => ({ ...submitted, revision: 6 }))
    const persistence = createOrderedSessionPersistence(createApi({ saveSession }))
    persistence.seedAcknowledgedSessions([session])
    const pending = persistence.saveSession(session)
    expect(persistence.releaseAcknowledgedSessionBody(session.id)).toBe(false)
    writing.resolve({ ...session, revision: 5 })
    await pending
    expect(persistence.releaseAcknowledgedSessionBody(session.id)).toBe(true)
    expect(persistence.getAcknowledgedSession(session.id)).toBeUndefined()
    await persistence.saveSession({ ...session, revision: 0 })
    expect(saveSession.mock.calls[1][0].revision).toBe(5)
  })

  it('retains the acknowledged body while a failed write remains unresolved', async () => {
    const session = createPersistedSession({ revision: 4 })
    const persistence = createOrderedSessionPersistence(
      createApi({
        saveSession: vi.fn().mockRejectedValue(new Error('disk unavailable'))
      })
    )
    persistence.seedAcknowledgedSessions([session])
    await expect(persistence.saveSession(session)).rejects.toThrow('disk unavailable')
    expect(persistence.releaseAcknowledgedSessionBody(session.id)).toBe(false)
    expect(persistence.getAcknowledgedSession(session.id)).toMatchObject({ revision: 4 })
  })

  it('invalidates a delayed save when a new hydration generation starts', async () => {
    const session = createPersistedSession({ revision: 1, title: 'Old local title' })
    const authority = createPersistedSession({ revision: 2, title: 'Hydrated title' })
    const persistence = createOrderedSessionPersistence(createApi())
    persistence.seedAcknowledgedSessions([session])
    await persistence.saveLatestSession('session:session-1', async () => session)

    const staleWrite = vi.fn(async () => session)
    const staleSave = persistence.saveLatestSession('session:session-1', staleWrite)
    persistence.seedAcknowledgedSessions([authority])

    await staleSave.catch(() => undefined)
    await persistence.flush()

    expect(staleWrite).not.toHaveBeenCalled()
    expect(persistence.getAcknowledgedSession('session-1')).toMatchObject({
      revision: 2,
      title: 'Hydrated title'
    })
  })

  it('chains queued local saves from the last acknowledged durable revision', async () => {
    const firstSave = createDeferred<PersistedChatSession>()
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 6 }))
    const api = createApi({ saveSession })

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: { ...toPersistedSession(source), revision: 4 }
    })
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().renameSession('session-1', 'First queued')
    const first = save(useSessionStore.getState())
    await flushMicrotasks()
    expect(saveSession.mock.calls[0][0].revision).toBe(4)

    useSessionStore.getState().renameSession('session-1', 'Second queued')
    const second = save(useSessionStore.getState())
    firstSave.resolve({ ...saveSession.mock.calls[0][0], revision: 5 })
    await Promise.all([first, second])

    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 5,
      title: 'Second queued'
    })
  })

  it.each([
    'delayed',
    'delivered',
    'new-run',
    'new-branch',
    'new-permission',
    'competing-content'
  ] as const)(
    'preserves Main run ownership when renderer output follows a durable permission clear (%s)',
    async (scenario) => {
      const prompt = {
        id: 'prompt-1',
        role: 'user' as const,
        content: 'Run the analysis',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
      const partial = {
        id: 'agent-message-1',
        role: 'agent' as const,
        content: 'Analysis result',
        status: 'streaming' as const,
        streamId: 'run-1',
        responseToMessageId: prompt.id,
        eventIds: ['event-1'],
        createdAt: 2,
        updatedAt: 2
      }
      let durable = materializeSessionConversationGraph(
        createPersistedSession({
          revision: 116,
          runtimeTranscriptOwner: 'main',
          agentFrameworkId: 'opencode',
          status: 'running',
          activeRun: { promptMessageId: prompt.id, startedAt: 1 },
          messages: [prompt, partial]
        })
      )
      const frame = durable.conversationGraph.frames[0]
      const runtimeSegment = durable.conversationGraph.runtimeSegments[0]
      durable = {
        ...durable,
        runtimeTranscriptLastRun: { promptMessageId: prompt.id, startedAt: 1 },
        runtimeSessionAdmissions: [
          {
            executionId: 'execution-1',
            promptMessageId: prompt.id,
            promptRuntimeSegmentId: runtimeSegment.id,
            rootFrameId: frame.id,
            agentFrameId: frame.id,
            messageBranchId: frame.activeBranchId,
            runtimeSegmentId: runtimeSegment.id
          }
        ]
      }
      const main = new SessionPersistenceStateOwner({
        repository: {
          loadSessionWithDiagnostics: async () => ({
            status: 'found',
            session: structuredClone(durable)
          }),
          saveSession: async (candidate) => {
            durable = JSON.parse(
              JSON.stringify({ ...candidate, revision: (durable.revision ?? 0) + 1 })
            )
            return structuredClone(durable)
          }
        },
        fileIndex: { syncSession: async () => [] },
        assertMutable: () => undefined,
        notifyFilesChanged: () => undefined,
        notifyRuntimeContextSessionUpdated: () => undefined,
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
      const permissions = new AcpPermissionWaitOwner({
        readSessionRuntimeContext: (projectId, sessionId) =>
          main.readRuntimeContext(projectId, sessionId),
        patchSessionRuntimeContext: (command) => main.patchRuntimeContext(command),
        containsMessageOnActiveBranch: (projectId, sessionId, messageId) =>
          main.containsMessageOnActiveBranch(projectId, sessionId, messageId),
        loadSessionForContinuation: async () => structuredClone(durable)
      })
      const candidate = {
        projectId: durable.projectId,
        promptMessageId: prompt.id,
        fingerprint: 'a'.repeat(64),
        request: {
          requestId: 'permission-1',
          sessionId: durable.id,
          toolCallId: 'tool-1',
          title: 'Write analysis output',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }]
        }
      }
      await permissions.persist(candidate)
      expect(durable).toMatchObject({ revision: 117, status: 'waiting-permission' })
      useSessionStore.getState().hydrateSessions([durable])
      const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((session, options) =>
        main.saveSession(session, options)
      )
      const api = createApi({ loadOne: async () => structuredClone(durable), saveSession })
      const save = createStoreSaver(api, useSessionStore.getState())

      // The permission-clear snapshot can arrive after runtime output and stop have been projected.
      await permissions.clearLive(candidate)
      const mainOwnedRunAfterPermissionClear = durable.activeRun
      const commitMain = (candidate: PersistedChatSession): Promise<PersistedChatSession> =>
        main.mutateRuntimeSession(
          { projectId: durable.projectId, sessionId: durable.id },
          () => candidate
        )
      if (scenario === 'new-run') {
        await commitMain({
          ...durable,
          activeRun: { promptMessageId: 'another-prompt', startedAt: 3 }
        })
      }
      if (scenario === 'new-branch') {
        const graph = forkEditedConversationMessage(
          durable.conversationGraph!,
          prompt.id,
          'other-branch',
          3
        )
        await commitMain({
          ...durable,
          conversationGraph: graph,
          messages: resolveActiveConversationMessages(graph).map(projectConversationMessage)
        })
      }
      if (scenario === 'new-permission') {
        await permissions.persist({
          ...candidate,
          request: { ...candidate.request, requestId: 'permission-2' }
        })
      }
      if (scenario === 'competing-content') {
        await commitMain(
          materializeSessionConversationGraph({
            ...durable,
            messages: [prompt, { ...partial, content: 'Remote replacement' }],
            conversationGraph: synchronizeActiveConversationMessages(
              durable.conversationGraph!,
              [prompt, { ...partial, content: 'Remote replacement', updatedAt: 3 }],
              3
            )
          })
        )
        useSessionStore.getState().appendAgentMessageChunk({
          sessionId: durable.id,
          streamId: partial.streamId,
          eventId: 'local-output',
          promptMessageId: prompt.id,
          content: ' local continuation'
        })
      }
      if (scenario === 'delivered') {
        useSessionStore.getState().upsertPersistedSession(durable)
        await save(useSessionStore.getState())
      }
      useSessionStore.getState().clearPermissionPending(durable.id, { authority: 'settled' })
      useSessionStore.getState().finishRun(durable.id, undefined, prompt.id)
      expect(toPersistedSession(useSessionStore.getState().sessions[0])).toMatchObject({
        status: 'idle'
      })
      if (scenario === 'competing-content') {
        expect(
          durable.conversationGraph?.messages.find(({ id }) => id === partial.id)?.content
        ).toBe('Remote replacement')
        expect(
          toPersistedSession(
            useSessionStore.getState().sessions[0]
          ).conversationGraph?.messages.find(({ id }) => id === partial.id)?.content
        ).toBe('Analysis result local continuation')
      }
      if (scenario === 'new-run' || scenario === 'new-branch' || scenario === 'competing-content') {
        const before = structuredClone(durable)
        await expect(save(useSessionStore.getState())).resolves.toBeUndefined()
        expect(durable.conversationGraph).toEqual(before.conversationGraph)
        expect(durable.activeRun).toEqual(before.activeRun)
        return
      }
      await expect(save(useSessionStore.getState())).resolves.toBeUndefined()
      if (scenario === 'new-permission') {
        expect(durable.status).toBe('waiting-permission')
        expect(durable.runtimeContext?.permission?.request.requestId).toBe('permission-2')
        return
      }
      expect(durable).toMatchObject({
        status: 'running',
        messages: [
          expect.objectContaining({ id: prompt.id }),
          expect.objectContaining({
            id: partial.id,
            status: 'streaming',
            content: 'Analysis result'
          })
        ]
      })
      expect(durable.activeRun).toEqual(mainOwnedRunAfterPermissionClear)
      expect(durable.runtimeContext?.permission).toBeUndefined()
    }
  )

  it('retries a local graph save over a concurrent main-owned permission revision', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 1,
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Run the command',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    )
    const authoritative = {
      ...base,
      revision: 2,
      status: 'waiting-permission' as const,
      runtimeContext: {
        version: 1 as const,
        revision: 1,
        permission: {
          state: 'pending' as const,
          request: {
            requestId: 'permission-1',
            sessionId: base.id,
            toolCallId: 'tool-1',
            title: 'Run the command',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }]
          },
          originatingPromptMessageId: 'prompt-1',
          fingerprint: 'a'.repeat(64),
          createdAt: 2
        }
      },
      updatedAt: base.updatedAt + 1
    }
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(1, 2))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 3 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().appendUserMessage({
      sessionId: base.id,
      content: 'Keep this local graph update',
      cwd: base.cwd,
      projectId: base.projectId
    })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(api.loadOne).toHaveBeenCalledWith({ projectId: base.projectId, sessionId: base.id })
    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 2,
      status: 'waiting-permission',
      runtimeContext: authoritative.runtimeContext
    })
    expect(saveSession.mock.calls[1][0].messages.map(({ content }) => content)).toEqual([
      'Run the command',
      'Keep this local graph update'
    ])
  })

  it('retries local activity when Session details advance before a permission revision conflict', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        status: 'running',
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Run the command',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        sessionDetailsSource: 'fallback',
        sessionDetailsGeneration: {
          status: 'queued',
          sourceMessageId: 'prompt-1',
          requestId: 'prompt-1:session-details',
          queuedAt: 2
        }
      })
    )
    const runningDetails = {
      ...base,
      revision: 9,
      sessionDetailsGeneration: {
        ...base.sessionDetailsGeneration!,
        status: 'running' as const,
        startedAt: 3,
        frameworkId: 'opencode' as const,
        model: 'e2e-model',
        reasoningEffort: 'low' as const
      },
      updatedAt: base.updatedAt + 1
    }
    const permissionAuthority = {
      ...runningDetails,
      revision: 10,
      status: 'waiting-permission' as const,
      sessionDetailsGeneration: {
        ...runningDetails.sessionDetailsGeneration,
        status: 'failed' as const,
        completedAt: 4,
        usageUnavailable: true
      },
      runtimeContext: {
        version: 1 as const,
        revision: 1,
        permission: {
          state: 'pending' as const,
          request: {
            requestId: 'permission-1',
            sessionId: base.id,
            toolCallId: 'tool-1',
            title: 'Run the command',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }]
          },
          originatingPromptMessageId: 'prompt-1',
          fingerprint: 'a'.repeat(64),
          createdAt: 4
        }
      },
      updatedAt: runningDetails.updatedAt + 1
    }
    const firstSave = createDeferred<void>()
    const conflict = new SessionRevisionConflictError(8, 10)
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockImplementationOnce(async () => {
        await firstSave.promise
        throw conflict
      })
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 11 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(permissionAuthority),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().upsertToolActivity({
      sessionId: base.id,
      toolCallId: 'tool-1',
      eventId: 'tool-event-1',
      promptMessageId: 'prompt-1',
      title: 'Run the command',
      status: 'pending'
    })
    const savingLocalActivity = save(useSessionStore.getState())
    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())

    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: runningDetails,
      mode: 'session-details-authority'
    })
    await save(useSessionStore.getState())

    firstSave.resolve()
    await expect(savingLocalActivity).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 10,
      status: 'waiting-permission',
      sessionDetailsGeneration: { status: 'failed' },
      runtimeContext: permissionAuthority.runtimeContext,
      activities: [expect.objectContaining({ id: 'tool-1', status: 'pending' })]
    })
  })

  it('rebases a completed turn across consecutive Main Session-details revisions', async () => {
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Summarize the deterministic fixture.',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const partial = {
      id: 'agent-message-1',
      role: 'agent' as const,
      content: 'Deterministic reply',
      status: 'streaming' as const,
      streamId: 'run-1',
      responseToMessageId: prompt.id,
      eventIds: ['event-1'],
      createdAt: 2,
      updatedAt: 2
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        status: 'running',
        activeRun: { promptMessageId: prompt.id, startedAt: 1 },
        messages: [prompt, partial],
        sessionDetailsGenerationEligible: true
      })
    )
    const queuedDetails = {
      ...base,
      revision: 9,
      sessionDetailsGenerationEligible: undefined,
      sessionDetailsSource: 'fallback' as const,
      sessionDetailsGeneration: {
        status: 'queued' as const,
        sourceMessageId: prompt.id,
        requestId: `${prompt.id}:session-details`,
        queuedAt: 3
      },
      updatedAt: base.updatedAt + 1
    }
    const runningDetails = {
      ...queuedDetails,
      revision: 10,
      sessionDetailsGeneration: {
        ...queuedDetails.sessionDetailsGeneration,
        status: 'running' as const,
        startedAt: 4,
        frameworkId: 'opencode' as const,
        model: 'e2e-model',
        reasoningEffort: 'low' as const
      },
      updatedAt: queuedDetails.updatedAt + 1
    }
    const terminalDetails = {
      ...runningDetails,
      revision: 11,
      sessionDetailsGeneration: {
        ...runningDetails.sessionDetailsGeneration,
        status: 'failed' as const,
        completedAt: 5,
        usageUnavailable: true
      },
      updatedAt: runningDetails.updatedAt + 1
    }
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockRejectedValueOnce(new SessionRevisionConflictError(9, 10))
      .mockRejectedValueOnce(new SessionRevisionConflictError(10, 11))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 12 }))
    const api = createApi({
      loadOne: vi
        .fn()
        .mockResolvedValueOnce(queuedDetails)
        .mockResolvedValueOnce(runningDetails)
        .mockResolvedValueOnce(terminalDetails),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().finishRun(base.id, undefined, prompt.id)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(api.loadOne).toHaveBeenCalledTimes(3)
    expect(saveSession).toHaveBeenCalledTimes(4)
    expect(saveSession.mock.calls[3][0]).toMatchObject({
      revision: 11,
      status: 'idle',
      activeRun: undefined,
      messages: [
        expect.objectContaining({ id: prompt.id }),
        expect.objectContaining({ id: partial.id, status: 'complete' })
      ],
      sessionDetailsGeneration: { status: 'failed' }
    })
  })

  it('rebases a completed turn across Session-details, status, and auxiliary usage revisions', async () => {
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Summarize the deterministic fixture.',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const partial = {
      id: 'agent-message-1',
      role: 'agent' as const,
      content: 'Deterministic reply',
      status: 'streaming' as const,
      streamId: 'run-1',
      responseToMessageId: prompt.id,
      eventIds: ['event-1'],
      createdAt: 2,
      updatedAt: 2
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        status: 'running',
        activeRun: { promptMessageId: prompt.id, startedAt: 1 },
        messages: [prompt, partial],
        sessionDetailsGenerationEligible: true
      })
    )
    const queuedDetails = {
      ...base,
      revision: 9,
      sessionDetailsGenerationEligible: undefined,
      sessionDetailsSource: 'fallback' as const,
      sessionDetailsGeneration: {
        status: 'queued' as const,
        sourceMessageId: prompt.id,
        requestId: `${prompt.id}:session-details`,
        queuedAt: 3
      },
      updatedAt: base.updatedAt + 1
    }
    const runningDetails = {
      ...queuedDetails,
      revision: 10,
      sessionDetailsGeneration: {
        ...queuedDetails.sessionDetailsGeneration,
        status: 'running' as const,
        startedAt: 4,
        frameworkId: 'opencode' as const,
        model: 'e2e-model',
        reasoningEffort: 'low' as const
      },
      updatedAt: queuedDetails.updatedAt + 1
    }
    const terminalDetails = {
      ...runningDetails,
      revision: 11,
      sessionDetailsGeneration: {
        ...runningDetails.sessionDetailsGeneration,
        status: 'failed' as const,
        completedAt: 5,
        usageUnavailable: true
      },
      updatedAt: runningDetails.updatedAt + 1
    }
    const statusAuthority = {
      ...terminalDetails,
      revision: 12,
      status: 'running' as const,
      updatedAt: terminalDetails.updatedAt + 1
    }
    const runtimeAuthority = {
      ...statusAuthority,
      revision: 13,
      runtimeContext: { version: 1 as const, revision: 2 },
      updatedAt: statusAuthority.updatedAt + 1
    }
    const usageAuthority = {
      ...runtimeAuthority,
      revision: 14,
      runtimeContext: { version: 1 as const, revision: 3 },
      updatedAt: runtimeAuthority.updatedAt + 1
    }
    const overlappingAuthorities = [
      queuedDetails,
      runningDetails,
      terminalDetails,
      statusAuthority,
      runtimeAuthority,
      usageAuthority
    ]
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>()
    for (const authority of overlappingAuthorities) {
      saveSession.mockRejectedValueOnce(
        new SessionRevisionConflictError(authority.revision - 1, authority.revision)
      )
    }
    saveSession.mockImplementationOnce(async (submitted) => ({
      ...submitted,
      revision: usageAuthority.revision + 1
    }))
    const api = createApi({
      loadOne: vi.fn().mockImplementation(async () => overlappingAuthorities.shift()),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().finishRun(base.id, undefined, prompt.id)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(api.loadOne).toHaveBeenCalledTimes(6)
    expect(saveSession).toHaveBeenCalledTimes(7)
    expect(saveSession.mock.calls[6][0]).toMatchObject({
      revision: 14,
      status: 'idle',
      activeRun: undefined,
      runtimeContext: { revision: 3 },
      messages: [
        expect.objectContaining({ id: prompt.id }),
        expect.objectContaining({ id: partial.id, status: 'complete' })
      ],
      sessionDetailsGeneration: { status: 'failed' }
    })
  })

  it('rebases a first user prompt over Session-details admission and activeRun timestamps', async () => {
    const promptContent = 'Summarize the deterministic fixture.'
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        status: 'idle',
        title: 'New conversation',
        messages: []
      })
    )
    useSessionStore.getState().hydrateSessions([base])
    const baseline = useSessionStore.getState()
    const appended = useSessionStore.getState().appendUserMessage({
      sessionId: base.id,
      content: promptContent,
      projectId: 'project-a'
    })
    if (!appended) throw new Error('Expected the first user Message to be appended.')

    const submitted = toPersistedSession(
      useSessionStore.getState().sessions.find((session) => session.id === base.id)!
    )
    const queuedDetails = materializeSessionConversationGraph({
      ...submitted,
      revision: 9,
      title: promptContent,
      description: 'The user wants a concise summary of the deterministic fixture.',
      sessionDetailsSource: 'fallback' as const,
      sessionDetailsGeneration: {
        status: 'queued' as const,
        sourceMessageId: appended.messageId,
        requestId: `${appended.messageId}:session-details`,
        queuedAt: 3
      },
      activeRun: {
        promptMessageId: appended.messageId,
        startedAt: (submitted.activeRun?.startedAt ?? 0) + 5_000
      },
      updatedAt: submitted.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValueOnce(queuedDetails),
      saveSession
    })
    const save = createStoreSaver(api, baseline)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(api.loadOne).toHaveBeenCalledOnce()
    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 9,
      status: 'running',
      sessionDetailsGeneration: { status: 'queued' },
      messages: [expect.objectContaining({ content: promptContent })]
    })
    expect(saveSession.mock.calls[1][0].activeRun?.promptMessageId).toBe(appended.messageId)
  })

  it('clears a finished run when overlapping authority only updates the same prompt timestamp', async () => {
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Summarize the deterministic fixture.',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const partial = {
      id: 'agent-message-1',
      role: 'agent' as const,
      content: 'Deterministic reply',
      status: 'streaming' as const,
      streamId: 'run-1',
      responseToMessageId: prompt.id,
      eventIds: ['event-1'],
      createdAt: 2,
      updatedAt: 2
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        status: 'running',
        activeRun: { promptMessageId: prompt.id, startedAt: 10 },
        messages: [prompt, partial]
      })
    )
    const overlappingRun = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      activeRun: { promptMessageId: prompt.id, startedAt: 20 },
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValueOnce(overlappingRun),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().finishRun(base.id, undefined, prompt.id)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 9,
      status: 'idle'
    })
    expect(saveSession.mock.calls[1][0].activeRun).toBeUndefined()
  })

  it('keeps renderer context usage when overlapping authority has a different snapshot', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 3,
        contextUsage: { used: 10, size: 100 }
      })
    )
    const overlappingUsage = materializeSessionConversationGraph({
      ...base,
      revision: 4,
      contextUsage: { used: 20, size: 100 },
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(3, 4))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 5 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValueOnce(overlappingUsage),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().setContextUsage(base.id, { used: 40, size: 100 })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 4,
      contextUsage: { used: 40, size: 100 }
    })
  })

  it('clears renderer context usage when overlapping authority still has a snapshot', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 3,
        contextUsage: { used: 10, size: 100 }
      })
    )
    const overlappingUsage = materializeSessionConversationGraph({
      ...base,
      revision: 4,
      contextUsage: { used: 20, size: 100 },
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(3, 4))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 5 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValueOnce(overlappingUsage),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().setContextUsage(base.id, undefined)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()
    expect(saveSession.mock.calls[1][0].contextUsage).toBeUndefined()
  })

  it('stops rebasing when Main authority keeps advancing past the bounded retry window', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({ projectId: 'project-a', revision: 1 })
    )
    const authorities = Array.from({ length: MAX_SESSION_REVISION_REBASE_ATTEMPTS }, (_, index) => {
      const revision = index + 2
      return {
        ...base,
        revision,
        runtimeContext: { version: 1 as const, revision },
        updatedAt: base.updatedAt + revision
      }
    })
    const conflicts = Array.from(
      { length: MAX_SESSION_REVISION_REBASE_ATTEMPTS + 1 },
      (_, index) => new SessionRevisionConflictError(index + 1, index + 2)
    )
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>()
    for (const conflict of conflicts) saveSession.mockRejectedValueOnce(conflict)
    const api = createApi({
      loadOne: vi.fn().mockImplementation(async () => authorities.shift()),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().togglePinned(base.id)

    await expect(save(useSessionStore.getState())).rejects.toBe(
      conflicts[MAX_SESSION_REVISION_REBASE_ATTEMPTS]
    )
    expect(api.loadOne).toHaveBeenCalledTimes(MAX_SESSION_REVISION_REBASE_ATTEMPTS)
    expect(saveSession).toHaveBeenCalledTimes(MAX_SESSION_REVISION_REBASE_ATTEMPTS + 1)
  })

  it('retries a pending tool activity save over disjoint concurrent Main graph changes', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Run the notebook',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    )
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      status: 'waiting-permission' as const,
      messages: [
        ...base.messages,
        {
          id: 'main-relay-1',
          role: 'agent' as const,
          content: 'Main-owned relay update',
          status: 'complete' as const,
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ],
      runtimeContext: {
        version: 1 as const,
        revision: 1,
        permission: {
          state: 'pending' as const,
          request: {
            requestId: 'permission-1',
            sessionId: base.id,
            toolCallId: 'tool-1',
            title: 'notebook_execute',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }]
          },
          originatingPromptMessageId: 'prompt-1',
          fingerprint: 'a'.repeat(64),
          createdAt: 2
        }
      },
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().upsertToolActivity({
      sessionId: base.id,
      toolCallId: 'tool-1',
      eventId: 'tool-event-1',
      promptMessageId: 'prompt-1',
      title: 'notebook_execute',
      status: 'pending'
    })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[0][0]).toMatchObject({ revision: 8 })
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 9,
      status: 'waiting-permission',
      runtimeContext: authoritative.runtimeContext,
      activities: [expect.objectContaining({ id: 'tool-1', status: 'pending' })]
    })
    expect(saveSession.mock.calls[1][0].messages).toEqual(authoritative.messages)
    expect(saveSession.mock.calls[1][0].conversationGraph?.messages.map(({ id }) => id)).toEqual([
      'prompt-1',
      'main-relay-1'
    ])
    expect(saveSession.mock.calls[1][0].conversationGraph?.activities.map(({ id }) => id)).toEqual([
      'tool-1'
    ])
  })

  it('reconciles a delivered Side chat relay with its already durable Main identity', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Continue the main turn',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    )
    const relay = {
      id: 'side-chat-relay-1',
      role: 'user' as const,
      content: 'Use a black line.',
      status: 'complete' as const,
      eventIds: [] as string[],
      responseToMessageId: 'prompt-1',
      relayedFrom: { kind: 'side-chat' as const, direction: 'to-main' as const },
      createdAt: 2,
      updatedAt: 2
    }
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      messages: [...base.messages, relay],
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().appendRoutedUserMessage({
      sessionId: base.id,
      messageId: relay.id,
      eventId: `side-chat-delivered:${relay.id}`,
      content: relay.content,
      createdAt: relay.createdAt,
      responseToMessageId: relay.responseToMessageId,
      relayedFrom: relay.relayedFrom
    })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    const rebased = saveSession.mock.calls[1][0]
    expect(rebased).toMatchObject({ revision: 9 })
    expect(rebased.messages).toContainEqual({
      ...relay,
      eventIds: [`side-chat-delivered:${relay.id}`]
    })
    const rebasedGraph = rebased.conversationGraph
    if (!rebasedGraph) throw new Error('Expected a rebased conversation graph.')
    expect(rebasedGraph.messages).toContainEqual(
      expect.objectContaining({
        ...relay,
        agentFrameId: rebasedGraph.rootFrameId,
        runtimeSegmentId: rebasedGraph.runtimeSegments[0].id,
        eventIds: [`side-chat-delivered:${relay.id}`]
      })
    )
  })

  it('projects an edit fork after rebasing a concurrent Main message onto the previous Branch', async () => {
    const target = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [target]
      })
    )
    const remoteMessage = {
      id: 'remote-message-1',
      role: 'agent' as const,
      content: 'Completed on the original Branch',
      status: 'complete' as const,
      eventIds: [] as string[],
      responseToMessageId: target.id,
      createdAt: 2,
      updatedAt: 2
    }
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      messages: [...base.messages, remoteMessage],
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().removeMessage(base.id, target.id)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    const rebased = saveSession.mock.calls[1][0]
    expect(rebased.messages).toEqual([])
    expect(rebased.conversationGraph?.messages.map(({ id }) => id)).toEqual([
      target.id,
      remoteMessage.id
    ])
    expect(() => materializeSessionConversationGraph(rebased)).not.toThrow()
  })

  it('projects the selected Branch after rebasing a concurrent Main message on the prior Branch', async () => {
    const originalPrompt = {
      id: 'prompt-original',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const linear = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [originalPrompt]
      })
    )
    const originalBranchId = linear.conversationGraph.branches[0].id
    const editedBranchId = 'edited-branch'
    const editedPrompt = {
      ...originalPrompt,
      id: 'prompt-edited',
      content: 'Edited prompt',
      createdAt: 2,
      updatedAt: 2
    }
    const editedGraph = synchronizeActiveConversationMessages(
      forkEditedConversationMessage(linear.conversationGraph, originalPrompt.id, editedBranchId, 2),
      [editedPrompt],
      2
    )
    const base = {
      ...linear,
      conversationGraph: activateConversationBranch(editedGraph, originalBranchId),
      messages: [originalPrompt]
    }
    const remoteMessage = {
      id: 'remote-message-1',
      role: 'agent' as const,
      content: 'Completed on the original Branch',
      status: 'complete' as const,
      eventIds: [] as string[],
      responseToMessageId: originalPrompt.id,
      createdAt: 3,
      updatedAt: 3
    }
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      messages: [...base.messages, remoteMessage],
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().activateMessageBranch(base.id, editedBranchId)

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    const rebased = saveSession.mock.calls[1][0]
    expect(rebased.messages).toEqual([expect.objectContaining({ id: editedPrompt.id })])
    expect(rebased.conversationGraph?.messages.map(({ id }) => id)).toEqual([
      originalPrompt.id,
      editedPrompt.id,
      remoteMessage.id
    ])
    expect(() => materializeSessionConversationGraph(rebased)).not.toThrow()
  })

  it('merges disjoint streaming and artifact updates on the same Message identity', async () => {
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Create a chart',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const partial = {
      id: 'agent-message-1',
      role: 'agent' as const,
      content: 'Partial',
      status: 'streaming' as const,
      streamId: 'run-1',
      responseToMessageId: prompt.id,
      eventIds: ['event-1'],
      createdAt: 2,
      updatedAt: 2
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [prompt, partial]
      })
    )
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      messages: [prompt, { ...partial, artifactIds: ['artifact-version-1'], updatedAt: 3 }],
      artifacts: [
        {
          id: 'artifact-version-1',
          kind: 'managed-file',
          path: '/data/artifacts/chart.png',
          name: 'chart.png'
        }
      ],
      updatedAt: base.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: base.id,
      streamId: partial.streamId,
      eventId: 'event-2',
      promptMessageId: prompt.id,
      content: ' response'
    })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession.mock.calls[1][0]).toMatchObject({
      artifacts: authoritative.artifacts,
      messages: [
        expect.objectContaining({ id: prompt.id }),
        expect.objectContaining({
          id: partial.id,
          content: 'Partial response',
          eventIds: ['event-1', 'event-2'],
          artifactIds: ['artifact-version-1']
        })
      ]
    })
  })

  it('saves a generated file event already attached by Main after JSON readback', async () => {
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Create a chart',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const partial = {
      id: 'agent-message-1',
      role: 'agent' as const,
      content: 'Partial',
      status: 'streaming' as const,
      streamId: 'run-1',
      responseToMessageId: prompt.id,
      eventIds: ['event-1'],
      createdAt: 2,
      updatedAt: 2
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [prompt, partial]
      })
    )
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 9,
      messages: [prompt, { ...partial, artifactIds: ['artifact-version-1'], updatedAt: 3 }],
      artifacts: [
        {
          id: 'artifact-version-1',
          kind: 'managed-file',
          path: '/data/artifacts/chart.png',
          fileUrl: 'file:///data/artifacts/chart.png',
          size: 3,
          name: 'chart.png',
          createdAt: 3,
          mtimeMs: 3
        }
      ],
      updatedAt: base.updatedAt + 1
    })
    let durable: PersistedChatSession = JSON.parse(JSON.stringify(authoritative))
    const main = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({ status: 'found', session: durable }),
        saveSession: async (candidate) => {
          durable = JSON.parse(
            JSON.stringify({ ...candidate, revision: (durable.revision ?? 0) + 1 })
          )
          return durable
        }
      },
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((session, options) =>
      main.saveSession(session, options)
    )
    const api = createApi({
      loadOne: vi.fn(async () => JSON.parse(JSON.stringify(durable))),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().attachRunArtifacts({
      sessionId: base.id,
      runId: 'run-1',
      eventId: 'artifact-event-1',
      promptMessageId: prompt.id,
      artifacts: [
        {
          id: 'artifact-version-1',
          projectId: 'project-a',
          sessionId: base.id,
          messageId: partial.id,
          name: 'chart.png',
          path: '/data/artifacts/chart.png',
          fileUrl: 'file:///data/artifacts/chart.png',
          size: 3,
          createdAt: new Date(3).toISOString(),
          mtimeMs: 3
        }
      ]
    })

    // Both owners describe the same file on disk; only absent versus undefined properties differ.
    expect(
      JSON.parse(
        JSON.stringify(toPersistedSession(useSessionStore.getState().sessions[0]).artifacts)
      )
    ).toEqual(JSON.parse(JSON.stringify(authoritative.artifacts)))
    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession.mock.calls[1][0]).toMatchObject({
      artifacts: [expect.objectContaining(authoritative.artifacts![0])],
      messages: [
        expect.objectContaining({ id: prompt.id }),
        expect.objectContaining({
          id: partial.id,
          content: 'Partial',
          eventIds: ['event-1', 'artifact-event-1'],
          artifactIds: ['artifact-version-1']
        })
      ]
    })
  })

  it('admits a second turn after Main artifact authority while cadence and explicit saves overlap', async () => {
    resetSessionConversationIntentsForTests()
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Create an artifact',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const response = {
      id: 'agent-1',
      role: 'agent' as const,
      content: 'Created it',
      status: 'complete' as const,
      responseToMessageId: prompt.id,
      eventIds: ['message-1', 'artifact-1'],
      artifactIds: ['version-1'],
      createdAt: 2,
      updatedAt: 3,
      completedAt: 3
    }
    let durable: PersistedChatSession = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 5,
        agentFrameworkId: 'opencode',
        runtimeTranscriptOwner: 'main',
        runtimeTranscriptLastRun: { promptMessageId: prompt.id, startedAt: 1 },
        runtimeTranscriptReviewOwner: { promptMessageId: prompt.id, owner: 'renderer' },
        messages: [prompt, response],
        artifacts: [
          {
            id: 'version-1',
            kind: 'managed-file',
            path: '/artifacts/result.txt',
            fileUrl: 'file:///artifacts/result.txt',
            name: 'result.txt',
            size: 6,
            mtimeMs: 3,
            artifactId: 'artifact-1',
            versionId: 'version-1',
            versionNumber: 1,
            sha256: 'a'.repeat(64),
            createdAt: 3
          }
        ],
        filesRevision: 1,
        updatedAt: 3
      })
    )
    const firstWrite = createDeferred<void>()
    let writes = 0
    const repository = {
      loadSessionWithDiagnostics: async () => ({ status: 'found' as const, session: durable }),
      saveSession: async (candidate: PersistedChatSession) => {
        writes += 1
        if (writes === 1) await firstWrite.promise
        durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
        return durable
      }
    }
    const main = new SessionPersistenceStateOwner({
      repository,
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((submitted, options) =>
      main.saveSession(submitted, sanitizeRendererSaveSessionOptions(options, submitted))
    )
    const api = createApi({
      loadOne: vi.fn(async () => structuredClone(durable)),
      saveSession
    })
    const persistence = createOrderedSessionPersistence(api)
    const beforeReceipt = materializeSessionConversationGraph({
      ...durable,
      revision: 4,
      status: 'running',
      activeRun: { promptMessageId: prompt.id, startedAt: 1 },
      runtimeTranscriptLastRun: undefined,
      messages: [prompt],
      artifacts: undefined,
      filesRevision: undefined,
      updatedAt: 2
    })
    useSessionStore.getState().hydrateSessions([beforeReceipt])
    useSessionStore.getState().applyDurableSessionProjection({
      source: useSessionStore.getState().sessions[0],
      session: structuredClone(durable),
      mode: 'runtime-transcript-authority'
    })
    const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
    const second = useSessionStore.getState().appendUserMessage({
      sessionId: durable.id,
      content: 'Continue with the artifact'
    })!
    const commandIds = pendingSessionConversationCommands(durable.id).map(({ id }) => id)
    expect(commandIds).toHaveLength(2)

    const cadenceSave = save(useSessionStore.getState())
    const explicitSave = saveSessionInOrder(
      toPersistedSession(useSessionStore.getState().sessions[0]),
      persistence,
      api
    )
    await flushMicrotasks()
    firstWrite.resolve()
    await Promise.all([cadenceSave, explicitSave])
    await persistence.flush()

    expect(pendingSessionConversationCommands(durable.id)).toEqual([])
    expect(durable.runtimeConversationCommandIds).toEqual(expect.arrayContaining(commandIds))
    expect(durable.activeRun).toMatchObject({ promptMessageId: second.messageId })
    expect(durable.status).toBe('running')
    expect(durable.artifacts?.[0]).toMatchObject({ versionId: 'version-1' })
    expect(() =>
      getActiveConversationContext(durable.conversationGraph!, second.messageId)
    ).not.toThrow()
    resetSessionConversationIntentsForTests()
  })

  it('includes Main-owned conversation commands in the synchronous store save notification', async () => {
    resetSessionConversationIntentsForTests()
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'First turn',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    let durable: PersistedChatSession = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 5,
        runtimeTranscriptOwner: 'main',
        runtimeTranscriptLastRun: { promptMessageId: prompt.id, startedAt: 1 },
        messages: [prompt],
        updatedAt: 2
      })
    )
    const main = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({ status: 'found', session: durable }),
        saveSession: async (candidate) => {
          durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
          return durable
        }
      },
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((submitted, options) =>
      main.saveSession(submitted, sanitizeRendererSaveSessionOptions(options, submitted))
    )
    const api = createApi({ saveSession })

    useSessionStore.getState().hydrateSessions([durable])
    const save = createStoreSaver(api, useSessionStore.getState())
    const saves: Promise<unknown>[] = []
    const unsubscribe = useSessionStore.subscribe((state) => {
      saves.push(save(state))
    })
    try {
      const second = useSessionStore.getState().appendUserMessage({
        sessionId: durable.id,
        content: 'Second turn'
      })!
      expect(pendingSessionConversationCommands(durable.id).map(({ kind }) => kind)).toEqual([
        'append-user',
        'start-run'
      ])
      await Promise.all(saves)

      expect(saveSession).toHaveBeenCalledOnce()
      expect(saveSession.mock.calls[0]?.[1]?.conversationCommands?.map(({ kind }) => kind)).toEqual(
        ['append-user', 'start-run']
      )
      expect(durable.activeRun).toMatchObject({ promptMessageId: second.messageId })
      expect(durable.status).toBe('running')
    } finally {
      unsubscribe()
      resetSessionConversationIntentsForTests()
    }
  })

  it('coalesces an edited Main-owned prompt with the Session snapshot that contains it', async () => {
    resetSessionConversationIntentsForTests()
    const prompt = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const response = {
      id: 'response-1',
      role: 'agent' as const,
      content: 'Original response',
      status: 'complete' as const,
      responseToMessageId: prompt.id,
      eventIds: [] as string[],
      createdAt: 2,
      updatedAt: 2,
      completedAt: 2
    }
    let durable: PersistedChatSession = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 5,
        runtimeTranscriptOwner: 'main',
        runtimeTranscriptLastRun: { promptMessageId: prompt.id, startedAt: 1 },
        messages: [prompt, response],
        updatedAt: 2
      })
    )
    const main = new SessionPersistenceStateOwner({
      repository: {
        loadSessionWithDiagnostics: async () => ({ status: 'found', session: durable }),
        saveSession: async (candidate) => {
          durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
          return durable
        }
      },
      fileIndex: { syncSession: async () => [] },
      assertMutable: () => undefined,
      notifyFilesChanged: () => undefined,
      notifyRuntimeContextSessionUpdated: () => undefined,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>((submitted, options) =>
      main.saveSession(submitted, sanitizeRendererSaveSessionOptions(options, submitted))
    )
    const api = createApi({ saveSession })

    useSessionStore.getState().hydrateSessions([durable])
    const save = createStoreSaver(api, useSessionStore.getState())
    const saves: Promise<unknown>[] = []
    const unsubscribe = useSessionStore.subscribe((state) => {
      saves.push(save(state))
    })
    try {
      useSessionStore.getState().truncateSessionFromMessage(durable.id, prompt.id)
      const revised = useSessionStore.getState().appendUserMessage({
        sessionId: durable.id,
        content: 'Revised prompt'
      })!
      await Promise.all(saves)

      expect(saveSession).toHaveBeenCalledOnce()
      expect(durable.activeRun).toMatchObject({ promptMessageId: revised.messageId })
      expect(durable.conversationGraph?.messages).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: revised.messageId })])
      )
    } finally {
      unsubscribe()
      resetSessionConversationIntentsForTests()
    }
  })

  it('does not merge competing edits that select different Branch identities', async () => {
    const target = {
      id: 'prompt-1',
      role: 'user' as const,
      content: 'Original prompt',
      status: 'complete' as const,
      eventIds: [] as string[],
      createdAt: 1,
      updatedAt: 1
    }
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [target]
      })
    )
    const authoritative = {
      ...base,
      revision: 9,
      messages: [],
      conversationGraph: forkEditedConversationMessage(
        base.conversationGraph,
        target.id,
        'remote-edit-branch',
        2
      ),
      updatedAt: base.updatedAt + 1
    }
    const conflict = new SessionRevisionConflictError(8, 9)
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>().mockRejectedValue(conflict)
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().removeMessage(base.id, target.id)

    await expect(save(useSessionStore.getState())).rejects.toBe(conflict)
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('rebases a Reviewer correction insertion over concurrent Main runtime authority', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Make the claim.',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
    )
    const authoritative = {
      ...base,
      revision: 9,
      runtimeContext: { version: 1 as const, revision: 1 },
      updatedAt: base.updatedAt + 1
    }
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 10 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().appendRoutedUserMessage({
      sessionId: base.id,
      messageId: 'reviewer-correction-1',
      eventId: 'reviewer-correction-event-1',
      content: '[Auditor] Correct the unsupported claim.',
      createdAt: 2,
      attribution: {
        kind: 'application',
        feature: 'reviewer',
        purpose: 'correction',
        causeReviewId: 'review-1'
      }
    })

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 9,
      runtimeContext: authoritative.runtimeContext,
      messages: [
        expect.objectContaining({ id: 'prompt-1' }),
        expect.objectContaining({
          id: 'reviewer-correction-1',
          attribution: {
            kind: 'application',
            feature: 'reviewer',
            purpose: 'correction',
            causeReviewId: 'review-1'
          }
        })
      ]
    })
  })

  it('does not retry when the same graph identity changed concurrently', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({
        projectId: 'project-a',
        revision: 8,
        agentModel: 'base-model'
      })
    )
    const authoritative = {
      ...base,
      revision: 9,
      conversationGraph: {
        ...base.conversationGraph,
        runtimeSegments: base.conversationGraph.runtimeSegments.map((segment) => ({
          ...segment,
          model: 'remote-model'
        }))
      },
      updatedAt: base.updatedAt + 1
    }
    const conflict = new SessionRevisionConflictError(8, 9)
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>().mockRejectedValue(conflict)
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    const local = useSessionStore.getState().sessions[0]
    useSessionStore.setState({
      sessions: [
        {
          ...local,
          conversationGraph: {
            ...local.conversationGraph!,
            runtimeSegments: local.conversationGraph!.runtimeSegments.map((segment) => ({
              ...segment,
              model: 'local-model'
            }))
          },
          updatedAt: local.updatedAt + 1
        }
      ]
    })

    await expect(save(useSessionStore.getState())).rejects.toBe(conflict)
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('does not retry when both the local and authoritative conversation graphs changed', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({ projectId: 'project-a', revision: 1 })
    )
    const authoritative = materializeSessionConversationGraph({
      ...base,
      revision: 2,
      messages: [
        {
          id: 'remote-message',
          role: 'user',
          content: 'Changed in another window',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ],
      updatedAt: base.updatedAt + 1
    })
    const conflict = new SessionRevisionConflictError(1, 2)
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>().mockRejectedValue(conflict)
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(authoritative),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().appendUserMessage({
      sessionId: base.id,
      content: 'Different local update',
      cwd: base.cwd,
      projectId: base.projectId
    })

    await expect(save(useSessionStore.getState())).rejects.toBe(conflict)
    expect(api.loadOne).toHaveBeenCalledOnce()
    expect(saveSession).toHaveBeenCalledOnce()
  })

  it('rebases from the exact externally published authority after a later revision conflict', async () => {
    const base = materializeSessionConversationGraph(
      createPersistedSession({ projectId: 'project-a', revision: 1 })
    )
    const published = materializeSessionConversationGraph({
      ...base,
      revision: 2,
      messages: [
        {
          id: 'published-message',
          role: 'agent',
          content: 'Published by Main',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ],
      updatedAt: base.updatedAt + 1
    })
    const latest = materializeSessionConversationGraph({
      ...published,
      revision: 3,
      messages: [
        ...published.messages,
        {
          id: 'latest-message',
          role: 'agent',
          content: 'Newer authoritative graph',
          status: 'complete',
          eventIds: [],
          createdAt: 3,
          updatedAt: 3
        }
      ],
      updatedAt: published.updatedAt + 1
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(2, 3))
      .mockImplementationOnce(async (submitted) => ({ ...submitted, revision: 4 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValue(latest),
      saveSession
    })

    useSessionStore.getState().hydrateSessions([base])
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().upsertPersistedSession(published)
    await save(useSessionStore.getState())
    expect(toPersistedSession(useSessionStore.getState().sessions[0]).conversationGraph).toEqual(
      published.conversationGraph
    )
    useSessionStore.getState().renameSession(base.id, 'Local title')

    await expect(save(useSessionStore.getState())).resolves.toBeUndefined()

    expect(saveSession).toHaveBeenCalledTimes(2)
    expect(saveSession.mock.calls[0][0]).toMatchObject({ revision: 2, title: 'Local title' })
    expect(saveSession.mock.calls[1][0]).toMatchObject({ revision: 3, title: 'Local title' })
    expect(saveSession.mock.calls[1][0].messages).toEqual(latest.messages)
  })

  it.each([undefined, 'main'] as const)(
    'still saves an unsaved local title after a newer remote Session projection (owner=%s)',
    async (runtimeTranscriptOwner) => {
      const persisted = materializeSessionConversationGraph(
        createPersistedSession({
          projectId: 'project-a',
          runtimeTranscriptOwner,
          revision: 1,
          title: 'Original'
        })
      )
      const remote = materializeSessionConversationGraph({
        ...persisted,
        revision: 2,
        title: 'Remote title',
        messages: [
          {
            id: 'remote-message',
            role: 'agent',
            content: 'Saved in another window',
            status: 'complete',
            eventIds: [],
            createdAt: persisted.updatedAt + 1,
            updatedAt: persisted.updatedAt + 1
          }
        ],
        updatedAt: persisted.updatedAt + 10
      })
      const saveSession = vi
        .fn<SessionPersistenceApi['saveSession']>()
        .mockImplementation(async (submitted) => ({
          ...submitted,
          revision: (submitted.revision ?? 0) + 1
        }))
      const api = createApi({ saveSession })
      useSessionStore.getState().hydrateSessions([persisted])
      const save = createStoreSaver(api, useSessionStore.getState())

      useSessionStore.getState().renameSession('session-1', 'Local draft')
      useSessionStore.getState().upsertPersistedSession(remote)
      await save(useSessionStore.getState())

      expect(useSessionStore.getState().sessions[0].title).toBe('Local draft')
      expect(useSessionStore.getState().sessions[0].unsavedTitle).toBeUndefined()
      expect(saveSession).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Local draft', revision: 2 }),
        { conflictRebaseFields: ['title'] }
      )
    }
  )

  it('reports an earlier failed write even when a later queued write succeeds', async () => {
    const api = createApi({
      saveSession: vi.fn().mockRejectedValue(new Error('disk full')),
      saveManifest: vi.fn().mockResolvedValue(undefined)
    })
    const save = createStoreSaver(api)

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Persist me',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })

    await expect(save(useSessionStore.getState())).rejects.toThrow('disk full')
    expect(api.saveSession).toHaveBeenCalledOnce()
    expect(api.saveManifest).toHaveBeenCalledOnce()
  })

  it('keeps an explicit latest Session save after older store snapshots', async () => {
    const firstSave = createDeferred<void>()
    let durableTitle = ''
    const saveSession = vi.fn(async (submitted: PersistedChatSession) => {
      if (submitted.title === 'Queued first') await firstSave.promise
      durableTitle = submitted.title
      return submitted
    })
    const api = createApi({ saveSession })
    const persistence = createOrderedSessionPersistence(api)

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'First',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })
    const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)

    useSessionStore.getState().renameSession('session-1', 'Queued first')
    const queuedFirst = save(useSessionStore.getState())
    await flushMicrotasks()
    useSessionStore.getState().renameSession('session-1', 'Queued stale')
    const queuedStale = save(useSessionStore.getState())
    useSessionStore.getState().renameSession('session-1', 'Artifact latest')
    const latestSession = toPersistedSession(useSessionStore.getState().sessions[0])
    const explicitLatest = persistence.saveSession(latestSession)

    await flushMicrotasks()
    expect(saveSession).toHaveBeenCalledOnce()

    firstSave.resolve()
    await Promise.all([queuedFirst, queuedStale, explicitLatest])

    expect(saveSession).toHaveBeenCalledTimes(3)
    expect(durableTitle).toBe('Artifact latest')
  })

  it('stamps an explicit queued save with the last durable revision', async () => {
    const firstSave = createDeferred<PersistedChatSession>()
    const saveSession = vi.fn<SessionPersistenceApi['saveSession']>(async (submitted) => ({
      ...submitted,
      revision: 3
    }))
    const persistence = createOrderedSessionPersistence(createApi({ saveSession }))
    const session = createPersistedSession({ revision: 1 })

    const storeSave = persistence.saveLatestSession('session:session-1', () => firstSave.promise)
    const explicitSave = persistence.saveSession({ ...session, title: 'Explicit latest' })
    firstSave.resolve({ ...session, revision: 2 })
    await Promise.all([storeSave, explicitSave])

    expect(saveSession).toHaveBeenCalledOnce()
    expect(saveSession.mock.calls[0][0]).toMatchObject({
      revision: 2,
      title: 'Explicit latest'
    })
  })

  it('flushes only after explicit and coalesced queued writes settle', async () => {
    const firstSave = createDeferred<PersistedChatSession>()
    const latestSave = createDeferred<PersistedChatSession>()
    const api = createApi({
      saveSession: vi.fn(() => firstSave.promise)
    })
    const persistence = createOrderedSessionPersistence(api)
    const session = createPersistedSession()

    const saving = persistence.saveSession(session)
    const savingLatest = persistence.saveLatestSession('session-1', () => latestSave.promise)
    let flushed = false
    const flushing = persistence.flush().then(() => {
      flushed = true
    })
    await flushMicrotasks()

    expect(flushed).toBe(false)
    firstSave.resolve(session)
    await saving
    await flushMicrotasks()
    expect(flushed).toBe(false)

    latestSave.resolve(session)
    await savingLatest
    await flushing
    expect(flushed).toBe(true)
  })

  it('keeps a deferred conversation command unresolved until Main acknowledges it', async () => {
    let acknowledged = false
    const command = {
      id: 'append-user-deferred',
      kind: 'append-user' as const,
      timestamp: 2,
      branchId: 'branch-1',
      message: {
        id: 'message-2',
        role: 'user' as const,
        content: 'Deferred prompt',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      }
    }
    const saveSession = vi.fn(async (session: PersistedChatSession) => ({
      ...session,
      ...(acknowledged ? { runtimeConversationCommandIds: [command.id] } : {})
    }))
    const persistence = createOrderedSessionPersistence(createApi({ saveSession }))
    const session = createPersistedSession({ runtimeTranscriptOwner: 'main' })

    await persistence.saveSession(session, { conversationCommands: [command] })
    await expect(persistence.flush()).rejects.toMatchObject({
      code: 'session-conversation-deferred'
    })

    acknowledged = true
    await persistence.saveSession(session, { conversationCommands: [command] })
    await expect(persistence.flush()).resolves.toBeUndefined()
  })

  it('scopes deferred flush checks and prunes removed session targets', async () => {
    const command = {
      id: 'append-user-other-session',
      kind: 'append-user' as const,
      timestamp: 2,
      branchId: 'branch-1',
      message: {
        id: 'message-2',
        role: 'user' as const,
        content: 'Deferred prompt',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      }
    }
    const persistence = createOrderedSessionPersistence(
      createApi({ saveSession: vi.fn(async (session) => session) })
    )
    const session = createPersistedSession({ id: 'session-a', runtimeTranscriptOwner: 'main' })

    await persistence.saveSession(session, { conversationCommands: [command] })
    await expect(persistence.flush('session:session-b')).resolves.toBeUndefined()
    persistence.pruneDeferredConversationCommands([])
    await expect(persistence.flush()).resolves.toBeUndefined()
  })

  it('isolates session flush failures while retaining the global shutdown barrier', async () => {
    const session = createPersistedSession()
    const failure = new Error('Other Session write failed')
    const persistence = createOrderedSessionPersistence(
      createApi({ saveSession: vi.fn().mockRejectedValue(failure) })
    )
    await expect(persistence.saveSession(session)).rejects.toBe(failure)
    await expect(persistence.flush('session:unrelated')).resolves.toBeUndefined()
    await expect(persistence.flush(`session:${session.id}`)).rejects.toBe(failure)
    await expect(persistence.flush()).rejects.toBe(failure)
  })

  it('keeps an explicit save revision conflict unresolved until that Session saves successfully', async () => {
    const session = createPersistedSession({ revision: 1 })
    const conflict = new SessionRevisionConflictError(1, 2)
    const saveSession = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ ...session, revision: 3 })
    vi.stubGlobal('window', {
      api: {
        sessions: {
          saveSession,
          saveManifest: vi.fn().mockResolvedValue(undefined)
        }
      }
    })
    try {
      await expect(saveSessionInOrder(session)).rejects.toBe(conflict)
      // The unresolved revision guard survives queue error cleanup and must retain its scope.
      resetSessionPersistenceWriteFailuresForTests()
      await expect(flushSessionPersistence('session:unrelated')).resolves.toBeUndefined()
      await expect(flushSessionPersistence(`session:${session.id}`)).rejects.toMatchObject({
        code: 'session-revision-conflict'
      })
      await expect(flushSessionPersistence()).rejects.toMatchObject({
        code: 'session-revision-conflict'
      })

      await expect(saveSessionInOrder({ ...session, revision: 2 })).resolves.toMatchObject({
        revision: 3
      })
      await expect(flushSessionPersistence()).resolves.toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['claude-code', 'opencode', 'codex-response', 'codex-bridge'] as const)(
    'adopts the durable identity of the same completed %s Task reply before export',
    async (agentFrameworkId) => {
      const { base, submitted, latest } = createCompletedTaskReplyConflict(
        agentFrameworkId === 'codex-response' || agentFrameworkId === 'codex-bridge'
          ? 'codex'
          : agentFrameworkId
      )
      const saveSession = vi
        .fn<SessionPersistenceApi['saveSession']>()
        .mockRejectedValueOnce(new SessionRevisionConflictError(2, 3))
        .mockImplementation(async (session) => ({ ...session, revision: 4 }))
      const api = createApi({ loadOne: vi.fn().mockResolvedValue(latest), saveSession })
      const persistence = createOrderedSessionPersistence(api)
      persistence.seedAcknowledgedSessions([base])

      const saved = await saveSessionInOrder(submitted, persistence, api)
      expect(saved).toMatchObject({
        revision: 4,
        status: 'idle',
        title: 'Local title',
        taskRunCommitId: 'completed-task'
      })
      expect(saved.activeRun).toBeUndefined()
      expect(saved.conversationGraph).toEqual(latest.conversationGraph)
      expect(saved.messages.map(({ id }) => id)).toEqual(['cli-prompt', 'durable-task-reply'])
      await expect(persistence.flush()).resolves.toBeUndefined()
    }
  )

  it('forwards an explicit preference field through an ordered Session save', async () => {
    const session = createPersistedSession({ memoryEnabled: false })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockImplementation(async (value) => ({ ...value, revision: 1 }))
    const api = createApi({ saveSession })
    const persistence = createOrderedSessionPersistence(api)

    await saveSessionInOrder(session, persistence, api, {
      conflictRebaseFields: ['memoryEnabled']
    })

    expect(saveSession).toHaveBeenCalledWith(expect.objectContaining(session), {
      conflictRebaseFields: ['memoryEnabled']
    })
  })

  it('retains the renderer terminal context sample while reconciling the Task reply identity', async () => {
    const { base, submitted, latest } = createCompletedTaskReplyConflict()
    const sample = {
      id: 'stop-event',
      timestamp: 4,
      termination: { kind: 'stop' as const, stopReason: 'end_turn' as const },
      contextWindow: { used: 10, size: 100 },
      source: 'local-estimate' as const
    }
    submitted.conversationGraph!.messages[0].contextWindowSamples = [sample]
    submitted.conversationGraph!.messages[0].updatedAt = 4
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(2, 3))
      .mockImplementation(async (session) => ({ ...session, revision: 4 }))
    const api = createApi({ loadOne: vi.fn().mockResolvedValue(latest), saveSession })
    const persistence = createOrderedSessionPersistence(api)
    persistence.seedAcknowledgedSessions([base])
    const saved = await saveSessionInOrder(submitted, persistence, api)
    expect(saved.status).toBe('idle')
    expect(saved.messages[0].contextWindowSamples).toEqual([sample])
    expect(saved.messages.map(({ id }) => id)).toEqual(['cli-prompt', 'durable-task-reply'])
    await expect(persistence.flush()).resolves.toBeUndefined()
  })

  it.each(['content', 'events', 'attachment', 'branch', 'existing-reply'] as const)(
    'retains a real Task reply conflict when %s differs',
    async (difference) => {
      const { base, submitted, latest } = createCompletedTaskReplyConflict()
      const reply = submitted.conversationGraph!.messages.at(-1)!
      if (difference === 'content') reply.content = 'Different local content'
      if (difference === 'events') reply.eventIds = ['unrelated-event']
      if (difference === 'attachment') reply.artifactIds = ['local-artifact']
      if (difference === 'branch')
        submitted.conversationGraph!.frames[0].activeBranchId = 'other-branch'
      if (difference === 'existing-reply') {
        base.conversationGraph = structuredClone(submitted.conversationGraph)
        base.conversationGraph!.messages.at(-1)!.content = 'Earlier local reply'
      }
      const conflict = new SessionRevisionConflictError(2, 3)
      const saveSession = vi.fn<SessionPersistenceApi['saveSession']>().mockRejectedValue(conflict)
      const api = createApi({ loadOne: vi.fn().mockResolvedValue(latest), saveSession })
      const persistence = createOrderedSessionPersistence(api)
      persistence.seedAcknowledgedSessions([base])
      await expect(saveSessionInOrder(submitted, persistence, api)).rejects.toBe(conflict)
      expect(saveSession).toHaveBeenCalledOnce()
      await expect(persistence.flush()).rejects.toBe(conflict)
    }
  )

  it.each([false, true])(
    'does not let a queued Task projection (reply=%s) resurrect a completion',
    async (hasReply) => {
      const { base, submitted, latest } = createCompletedTaskReplyConflict()
      if (!hasReply) {
        submitted.messages = base.messages
        submitted.conversationGraph = base.conversationGraph
      }
      useSessionStore.getState().hydrateSessions([base])
      const api = createApi({
        saveSession: vi.fn(async (session) => ({ ...session, revision: 4 }))
      })
      const save = createStoreSaver(api, useSessionStore.getState())
      // Mutate the live projection before its queued write starts, then receive Main completion.
      useSessionStore.setState({
        sessions: [hydrateSession(submitted)]
      })
      const queued = save(useSessionStore.getState())
      useSessionStore.getState().upsertPersistedSession(latest)
      await save(useSessionStore.getState())
      await queued
      const saved = vi.mocked(api.saveSession).mock.calls[0][0]
      expect(saved).toMatchObject({ revision: 3, status: 'idle', title: 'Local title' })
      expect(saved.activeRun).toBeUndefined()
      expect(saved.conversationGraph).toEqual(latest.conversationGraph)
      expect(api.saveSession).toHaveBeenCalledOnce()
    }
  )

  it.each([false, true])(
    'saves only a queued user edit after Main completes the CLI Task (rename=%s)',
    async (rename) => {
      const fixture = createCompletedTaskReplyConflict()
      const base = { ...fixture.base, revision: 3, runtimeTranscriptOwner: 'main' as const }
      let durable: PersistedChatSession = {
        ...fixture.latest,
        revision: 5,
        runtimeTranscriptOwner: 'main',
        runtimeTranscriptLastRun: base.activeRun
      }
      const completed = structuredClone(durable)
      const repositorySave = vi.fn(async (candidate: PersistedChatSession) => {
        durable = structuredClone({ ...candidate, revision: (durable.revision ?? 0) + 1 })
        return durable
      })
      const main = new SessionPersistenceStateOwner({
        repository: {
          loadSessionWithDiagnostics: async () => ({ status: 'found', session: durable }),
          saveSession: repositorySave
        },
        fileIndex: { syncSession: async () => [] },
        assertMutable: () => undefined,
        notifyFilesChanged: () => undefined,
        notifyRuntimeContextSessionUpdated: () => undefined,
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
      const manifest = createDeferred<void>()
      const api = createApi({
        saveManifest: vi.fn(() => manifest.promise),
        loadOne: vi.fn(async () => structuredClone(durable)),
        saveSession: vi.fn((submitted, options) =>
          main.saveSession(submitted, sanitizeRendererSaveSessionOptions(options, submitted))
        )
      })
      const persistence = createOrderedSessionPersistence(api)
      useSessionStore.getState().hydrateSessions([base])
      const save = createStoreSaver(api, useSessionStore.getState(), {}, persistence)
      const blocking = persistence.saveManifest({ lastSessionId: base.id })

      // A delayed renderer has only part of the reply when Main's completion overtakes its save.
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: base.id,
        streamId: 'provider-stream',
        eventId: 'runtime-event',
        promptMessageId: base.messages[0].id,
        content: 'Same runtime'
      })
      if (rename) useSessionStore.getState().renameSession(base.id, 'Local title')
      const queued = save(useSessionStore.getState())
      useSessionStore.getState().applyDurableSessionProjection({
        source: useSessionStore.getState().sessions[0],
        session: completed,
        mode: 'runtime-transcript-authority'
      })
      await save(useSessionStore.getState())
      const flushed = persistence.flush()
      // Attach the expectations before releasing the queue so rejections are always observed.
      const assertions = Promise.all([
        expect(queued).resolves.toBeUndefined(),
        expect(flushed).resolves.toBeUndefined()
      ])
      manifest.resolve()
      await blocking
      await assertions

      expect(api.saveSession).toHaveBeenCalledTimes(rename ? 1 : 0)
      expect(repositorySave).toHaveBeenCalledTimes(rename ? 1 : 0)
      expect(durable).toMatchObject({
        status: 'idle',
        revision: rename ? 6 : 5,
        title: rename ? 'Local title' : completed.title,
        conversationGraph: completed.conversationGraph,
        messages: completed.messages
      })
      expect(durable.activeRun).toBeUndefined()
      expect(toPersistedSession(useSessionStore.getState().sessions[0]).messages).toEqual(
        completed.messages
      )
    }
  )

  it('rebases an explicit Session save over a disjoint concurrent main-process update', async () => {
    const base = createPersistedSession({ revision: 8, computeConcurrencyLimit: 1 })
    const submitted = createPersistedSession({
      revision: 8,
      computeConcurrencyLimit: 2,
      messages: [
        {
          id: 'message-1',
          role: 'agent',
          content: 'Artifact ready',
          status: 'complete',
          eventIds: [],
          artifactIds: ['artifact-1'],
          createdAt: 2,
          updatedAt: 2
        }
      ]
    })
    const latest = createPersistedSession({
      revision: 9,
      computeConcurrencyLimit: 3,
      runtimeContext: {
        version: 1,
        revision: 1,
        permission: {
          state: 'pending',
          request: {
            requestId: 'permission-1',
            sessionId: base.id,
            toolCallId: 'tool-1',
            title: 'Run Notebook',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
          },
          originatingPromptMessageId: 'message-1',
          fingerprint: 'a'.repeat(64),
          createdAt: 3
        }
      }
    })
    const latestLoad = createDeferred<PersistedChatSession | undefined>()
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(8, 9))
      .mockImplementationOnce(async (session) => ({ ...session, revision: 10 }))
      .mockImplementationOnce(async (session) => ({ ...session, revision: 11 }))
    const api = createApi({
      loadOne: vi.fn(() => latestLoad.promise),
      saveSession
    })
    const persistence = createOrderedSessionPersistence(api)

    useSessionStore.getState().hydrateSessions([base])
    createStoreSaver(api, useSessionStore.getState(), {}, persistence)

    const explicitSave = saveSessionInOrder(submitted, persistence, api)
    await flushMicrotasks()
    expect(api.loadOne).toHaveBeenCalledWith({
      projectId: base.projectId,
      sessionId: base.id
    })

    const laterSave = persistence.saveSession({ ...submitted, title: 'Later queued save' })
    await flushMicrotasks()
    expect(saveSession).toHaveBeenCalledOnce()

    latestLoad.resolve(latest)
    await expect(explicitSave).resolves.toMatchObject({
      revision: 10,
      messages: submitted.messages,
      computeConcurrencyLimit: latest.computeConcurrencyLimit,
      runtimeContext: latest.runtimeContext
    })
    await expect(laterSave).resolves.toMatchObject({
      revision: 11,
      title: 'Later queued save'
    })
    expect(saveSession).toHaveBeenCalledTimes(3)
    expect(saveSession.mock.calls[1][0]).toMatchObject({
      revision: 9,
      messages: submitted.messages,
      computeConcurrencyLimit: latest.computeConcurrencyLimit,
      runtimeContext: latest.runtimeContext
    })
    expect(saveSession.mock.calls[2][0]).toMatchObject({
      revision: 10,
      title: 'Later queued save'
    })
  })

  it('rebases an explicit PDF message save across successive main-owned revisions', async () => {
    const pdfContext = {
      version: 1 as const,
      bindings: [
        {
          version: 1 as const,
          bindingId: 'binding-1',
          sourceKind: 'upload-version' as const,
          sourceFileId: 'upload-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf' as const,
          sizeBytes: 12,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }
    const message = {
      id: 'message-1',
      role: 'user' as const,
      content: 'Explain this page',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 2,
      updatedAt: 2
    }
    const base = createPersistedSession({ revision: 1, messages: [message] })
    const submitted = createPersistedSession({
      revision: 1,
      messages: [{ ...message, pdfContext }]
    })
    const linked = createPersistedSession({
      revision: 2,
      messages: [message],
      runtimeContext: { version: 1, revision: 1, pdfContext }
    })
    const generatedDetails = createPersistedSession({
      ...linked,
      revision: 3,
      title: 'Generated title',
      description: 'Generated description',
      sessionDetailsSource: 'generated'
    })
    const saveSession = vi
      .fn<SessionPersistenceApi['saveSession']>()
      .mockRejectedValueOnce(new SessionRevisionConflictError(1, 2))
      .mockRejectedValueOnce(new SessionRevisionConflictError(2, 3))
      .mockImplementationOnce(async (session) => ({ ...session, revision: 4 }))
    const api = createApi({
      loadOne: vi.fn().mockResolvedValueOnce(linked).mockResolvedValueOnce(generatedDetails),
      saveSession
    })
    const persistence = createOrderedSessionPersistence(api)
    persistence.seedAcknowledgedSessions([base])

    await expect(saveSessionInOrder(submitted, persistence, api)).resolves.toMatchObject({
      revision: 4,
      title: generatedDetails.title,
      runtimeContext: linked.runtimeContext,
      messages: [{ pdfContext }]
    })
    expect(api.loadOne).toHaveBeenCalledTimes(2)
    expect(saveSession).toHaveBeenCalledTimes(3)
    expect(saveSession.mock.calls[2][0]).toMatchObject({
      revision: 3,
      title: generatedDetails.title,
      runtimeContext: linked.runtimeContext,
      messages: [{ pdfContext }]
    })
  })
})

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve
  })

  return { promise, resolve }
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('passive plan projection hydration', () => {
  it('does not save the conversation merely to display its existing plan', async () => {
    const base = createPersistedSession({ revision: 42 })
    useSessionStore.getState().hydrateSessions([base])
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().setActivePlanProjection(base.id, createHistoricalPlan('plan-a', 1))
    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].updatedAt).toBe(base.updatedAt)
    expect(useSessionStore.getState().sessions[0].activePlanProjection?.artifactVersionId).toBe(
      'plan-a'
    )
    useSessionStore
      .getState()
      .invalidateActivePlanProjection(base.id, { artifactVersionId: 'plan-a', revision: 1 })
    await save(useSessionStore.getState())
    useSessionStore.getState().setActivePlanProjection(base.id, createHistoricalPlan('plan-a', 1))
    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it.each([undefined, 'main'] as const)(
    'still saves a real local title edit after displaying a plan (owner=%s)',
    async (runtimeTranscriptOwner) => {
      const base = createPersistedSession({ revision: 42, runtimeTranscriptOwner })
      useSessionStore.getState().hydrateSessions([base])
      const api = createApi()
      const save = createStoreSaver(api, useSessionStore.getState())
      useSessionStore.getState().setActivePlanProjection(base.id, createHistoricalPlan('plan-a', 1))
      useSessionStore.getState().renameSession(base.id, 'Edited title')
      await save(useSessionStore.getState())
      expect(api.saveSession).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Edited title' }),
        { conflictRebaseFields: ['title'] }
      )
    }
  )
})

describe('passive summary hydration', () => {
  it('does not read and rewrite full sessions when the project list is hydrated', async () => {
    const base = createPersistedSession({ revision: 42 })
    const api = createApi({ loadOne: vi.fn().mockResolvedValue(base) })
    const save = createStoreSaver(api, useSessionStore.getState())
    const summary: SessionSummary = {
      number: 1,
      id: base.id,
      projectId: base.projectId,
      title: base.title,
      status: 'idle',
      presentedStatus: 'idle',
      revision: 42,
      pinned: false,
      activeMessageCount: 0,
      artifactCount: 0,
      filesRevision: 0,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
      needsStartupRecovery: false
    }
    useSessionStore.getState().hydrateSessionSummaries([summary], undefined)
    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
    expect(api.loadOne).not.toHaveBeenCalled()
    useSessionStore.getState().hydrateSessionSummaries([{ ...summary }], undefined)
    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
    expect(api.loadOne).not.toHaveBeenCalled()
  })

  it('preserves live session state while applying refreshed summary metadata', async () => {
    const base = createPersistedSession({
      revision: 4,
      status: 'running',
      activeRun: { promptMessageId: 'prompt-1', startedAt: 1 },
      messages: [
        {
          id: 'prompt-1',
          role: 'user',
          content: 'Keep this loaded message',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([base])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        title: 'Unsaved title',
        unsavedTitle: true,
        interactionState: { permission: true, elicitation: false, plan: false }
      }))
    }))

    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: base.id,
          projectId: base.projectId,
          title: 'Refreshed title',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: true,
          revision: 5,
          activeMessageCount: 1,
          artifactCount: 2,
          filesRevision: 3,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt + 1,
          needsStartupRecovery: false
        }
      ],
      undefined,
      undefined,
      undefined,
      true
    )

    await save(useSessionStore.getState())
    expect(api.saveSession).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Unsaved title',
      unsavedTitle: true,
      status: 'running',
      activeRun: base.activeRun,
      pinned: true,
      revision: 5,
      artifactCount: 2,
      filesRevision: 3,
      interactionState: { permission: true, elicitation: false, plan: false }
    })
    expect(useSessionStore.getState().sessions[0].contentLoaded).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages[0].content).toBe(
      'Keep this loaded message'
    )
  })

  it('preserves waiting session state while applying refreshed summary metadata', () => {
    const base = createPersistedSession({
      revision: 4,
      status: 'waiting-permission'
    })
    useSessionStore.getState().hydrateSessions([base])

    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: base.id,
          projectId: base.projectId,
          title: base.title,
          status: 'idle',
          presentedStatus: 'idle',
          pinned: base.pinned ?? false,
          revision: 5,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt + 1,
          needsStartupRecovery: false
        }
      ],
      undefined,
      undefined,
      undefined,
      true
    )

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      revision: 5
    })
  })

  it('keeps newer live metadata when an older summary arrives', () => {
    const base = createPersistedSession({
      revision: 5,
      title: 'Current title',
      pinned: true,
      status: 'running',
      activeRun: { promptMessageId: 'prompt-1', startedAt: 1 }
    })
    useSessionStore.getState().hydrateSessions([base])

    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: base.id,
          projectId: base.projectId,
          title: 'Stale title',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 4,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt - 1,
          needsStartupRecovery: false
        }
      ],
      undefined,
      undefined,
      undefined,
      true
    )

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Current title',
      pinned: true,
      status: 'running',
      revision: 5
    })
  })

  it('does not save an idle transcript after a newer summary revision arrives', async () => {
    const base = createPersistedSession({
      revision: 4,
      pinned: false,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Older loaded message',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
    useSessionStore.getState().hydrateSessions([base])
    const api = createApi()
    const save = createStoreSaver(api, useSessionStore.getState())

    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: base.id,
          projectId: base.projectId,
          title: base.title,
          status: 'idle',
          presentedStatus: 'idle',
          revision: 5,
          pinned: false,
          activeMessageCount: 2,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt + 1,
          needsStartupRecovery: false
        }
      ],
      undefined,
      undefined,
      undefined,
      true
    )

    const refreshed = useSessionStore.getState().sessions[0]
    expect(refreshed.contentLoaded).toBe(false)
    expect(refreshed.messages).toEqual([])
    expect(isExternallyHydratedSession(refreshed)).toBe(true)

    await save(useSessionStore.getState())

    expect(api.saveSession).not.toHaveBeenCalled()
  })

  it('drops a partial history page when a newer summary revision arrives', () => {
    const base = createPersistedSession({ revision: 4 })
    useSessionStore.getState().hydrateSessions([base])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        contentLoaded: false,
        historyPage: { revision: 4, totalItems: 1, hasMore: true, beforeCursor: 'older' }
      }))
    }))

    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: base.id,
          projectId: base.projectId,
          title: base.title,
          status: 'idle',
          presentedStatus: 'idle',
          revision: 5,
          pinned: false,
          activeMessageCount: 1,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt + 1,
          needsStartupRecovery: false
        }
      ],
      undefined,
      undefined,
      undefined,
      true
    )

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      contentLoaded: false,
      messages: []
    })
    expect(useSessionStore.getState().sessions[0].historyPage).toBeUndefined()
  })
})

describe('desktop disconnect write admission', () => {
  it('refreshes authority while retaining the selected unsent conversation and local title draft', async () => {
    const original = hydrateSession(createPersistedSession())
    const pending = {
      ...hydrateSession(createPersistedSession({ id: 'local-draft' })),
      isPending: true
    }
    useSessionStore.setState({
      sessions: [{ ...original, title: 'Unsubmitted title', unsavedTitle: true }, pending],
      selectedSessionId: pending.id
    })
    await loadPersistedSessions(
      createApi({
        loadAll: vi
          .fn()
          .mockResolvedValue(
            createLoadResult([createPersistedSession({ revision: 5, title: 'Backend title' })])
          )
      }),
      () => true,
      { sessionId: pending.id },
      true
    )
    const state = useSessionStore.getState()
    expect(state.selectedSessionId).toBe(pending.id)
    expect(state.sessions.find((session) => session.id === pending.id)).toBe(pending)
    const restored = state.sessions.find((session) => session.id === original.id)!
    expect(restored.title).toBe('Unsubmitted title')
    expect(getExternallyHydratedSessionAuthority(restored)?.title).toBe('Backend title')
    expect(restored.revision).toBe(5)
  })

  it('invalidates queued explicit session and manifest writes without replaying a lost save response', async () => {
    let complete!: (value: PersistedChatSession) => void
    const saveSession = vi.fn(
      () =>
        new Promise<PersistedChatSession>((resolve) => {
          complete = resolve
        })
    )
    const saveManifest = vi.fn(async () => undefined)
    const persistence = createOrderedSessionPersistence(createApi({ saveSession, saveManifest }))
    const snapshot = createPersistedSession()
    const submitted = persistence.saveSession(snapshot)
    await vi.waitFor(() => expect(saveSession).toHaveBeenCalledOnce())
    const queuedSession = persistence.saveSession(snapshot)
    const queuedManifest = persistence.saveManifest({
      lastSessionId: snapshot.id
    })
    const settled = Promise.allSettled([submitted, queuedSession, queuedManifest])
    useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch: 1 })
    // The server persisted this first request before connection loss. Its late result does not
    // authorize either queued old snapshot to write through the replacement attachment.
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' })
    complete(snapshot)
    expect((await settled).map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
      'rejected'
    ])
    expect(saveSession).toHaveBeenCalledOnce()
    expect(saveManifest).not.toHaveBeenCalled()
  })
})
