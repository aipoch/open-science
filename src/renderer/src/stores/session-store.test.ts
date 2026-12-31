import { readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, relative, resolve } from 'node:path'

import {
  createSourceFile,
  forEachChild,
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isStringLiteralLike,
  ScriptKind,
  ScriptTarget,
  SyntaxKind,
  type Node
} from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ArtifactFile } from '../../../shared/artifacts'
import { MAX_ACP_RUNTIME_EVENTS } from '../../../shared/acp'
import { DEFAULT_PERMISSION_PROFILE } from '../../../shared/permission-profiles'
import {
  INTERRUPTED_SESSION_ERROR,
  SESSION_MANIFEST_VERSION,
  normalizeSessionFile,
  type PersistedChatSession,
  type PersistedToolActivity,
  type SessionPdfContext,
  type SessionRuntimeContext
} from '../../../shared/session-persistence'
import type { UploadedAttachment } from '../../../shared/uploads'
import type { ActivePlanProjection } from '../../../shared/session-plan/contract'
import {
  createLinearConversationGraph,
  validateConversationGraph
} from '../../../shared/conversation-graph'
import {
  createInitialSessionState,
  projectSessionActionability,
  toPersistedSession,
  useSessionStore,
  type ChatMessage,
  type ChatSession,
  type ToolActivity
} from './session-store'
import { mergePersistedRuntimeIdentityProjection } from './session-store-persistence-merge'
import { createStoreSaver } from '../lib/session-persistence/session-persistence'
import { usePackageOperationStore } from './package-operation-store'

const createArtifactFile = (overrides: Partial<ArtifactFile> = {}): ArtifactFile => ({
  id: 'artifact-session-1:run-1:result.txt',
  projectId: 'default-project',
  sessionId: 'artifact-session-1',
  runId: 'run-1',
  name: 'result.txt',
  path: '/Users/example/.open-science/artifacts/default-project/artifact-session-1/.pending/run-1/result.txt',
  fileUrl:
    'file:///Users/example/.open-science/artifacts/default-project/artifact-session-1/.pending/run-1/result.txt',
  size: 2,
  mtimeMs: 1710000000000,
  ...overrides
})

const createUploadAttachment = (
  overrides: Partial<UploadedAttachment> = {}
): UploadedAttachment => ({
  id: 'upload-1',
  sessionId: '.pending',
  name: 'first.png',
  originalName: 'first.png',
  path: '/Users/example/.open-science/uploads/default-project/.pending/first.png',
  mimeType: 'image/png',
  size: 1234,
  ...overrides
})

const createPdfContext = (): SessionPdfContext => ({
  version: 1,
  bindings: [
    {
      version: 1,
      bindingId: 'binding-1',
      sourceKind: 'artifact-version',
      sourceFileId: 'artifact-1',
      sourceVersionId: 'version-1',
      sourceSessionId: 'source-session-1',
      name: 'paper.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 42,
      checksum: 'a'.repeat(64),
      linkedAt: 1
    }
  ]
})

const createPlanProjection = (artifactVersionId: string): ActivePlanProjection => ({
  artifactId: `artifact-${artifactVersionId}`,
  artifactVersionId,
  artifactChecksum: 'a'.repeat(64),
  revision: 1,
  approval: 'pending',
  lifecycle: 'awaiting_approval',
  document: {
    schema_version: 1,
    task_summary: `Plan ${artifactVersionId}`,
    phases: [
      {
        name: 'Analysis',
        delegations: [
          {
            name: 'Primary agent',
            steps: [{ title: `Step ${artifactVersionId}`, description: 'Do the work.' }]
          }
        ]
      }
    ],
    desired_outputs: [],
    feasibility: { confidence: 'high', rationale: 'Inputs are available.' }
  },
  stepStatuses: {},
  stepStates: { Step: { status: 'not_started' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 0, inProgress: 0 }
})

const createCompletedPlanProjection = (
  artifactVersionId: string,
  originatingPromptMessageId: string
): ActivePlanProjection => ({
  ...createPlanProjection(artifactVersionId),
  originatingPromptMessageId,
  approval: 'approved',
  lifecycle: 'completed',
  stepStatuses: {
    [`Step ${artifactVersionId}`]: { status: 'completed', updatedAt: 4 }
  },
  stepStates: { [`Step ${artifactVersionId}`]: { status: 'completed' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 1, inProgress: 0 }
})

describe('session store', () => {
  it('keeps imported research browsable and archivable without enabling execution or edits', () => {
    const session = {
      status: 'idle' as const,
      packageOrigin: {
        importId: 'import-1',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 1,
        manifestChecksum: 'a'.repeat(64)
      }
    }
    const projection = projectSessionActionability(session)
    expect(projection.activity).toBe('inactive')
    expect(projection.actions.archive.allowed).toBe(true)
    for (const [action, value] of Object.entries(projection.actions)) {
      if (action !== 'archive') expect(value.allowed, action).toBe(false)
    }
  })
  it.each(['running', 'waiting-permission', 'waiting-for-user', 'waiting-plan-approval'] as const)(
    'presents imported %s history without live attention or archive blocking',
    (status) => {
      const session = {
        status,
        packageOrigin: {
          importId: 'import-1',
          sourceProjectId: 'source-project',
          sourceSessionId: 'source-session',
          importedAt: 1,
          manifestChecksum: 'a'.repeat(64)
        }
      }
      const projection = projectSessionActionability(session)
      expect(projection.activity).toBe('inactive')
      expect(projection.waitReason).toBeUndefined()
      expect(projection.blockingInteraction).toBeUndefined()
      expect(projection.attentionOwner).toBe('none')
      expect(projection.actions.archive.allowed).toBe(true)
      expect(projection.actions.startTurn.allowed).toBe(false)
    }
  )
  // Reset time and state so each store assertion starts from the same baseline.
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-04T08:00:00.000Z'))
    useSessionStore.setState(createInitialSessionState())
  })

  it('restores the Main-confirmed WSL setup presentation marker after restart', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Set up WSL2',
      projectId: 'project-1',
      cwd: '/workspace'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1' ? { ...session, wslSetup: true as const } : session
      )
    }))
    const current = useSessionStore.getState().sessions[0]
    const persisted = toPersistedSession(current)
    expect(persisted).not.toHaveProperty('wslSetup')
    expect(persisted).not.toHaveProperty('setupSessionToken')

    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: persisted.id,
          projectId: persisted.projectId,
          title: persisted.title,
          status: persisted.status,
          presentedStatus: persisted.status,
          pinned: false,
          revision: persisted.revision ?? 1,
          activeMessageCount: persisted.messages.length,
          artifactCount: persisted.artifacts?.length ?? 0,
          filesRevision: persisted.filesRevision ?? 0,
          createdAt: persisted.createdAt,
          updatedAt: persisted.updatedAt,
          needsStartupRecovery: false,
          wslSetup: true
        }
      ],
      persisted
    )

    expect(useSessionStore.getState().sessions[0].wslSetup).toBe(true)
  })

  it('keeps the projected WSL setup marker when lazy Session content hydrates', () => {
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: 'setup-session',
          projectId: 'project-1',
          title: 'Setup',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 1,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 1,
          updatedAt: 2,
          needsStartupRecovery: false,
          wslSetup: true
        },
        {
          number: 2,
          id: 'ordinary-session',
          projectId: 'project-1',
          title: 'Ordinary',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 1,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 1,
          updatedAt: 1,
          needsStartupRecovery: false
        }
      ],
      undefined
    )

    expect(useSessionStore.getState().sessions[0].wslSetup).toBe(true)
    expect(useSessionStore.getState().sessions[1].wslSetup).toBeUndefined()

    useSessionStore.getState().upsertPersistedSession({
      id: 'setup-session',
      projectId: 'project-1',
      title: 'Setup',
      cwd: '/workspace',
      status: 'idle',
      revision: 1,
      messages: [],
      createdAt: 1,
      updatedAt: 2
    })

    expect(useSessionStore.getState().sessions[0].wslSetup).toBe(true)
  })

  it.each([
    'runtime-context-authority',
    'permission-authority',
    'delegated-authority',
    'session-details-authority',
    'compute-host-access-authority',
    'archive-authority',
    'merge-upload-identities',
    'replace-persisted-if-current'
  ] as const)('preserves an incoming reset obligation through %s', (mode) => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Remember the selected branch',
      projectId: 'project-1',
      cwd: '/workspace'
    })
    useSessionStore.getState().finishRun('session-1')
    const source = useSessionStore.getState().sessions[0]
    const incoming = {
      ...toPersistedSession(source),
      revision: (source.revision ?? 0) + 1,
      branchContextResetRequired: true
    }

    useSessionStore.getState().applyDurableSessionProjection({ source, session: incoming, mode })

    const projected = useSessionStore.getState().sessions[0]
    expect(projected.branchContextResetRequired).toBe(true)
    expect(toPersistedSession(projected).branchContextResetRequired).toBe(true)
  })

  it.each([
    'upsert',
    'permission-authority',
    'runtime-context-authority',
    'merge-upload-identities',
    'changed-source-upload',
    'delegation-policy'
  ] as const)('preserves a reset-only stale projection through %s', (mode) => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'Keep the current conversation',
      projectId: 'project-1',
      cwd: '/workspace'
    })
    useSessionStore.getState().finishRun('session-1')
    const base = toPersistedSession(useSessionStore.getState().sessions[0])
    useSessionStore.getState().hydrateSessions([
      {
        ...base,
        revision: 2,
        runtimeContext: { version: 1, revision: 2 },
        updatedAt: base.updatedAt + 2
      }
    ])
    const source = useSessionStore.getState().sessions[0]
    const incoming = {
      ...base,
      revision: 1,
      runtimeContext: { version: 1 as const, revision: 1 },
      updatedAt: base.updatedAt + 1,
      branchContextResetRequired: true
    }
    if (mode === 'upsert') {
      useSessionStore.getState().upsertPersistedSession(incoming)
    } else if (mode === 'delegation-policy') {
      useSessionStore.getState().applyDelegationPolicyAuthority(incoming)
    } else {
      if (mode === 'changed-source-upload') {
        vi.setSystemTime(base.updatedAt + 3)
        useSessionStore.getState().renameSession('session-1', 'Unsaved local title')
      }
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: incoming,
        mode: mode === 'changed-source-upload' ? 'merge-upload-identities' : mode
      })
    }
    const projected = useSessionStore.getState().sessions[0]
    expect(projected.branchContextResetRequired).toBe(true)
    expect(projected.revision).toBe(2)
    expect(projected.runtimeContext?.revision).toBe(2)
    expect(projected.messages).toEqual(source.messages)
  })

  it('projects a durable unreadable-image marker onto the message upload and saves it', () => {
    const pending = useSessionStore.getState().appendUserMessage({
      sessionId: 'marker-session',
      content: 'Look at p.png',
      projectId: 'project-1',
      cwd: '/workspace',
      attachments: [
        createUploadAttachment({
          id: 'upload-p',
          name: 'p.png',
          originalName: 'p.png',
          size: 47
        })
      ]
    })
    useSessionStore.getState().finishRun('marker-session')
    const source = useSessionStore.getState().sessions.find(({ id }) => id === 'marker-session')!
    const base = toPersistedSession(source)
    const markUploads = <Message extends { id: string; uploads?: Array<{ id: string }> }>(
      message: Message
    ): Message =>
      message.id === pending?.messageId
        ? {
            ...message,
            uploads: message.uploads?.map((upload) =>
              upload.id === 'upload-p' ? { ...upload, imageUnreadable: true as const } : upload
            )
          }
        : message
    const incoming: PersistedChatSession = {
      ...base,
      revision: (base.revision ?? 0) + 1,
      updatedAt: base.updatedAt + 1,
      messages: base.messages.map(markUploads),
      ...(base.conversationGraph
        ? {
            conversationGraph: {
              ...base.conversationGraph,
              messages: base.conversationGraph.messages.map(markUploads)
            }
          }
        : {})
    }

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: incoming,
      mode: 'runtime-transcript-authority'
    })

    const projected = useSessionStore.getState().sessions.find(({ id }) => id === 'marker-session')!
    const upload = projected.messages.find(({ id }) => id === pending?.messageId)?.uploads?.[0]
    expect(upload).toMatchObject({ id: 'upload-p', imageUnreadable: true })
    expect(
      toPersistedSession(projected).messages.find(({ id }) => id === pending?.messageId)
        ?.uploads?.[0]
    ).toMatchObject({ id: 'upload-p', imageUnreadable: true })
  })

  it('keeps a newer runtime revision authoritative when Reading context was removed', () => {
    const merged = mergePersistedRuntimeIdentityProjection(
      {
        runtimeContext: {
          version: 1,
          revision: 1,
          pdfContext: createPdfContext()
        }
      },
      {
        runtimeContext: {
          version: 1,
          revision: 2
        }
      },
      { incomingOwnsFrameConflicts: true }
    )

    expect(merged.runtimeContext).toEqual({ version: 1, revision: 2 })
  })

  it.each([
    {
      currentRevision: 1,
      incomingRevision: 2,
      currentPending: false,
      incomingPending: true,
      expected: true
    },
    {
      currentRevision: 1,
      incomingRevision: 2,
      currentPending: true,
      incomingPending: false,
      expected: false
    },
    {
      currentRevision: 2,
      incomingRevision: 1,
      currentPending: true,
      incomingPending: false,
      expected: true
    },
    {
      currentRevision: 2,
      incomingRevision: 1,
      currentPending: false,
      incomingPending: true,
      expected: false
    },
    {
      currentRevision: 2,
      incomingRevision: 2,
      currentPending: true,
      incomingPending: false,
      expected: true
    }
  ])('merges network approval authority by runtime revision: %j', (scenario) => {
    const approval = {
      version: 1,
      kind: 'sandbox-network',
      state: 'pending',
      requestId: 'approval-fixture',
      sessionId: 'session-fixture',
      executionId: 'execution-fixture',
      commandFingerprint: 'a'.repeat(64),
      hostname: 'service.example.test',
      port: 443,
      runtime: 'bash',
      originatingPromptMessageId: 'prompt-fixture',
      agentFrameId: 'frame-fixture',
      messageBranchId: 'branch-fixture',
      createdAt: 1
    } satisfies NonNullable<SessionRuntimeContext['networkApprovals']>[number]
    const merged = mergePersistedRuntimeIdentityProjection(
      {
        runtimeContext: {
          version: 1,
          revision: scenario.currentRevision,
          ...(scenario.currentPending ? { networkApprovals: [approval] } : {})
        }
      },
      {
        runtimeContext: {
          version: 1,
          revision: scenario.incomingRevision,
          ...(scenario.incomingPending ? { networkApprovals: [approval] } : {})
        }
      },
      { incomingOwnsFrameConflicts: true }
    )
    expect(merged.runtimeContext?.networkApprovals).toEqual(
      scenario.expected ? [approval] : undefined
    )
    if (scenario.expected) expect(merged.runtimeContext?.networkApprovals?.[0]).not.toBe(approval)
  })

  it('preserves network approval authority when a delegated snapshot owns only delegated work', () => {
    const approval = {
      version: 1,
      kind: 'sandbox-network',
      state: 'pending',
      requestId: 'approval-fixture',
      sessionId: 'session-fixture',
      executionId: 'execution-fixture',
      commandFingerprint: 'a'.repeat(64),
      hostname: 'service.example.test',
      port: 443,
      runtime: 'bash',
      originatingPromptMessageId: 'prompt-fixture',
      agentFrameId: 'frame-fixture',
      messageBranchId: 'branch-fixture',
      createdAt: 1
    } satisfies NonNullable<SessionRuntimeContext['networkApprovals']>[number]
    const merged = mergePersistedRuntimeIdentityProjection(
      { runtimeContext: { version: 1, revision: 1, networkApprovals: [approval] } },
      {
        runtimeContext: {
          version: 1,
          revision: 2,
          delegatedWork: { records: [] },
          networkApprovals: [{ ...approval, requestId: 'unrelated-fixture' }]
        }
      },
      { incomingOwnsFrameConflicts: true, incomingOwnsRuntimeContext: false }
    )
    expect(merged.runtimeContext?.networkApprovals).toEqual([approval])
    expect(merged.runtimeContext?.networkApprovals?.[0]).not.toBe(approval)
    expect(merged.runtimeContext?.delegatedWork?.records).toEqual([])
  })

  it('starts empty so New can stay outside store state', () => {
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
  })

  it('projects one priority for simultaneous Session interactions', () => {
    const actionability = projectSessionActionability({
      id: 'session-actionability',
      projectId: 'project-1',
      title: 'Actionability',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      interactionState: { permission: true, elicitation: true, plan: true },
      messages: [],
      createdAt: 1,
      updatedAt: 1
    } as ChatSession)

    expect(actionability).toMatchObject({
      presentedStatus: 'waiting-permission',
      activity: 'waiting',
      attentionOwner: 'user',
      waitReason: 'waiting-permission',
      blockingInteraction: 'permission',
      actions: {
        startTurn: { allowed: false, disabledReason: 'permission-pending' },
        revise: { allowed: false, disabledReason: 'permission-pending' },
        branchFromMessage: { allowed: false, disabledReason: 'permission-pending' }
      }
    })
  })

  it.each(['idle', 'error'] as const)(
    'keeps foreground actions locked while runtime ownership outlives a %s projection',
    (status) => {
      const projection = projectSessionActionability({ status, agentPromptInFlight: true })

      expect(projection).toMatchObject({
        presentedStatus: 'running',
        activity: 'running',
        attentionOwner: 'agent'
      })
      for (const action of Object.values(projection.actions)) {
        expect(action).toEqual({ allowed: false, disabledReason: 'session-running' })
      }
      expect(projectSessionActionability({ status }).activity).toBe('inactive')
    }
  )

  it.each(['waiting-permission', 'waiting-for-user', 'waiting-plan-approval'] as const)(
    'preserves %s while Main still owns the foreground prompt',
    (status) => {
      expect(projectSessionActionability({ status, agentPromptInFlight: true })).toMatchObject({
        presentedStatus: status,
        activity: 'waiting',
        attentionOwner: 'user',
        waitReason: status,
        actions: { startTurn: { allowed: false } }
      })
    }
  )

  it('keeps delegated Permission actionable without giving it the main Composer lane', () => {
    const actionability = projectSessionActionability(
      {
        id: 'session-delegated-permission',
        projectId: 'project-1',
        title: 'Delegated permission',
        cwd: '/workspace',
        status: 'waiting-permission',
        interactionState: { permission: true, elicitation: false, plan: false },
        messages: [],
        createdAt: 1,
        updatedAt: 1
      } as ChatSession,
      { rootPermissionPending: false }
    )

    expect(actionability).toMatchObject({
      activity: 'waiting',
      attentionOwner: 'user',
      waitReason: 'waiting-permission',
      blockingInteraction: undefined,
      actions: {
        startTurn: { allowed: true },
        revise: { allowed: true },
        branchFromMessage: { allowed: false, disabledReason: 'permission-pending' }
      }
    })
  })

  it('projects runtime credential recovery as a non-persisted user interaction', () => {
    const actionability = projectSessionActionability(
      {
        id: 'session-credential',
        projectId: 'project-1',
        title: 'Credential recovery',
        cwd: '/workspace',
        status: 'running',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      } as ChatSession,
      {
        credentialPending: true
      }
    )

    expect(actionability).toMatchObject({
      presentedStatus: 'waiting-for-user',
      activity: 'waiting',
      attentionOwner: 'user',
      blockingInteraction: 'credential',
      actions: {
        startTurn: { allowed: false, disabledReason: 'credential-pending' },
        revise: { allowed: false, disabledReason: 'credential-pending' }
      }
    })
  })

  it('presents an independent live approval as waiting while its Agent still owns the prompt', () => {
    const projection = projectSessionActionability(
      { status: 'running', agentPromptInFlight: true },
      { rootPermissionPending: true }
    )

    expect(projection).toMatchObject({
      presentedStatus: 'waiting-permission',
      activity: 'waiting',
      attentionOwner: 'user',
      waitReason: 'waiting-permission',
      blockingInteraction: 'permission',
      actions: { startTurn: { allowed: false, disabledReason: 'permission-pending' } }
    })
  })

  it('presents a live input request before a simultaneous pending Plan', () => {
    expect(
      projectSessionActionability({ status: 'waiting-plan-approval' }, { elicitationPending: true })
    ).toMatchObject({
      presentedStatus: 'waiting-for-user',
      activity: 'waiting',
      attentionOwner: 'user',
      blockingInteraction: 'elicitation'
    })
  })

  it('presents an explicit pending Plan before ongoing Agent work', () => {
    expect(
      projectSessionActionability(
        { status: 'running', agentPromptInFlight: true },
        { planPending: true }
      )
    ).toMatchObject({
      presentedStatus: 'waiting-plan-approval',
      activity: 'waiting',
      blockingInteraction: 'plan'
    })
  })

  it('projects a pending Session as unavailable for a new Turn or Message branch', () => {
    const actionability = projectSessionActionability({
      id: 'session-pending',
      projectId: 'project-1',
      title: 'Pending Session',
      cwd: '/workspace',
      status: 'idle',
      isPending: true,
      messages: [],
      createdAt: 1,
      updatedAt: 1
    } as ChatSession)

    expect(actionability.actions).toMatchObject({
      startTurn: { allowed: false, disabledReason: 'session-pending' },
      revise: { allowed: true },
      branchFromMessage: { allowed: false, disabledReason: 'session-pending' },
      changeAgentControls: { allowed: false, disabledReason: 'session-pending' },
      changeAutoReview: { allowed: false, disabledReason: 'session-pending' },
      changeSpecialist: { allowed: false, disabledReason: 'session-pending' },
      changeMemory: { allowed: false, disabledReason: 'session-pending' }
    })
  })

  it.each(['error', 'idle'] as const)(
    'allows a retryable creation in %s to retry and change Agent configuration without unlocking branches',
    (status) => {
      const failed = { status, isPending: true, pendingRetryable: true as const }
      expect(projectSessionActionability(failed).actions).toMatchObject({
        startTurn: { allowed: true },
        changeAgentControls: { allowed: true },
        changeAutoReview: { allowed: false, disabledReason: 'session-pending' },
        changeSpecialist: { allowed: false, disabledReason: 'session-pending' },
        changeMemory: { allowed: false, disabledReason: 'session-pending' },
        branchFromMessage: { allowed: false, disabledReason: 'session-pending' }
      })
      for (const facts of [
        { hasRunningWork: true },
        { rootPermissionPending: true },
        { credentialPending: true },
        { elicitationPending: true },
        { planPending: true }
      ]) {
        const projection = projectSessionActionability(failed, facts)
        expect(projection.actions.startTurn.allowed).toBe(false)
        expect(projection.actions.changeAgentControls.allowed).toBe(false)
      }
    }
  )

  it('does not infer pending creation retryability from an error status', () => {
    expect(projectSessionActionability({ status: 'error', isPending: true }).actions).toMatchObject(
      {
        startTurn: { allowed: false, disabledReason: 'session-pending' },
        changeAgentControls: { allowed: false, disabledReason: 'session-pending' }
      }
    )
  })

  it('keeps replay-independent Session actions available while history replay is pending', () => {
    const actionability = projectSessionActionability({
      id: 'session-replay',
      projectId: 'project-1',
      title: 'Replay pending',
      cwd: '/workspace',
      status: 'idle',
      pendingHistoryReplay: { kind: 'all' },
      messages: [],
      createdAt: 1,
      updatedAt: 1
    } as ChatSession)

    expect(actionability.actions).toMatchObject({
      startTurn: { allowed: true },
      revise: { allowed: true },
      branchFromMessage: { allowed: true },
      changeAgentControls: { allowed: false, disabledReason: 'session-pending' },
      changeAutoReview: { allowed: true },
      changeSpecialist: { allowed: true },
      changeMemory: { allowed: true }
    })
  })

  it('keeps restored durable root Permission authoritative over a delegated live hint', () => {
    const actionability = projectSessionActionability(
      {
        id: 'session-restored-root-permission',
        projectId: 'project-1',
        title: 'Restored root permission',
        cwd: '/workspace',
        status: 'waiting-permission',
        runtimeContext: {
          version: 1,
          revision: 1,
          permission: {
            state: 'pending',
            request: {
              requestId: 'permission-root',
              sessionId: 'session-restored-root-permission',
              toolCallId: 'tool-root',
              title: 'Run root command',
              options: []
            },
            originatingPromptMessageId: 'prompt-root',
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 1
      } as ChatSession,
      { rootPermissionPending: false }
    )

    expect(actionability).toMatchObject({
      blockingInteraction: 'permission',
      actions: { startTurn: { allowed: false, disabledReason: 'permission-pending' } }
    })
  })

  it('gives a projected user wait priority over concurrent delegated work', () => {
    const actionability = projectSessionActionability(
      {
        id: 'session-delegated-question',
        projectId: 'project-1',
        title: 'Delegated question',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      } as ChatSession,
      { presentedWaitReason: 'waiting-for-user', hasRunningWork: true }
    )

    expect(actionability).toMatchObject({
      presentedStatus: 'waiting-for-user',
      activity: 'waiting',
      attentionOwner: 'user'
    })
  })

  it('keeps a Side chat relay distinct from a local user message with matching text', () => {
    const localMessage = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Use a black line.'
    })
    if (!localMessage) throw new Error('Expected a local user Message.')

    const relayMessage = useSessionStore.getState().appendRoutedUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'side-chat-relay-1',
      eventId: 'side-chat-relay-event-1',
      content: 'Use a black line.',
      createdAt: Date.now() + 1,
      responseToMessageId: localMessage.messageId,
      relayedFrom: { kind: 'side-chat', direction: 'to-main' }
    })

    expect(relayMessage).toEqual({
      sessionId: 'transport-session-1',
      messageId: 'side-chat-relay-1'
    })
    expect(useSessionStore.getState().sessions[0].messages).toEqual([
      expect.objectContaining({ id: localMessage.messageId }),
      expect.objectContaining({
        id: 'side-chat-relay-1',
        relayedFrom: { kind: 'side-chat', direction: 'to-main' }
      })
    ])
  })

  it('keeps the local send markers when a provider echo replaces the provisional user Message', () => {
    const agentTarget = {
      frameworkId: 'claude-code' as const,
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'high' as const
    }
    useSessionStore.setState({
      sessions: [
        {
          id: 'transport-session-1',
          projectId: 'default-project',
          title: 'Session',
          cwd: '/workspace/project',
          status: 'running',
          messages: [
            {
              id: 'local-user-message-1',
              role: 'user',
              content: 'Run the analysis',
              status: 'complete',
              eventIds: [],
              sortIndex: 1,
              agentTarget,
              turnIntent: 'plan-first',
              createdAt: 1,
              updatedAt: 1
            }
          ],
          createdAt: 1,
          updatedAt: 1
        } as ChatSession
      ],
      selectedSessionId: 'transport-session-1'
    })

    const routed = useSessionStore.getState().appendRoutedUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'provider-message-1',
      eventId: 'provider-event-1',
      content: 'Run the analysis',
      createdAt: 2
    })

    expect(routed).toEqual({ sessionId: 'transport-session-1', messageId: 'provider-message-1' })
    expect(useSessionStore.getState().sessions[0].messages).toEqual([
      expect.objectContaining({
        id: 'provider-message-1',
        sortIndex: 1,
        agentTarget,
        turnIntent: 'plan-first'
      })
    ])
  })

  it('persists a routed user Message with uploads when the text is empty', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'seed'
    })
    const routed = useSessionStore.getState().appendRoutedUserMessage({
      sessionId: 'transport-session-1',
      messageId: 'routed-upload-1',
      eventId: 'routed-upload-event-1',
      content: '   ',
      createdAt: Date.now() + 1,
      uploads: [
        {
          id: 'upload-1',
          sessionId: 'transport-session-1',
          name: 'notes.md',
          originalName: 'notes.md',
          mimeType: 'text/markdown',
          size: 12
        }
      ]
    })
    expect(routed).toEqual({ sessionId: 'transport-session-1', messageId: 'routed-upload-1' })
    expect(useSessionStore.getState().sessions[0].messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'routed-upload-1',
          content: '',
          uploads: [expect.objectContaining({ id: 'upload-1', name: 'notes.md' })]
        })
      ])
    )
  })

  it('tracks the first Agent output wait as transient session state', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.getState().setAwaitingFirstAgentOutput('transport-session-1', true)
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBe(true)

    useSessionStore.getState().setAwaitingFirstAgentOutput('transport-session-1', false)
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()
  })

  it('clears the first Agent output wait atomically with a visible chunk', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        awaitingFirstAgentOutput: true
      }))
    }))

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'First visible token'
    })

    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()
  })

  it('projects a visible Agent text batch with one store commit', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a response'
    })
    let commits = 0
    const unsubscribe = useSessionStore.subscribe(() => (commits += 1))

    useSessionStore.getState().appendAgentMessageChunks([
      {
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: 'event-1',
        content: 'Hello'
      },
      {
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: 'event-2',
        content: ' world'
      }
    ])
    unsubscribe()

    expect(commits).toBe(1)
    // The first delta creates the Message; later same-batch deltas accumulate in the streaming
    // slice until the turn ends.
    const state = useSessionStore.getState()
    const message = state.sessions[0].messages.at(-1)!
    expect(message).toMatchObject({ content: 'Hello', eventIds: ['event-1'] })
    expect(state.streamingMessages[message.id]).toMatchObject({
      content: 'Hello world',
      eventIds: ['event-1', 'event-2']
    })

    useSessionStore.getState().finishRun('transport-session-1')
    expect(useSessionStore.getState().sessions[0].messages.at(-1)).toMatchObject({
      content: 'Hello world',
      eventIds: ['event-1', 'event-2']
    })
    expect(useSessionStore.getState().streamingMessages[message.id]).toBeUndefined()
  })

  it('keeps Session and messages references stable across pure text-growth ticks', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a response'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Hello'
    })
    const before = useSessionStore.getState()

    useSessionStore.getState().appendAgentMessageChunks([
      {
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: 'event-2',
        content: ' world'
      }
    ])
    const after = useSessionStore.getState()

    expect(after.sessions).toBe(before.sessions)
    expect(after.sessions[0]).toBe(before.sessions[0])
    expect(after.sessions[0].messages).toBe(before.sessions[0].messages)
    expect(after.sessions[0].messages.at(-1)).toBe(before.sessions[0].messages.at(-1))
    const messageId = before.sessions[0].messages.at(-1)!.id
    expect(after.streamingMessages[messageId]).toMatchObject({
      content: 'Hello world',
      eventIds: ['event-1', 'event-2']
    })

    // A duplicate in-flight event is still dropped without touching Session identity.
    useSessionStore.getState().appendAgentMessageChunks([
      {
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: 'event-2',
        content: ' world'
      }
    ])
    const deduped = useSessionStore.getState()
    expect(deduped.sessions).toBe(after.sessions)
    expect(deduped.streamingMessages[messageId]?.content).toBe('Hello world')
  })

  it('clears the first-output wait with one identity change, then stabilizes', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a response'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: ' '
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({ ...session, awaitingFirstAgentOutput: true }))
    }))

    // The first visible chunk clears the wait flag, which legitimately changes Session identity.
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-2',
      content: 'Visible'
    })
    const cleared = useSessionStore.getState()
    expect(cleared.sessions[0].awaitingFirstAgentOutput).toBeUndefined()

    // Later text-growth ticks keep the Session stable again.
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-3',
      content: ' output'
    })
    const after = useSessionStore.getState()
    expect(after.sessions[0]).toBe(cleared.sessions[0])
    expect(after.sessions[0].messages).toBe(cleared.sessions[0].messages)
  })

  it('keeps every delta when Main commits a chunk before its live event arrives', () => {
    const sessionId = 'transport-session-1'
    const store = useSessionStore.getState()
    store.appendUserMessage({ sessionId, content: 'Stream a response' })
    const chunks = ['A', 'B', 'C', 'D'].map((content) => ({
      sessionId,
      streamId: 'assistant-message-1',
      eventId: content,
      content
    }))
    store.appendAgentMessageChunks(chunks.slice(0, 2))
    const {
      sessions: [source],
      streamingMessages
    } = useSessionStore.getState()
    const id = source.messages.at(-1)!.id
    const ahead = toPersistedSession(source, {
      [id]: { ...streamingMessages[id], content: 'ABC', eventIds: ['A', 'B', 'C'] }
    })
    store.applyDurableSessionProjection({
      source,
      session: { ...ahead, revision: (source.revision ?? 0) + 1 },
      mode: 'runtime-transcript-authority'
    })
    store.appendAgentMessageChunks(chunks.slice(2))
    // A later receipt that still stops at C must leave the local D intact.
    store.applyDurableSessionProjection({
      source: useSessionStore.getState().sessions[0],
      session: { ...ahead, revision: (source.revision ?? 0) + 2 },
      mode: 'runtime-transcript-authority'
    })
    expect(useSessionStore.getState().streamingMessages[id]).toMatchObject({
      content: 'ABCD',
      eventIds: ['A', 'B', 'C', 'D']
    })
  })

  it('materializes the streaming slice into the same terminal Message state as direct commits', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a response'
    })
    for (const [index, content] of ['Hello', ' world', ' again'].entries()) {
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: `event-${index + 1}`,
        content
      })
    }

    useSessionStore.getState().finishRun('transport-session-1')

    const state = useSessionStore.getState()
    const session = state.sessions[0]
    const message = session.messages.at(-1)!
    expect(message).toMatchObject({
      content: 'Hello world again',
      status: 'complete',
      eventIds: ['event-1', 'event-2', 'event-3']
    })
    expect(Object.keys(state.streamingMessages)).toEqual([])
    // The conversation graph and the durable projection observe the complete turn as well.
    expect(
      session.conversationGraph?.messages.find((candidate) => candidate.id === message.id)
    ).toMatchObject({ content: 'Hello world again' })
    const persisted = toPersistedSession(session, state.streamingMessages)
    expect(persisted.messages.at(-1)).toMatchObject({
      content: 'Hello world again',
      eventIds: ['event-1', 'event-2', 'event-3']
    })
  })

  it('does not repeat history-sized scans for every delta in one Agent text batch', () => {
    const measureHistoricalReads = (chunkCount: number): number => {
      let historicalReads = 0
      const messages = Array.from(
        { length: 200 },
        (_, index) =>
          new Proxy<ChatMessage>(
            {
              id: `history-${index}`,
              role: index % 2 === 0 ? 'user' : 'agent',
              content: `Historical message ${index}`,
              status: 'complete',
              eventIds: [],
              createdAt: index,
              updatedAt: index
            },
            {
              get(target, property, receiver) {
                historicalReads += 1
                return Reflect.get(target, property, receiver)
              }
            }
          )
      )
      useSessionStore.setState({
        sessions: [
          {
            id: 'transport-session-1',
            projectId: 'project-1',
            title: 'Long conversation',
            cwd: '/workspace',
            status: 'running',
            messages,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        selectedSessionId: 'transport-session-1'
      })
      historicalReads = 0

      useSessionStore.getState().appendAgentMessageChunks(
        Array.from({ length: chunkCount }, (_, index) => ({
          sessionId: 'transport-session-1',
          streamId: 'assistant-message-1',
          eventId: `event-${index}`,
          content: 'x'
        }))
      )

      return historicalReads
    }

    const singleChunkReads = measureHistoricalReads(1)
    const batchedChunkReads = measureHistoricalReads(8)

    expect(batchedChunkReads).toBeLessThanOrEqual(singleChunkReads * 2)
    const state = useSessionStore.getState()
    const message = state.sessions[0].messages.at(-1)!
    expect(message).toMatchObject({ content: 'x', eventIds: ['event-0'] })
    expect(state.streamingMessages[message.id]).toMatchObject({
      content: 'xxxxxxxx',
      eventIds: Array.from({ length: 8 }, (_, index) => `event-${index}`)
    })
  })

  it('keeps artifact finalization idempotent across independent renderer projections', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a response'
    })
    const initialSession = toPersistedSession(useSessionStore.getState().sessions[0])
    const input = {
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Hello'
    }

    const firstProjection = useSessionStore.getState().appendAgentMessageChunk(input)
    useSessionStore.getState().hydrateSessions([initialSession])
    const secondProjection = useSessionStore.getState().appendAgentMessageChunk(input)
    let finalizedMessageId: string | undefined
    const finalize = (messageId: string | undefined): void => {
      if (finalizedMessageId && finalizedMessageId !== messageId) {
        throw new Error(`Artifact run claim already finalized for message: ${finalizedMessageId}`)
      }
      finalizedMessageId = messageId
    }

    finalize(firstProjection?.messageId)
    expect(() => finalize(secondProjection?.messageId)).not.toThrow()
  })

  it('keeps waiting through whitespace-only Agent chunks', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.getState().setAwaitingFirstAgentOutput('transport-session-1', true)

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-whitespace',
      content: '   '
    })
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBe(true)

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-visible',
      content: 'First visible token'
    })
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()
  })

  it('does not persist the first Agent output wait', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    const session = {
      ...useSessionStore.getState().sessions[0],
      awaitingFirstAgentOutput: true
    }

    expect(toPersistedSession(session)).not.toHaveProperty('awaitingFirstAgentOutput')
  })

  it('tracks runtime prompt ownership as transient state and clears it when the run settles', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.getState().setAgentPromptInFlight('transport-session-1', true)

    const running = useSessionStore.getState().sessions[0]
    expect(running.agentPromptInFlight).toBe(true)
    expect(toPersistedSession(running)).not.toHaveProperty('agentPromptInFlight')

    useSessionStore.getState().finishRun('transport-session-1')
    expect(useSessionStore.getState().sessions[0].agentPromptInFlight).toBeUndefined()

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Retry the foreground request'
    })
    useSessionStore.getState().setAgentPromptInFlight('transport-session-1', true)
    useSessionStore.getState().failRun('transport-session-1', 'Provider failed')
    expect(useSessionStore.getState().sessions[0].agentPromptInFlight).toBeUndefined()
  })

  it('clears the first Agent output wait when the request settles without output', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        awaitingFirstAgentOutput: true
      }))
    }))

    useSessionStore.getState().finishRun('transport-session-1')
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Retry the request'
    })
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        awaitingFirstAgentOutput: true
      }))
    }))
    useSessionStore.getState().failRun('transport-session-1', 'Provider failed')

    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()
  })

  it('clears the disconnected wait but does not let compaction supersede a live run', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Continue the foreground request'
    })
    useSessionStore.getState().setAwaitingFirstAgentOutput('transport-session-1', true)

    useSessionStore.getState().markDisconnected('transport-session-1')
    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBeUndefined()

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Retry after reconnect'
    })
    useSessionStore.getState().setAwaitingFirstAgentOutput('transport-session-1', true)
    useSessionStore.getState().beginCompaction('transport-session-1', { supersedeActiveRun: true })

    expect(useSessionStore.getState().sessions[0].awaitingFirstAgentOutput).toBe(true)
  })

  it('hydrates runtime context as a read projection but never authors it in a renderer save', () => {
    useSessionStore.getState().hydrateSessions(
      [
        {
          id: 'session-with-runtime-context',
          projectId: 'default',
          title: 'Plan approval',
          cwd: '/workspace',
          status: 'waiting-plan-approval',
          runtimeContext: {
            version: 1,
            revision: 2,
            plan: {
              artifactId: 'plan-1',
              artifactVersionId: 'plan-version-1',
              artifactChecksum: 'a'.repeat(64),
              approval: 'pending',
              stepStatuses: {}
            }
          },
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      { version: SESSION_MANIFEST_VERSION }
    )

    const projection = useSessionStore.getState().sessions[0]
    expect(projection.runtimeContext).toMatchObject({ revision: 2 })
    expect(toPersistedSession(projection)).not.toHaveProperty('runtimeContext')
  })

  it('applies only newer Delegation policy authority without replacing live Session state', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-delegation',
        projectId: 'project-1',
        revision: 4,
        title: 'Live delegation',
        cwd: '/workspace',
        status: 'idle',
        delegationPolicy: 'allow',
        messages: [],
        createdAt: 1,
        updatedAt: 4
      }
    ])
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-delegation',
      content: 'Keep this live prompt'
    })
    const source = useSessionStore.getState().sessions[0]
    const liveMessages = source.messages
    const liveStatus = source.status

    useSessionStore.getState().applyDelegationPolicyAuthority({
      ...toPersistedSession(source),
      revision: 6,
      delegationPolicy: 'deny',
      messages: [],
      status: 'idle',
      updatedAt: source.updatedAt + 10
    })

    const denied = useSessionStore.getState().sessions[0]
    expect(denied).toMatchObject({
      revision: 6,
      delegationPolicy: 'deny',
      updatedAt: source.updatedAt + 10
    })
    expect(denied.messages).toBe(liveMessages)
    expect(denied.status).toBe(liveStatus)

    useSessionStore.getState().applyDelegationPolicyAuthority({
      ...toPersistedSession(denied),
      revision: 5,
      delegationPolicy: 'allow',
      updatedAt: denied.updatedAt + 10
    })

    expect(useSessionStore.getState().sessions[0]).toBe(denied)
  })

  it('converges a newer durable Plan authority when message content is unchanged', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const source = useSessionStore.getState().sessions[0]
    const updatedAt = source.updatedAt + 10

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        updatedAt
      }
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      runtimeContext: { revision: 1, plan: { approval: 'pending' } },
      updatedAt
    })
  })

  it('reconciles a pending durable Plan while Permission is waiting', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    useSessionStore.getState().setPermissionPending('session-1')
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 10
      }
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      interactionState: { permission: true, plan: true }
    })

    useSessionStore.getState().clearPermissionPending('session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-plan-approval')
  })

  it('drops a settled durable Plan while Permission is waiting', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    useSessionStore.getState().setPermissionPending('session-1')
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'idle',
        runtimeContext: {
          version: 1,
          revision: 2,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'approved',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 10
      }
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      interactionState: { permission: true, plan: false }
    })

    useSessionStore.getState().clearPermissionPending('session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
  })

  it('clears a pending Plan projection when newer durable authority settles it', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'idle',
        runtimeContext: {
          version: 1,
          revision: 2,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'approved',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 1
      }
    })

    expect(useSessionStore.getState().sessions[0].activePlanProjection).toBeUndefined()
  })

  it('clears a Plan projection when durable authority points to a different version', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-2',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 1
      }
    })

    expect(useSessionStore.getState().sessions[0].activePlanProjection).toBeUndefined()
  })

  it('keeps the Plan projection object when durable authority is an exact echo', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 1
      }
    })

    expect(useSessionStore.getState().sessions[0].activePlanProjection).toBe(projection)
  })

  it.each(['progress', 'upload', 'replacement'] as const)(
    'keeps the Plan visible when a %s save receipt advances step progress',
    (receipt) => {
      useSessionStore.getState().hydrateSessions([
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Plan approval',
          cwd: '/workspace',
          status: 'running',
          runtimeContext: {
            version: 1,
            revision: 1,
            plan: {
              artifactId: 'artifact-version-1',
              artifactVersionId: 'version-1',
              artifactChecksum: 'a'.repeat(64),
              approval: 'approved',
              originatingPromptMessageId: 'prompt-1',
              stepStatuses: {}
            }
          },
          messages: [
            {
              id: 'prompt-1',
              role: 'user',
              content: 'Execute the plan',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1,
              uploads: [createUploadAttachment()]
            }
          ],
          createdAt: 1,
          updatedAt: 2
        }
      ])
      const projection = {
        ...createPlanProjection('version-1'),
        approval: 'approved' as const,
        originatingPromptMessageId: 'prompt-1',
        lifecycle: 'approved' as const
      }
      useSessionStore.getState().setActivePlanProjection('session-1', projection)
      const source = useSessionStore.getState().sessions[0]

      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: {
          ...toPersistedSession(source),
          messages: source.messages.map((message) => ({
            ...message,
            uploads: [
              createUploadAttachment(receipt === 'upload' ? { versionId: 'upload-version-1' } : {})
            ]
          })),
          status: 'running',
          runtimeContext: {
            version: 1,
            revision: 2,
            plan: {
              artifactId: 'artifact-version-1',
              artifactVersionId: 'version-1',
              artifactChecksum: 'a'.repeat(64),
              approval: 'approved',
              originatingPromptMessageId: 'prompt-1',
              stepStatuses: { 'Step version-1': { status: 'in_progress', updatedAt: 3 } }
            }
          },
          updatedAt: source.updatedAt + 1
        },
        mode: receipt === 'replacement' ? 'replace-persisted-if-current' : 'merge-upload-identities'
      })

      expect(useSessionStore.getState().sessions[0].activePlanProjection).toEqual({
        ...projection,
        revision: 2
      })
      if (receipt === 'upload') {
        expect(useSessionStore.getState().sessions[0].messages[0].uploads?.[0].versionId).toBe(
          'upload-version-1'
        )
      }
      // The full activity projection can arrive after the save receipt at the same revision.
      // Keeping the entrance visible must not prevent it from updating the displayed counts.
      const progress = {
        ...projection,
        revision: 2,
        lifecycle: 'in_progress' as const,
        stepStatuses: { 'Step version-1': { status: 'in_progress' as const, updatedAt: 3 } },
        stepStates: { 'Step version-1': { status: 'in_progress' as const } },
        counts: { ...projection.counts, inProgress: 1 }
      }
      useSessionStore.getState().setActivePlanProjection('session-1', progress)
      expect(useSessionStore.getState().sessions[0].activePlanProjection).toBe(progress)
    }
  )

  it('rebases the active Plan projection when Permission advances the runtime revision', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'artifact-version-1',
            artifactVersionId: 'version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-permission',
        runtimeContext: {
          ...source.runtimeContext!,
          revision: 2,
          plan: {
            ...source.runtimeContext!.plan!,
            stepStatuses: {
              'Step version-1': { status: 'in_progress', updatedAt: 3 }
            }
          },
          permission: {
            state: 'pending',
            request: {
              requestId: 'permission-1',
              sessionId: 'session-1',
              toolCallId: 'tool-1',
              title: 'Run tests',
              options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
            },
            originatingPromptMessageId: 'prompt-1',
            fingerprint: 'b'.repeat(64),
            createdAt: 3
          }
        },
        updatedAt: 3
      },
      mode: 'runtime-context-authority'
    })

    const updated = useSessionStore.getState().sessions[0]
    expect(updated.activePlanProjection).toEqual({ ...projection, revision: 2 })
    expect(updated.runtimeContext).toMatchObject({ revision: 2, permission: { state: 'pending' } })

    useSessionStore.getState().applyDurableSessionProjection({
      source: updated,
      session: {
        ...toPersistedSession(updated),
        // Permission-authority updates are partial and may omit the Plan while a step
        // progress write is in flight. The Composer must keep showing the active Plan.
        runtimeContext: {
          version: updated.runtimeContext!.version,
          revision: 3,
          permission: updated.runtimeContext!.permission
        },
        updatedAt: 4
      },
      mode: 'permission-authority'
    })

    expect(useSessionStore.getState().sessions[0].activePlanProjection).toEqual({
      ...projection,
      revision: 2
    })
  })

  it('keeps a newer local Plan projection when an older lifecycle echo arrives', () => {
    const stalePlan = {
      artifactId: 'artifact-version-1',
      artifactVersionId: 'version-1',
      artifactChecksum: 'a'.repeat(64),
      approval: 'pending' as const,
      stepStatuses: {}
    }
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: stalePlan
        },
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const newerProjection = {
      ...createPlanProjection('version-1'),
      revision: 2,
      approval: 'approved' as const,
      lifecycle: 'approved' as const
    }
    useSessionStore.getState().setActivePlanProjection('session-1', newerProjection)
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 1,
          plan: stalePlan
        },
        updatedAt: 3
      },
      mode: 'runtime-context-authority'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      interactionState: { plan: false },
      activePlanProjection: newerProjection
    })

    useSessionStore.getState().finishRun('session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
  })

  it('does not replace newer local conversation state when a durable Plan authority arrives', () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      projectId: 'project-1',
      content: 'Create a plan'
    })
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'run-1',
      eventId: 'agent-output-1',
      promptMessageId: prompt?.messageId,
      content: 'The plan is ready.'
    })
    useSessionStore.getState().finishRun('session-1')

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 2,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        updatedAt: source.updatedAt + 10
      }
    })

    const projected = useSessionStore.getState().sessions[0]
    expect(projected.status).toBe('waiting-plan-approval')
    expect(projected.runtimeContext?.revision).toBe(2)
    expect(projected.messages.map((message) => message.content)).toEqual([
      'Create a plan',
      'The plan is ready.'
    ])
    expect(projected.conversationGraph?.messages.map((message) => message.content)).toEqual([
      'Create a plan',
      'The plan is ready.'
    ])
  })

  it('rejects an older durable Plan authority revision', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: {
          version: 1,
          revision: 3,
          plan: {
            artifactId: 'plan-1',
            artifactVersionId: 'plan-version-1',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            stepStatuses: {}
          }
        },
        messages: [],
        createdAt: 1,
        updatedAt: 20
      }
    ])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        status: 'idle',
        runtimeContext: { version: 1, revision: 2 },
        updatedAt: 30
      }
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      runtimeContext: { revision: 3, plan: { approval: 'pending' } },
      updatedAt: 20
    })
  })

  it('keeps a current Plan projection when a durable Session update echoes back', () => {
    const persistedPlan = {
      artifactId: 'artifact-version-1',
      artifactVersionId: 'version-1',
      artifactChecksum: 'a'.repeat(64),
      approval: 'pending' as const,
      stepStatuses: {}
    }
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        runtimeContext: { version: 1, revision: 1, plan: persistedPlan },
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])

    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Plan approval',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      runtimeContext: { version: 1, revision: 1, plan: persistedPlan },
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })

    expect(useSessionStore.getState().sessions[0].activePlanProjection).toBe(projection)
  })

  it.each(['none', 'title', 'pin'] as const)(
    'adopts newer durable metadata when a summary has only %s locally edited',
    (editedField) => {
      useSessionStore.getState().hydrateSessionSummaries(
        [
          {
            number: 1,
            id: 'session-1',
            projectId: 'project-1',
            title: 'Old summary title',
            status: 'idle',
            presentedStatus: 'idle',
            pinned: false,
            revision: 1,
            activeMessageCount: 1,
            artifactCount: 0,
            filesRevision: 0,
            createdAt: 1,
            updatedAt: 2,
            needsStartupRecovery: false
          }
        ],
        undefined
      )
      expect(useSessionStore.getState().sessions[0].unsavedTitle).toBeUndefined()
      if (editedField === 'title')
        useSessionStore.getState().renameSession('session-1', 'Local title')
      if (editedField === 'pin') useSessionStore.getState().togglePinned('session-1')

      useSessionStore.getState().upsertPersistedSession({
        id: 'session-1',
        projectId: 'project-1',
        title: 'New durable title',
        cwd: '/workspace',
        status: 'idle',
        pinned: editedField !== 'pin',
        archivedAt: 3,
        revision: 2,
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'New durable body',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        createdAt: 1,
        updatedAt: 3
      })

      const current = useSessionStore.getState().sessions[0]
      expect(current.contentLoaded).not.toBe(false)
      expect(current.revision).toBe(2)
      expect(current.messages[0].content).toBe('New durable body')
      expect(current).toMatchObject({
        title: editedField === 'title' ? 'Local title' : 'New durable title',
        pinned: editedField !== 'pin',
        archivedAt: 3
      })
      expect(current.unsavedTitle).toBe(editedField === 'title' ? true : undefined)
    }
  )

  it('adopts durable question authority when a summary is hydrated', () => {
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          id: 'session-1',
          number: 1,
          projectId: 'project-1',
          title: 'Question',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          filesRevision: 0,
          activeMessageCount: 1,
          artifactCount: 0,
          createdAt: 1,
          updatedAt: 1,
          needsStartupRecovery: false
        }
      ],
      undefined
    )
    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Question',
      cwd: '/workspace',
      status: 'waiting-for-user',
      revision: 2,
      messages: [],
      createdAt: 1,
      updatedAt: 2,
      activities: [
        {
          id: 'choice',
          kind: 'tool',
          title: 'Question',
          status: 'in_progress',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Choose',
            fields: [],
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'choice-1' }
          }
        }
      ]
    })
    const session = useSessionStore.getState().sessions[0]
    expect(session.interactionState?.elicitation).toBe(true)
    expect(projectSessionActionability(session).blockingInteraction).toBe('elicitation')
  })

  it('preserves pending summary metadata edits when lazy hydration finishes', () => {
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: 'session-1',
          projectId: 'project-1',
          title: 'Original title',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 1,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 1,
          updatedAt: 2,
          needsStartupRecovery: false
        }
      ],
      undefined
    )
    useSessionStore.getState().renameSession('session-1', 'Pending title')
    useSessionStore.getState().togglePinned('session-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1' ? { ...session, archivedAt: 3 } : session
      )
    }))

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Original title',
      cwd: '/workspace',
      status: 'idle',
      pinned: false,
      revision: 1,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Loaded content',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      createdAt: 1,
      updatedAt: 2
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Pending title',
      unsavedTitle: true,
      pinned: true,
      archivedAt: 3,
      messages: [{ id: 'message-1' }]
    })
    expect(useSessionStore.getState().sessions[0]?.contentLoaded).not.toBe(false)
  })

  it('keeps a loaded Session body after selecting a different Session', () => {
    const loadedMessages = Array.from({ length: 12 }, (_, index) => ({
      id: `message-${index + 1}`,
      role: 'user' as const,
      content: `Turn ${index + 1}`,
      status: 'complete' as const,
      eventIds: [],
      createdAt: index + 1,
      updatedAt: index + 1
    }))
    useSessionStore.getState().hydrateSessionSummaries(
      [
        {
          number: 1,
          id: 'session-loaded',
          projectId: 'project-1',
          title: 'Loaded session',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: loadedMessages.length,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 1,
          updatedAt: 4,
          needsStartupRecovery: false
        },
        {
          number: 2,
          id: 'session-summary',
          projectId: 'project-1',
          title: 'Summary session',
          status: 'idle',
          presentedStatus: 'idle',
          pinned: false,
          revision: 1,
          activeMessageCount: 0,
          artifactCount: 0,
          filesRevision: 0,
          createdAt: 2,
          updatedAt: 3,
          needsStartupRecovery: false
        }
      ],
      {
        id: 'session-loaded',
        projectId: 'project-1',
        title: 'Loaded session',
        cwd: '/workspace',
        status: 'idle',
        messages: loadedMessages,
        createdAt: 1,
        updatedAt: 4,
        revision: 1
      }
    )

    useSessionStore.getState().selectSession('session-summary')

    const loaded = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'session-loaded')
    const summary = useSessionStore
      .getState()
      .sessions.find((session) => session.id === 'session-summary')
    expect(useSessionStore.getState().selectedSessionId).toBe('session-summary')
    expect(loaded?.contentLoaded).not.toBe(false)
    expect(loaded?.messages).toHaveLength(12)
    expect(summary?.contentLoaded).toBe(false)
    expect(summary?.messages).toEqual([])
  })

  it('applies archive state from an older durable Session update without losing newer local state', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Newer local state',
        cwd: '/workspace',
        status: 'idle',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'Keep this local message.',
            status: 'complete',
            eventIds: [],
            createdAt: 2,
            updatedAt: 2
          }
        ],
        createdAt: 1,
        updatedAt: 20
      }
    ])

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Older durable state',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      archivedAt: 10,
      createdAt: 1,
      updatedAt: 10
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Newer local state',
      archivedAt: 10,
      messages: [{ id: 'message-1' }]
    })
  })

  it('keeps an unsaved local title when a newer remote Session projection arrives', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [
          {
            id: 'local-message',
            role: 'user',
            content: 'Keep this local message.',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        createdAt: 1,
        updatedAt: 1
      }
    ])
    useSessionStore.getState().renameSession('session-1', 'Local draft')

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Remote title',
      cwd: '/workspace',
      status: 'idle',
      revision: 2,
      pinned: true,
      permissionProfile: 'full',
      messages: [
        {
          id: 'local-message',
          role: 'user',
          content: 'Keep this local message.',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'remote-message',
          role: 'agent',
          content: 'Saved in another window',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })

    const session = useSessionStore.getState().sessions[0]
    expect(session).toMatchObject({
      title: 'Local draft',
      unsavedTitle: true,
      pinned: true,
      permissionProfile: 'full',
      revision: 2,
      messages: [{ id: 'local-message' }, { id: 'remote-message' }]
    })
    expect(toPersistedSession(session)).not.toHaveProperty('unsavedTitle')
  })

  it('applies a newer remote title when the local Session title was not renamed', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Remote title',
      cwd: '/workspace',
      status: 'idle',
      revision: 2,
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })

    expect(useSessionStore.getState().sessions[0].title).toBe('Remote title')
  })

  it('does not mark a no-op rename as an unsaved title', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])
    const before = useSessionStore.getState().sessions[0]
    useSessionStore.getState().renameSession('session-1', '  Original  ')
    expect(useSessionStore.getState().sessions[0]).toBe(before)
    expect(useSessionStore.getState().sessions[0].unsavedTitle).toBeUndefined()

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Remote title',
      cwd: '/workspace',
      status: 'idle',
      revision: 2,
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Remote title')
  })

  it('clears an unsaved title when a newer remote projection already has the local title', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])
    useSessionStore.getState().renameSession('session-1', 'Local draft')

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Local draft',
      cwd: '/workspace',
      status: 'idle',
      revision: 2,
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Local draft')
    expect(useSessionStore.getState().sessions[0].unsavedTitle).toBeUndefined()

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Remote later',
      cwd: '/workspace',
      status: 'idle',
      revision: 3,
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 2
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Remote later')
  })

  it('clears an unsaved title after a durable save acknowledgement even if the live Session advanced', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])
    useSessionStore.getState().renameSession('session-1', 'Local draft')
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().togglePinned('session-1')
    const live = useSessionStore.getState().sessions[0]
    expect(live).not.toBe(source)
    expect(live.unsavedTitle).toBe(true)

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(live),
        title: 'Local draft',
        revision: 2,
        updatedAt: live.updatedAt + 1
      },
      mode: 'replace-persisted-if-current'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Local draft',
      pinned: true
    })
    expect(useSessionStore.getState().sessions[0].unsavedTitle).toBeUndefined()

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Remote later',
      cwd: '/workspace',
      status: 'idle',
      revision: 3,
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 2
    })
    expect(useSessionStore.getState().sessions[0].title).toBe('Remote later')
  })

  it('keeps the new run reference when an old source acknowledges the same message and millisecond', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1710000000000)
    try {
      const input = {
        sessionId: 'session-1',
        messageId: 'retry-prompt',
        content: 'Retry the same question'
      }
      useSessionStore.getState().appendUserMessage(input)
      const source = useSessionStore.getState().sessions[0]
      const durable = structuredClone(toPersistedSession(source))
      durable.revision = (durable.revision ?? 0) + 1
      useSessionStore.getState().finishRun('session-1')
      useSessionStore.getState().appendUserMessage({ ...input, rearmExisting: true })
      const current = useSessionStore.getState().sessions[0]
      expect(current).not.toBe(source)
      expect(current.activeRun).toBeDefined()
      expect(current.activeRun).toEqual(source.activeRun)
      expect(current.activeRun).not.toBe(source.activeRun)

      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: durable,
        mode: 'replace-persisted-if-current'
      })

      const projected = useSessionStore.getState().sessions[0]
      expect(projected.activeRun).toBe(current.activeRun)
      expect(projected.activeRun).not.toBe(source.activeRun)
      expect(projected.status).toBe('running')
    } finally {
      now.mockRestore()
    }
  })

  it.each(['promptMessageId', 'startedAt'] as const)(
    'does not reuse the old run reference when the current save acknowledgement changes %s',
    (field) => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        messageId: 'earlier-prompt',
        content: 'Earlier question'
      })
      useSessionStore.getState().finishRun('session-1')
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        messageId: 'current-prompt',
        content: 'Current question'
      })
      const source = useSessionStore.getState().sessions[0]
      const durable = structuredClone(toPersistedSession(source))
      durable.revision = (durable.revision ?? 0) + 1
      expect(durable.activeRun).toBeDefined()
      if (field === 'promptMessageId') durable.activeRun!.promptMessageId = 'earlier-prompt'
      else durable.activeRun!.startedAt += 1

      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: durable,
        mode: 'replace-persisted-if-current'
      })

      const projected = useSessionStore.getState().sessions[0]
      expect(projected.activeRun).toEqual(durable.activeRun)
      expect(projected.activeRun).not.toBe(source.activeRun)
    }
  )

  it('keeps a newer unsaved title when a durable save acknowledgement is for the previous title', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Original',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: [],
        createdAt: 1,
        updatedAt: 1
      }
    ])
    useSessionStore.getState().renameSession('session-1', 'Local draft')
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().renameSession('session-1', 'Even newer')
    expect(useSessionStore.getState().sessions[0]).not.toBe(source)

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        title: 'Local draft',
        revision: 2,
        updatedAt: source.updatedAt + 1
      },
      mode: 'replace-persisted-if-current'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Even newer',
      unsavedTitle: true
    })
  })

  it.each(
    (['finish', 'fail', 'interrupt'] as const).flatMap((terminal) =>
      (['hidden prompt', 'shared prompt'] as const).map((selection) => ({ terminal, selection }))
    )
  )(
    'keeps late output on its originating branch through $terminal with a $selection',
    ({ terminal, selection }) => {
      const prompt = {
        id: 'origin-prompt',
        role: 'user' as const,
        content: 'Original run',
        status: 'complete' as const,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
      const graph = createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [prompt],
        createdAt: 1,
        updatedAt: 1
      })
      const originalBranch = graph.branches[0]
      graph.branches.push({
        id: 'other-branch',
        agentFrameId: graph.rootFrameId,
        parentBranchId: originalBranch.id,
        ...(selection === 'shared prompt'
          ? { forkMessageId: prompt.id, headMessageId: prompt.id }
          : { supersededMessageId: prompt.id }),
        createdAt: 2,
        updatedAt: 2
      })
      const selectedMessages = selection === 'shared prompt' ? [prompt] : []
      graph.frames[0].activeBranchId = 'other-branch'
      validateConversationGraph(graph)
      useSessionStore.getState().hydrateSessions([
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Branch switch',
          cwd: '/workspace',
          status: 'running',
          activeRun: { promptMessageId: prompt.id, startedAt: 1 },
          messages: selectedMessages,
          conversationGraph: graph,
          createdAt: 1,
          updatedAt: 2
        }
      ])
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        useSessionStore
          .getState()
          .beginActivityGroup('session-1', 'late-group', 'Late tools', prompt.id)
        useSessionStore.getState().upsertToolActivity({
          sessionId: 'session-1',
          toolCallId: 'late-tool',
          eventId: 'tool-start',
          promptMessageId: prompt.id,
          title: 'Inspect original branch',
          status: 'in_progress'
        })
        useSessionStore.getState().appendAgentMessageChunk({
          sessionId: 'session-1',
          promptMessageId: prompt.id,
          streamId: 'late-reply',
          eventId: 'late-event',
          content: 'Original run '
        })
        useSessionStore.getState().appendAgentMessageChunks([
          {
            sessionId: 'session-1',
            promptMessageId: prompt.id,
            streamId: 'late-reply',
            eventId: 'late-event-next',
            content: 'completed'
          },
          {
            sessionId: 'session-1',
            promptMessageId: prompt.id,
            streamId: 'late-reply',
            eventId: 'late-event-next',
            content: 'completed'
          }
        ])
        const running = useSessionStore.getState()
        const saved = toPersistedSession(running.sessions[0], running.streamingMessages)
        expect(
          saved.conversationGraph?.messages.find(
            ({ content }) => content === 'Original run completed'
          )?.introducedOnBranchId
        ).toBe(originalBranch.id)
        expect(saved.messages.map(({ id }) => id)).toEqual(selectedMessages.map(({ id }) => id))
        expect(
          saved.conversationGraph?.messages.find(
            ({ content }) => content === 'Original run completed'
          )
        ).toBeDefined()
        expect(
          saved.conversationGraph?.activities.find(({ id }) => id === 'late-tool')
        ).toMatchObject({ messageBranchId: originalBranch.id, status: 'in_progress' })
        useSessionStore.getState().hydrateSessions([saved])
        if (terminal === 'finish')
          useSessionStore.getState().finishRun('session-1', undefined, prompt.id)
        else if (terminal === 'fail')
          useSessionStore
            .getState()
            .failRun('session-1', 'Runtime failed', { promptMessageId: prompt.id })
        else
          useSessionStore
            .getState()
            .interruptRun('session-1', 'connection-lost', 'Connection lost', prompt.id)
        const session = useSessionStore.getState().sessions[0]
        expect(errors).not.toHaveBeenCalled()
        expect(session.conversationGraphSyncBlocked).toBeUndefined()
        expect(session.messages.map(({ id }) => id)).toEqual(selectedMessages.map(({ id }) => id))
        expect(session.activeRun).toBeUndefined()
        expect(session.activities ?? []).toEqual([])
        expect(session.activityGroups ?? []).toEqual([])
        expect(
          session.conversationGraph?.activities.find(({ id }) => id === 'late-tool')
        ).toMatchObject({
          messageBranchId: originalBranch.id,
          status: terminal === 'finish' ? 'completed' : 'failed'
        })
        expect(
          session.conversationGraph?.activityGroups.find(({ id }) => id === 'late-group')
        ).toMatchObject({ messageBranchId: originalBranch.id, completedAt: expect.any(Number) })
        expect(session.conversationGraph?.frames[0].activeBranchId).toBe('other-branch')
        expect(
          session.conversationGraph?.messages.find(
            ({ content }) => content === 'Original run completed'
          )?.introducedOnBranchId
        ).toBe(originalBranch.id)
        validateConversationGraph(session.conversationGraph!)
      } finally {
        errors.mockRestore()
      }
    }
  )

  it.each([1, 2])(
    'preserves late output from a delegate at depth %i when its ancestor branch is hidden',
    (depth) => {
      const seed = (id: string): PersistedChatSession['messages'][number] => ({
        id,
        role: 'user' as const,
        content: id,
        status: 'complete' as const,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      })
      const rootPrompt = seed('root-origin')
      const graph = createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [rootPrompt],
        createdAt: 1,
        updatedAt: 1
      })
      let parentFrameId = graph.rootFrameId
      let promptId = rootPrompt.id
      let branchId = graph.branches[0].id
      for (let level = 1; level <= depth; level += 1) {
        const prompt = seed(`delegate-prompt-${level}`)
        const child = createLinearConversationGraph({
          sessionId: `delegate-${level}`,
          messages: [prompt],
          createdAt: 1,
          updatedAt: 1
        })
        graph.frames.push({
          ...child.frames[0],
          parentFrameId,
          originMessageId: promptId,
          originBindingState: 'validated',
          kind: 'delegate'
        })
        graph.branches.push(...child.branches)
        graph.messages.push(...child.messages)
        graph.runtimeSegments.push(...child.runtimeSegments)
        parentFrameId = child.rootFrameId
        promptId = prompt.id
        branchId = child.branches[0].id
      }
      graph.branches.push({
        id: 'selected-root-branch',
        agentFrameId: graph.rootFrameId,
        parentBranchId: graph.branches[0].id,
        supersededMessageId: rootPrompt.id,
        createdAt: 2,
        updatedAt: 2
      })
      graph.frames[0].activeBranchId = 'selected-root-branch'
      validateConversationGraph(graph)
      useSessionStore.getState().hydrateSessions([
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Hidden delegate',
          cwd: '/workspace',
          status: 'running',
          activeRun: { promptMessageId: promptId, startedAt: 1 },
          messages: [],
          conversationGraph: graph,
          createdAt: 1,
          updatedAt: 2
        }
      ])
      expect(() =>
        useSessionStore.getState().appendAgentMessageChunk({
          sessionId: 'session-1',
          promptMessageId: promptId,
          streamId: 'delegate-reply',
          eventId: 'delegate-output',
          content: 'Hidden delegate reply'
        })
      ).not.toThrow()
      useSessionStore.getState().finishRun('session-1', undefined, promptId)
      const session = useSessionStore.getState().sessions[0]
      const saved = toPersistedSession(session)
      expect(saved.messages).toEqual([])
      expect(saved.conversationGraph?.activeFrameId).toBe(graph.rootFrameId)
      expect(saved.conversationGraph?.frames[0].activeBranchId).toBe('selected-root-branch')
      expect(
        saved.conversationGraph?.messages.find(({ content }) => content === 'Hidden delegate reply')
      ).toMatchObject({
        introducedOnBranchId: branchId,
        agentFrameId: parentFrameId,
        responseToMessageId: promptId,
        status: 'complete'
      })
      expect(session.conversationGraphSyncBlocked).toBeUndefined()
      validateConversationGraph(saved.conversationGraph!)
    }
  )

  it.each(['current', 'incoming'] as const)(
    'retains the descendant branch head when the %s snapshot contains the latest reply',
    (owner) => {
      const messages = ['prompt', 'first-reply', 'latest-reply'].map((id, index) => ({
        id,
        role: index === 0 ? ('user' as const) : ('agent' as const),
        content: id,
        status: 'complete' as const,
        eventIds: [],
        createdAt: index + 1,
        updatedAt: 3
      }))
      const current: PersistedChatSession = {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Delegated replies',
        cwd: '/workspace',
        status: 'idle',
        revision: 1,
        messages: owner === 'current' ? messages : messages.slice(0, 2),
        createdAt: 1,
        updatedAt: 3,
        conversationGraph: createLinearConversationGraph({
          sessionId: 'session-1',
          messages: owner === 'current' ? messages : messages.slice(0, 2),
          frameworkId: 'opencode',
          createdAt: 1,
          updatedAt: 3
        })
      }
      const incoming = {
        ...current,
        revision: 2,
        updatedAt: 4,
        messages: owner === 'incoming' ? messages : messages.slice(0, 2),
        conversationGraph: createLinearConversationGraph({
          sessionId: 'session-1',
          messages: owner === 'incoming' ? messages : messages.slice(0, 2),
          frameworkId: 'opencode',
          createdAt: 1,
          updatedAt: owner === 'incoming' ? 2 : 4
        })
      }
      validateConversationGraph(current.conversationGraph!)
      validateConversationGraph(incoming.conversationGraph)
      useSessionStore.getState().hydrateSessions([current])
      useSessionStore.getState().upsertPersistedSession(incoming)
      const merged = useSessionStore.getState().sessions[0]
      expect(() => validateConversationGraph(merged.conversationGraph!)).not.toThrow()
      expect(merged.messages.map(({ id }) => id)).toEqual(['prompt', 'first-reply', 'latest-reply'])
    }
  )

  it('merges a stale-timestamp child completion by durable identities without clearing root transient state', () => {
    const rootMessage = {
      id: 'root-message',
      role: 'user' as const,
      content: 'delegate',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const base: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Streaming root',
      cwd: '/workspace',
      status: 'running',
      messages: [rootMessage],
      filesRevision: 1,
      createdAt: 1,
      updatedAt: 20,
      runtimeContext: {
        version: 1,
        revision: 1,
        delegatedWork: { records: [] },
        pdfContext: createPdfContext()
      },
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [rootMessage],
        frameworkId: 'codex',
        createdAt: 1,
        updatedAt: 1
      })
    }
    useSessionStore.getState().hydrateSessions([base])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        agentPromptInFlight: true,
        awaitingFirstAgentOutput: true,
        conversationGraph: session.conversationGraph
          ? {
              ...session.conversationGraph,
              branches: session.conversationGraph.branches.map((branch) => ({
                ...branch,
                headMessageId: 'root-streaming-answer',
                updatedAt: 21
              })),
              messages: [
                ...session.conversationGraph.messages,
                {
                  id: 'root-streaming-answer',
                  role: 'agent' as const,
                  content: 'still streaming',
                  status: 'streaming' as const,
                  eventIds: [],
                  agentFrameId: session.conversationGraph.rootFrameId,
                  introducedOnBranchId: session.conversationGraph.branches[0].id,
                  parentMessageId: 'root-message',
                  createdAt: 21,
                  updatedAt: 21
                }
              ],
              activities: [
                {
                  id: 'root-live-tool',
                  kind: 'tool' as const,
                  title: 'live',
                  status: 'in_progress' as const,
                  sortIndex: 1,
                  eventIds: [],
                  createdAt: 21,
                  updatedAt: 21,
                  agentFrameId: session.conversationGraph.rootFrameId,
                  messageBranchId: session.conversationGraph.branches[0].id,
                  promptMessageId: 'root-message',
                  runtimeSegmentId: session.conversationGraph.runtimeSegments[0].id
                }
              ]
            }
          : undefined
      }))
    }))
    const childGraph = structuredClone(base.conversationGraph!)
    childGraph.frames.push({
      id: 'child-frame',
      parentFrameId: childGraph.rootFrameId,
      originMessageId: 'root-message',
      originBindingState: 'validated',
      kind: 'delegate',
      status: 'completed',
      activeBranchId: 'child-branch',
      createdAt: 2,
      completedAt: 8
    })
    childGraph.branches.push({
      id: 'child-branch',
      agentFrameId: 'child-frame',
      headMessageId: 'child-answer',
      createdAt: 2,
      updatedAt: 8
    })
    childGraph.messages.push(
      {
        id: 'child-prompt',
        role: 'user',
        content: 'work',
        status: 'complete',
        eventIds: [],
        delegatedCallerSource: {
          rootMessageId: 'root-message',
          toolInvocationId: 'delegate-call'
        },
        agentFrameId: 'child-frame',
        introducedOnBranchId: 'child-branch',
        revisionRootMessageId: 'child-prompt',
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 'child-answer',
        role: 'agent',
        content: 'done',
        status: 'complete',
        eventIds: [],
        artifactIds: ['version-1'],
        agentFrameId: 'child-frame',
        introducedOnBranchId: 'child-branch',
        parentMessageId: 'child-prompt',
        createdAt: 8,
        updatedAt: 8
      }
    )

    useSessionStore.getState().upsertPersistedSession({
      ...base,
      updatedAt: 10,
      runtimeContext: {
        version: 1,
        revision: 2,
        delegatedWork: {
          records: [
            {
              agentFrameId: 'child-frame',
              attempts: [
                {
                  id: 'attempt-1',
                  status: 'completed',
                  resolvedAgent: { kind: 'main' },
                  runtimeSegmentIds: [],
                  startedAt: 2,
                  endedAt: 8,
                  terminalMessageId: 'child-answer'
                }
              ]
            }
          ]
        }
      },
      conversationGraph: childGraph,
      artifacts: [
        {
          id: 'version-1',
          artifactId: 'artifact-1',
          versionId: 'version-1',
          kind: 'managed-file',
          path: 'result.md'
        }
      ],
      filesRevision: 2
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      agentPromptInFlight: true,
      awaitingFirstAgentOutput: true,
      runtimeContext: { revision: 2, pdfContext: createPdfContext() },
      filesRevision: 2,
      artifacts: [{ id: 'version-1' }]
    })
    expect(useSessionStore.getState().sessions[0].conversationGraph?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'root-streaming-answer', status: 'streaming' }),
        expect.objectContaining({ id: 'child-answer', artifactIds: ['version-1'] })
      ])
    )
    expect(useSessionStore.getState().sessions[0].conversationGraph?.activities).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'root-live-tool' })])
    )
  })

  it('keeps linked Sessions after projections and respects durable unlink', () => {
    const binding = {
      projectId: 'source-project',
      sessionId: 'source',
      contextId: 'snapshot',
      title: 'Analysis',
      branchId: 'main',
      promptMessageId: 'prompt'
    }
    useSessionStore.getState().hydrateSessions([
      {
        id: 'receiving',
        projectId: 'project',
        title: 'Conversation',
        cwd: '',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 1,
        runtimeContext: {
          version: 1,
          revision: 1,
          sessionContext: { version: 1, bindings: [binding] }
        }
      }
    ])
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        runtimeContext: {
          version: 1,
          revision: 2,
          sessionContext: { version: 1, bindings: [], lastPromptMessageId: 'prompt' }
        }
      },
      mode: 'runtime-context-authority'
    })
    expect(useSessionStore.getState().sessions[0].runtimeContext?.sessionContext?.bindings).toEqual(
      []
    )
  })

  it('preserves PDF context when delegated authority advances', () => {
    const pdfContext = createPdfContext()
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Delegated work',
        cwd: '/workspace',
        status: 'running',
        messages: [],
        runtimeContext: {
          version: 1,
          revision: 1,
          delegatedWork: { records: [] },
          pdfContext
        },
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        runtimeContext: {
          version: 1,
          revision: 2,
          delegatedWork: { records: [{ agentFrameId: 'child-frame', attempts: [] }] }
        },
        updatedAt: 3
      },
      mode: 'delegated-authority'
    })

    expect(useSessionStore.getState().sessions[0].runtimeContext).toMatchObject({
      revision: 2,
      delegatedWork: { records: [{ agentFrameId: 'child-frame' }] },
      pdfContext
    })
  })

  it('merges equal-timestamp higher runtime and files revisions without replacing another owner plan', () => {
    const rootMessage = {
      id: 'root-message',
      role: 'user' as const,
      content: 'keep local root',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const rootGraph = createLinearConversationGraph({
      sessionId: 'session-1',
      messages: [rootMessage],
      createdAt: 1,
      updatedAt: 1
    })
    const persistedPlan = {
      artifactId: 'plan',
      artifactVersionId: 'plan-v1',
      artifactChecksum: 'a'.repeat(64),
      approval: 'pending' as const,
      stepStatuses: {}
    }
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'local',
        cwd: '/workspace',
        status: 'running',
        messages: [rootMessage],
        runtimeContext: { version: 1, revision: 1, plan: persistedPlan },
        conversationGraph: rootGraph,
        artifacts: [{ id: 'old-version', kind: 'managed-file', path: 'old.md' }],
        filesRevision: 1,
        createdAt: 1,
        updatedAt: 20
      }
    ])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((entry) => ({ ...entry, agentPromptInFlight: true }))
    }))
    const childGraph = structuredClone(rootGraph)
    childGraph.frames.push({
      id: 'child-frame',
      parentFrameId: childGraph.rootFrameId,
      originMessageId: 'root-message',
      originBindingState: 'validated',
      kind: 'delegate',
      status: 'completed',
      activeBranchId: 'child-branch',
      createdAt: 2,
      completedAt: 3
    })
    childGraph.branches.push({
      id: 'child-branch',
      agentFrameId: 'child-frame',
      headMessageId: 'child-answer',
      createdAt: 2,
      updatedAt: 3
    })
    childGraph.messages.push({
      id: 'child-answer',
      role: 'agent',
      content: 'child result',
      status: 'complete',
      eventIds: [],
      artifactIds: ['child-version'],
      agentFrameId: 'child-frame',
      introducedOnBranchId: 'child-branch',
      createdAt: 3,
      updatedAt: 3
    })

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'durable child',
      cwd: '/workspace',
      status: 'idle',
      messages: [rootMessage],
      runtimeContext: {
        version: 1,
        revision: 2,
        delegatedWork: {
          records: [{ agentFrameId: 'child-frame', attempts: [] }]
        }
      },
      conversationGraph: childGraph,
      artifacts: [{ id: 'child-version', kind: 'managed-file', path: 'child.md' }],
      filesRevision: 2,
      createdAt: 1,
      updatedAt: 20
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'local',
      status: 'running',
      agentPromptInFlight: true,
      runtimeContext: {
        revision: 2,
        plan: persistedPlan,
        delegatedWork: { records: [{}] }
      },
      filesRevision: 2,
      artifacts: [{ id: 'old-version' }, { id: 'child-version' }]
    })
    expect(
      useSessionStore.getState().sessions[0].conversationGraph?.messages.map(({ id }) => id)
    ).toEqual(expect.arrayContaining(['root-message', 'child-answer']))
  })

  it('merges new durable identities at equal timestamp and revisions while local identity conflicts win', () => {
    const localMessage = {
      id: 'root-message',
      role: 'user' as const,
      content: 'newer local bytes',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 5
    }
    const localGraph = createLinearConversationGraph({
      sessionId: 'session-1',
      messages: [localMessage],
      createdAt: 1,
      updatedAt: 5
    })
    const base: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'local',
      cwd: '/workspace',
      status: 'running',
      messages: [localMessage],
      runtimeContext: { version: 1, revision: 4, delegatedWork: { records: [] } },
      conversationGraph: localGraph,
      artifacts: [{ id: 'local-version', kind: 'managed-file', path: 'local.md' }],
      filesRevision: 4,
      createdAt: 1,
      updatedAt: 20
    }
    useSessionStore.getState().hydrateSessions([base])
    const durableGraph = structuredClone(localGraph)
    durableGraph.messages[0].content = 'stale durable bytes'
    durableGraph.frames.push({
      id: 'child-frame',
      parentFrameId: durableGraph.rootFrameId,
      originMessageId: 'root-message',
      originBindingState: 'validated',
      kind: 'delegate',
      status: 'completed',
      activeBranchId: 'child-branch',
      createdAt: 6
    })
    durableGraph.branches.push({
      id: 'child-branch',
      agentFrameId: 'child-frame',
      headMessageId: undefined,
      createdAt: 6,
      updatedAt: 6
    })

    useSessionStore.getState().upsertPersistedSession({
      ...base,
      messages: [{ ...localMessage, content: 'stale durable bytes' }],
      conversationGraph: durableGraph,
      runtimeContext: {
        version: 1,
        revision: 4,
        delegatedWork: {
          records: [{ agentFrameId: 'child-frame', attempts: [] }]
        }
      },
      artifacts: [{ id: 'child-version', kind: 'managed-file', path: 'child.md' }]
    })

    const merged = useSessionStore.getState().sessions[0]
    expect(merged.conversationGraph?.messages[0].content).toBe('newer local bytes')
    expect(merged.conversationGraph?.frames.map(({ id }) => id)).toContain('child-frame')
    expect(
      merged.runtimeContext?.delegatedWork?.records.map(({ agentFrameId }) => agentFrameId)
    ).toEqual(['child-frame'])
    expect(merged.artifacts?.map(({ id }) => id)).toEqual(['local-version', 'child-version'])
  })

  it('converges a newer child snapshot without dropping current-only root streaming state', () => {
    const rootMessage = {
      id: 'root-message',
      role: 'user' as const,
      content: 'root prompt',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const durableBase: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'root',
      cwd: '/workspace',
      status: 'running',
      messages: [rootMessage],
      runtimeContext: { version: 1, revision: 1, delegatedWork: { records: [] } },
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [rootMessage],
        createdAt: 1,
        updatedAt: 1
      }),
      filesRevision: 1,
      createdAt: 1,
      updatedAt: 10
    }
    useSessionStore.getState().hydrateSessions([durableBase])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((entry) => {
        const graph = structuredClone(entry.conversationGraph!)
        graph.messages.push({
          id: 'root-streaming',
          role: 'agent',
          content: 'local token',
          status: 'streaming',
          streamId: 'root-run',
          responseToMessageId: 'root-message',
          eventIds: [],
          agentFrameId: graph.rootFrameId,
          introducedOnBranchId: graph.branches[0].id,
          parentMessageId: 'root-message',
          createdAt: 11,
          updatedAt: 11
        })
        graph.branches[0].headMessageId = 'root-streaming'
        graph.branches[0].updatedAt = 11
        graph.activities.push({
          id: 'root-live-tool',
          kind: 'tool',
          title: 'streaming tool',
          status: 'in_progress',
          sortIndex: 1,
          eventIds: [],
          createdAt: 11,
          updatedAt: 11,
          agentFrameId: graph.rootFrameId,
          messageBranchId: graph.branches[0].id,
          promptMessageId: 'root-message',
          runtimeSegmentId: graph.runtimeSegments[0].id
        })
        return {
          ...entry,
          messages: [
            ...entry.messages,
            {
              id: 'root-streaming',
              role: 'agent',
              content: 'local token',
              status: 'streaming',
              streamId: 'root-run',
              responseToMessageId: 'root-message',
              eventIds: [],
              createdAt: 11,
              updatedAt: 11
            }
          ],
          conversationGraph: graph,
          agentPromptInFlight: true,
          awaitingFirstAgentOutput: true
        }
      })
    }))
    const childGraph = structuredClone(durableBase.conversationGraph!)
    childGraph.frames.push({
      id: 'child-frame',
      parentFrameId: childGraph.rootFrameId,
      originMessageId: 'root-message',
      originBindingState: 'validated',
      kind: 'delegate',
      status: 'completed',
      activeBranchId: 'child-branch',
      createdAt: 2,
      completedAt: 12
    })
    childGraph.branches.push({
      id: 'child-branch',
      agentFrameId: 'child-frame',
      headMessageId: 'child-answer',
      createdAt: 2,
      updatedAt: 12
    })
    childGraph.messages.push({
      id: 'child-answer',
      role: 'agent',
      content: 'child complete',
      status: 'complete',
      eventIds: [],
      artifactIds: ['child-version'],
      agentFrameId: 'child-frame',
      introducedOnBranchId: 'child-branch',
      createdAt: 12,
      updatedAt: 12
    })

    useSessionStore.getState().upsertPersistedSession({
      ...durableBase,
      status: 'idle',
      updatedAt: 20,
      runtimeContext: {
        version: 1,
        revision: 2,
        delegatedWork: {
          records: [{ agentFrameId: 'child-frame', attempts: [] }]
        }
      },
      conversationGraph: childGraph,
      filesRevision: 2,
      artifacts: [{ id: 'child-version', kind: 'managed-file', path: 'child.md' }]
    })

    let converged = useSessionStore.getState().sessions[0]
    expect(converged).toMatchObject({
      status: 'idle',
      updatedAt: 20,
      runtimeContext: { revision: 2 },
      filesRevision: 2,
      agentPromptInFlight: true,
      awaitingFirstAgentOutput: true
    })
    expect(converged.conversationGraph?.messages.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['root-streaming', 'child-answer'])
    )
    expect(converged.messages.map(({ id }) => id)).toContain('root-streaming')
    expect(converged.conversationGraph?.activities.map(({ id }) => id)).toContain('root-live-tool')
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'session-1',
      toolCallId: 'root-live-tool',
      eventId: 'root-live-tool-complete',
      promptMessageId: 'root-message',
      status: 'completed'
    })
    useSessionStore.getState().finishRun('session-1', undefined, 'root-message')
    converged = useSessionStore.getState().sessions[0]
    expect(converged.conversationGraphSyncBlocked).toBeUndefined()
    expect(
      converged.conversationGraph?.branches.find(
        ({ agentFrameId }) => agentFrameId === converged.conversationGraph?.rootFrameId
      )?.headMessageId
    ).toBe('root-streaming')
    expect(
      converged.conversationGraph?.messages.find(({ id }) => id === 'root-streaming')?.status
    ).toBe('complete')
    expect(
      converged.conversationGraph?.activities.find(({ id }) => id === 'root-live-tool')?.status
    ).toBe('completed')
    expect(toPersistedSession(converged).conversationGraph?.messages.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['root-streaming', 'child-answer'])
    )
  })

  it('hydrates durable reliable-message commands without dropping same-revision renderer owners', () => {
    const rootMessage = {
      id: 'root-message',
      role: 'user' as const,
      content: 'root prompt',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const base: PersistedChatSession = {
      id: 'session-message-owner',
      projectId: 'project-message-owner',
      title: 'message owner',
      cwd: '/workspace',
      status: 'idle',
      messages: [rootMessage],
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-message-owner',
        messages: [rootMessage],
        createdAt: 1,
        updatedAt: 1
      }),
      runtimeContext: { version: 1, revision: 3, delegatedWork: { records: [] } },
      filesRevision: 1,
      createdAt: 1,
      updatedAt: 3
    }
    useSessionStore.getState().hydrateSessions([base])
    const graph = base.conversationGraph!
    const command = {
      messageId: 'durable-message-1',
      requestId: 'durable-request-1',
      sourcePrincipal: graph.rootFrameId,
      canonicalDigest: 'a'.repeat(64),
      sourceFrameId: graph.rootFrameId,
      targetFrameId: 'child-frame',
      targetAttemptId: 'child-attempt',
      rootOriginMessageId: rootMessage.id,
      callerRootMessageId: rootMessage.id,
      rootBranchId: graph.branches[0].id,
      rootBranchRevision: `${graph.branches[0].id}:${graph.branches[0].createdAt}`,
      direction: 'to_child' as const,
      disposition: 'message' as const,
      text: 'durable directive',
      kind: 'info' as const,
      laneSequence: 1,
      queuedAt: 2,
      receipt: { status: 'queued' as const }
    }

    useSessionStore.getState().upsertPersistedSession({
      ...base,
      runtimeContext: {
        version: 1,
        revision: 3,
        delegatedWork: { records: [], messageCommands: [command] }
      }
    })

    expect(
      useSessionStore.getState().sessions[0].runtimeContext?.delegatedWork?.messageCommands
    ).toEqual([command])
  })

  it('persists the next streamed chunk when the durable graph timestamp is ahead of the wall clock', () => {
    const prompt = {
      id: 'root-prompt',
      role: 'user' as const,
      content: 'Delegate the analysis',
      status: 'complete' as const,
      eventIds: [],
      createdAt: 1,
      updatedAt: 1
    }
    const base: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Root stream save echo',
      cwd: '/workspace',
      status: 'running',
      messages: [prompt],
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages: [prompt],
        createdAt: 1,
        updatedAt: 1
      }),
      createdAt: 1,
      updatedAt: 1
    }
    useSessionStore.getState().hydrateSessions([base])
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: base.id,
      streamId: 'root-stream',
      eventId: 'first-chunk',
      promptMessageId: prompt.id,
      content: 'De'
    })

    const durable = toPersistedSession(useSessionStore.getState().sessions[0])
    const futureUpdatedAt = Date.now() + 60_000
    const responseMessageId = durable.messages.at(-1)!.id
    durable.messages.at(-1)!.updatedAt = futureUpdatedAt
    durable.conversationGraph!.messages.find(({ id }) => id === responseMessageId)!.updatedAt =
      futureUpdatedAt
    durable.updatedAt = futureUpdatedAt
    useSessionStore.getState().upsertPersistedSession(durable)
    vi.setSystemTime(futureUpdatedAt - 120_000)
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: base.id,
      streamId: 'root-stream',
      eventId: 'second-chunk',
      promptMessageId: prompt.id,
      content: 'legation complete'
    })

    const current = useSessionStore.getState().sessions[0]
    // Mid-stream text growth lives in the streamingMessages slice; the message object keeps the
    // creation-time content until the turn materializes.
    expect(current.messages.at(-1)?.content).toBe('De')
    expect(useSessionStore.getState().streamingMessages[current.messages.at(-1)!.id]?.content).toBe(
      'Delegation complete'
    )
    const persisted = toPersistedSession(current, useSessionStore.getState().streamingMessages)
    useSessionStore.getState().hydrateSessions([persisted])

    expect(persisted.messages.at(-1)?.content).toBe('Delegation complete')
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.content).toBe(
      'Delegation complete'
    )
    expect(
      current.conversationGraph?.branches.find(
        ({ id }) => id === current.conversationGraph?.frames[0].activeBranchId
      )?.headMessageId
    ).toBe(current.messages.at(-1)?.id)
  })

  it('invalidates only the matching transient Plan cache without changing durable Session data', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan cache recovery',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const projection = createPlanProjection('version-1')
    useSessionStore.getState().setActivePlanProjection('session-1', projection)
    const before = useSessionStore.getState().sessions[0]
    const durable = toPersistedSession(before)
    const listener = vi.fn()
    const unsubscribe = useSessionStore.subscribe(listener)
    for (const expected of [
      { ...projection, artifactVersionId: 'old-version' },
      { ...projection, revision: projection.revision - 1 }
    ]) {
      useSessionStore.getState().invalidateActivePlanProjection('session-1', expected)
      expect(useSessionStore.getState().sessions[0]).toBe(before)
    }
    expect(listener).not.toHaveBeenCalled()

    useSessionStore.getState().invalidateActivePlanProjection('session-1', projection)
    const after = useSessionStore.getState().sessions[0]
    expect(after.activePlanProjection).toBeUndefined()
    expect(after.runtimeContext).toBe(before.runtimeContext)
    expect(after.messages).toBe(before.messages)
    expect(after.status).toBe(before.status)
    expect(toPersistedSession(after)).toEqual(durable)
    expect(listener).toHaveBeenCalledTimes(1)
    useSessionStore.getState().invalidateActivePlanProjection('session-1', projection)
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('restores branch-bound Plan history after saving and hydrating a Session', () => {
    useSessionStore.getState().hydrateSessions(
      [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Plan replacement',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      { version: SESSION_MANIFEST_VERSION }
    )
    const original = {
      ...createPlanProjection('version-1'),
      originatingPromptMessageId: 'prompt-a'
    }
    const replacement = {
      ...createPlanProjection('version-2'),
      originatingPromptMessageId: 'prompt-b'
    }

    useSessionStore.getState().setActivePlanProjection('session-1', original)
    useSessionStore.getState().setActivePlanProjection('session-1', replacement)

    const session = useSessionStore.getState().sessions[0]
    expect(session.activePlanProjection).toBe(replacement)
    expect(session.planHistoryProjections).toEqual([original])
    const persisted = toPersistedSession(session)
    expect(persisted.planHistoryProjections).toEqual([
      {
        ...original,
        stepStates: { 'Step version-1': { status: 'not_started' } }
      }
    ])

    useSessionStore.setState(createInitialSessionState())
    useSessionStore.getState().hydrateSessions([persisted], {
      version: SESSION_MANIFEST_VERSION
    })

    expect(useSessionStore.getState().sessions[0].planHistoryProjections).toEqual(
      persisted.planHistoryProjections
    )
  })

  it('does not drop Plan history when a newer durable Session echo omits UI history', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan replacement',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const original = {
      ...createPlanProjection('version-1'),
      originatingPromptMessageId: 'prompt-a'
    }
    useSessionStore.getState().setActivePlanProjection('session-1', original)
    useSessionStore.getState().setActivePlanProjection('session-1', {
      ...createPlanProjection('version-2'),
      originatingPromptMessageId: 'prompt-b'
    })

    useSessionStore.getState().upsertPersistedSession({
      id: 'session-1',
      projectId: 'project-1',
      title: 'Newer durable echo',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: Date.now() + 1
    })

    expect(useSessionStore.getState().sessions[0].planHistoryProjections).toEqual([original])
  })

  it('replaces Plan history from Main runtime authority and clears stale current-version history', () => {
    const localPlanA = createCompletedPlanProjection('version-a', 'prompt-a')
    const authoritativePlanA = {
      ...localPlanA,
      revision: 8,
      stepStatuses: {
        'Step version-a': { status: 'completed' as const, updatedAt: 8, notes: 'Main final' }
      }
    }
    const stalePlanB = createCompletedPlanProjection('version-b', 'prompt-b')
    const rendererOnlyPlan = createCompletedPlanProjection('renderer-only', 'prompt-local')
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan authority',
        cwd: '/workspace',
        status: 'idle',
        runtimeContext: {
          version: 1,
          revision: 7,
          plan: {
            artifactId: stalePlanB.artifactId,
            artifactVersionId: stalePlanB.artifactVersionId,
            artifactChecksum: stalePlanB.artifactChecksum,
            originatingPromptMessageId: stalePlanB.originatingPromptMessageId,
            approval: 'pending',
            stepStatuses: {}
          }
        },
        planHistoryProjections: [localPlanA, rendererOnlyPlan],
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        runtimeContext: { ...source.runtimeContext!, revision: 8 },
        planHistoryProjections: [localPlanA, authoritativePlanA, stalePlanB],
        updatedAt: 3
      },
      mode: 'runtime-context-authority'
    })

    expect(useSessionStore.getState().sessions[0].planHistoryProjections).toEqual([
      expect.objectContaining({
        artifactVersionId: 'version-a',
        revision: 8,
        stepStatuses: authoritativePlanA.stepStatuses
      })
    ])
  })

  it('treats omitted Plan history as an authoritative clear for accepted runtime authority', () => {
    const historical = createCompletedPlanProjection('version-a', 'prompt-a')
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan authority clear',
        cwd: '/workspace',
        status: 'idle',
        runtimeContext: { version: 1, revision: 2 },
        planHistoryProjections: [historical],
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        planHistoryProjections: undefined,
        runtimeContext: { version: 1, revision: 3 },
        updatedAt: 3
      },
      mode: 'runtime-context-authority'
    })

    expect(useSessionStore.getState().sessions[0].planHistoryProjections).toBeUndefined()
  })

  it('ignores an older runtime echo that omits Plan history', () => {
    const historical = createCompletedPlanProjection('version-a', 'prompt-a')
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Ignore stale Plan clear',
        cwd: '/workspace',
        status: 'idle',
        runtimeContext: { version: 1, revision: 3 },
        planHistoryProjections: [historical],
        messages: [],
        createdAt: 1,
        updatedAt: 3
      }
    ])
    const source = useSessionStore.getState().sessions[0]

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        planHistoryProjections: undefined,
        runtimeContext: { version: 1, revision: 2 },
        updatedAt: 4
      },
      mode: 'runtime-context-authority'
    })

    expect(useSessionStore.getState().sessions[0].planHistoryProjections).toEqual([historical])
  })

  it('releases renderer Composer blocking when the active Plan is rejected', () => {
    useSessionStore.getState().hydrateSessions(
      [
        {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Plan rejection',
          cwd: '/workspace',
          status: 'waiting-plan-approval',
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      { version: SESSION_MANIFEST_VERSION }
    )
    const rejected = {
      ...createPlanProjection('version-1'),
      approval: 'rejected' as const,
      lifecycle: 'rejected' as const
    }

    useSessionStore.getState().setActivePlanProjection('session-1', rejected)

    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
  })

  it('keeps an approved Plan idle when no execution turn is active', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Plan approval',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])
    const approved = {
      ...createPlanProjection('version-1'),
      approval: 'approved' as const,
      lifecycle: 'approved' as const
    }

    useSessionStore.getState().setActivePlanProjection('session-1', approved)

    const session = useSessionStore.getState().sessions[0]
    expect(session).toMatchObject({
      status: 'idle',
      activePlanProjection: { approval: 'approved' }
    })
    expect(session.activeRun).toBeUndefined()
  })

  it('keeps a restored pending Plan awaiting review when no response interaction is active', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Orphaned Plan',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])

    useSessionStore
      .getState()
      .setActivePlanProjection('session-1', createPlanProjection('version-1'))

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      activePlanProjection: { approval: 'pending' }
    })
  })

  it('keeps a pending Plan awaiting review after its Agent interaction ended without a decision', () => {
    useSessionStore.getState().hydrateSessions([
      {
        id: 'session-1',
        projectId: 'project-1',
        title: 'Settled Plan interaction',
        cwd: '/workspace',
        status: 'idle',
        messages: [],
        createdAt: 1,
        updatedAt: 2
      }
    ])

    useSessionStore
      .getState()
      .setActivePlanProjection('session-1', createPlanProjection('version-1'))

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      activePlanProjection: { approval: 'pending' },
      interactionState: { plan: true }
    })

    useSessionStore.getState().setPermissionPending('session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-permission')

    useSessionStore.getState().clearPermissionPending('session-1')

    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-plan-approval')
  })

  it('returns a settled blocked Plan session to idle', () => {
    useSessionStore.setState({
      sessions: [
        {
          id: 'blocked-plan-session',
          projectId: 'default',
          status: 'running'
        } as ChatSession
      ]
    })

    useSessionStore.getState().setActivePlanProjection('blocked-plan-session', {
      lifecycle: 'blocked',
      approval: 'approved'
    } as NonNullable<ChatSession['activePlanProjection']>)

    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
  })

  it('uses the provided session id when the first user message creates a session', () => {
    const result = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Help me inspect this notebook',
      cwd: '/workspace/project'
    })

    expect(result?.sessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().sessions).toEqual([
      expect.objectContaining({
        id: 'transport-session-1',
        cwd: '/workspace/project',
        title: 'Help me inspect this notebook',
        status: 'running',
        activeRun: {
          promptMessageId: result?.messageId,
          startedAt: Date.now()
        },
        messages: [
          expect.objectContaining({
            id: result?.messageId,
            role: 'user',
            content: 'Help me inspect this notebook',
            status: 'complete'
          })
        ]
      })
    ])
  })

  it('deduplicates a caller-provided user message id', () => {
    const input = {
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1',
      content: 'Analyze the completed compute job',
      cwd: '/workspace/project'
    }

    const first = useSessionStore.getState().appendUserMessage(input)
    const duplicate = useSessionStore.getState().appendUserMessage(input)
    const conflict = useSessionStore.getState().appendUserMessage({
      ...input,
      content: 'Different prompt with the same identity'
    })

    expect(first).toEqual({
      sessionId: 'transport-session-1',
      messageId: 'automatic-analysis-message-1'
    })
    expect(duplicate).toEqual(first)
    expect(conflict).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages).toHaveLength(1)
  })

  it('creates a pending first message before a runtime session id exists', () => {
    const result = useSessionStore.getState().appendPendingUserMessage({
      content: 'Help me inspect this notebook',
      cwd: '/workspace/project',
      delegationPolicy: 'deny',
      enabledComputeHosts: ['ssh:lab', 'ssh:available'],
      selectedComputeHosts: ['ssh:lab']
    })

    expect(result?.sessionId).toMatch(/^pending-session-/)
    expect(useSessionStore.getState().selectedSessionId).toBe(result?.sessionId)
    expect(useSessionStore.getState().sessions).toEqual([
      expect.objectContaining({
        id: result?.sessionId,
        isPending: true,
        cwd: '/workspace/project',
        delegationPolicy: 'deny',
        enabledComputeHosts: ['ssh:lab', 'ssh:available'],
        selectedComputeHosts: ['ssh:lab'],
        title: 'Help me inspect this notebook',
        status: 'running',
        activeRun: {
          promptMessageId: result?.messageId,
          startedAt: Date.now()
        },
        messages: [
          expect.objectContaining({
            id: result?.messageId,
            role: 'user',
            content: 'Help me inspect this notebook',
            status: 'complete'
          })
        ]
      })
    ])
  })

  it('stores uploaded attachments on user messages in insertion order', () => {
    const firstUpload = createUploadAttachment({ id: 'upload-1', name: 'first.png' })
    const secondUpload = createUploadAttachment({
      id: 'upload-2',
      name: 'second.png',
      originalName: 'second.png',
      path: '/Users/example/.open-science/uploads/default-project/.pending/second.png'
    })

    const result = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Describe these',
      cwd: '/workspace/project',
      attachments: [firstUpload, secondUpload]
    })

    expect(useSessionStore.getState().sessions[0].messages[0]).toMatchObject({
      id: result?.messageId,
      role: 'user',
      content: 'Describe these',
      uploads: [
        expect.objectContaining({ id: 'upload-1', name: 'first.png' }),
        expect.objectContaining({ id: 'upload-2', name: 'second.png' })
      ]
    })
  })

  it('allows an attachments-only user message and replaces uploads after session binding', () => {
    const pendingUpload = createUploadAttachment()
    const finalizedUpload = createUploadAttachment({
      sessionId: 'transport-session-1',
      path: '/Users/example/.open-science/uploads/default-project/transport-session-1/first.png'
    })
    const pending = useSessionStore.getState().appendPendingUserMessage({
      content: '',
      cwd: '/workspace/project',
      attachments: [pendingUpload]
    })

    useSessionStore.getState().bindPendingSession({
      pendingSessionId: pending?.sessionId ?? '',
      sessionId: 'transport-session-1',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().replaceMessageUploads({
      sessionId: 'transport-session-1',
      messageId: pending?.messageId ?? '',
      uploads: [finalizedUpload]
    })

    const finalizedSession = useSessionStore.getState().sessions[0]
    useSessionStore.getState().replaceMessageUploads({
      sessionId: 'transport-session-1',
      messageId: pending?.messageId ?? '',
      uploads: [finalizedUpload]
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-1',
      title: 'Attached first.png',
      messages: [
        expect.objectContaining({
          id: pending?.messageId,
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
    expect(finalizedSession.filesRevision).toBe(1)
    expect(finalizedSession.messages[0].uploads?.[0]).not.toHaveProperty('path')
    expect(
      finalizedSession.conversationGraph?.messages.find(
        (message) => message.id === pending?.messageId
      )?.uploads?.[0]
    ).toMatchObject({ id: 'upload-1', sessionId: 'transport-session-1' })
    expect(useSessionStore.getState().sessions[0]).toBe(finalizedSession)
  })

  it('increments the file revision when removing a message with finalized uploads', () => {
    const pending = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Analyze',
      attachments: [createUploadAttachment()]
    })
    const finalizedUpload = createUploadAttachment({
      sessionId: 'transport-session-1',
      path: '/Users/example/.open-science/uploads/default-project/transport-session-1/first.png'
    })
    useSessionStore.getState().replaceMessageUploads({
      sessionId: 'transport-session-1',
      messageId: pending?.messageId ?? '',
      uploads: [finalizedUpload]
    })

    useSessionStore.getState().removeMessage('transport-session-1', pending?.messageId ?? '')

    const session = useSessionStore.getState().sessions[0]
    expect(session.filesRevision).toBe(2)
    expect(session.messages.some((message) => message.id === pending?.messageId)).toBe(false)
    expect(
      toPersistedSession(session).messages.some((message) => message.id === pending?.messageId)
    ).toBe(false)
    expect(
      session.conversationGraph?.messages.some((message) => message.id === pending?.messageId)
    ).toBe(true)
    expect(session.conversationGraph?.branches).toHaveLength(2)
    const activeFrame = session.conversationGraph?.frames.find(
      (frame) => frame.id === session.conversationGraph?.activeFrameId
    )
    const activeBranch = session.conversationGraph?.branches.find(
      (branch) => branch.id === activeFrame?.activeBranchId
    )
    expect(activeBranch?.headMessageId).toBeUndefined()
  })

  it.each([
    ['claude-code', undefined],
    ['opencode', undefined],
    ['codex', 'codex-responses'],
    ['codex', 'codex-bridge']
  ] as const)(
    'binds and restores a pending session with %s / %s without rewriting durable identities',
    (agentFrameworkId, agentBackendId) => {
      const pending = useSessionStore.getState().appendPendingUserMessage({
        content: 'Help me inspect this notebook',
        cwd: '/workspace/project',
        delegationPolicy: 'deny'
      })

      const bound = useSessionStore.getState().bindPendingSession({
        pendingSessionId: pending?.sessionId ?? '',
        sessionId: 'transport-session-1',
        cwd: '/workspace/project',
        agentFrameworkId,
        agentBackendId
      })

      expect(bound).toEqual({
        sessionId: 'transport-session-1',
        messageId: pending?.messageId
      })
      expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
      expect(useSessionStore.getState().sessions).toEqual([
        expect.objectContaining({
          id: 'transport-session-1',
          isPending: false,
          cwd: '/workspace/project',
          agentFrameworkId,
          agentBackendId,
          delegationPolicy: 'deny',
          status: 'running',
          activeRun: {
            promptMessageId: pending?.messageId,
            startedAt: Date.now()
          },
          messages: [
            expect.objectContaining({
              id: pending?.messageId,
              content: 'Help me inspect this notebook'
            })
          ]
        })
      ])
      expect(useSessionStore.getState().sessions[0].conversationGraph).toMatchObject({
        rootFrameId: 'root-frame-transport-session-1',
        activeFrameId: 'root-frame-transport-session-1',
        frames: [
          {
            id: 'root-frame-transport-session-1',
            activeBranchId: 'message-branch-transport-session-1'
          }
        ],
        branches: [
          {
            id: 'message-branch-transport-session-1',
            agentFrameId: 'root-frame-transport-session-1'
          }
        ],
        messages: [
          {
            id: pending?.messageId,
            agentFrameId: 'root-frame-transport-session-1',
            introducedOnBranchId: 'message-branch-transport-session-1',
            runtimeSegmentId: 'runtime-segment-transport-session-1'
          }
        ],
        runtimeSegments: [
          {
            id: 'runtime-segment-transport-session-1',
            agentFrameId: 'root-frame-transport-session-1'
          }
        ]
      })
      const persisted = toPersistedSession(useSessionStore.getState().sessions[0])
      const restored = normalizeSessionFile(persisted, { preserveRuntimeState: true })
      expect(restored?.conversationGraph).toEqual(persisted.conversationGraph)
    }
  )

  it('appends follow-up user messages to the same session and restarts the run', () => {
    const first = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Start a pathway analysis'
    })

    const firstStartedAt = useSessionStore.getState().sessions[0].activeRun!.startedAt
    const second = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Add enrichment notes'
    })

    const session = useSessionStore.getState().sessions[0]

    expect(first?.sessionId).toBe('transport-session-1')
    expect(second?.sessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(session.status).toBe('running')
    expect(session.activeRun).toEqual({
      promptMessageId: second?.messageId,
      startedAt: Math.max(Date.now(), firstStartedAt + 1)
    })
    expect(session.messages.map((message) => message.content)).toEqual([
      'Start a pathway analysis',
      'Add enrichment notes'
    ])
  })

  it('persists the model selected when each run starts', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First run',
      agentModel: 'model-a'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Second run',
      agentModel: 'model-b'
    })

    const session = useSessionStore.getState().sessions[0]
    expect(session.agentModel).toBe('model-b')
    expect(toPersistedSession(session).agentModel).toBe('model-b')
  })

  it('stamps the resolved agent target onto each sent user message', () => {
    const firstTarget = {
      frameworkId: 'claude-code' as const,
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'default' as const
    }
    const secondTarget = {
      frameworkId: 'codex' as const,
      backendId: 'codex-responses',
      providerId: 'provider-b',
      reasoningEffort: 'high' as const
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First run',
      agentTarget: firstTarget
    })
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Second run',
      agentTarget: secondTarget
    })

    const session = useSessionStore.getState().sessions[0]
    expect(session.messages.map((message) => message.agentTarget)).toEqual([
      firstTarget,
      secondTarget
    ])
    expect(toPersistedSession(session).messages.map((message) => message.agentTarget)).toEqual([
      firstTarget,
      secondTarget
    ])
  })

  it('leaves the agent target unset when no snapshot is supplied', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First run'
    })

    const session = useSessionStore.getState().sessions[0]
    expect(session.messages[0]).not.toHaveProperty('agentTarget')
  })

  it('keeps an existing Session agentConfiguration when a later send snapshot differs', () => {
    const snapshot = {
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'default' as const
    }
    const preferred = {
      providerId: 'provider-b',
      model: 'model-b',
      reasoningEffort: 'high' as const
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First run',
      agentConfiguration: snapshot
    })
    useSessionStore.getState().setAgentConfiguration('transport-session-1', preferred)
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Queued snapshot',
      agentModel: 'model-a',
      agentConfiguration: snapshot
    })

    const session = useSessionStore.getState().sessions[0]
    expect(session.agentConfiguration).toEqual(preferred)
    expect(session.agentModel).toBe('model-a')
    expect(toPersistedSession(session).agentConfiguration).toEqual(preferred)
  })

  it('preserves Session activity time when reconciling a legacy agent configuration', () => {
    const updatedAt = Date.now() - 60_000
    const configuration = {
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'default' as const
    }
    useSessionStore.setState({
      sessions: [
        {
          id: 'legacy-session',
          projectId: 'default-project',
          title: 'Legacy Session',
          cwd: '/workspace/project',
          status: 'idle',
          messages: [],
          filesRevision: 0,
          createdAt: updatedAt - 60_000,
          updatedAt
        } as ChatSession
      ],
      selectedSessionId: 'legacy-session'
    })

    useSessionStore
      .getState()
      .setAgentConfiguration('legacy-session', configuration, { preserveUpdatedAt: true })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      agentConfiguration: configuration,
      updatedAt
    })
  })

  it('materializes a missing Session agentConfiguration on a later send', () => {
    const configuration = {
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'default' as const
    }
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First run'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Follow-up',
      agentConfiguration: configuration
    })

    expect(useSessionStore.getState().sessions[0].agentConfiguration).toEqual(configuration)
  })

  it('merges streamed agent chunks by stream id and completes them when the run stops', () => {
    const result = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Summarize the dataset'
    })

    const firstChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Summary'
    })

    const secondChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-2',
      content: ' complete'
    })

    useSessionStore.getState().finishRun(
      'transport-session-1',
      {
        inputTokens: 31,
        cacheTokens: 15,
        outputTokens: 14,
        turnCount: 3
      },
      undefined,
      undefined,
      [
        { id: 'call-1', index: 0, inputTokens: 10, cacheTokens: 5, outputTokens: 4 },
        { id: 'call-2', index: 1, inputTokens: 11, cacheTokens: 5, outputTokens: 5 },
        { id: 'call-3', index: 2, inputTokens: 10, cacheTokens: 5, outputTokens: 5 }
      ]
    )

    const session = useSessionStore.getState().sessions[0]
    const agentMessage = session.messages[1]

    expect(secondChunk?.messageId).toBe(firstChunk?.messageId)
    expect(agentMessage).toMatchObject({
      id: firstChunk?.messageId,
      role: 'agent',
      content: 'Summary complete',
      streamId: 'assistant-message-1',
      responseToMessageId: result?.messageId,
      eventIds: ['event-1', 'event-2'],
      status: 'complete',
      turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14, turnCount: 3 },
      modelCallUsage: [
        { id: 'call-1', index: 0, inputTokens: 10, cacheTokens: 5, outputTokens: 4 },
        { id: 'call-2', index: 1, inputTokens: 11, cacheTokens: 5, outputTokens: 5 },
        { id: 'call-3', index: 2, inputTokens: 10, cacheTokens: 5, outputTokens: 5 }
      ]
    })
    expect(agentMessage.completedAt).toBe(session.updatedAt)
    expect(
      session.conversationGraph?.messages.find((message) => message.id === agentMessage.id)
    ).toMatchObject({
      completedAt: agentMessage.completedAt,
      turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14, turnCount: 3 },
      modelCallUsage: agentMessage.modelCallUsage
    })
    expect(toPersistedSession(session).messages[1]).toMatchObject({
      completedAt: agentMessage.completedAt,
      turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14, turnCount: 3 },
      modelCallUsage: agentMessage.modelCallUsage
    })
    expect(session.status).toBe('idle')
    expect(session.activeRun).toBeUndefined()
  })

  it('normalizes a Claude refusal prefix after streamed chunks are merged', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the web',
      agentFrameworkId: 'claude-code'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'API Error: Claude Code is unable to respond to this request, '
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-2',
      content:
        'which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). Try rephrasing.'
    })

    const state = useSessionStore.getState()
    const session = state.sessions[0]
    const messageId = session.messages[1]!.id
    // The merged, normalized text accumulates in the streaming slice until the turn ends.
    expect(state.streamingMessages[messageId]?.content).toBe(
      'The selected model declined to complete this response under its safety policy. Try rephrasing.'
    )
    expect(toPersistedSession(session, state.streamingMessages).messages[1]?.content).toBe(
      'The selected model declined to complete this response under its safety policy. Try rephrasing.'
    )

    useSessionStore.getState().finishRun('transport-session-1')
    expect(useSessionStore.getState().sessions[0].messages[1]?.content).toBe(
      'The selected model declined to complete this response under its safety policy. Try rephrasing.'
    )
  })

  it('attaches whole-turn usage only to the final agent message for the active prompt', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Explain the analysis'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'I will inspect the data.'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-2',
      eventId: 'event-2',
      content: 'The analysis is complete.'
    })

    useSessionStore.getState().finishRun('transport-session-1', {
      inputTokens: 120,
      cacheTokens: 30,
      outputTokens: 45
    })

    const agentMessages = useSessionStore
      .getState()
      .sessions[0].messages.filter((message) => message.role === 'agent')
    expect(agentMessages[0].turnUsage).toBeUndefined()
    expect(agentMessages[1].turnUsage).toEqual({
      inputTokens: 120,
      cacheTokens: 30,
      outputTokens: 45
    })
  })

  it('moves cumulative ask-user continuation usage to the final agent message', () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Build the requested workflow'
    })
    expect(prompt).toBeDefined()

    const segments = [
      {
        streamId: 'assistant-before-first-question',
        eventId: 'event-before-first-question',
        content: 'I need the first detail.',
        usage: {
          inputTokens: 10,
          cacheTokens: 3,
          cachedReadTokens: 2,
          cachedWriteTokens: 1,
          outputTokens: 4,
          turnCount: 1
        }
      },
      {
        streamId: 'assistant-before-second-question',
        eventId: 'event-before-second-question',
        content: 'I need one more detail.',
        usage: {
          inputTokens: 30,
          cacheTokens: 8,
          cachedReadTokens: 6,
          cachedWriteTokens: 2,
          outputTokens: 10,
          turnCount: 3
        }
      },
      {
        streamId: 'assistant-after-answers',
        eventId: 'event-after-answers',
        content: 'The workflow is complete.',
        usage: {
          inputTokens: 60,
          cacheTokens: 15,
          cachedReadTokens: 11,
          cachedWriteTokens: 4,
          outputTokens: 18,
          turnCount: 6
        }
      }
    ]

    for (const segment of segments) {
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'transport-session-1',
        streamId: segment.streamId,
        eventId: segment.eventId,
        promptMessageId: prompt!.messageId,
        content: segment.content
      })
      useSessionStore.getState().finishRun('transport-session-1', segment.usage, prompt!.messageId)
    }

    const session = useSessionStore.getState().sessions[0]
    const agentMessages = session.messages.filter((message) => message.role === 'agent')
    expect(agentMessages).toHaveLength(3)
    expect(agentMessages[0].turnUsage).toBeUndefined()
    expect(agentMessages[1].turnUsage).toBeUndefined()
    expect(agentMessages[2].turnUsage).toEqual({
      inputTokens: 60,
      cacheTokens: 15,
      cachedReadTokens: 11,
      cachedWriteTokens: 4,
      outputTokens: 18,
      turnCount: 6
    })
    expect(
      session.conversationGraph?.messages.find((message) => message.id === agentMessages[2].id)
        ?.turnUsage
    ).toEqual(agentMessages[2].turnUsage)
    expect(toPersistedSession(session).messages.at(-1)?.turnUsage).toEqual(
      agentMessages[2].turnUsage
    )
  })

  it('marks aggregate ask-user continuation usage unavailable when any segment is unavailable', () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Build the requested workflow'
    })
    expect(prompt).toBeDefined()

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-before-question',
      eventId: 'event-before-question',
      promptMessageId: prompt!.messageId,
      content: 'I need one detail.'
    })
    useSessionStore
      .getState()
      .finishRun(
        'transport-session-1',
        { inputTokens: 10, cacheTokens: 3, outputTokens: 4, turnCount: 1 },
        prompt!.messageId
      )

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-after-answer',
      eventId: 'event-after-answer',
      promptMessageId: prompt!.messageId,
      content: 'The workflow is complete.'
    })
    useSessionStore.getState().finishRun('transport-session-1', undefined, prompt!.messageId)

    const agentMessages = useSessionStore
      .getState()
      .sessions[0].messages.filter((message) => message.role === 'agent')
    expect(agentMessages[0].turnUsage).toBeUndefined()
    expect(agentMessages[0].turnUsageUnavailable).toBeUndefined()
    expect(agentMessages[1].turnUsage).toBeUndefined()
    expect(agentMessages[1].turnUsageUnavailable).toBe(true)
  })

  it('marks only the final agent message when whole-turn usage is unavailable', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Explain the analysis'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'I will inspect the data.'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-2',
      eventId: 'event-2',
      content: 'The analysis is complete.'
    })

    useSessionStore.getState().finishRun('transport-session-1')

    const session = useSessionStore.getState().sessions[0]
    const agentMessages = session.messages.filter((message) => message.role === 'agent')
    expect(agentMessages[0].turnUsageUnavailable).toBeUndefined()
    expect(agentMessages[1].turnUsageUnavailable).toBe(true)
    expect(
      session.conversationGraph?.messages.find((message) => message.id === agentMessages[1].id)
        ?.turnUsageUnavailable
    ).toBe(true)
    expect(toPersistedSession(session).messages.at(-1)?.turnUsageUnavailable).toBe(true)
  })

  it('merges image-only and text chunks into the same agent message', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Draw the result'
    })

    const imageChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-image',
      image: { mimeType: 'image/png', data: 'AQID', byteLength: 3 }
    })
    const textChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-text',
      content: 'Generated chart'
    })

    expect(textChunk?.messageId).toBe(imageChunk?.messageId)
    // The image delta owns the Message object; the following pure text delta accumulates in the
    // streaming slice and folds back into the same Message when the turn ends.
    expect(useSessionStore.getState().sessions[0].messages[1]).toMatchObject({
      content: '',
      eventIds: ['event-image'],
      images: [{ id: 'event-image', mimeType: 'image/png', data: 'AQID', byteLength: 3 }]
    })
    expect(useSessionStore.getState().streamingMessages[imageChunk!.messageId]).toMatchObject({
      content: 'Generated chart',
      eventIds: ['event-image', 'event-text']
    })

    useSessionStore.getState().finishRun('transport-session-1')
    expect(useSessionStore.getState().sessions[0].messages[1]).toMatchObject({
      content: 'Generated chart',
      eventIds: ['event-image', 'event-text'],
      images: [{ id: 'event-image', mimeType: 'image/png', data: 'AQID', byteLength: 3 }]
    })
  })

  it('keeps live agent messages within the persisted image count boundary', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Draw variants'
    })

    for (let index = 0; index < 6; index += 1) {
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: `event-image-${index}`,
        image: { mimeType: 'image/png', data: 'AQID', byteLength: 3 }
      })
    }

    expect(useSessionStore.getState().sessions[0].messages[1].images).toHaveLength(4)
    expect(useSessionStore.getState().sessions[0].messages[1].eventIds).toHaveLength(6)
  })

  it('ignores duplicate streamed event ids for the same agent message', () => {
    const result = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Summarize the dataset'
    })

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Summary'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Summary'
    })

    expect(useSessionStore.getState().sessions[0].messages[1]).toMatchObject({
      content: 'Summary',
      responseToMessageId: result?.messageId,
      eventIds: ['event-1']
    })
  })

  it('keeps session state unchanged when a duplicate streamed event arrives after finish', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Summarize the dataset'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Summary'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    const finishedSession = useSessionStore.getState().sessions[0]

    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Summary'
    })

    expect(useSessionStore.getState().sessions[0]).toEqual(finishedSession)
  })

  it('keeps only the replayable event id window after a run finishes', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Stream a long response'
    })
    useSessionStore.getState().appendAgentMessageChunks(
      Array.from({ length: MAX_ACP_RUNTIME_EVENTS + 1 }, (_, index) => ({
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: `event-${index}`,
        content: 'x'
      }))
    )

    useSessionStore.getState().finishRun('transport-session-1')

    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.eventIds).toEqual(
      Array.from({ length: MAX_ACP_RUNTIME_EVENTS }, (_, index) => `event-${index + 1}`)
    )
  })

  it('marks the active run and streaming agent message as failed', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Read the files'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'I started'
    })

    useSessionStore.getState().failRun('transport-session-1', 'Permission denied')

    const session = useSessionStore.getState().sessions[0]
    const failedAt = session.messages[1].failedAt

    expect(session.status).toBe('error')
    expect(session.error).toBe('Permission denied')
    expect(session.activeRun).toBeUndefined()
    expect(failedAt).toEqual(expect.any(Number))
    expect(session.messages[1]).toMatchObject({
      content: 'I started',
      status: 'error',
      failedAt
    })
    expect(
      session.conversationGraph?.messages.find((message) => message.id === session.messages[1].id)
    ).toMatchObject({ status: 'error', failedAt })
    expect(toPersistedSession(session).messages[1]).toMatchObject({
      status: 'error',
      failedAt
    })
  })

  it('classifies operation failures when no classification is supplied', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Read the files'
    })

    // An opaque/internal failure with no crafted-message match stays reportable.
    useSessionStore.getState().failRun('transport-session-1', 'Agent session could not be created.')
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('internal')

    // An app-crafted reminder is recognized by its exact text and is not reportable.
    useSessionStore
      .getState()
      .failRun('transport-session-1', 'Session workspace is missing; start a new conversation.')
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('environment')

    // Claude Code's unreachable-API wrapper is recognized without an explicit flag (createSession /
    // persisted pre-flag sessions).
    useSessionStore
      .getState()
      .failRun(
        'transport-session-1',
        'Internal error: API Error: Unable to connect to API (ConnectionRefused)'
      )
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('service')
  })

  it('honors an explicit reportable flag (the runtime tags a model-provider failure)', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Read the files'
    })

    // A model-provider failure: opaque text that WOULD derive reportable=true, but the ACP layer
    // structurally tagged it non-reportable, and the explicit flag wins.
    useSessionStore.getState().failRun('transport-session-1', 'Invalid API key', {
      failure: { category: 'service' as const, diagnostics: {} }
    })
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('service')
  })

  it('clears errorReportable when a new run starts, so a later error cannot inherit it', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'first turn'
    })
    // A model-provider failure hides the report button.
    useSessionStore.getState().failRun('transport-session-1', 'Invalid API key', {
      failure: { category: 'service' as const, diagnostics: {} }
    })
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('service')

    // A new turn clears the prior error + flag.
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'second turn'
    })
    expect(useSessionStore.getState().sessions[0].failure).toBeUndefined()

    // A later ACP-layer failure with no explicit flag derives reportable=true — it never inherits the
    // earlier provider error's false.
    useSessionStore.getState().failRun('transport-session-1', 'Agent cancellation failed')
    expect(useSessionStore.getState().sessions[0].failure?.category).toBe('internal')
  })

  it('records an artifact finalization error as reportable (an app-layer failure)', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    // Simulate a prior provider error's flag lingering, then an artifact error overwriting it.
    useSessionStore.getState().failRun('transport-session-1', 'Invalid API key', {
      failure: { category: 'service' as const, diagnostics: {} }
    })
    useSessionStore.getState().recordArtifactError('transport-session-1', 'disk full')

    const session = useSessionStore.getState().sessions[0]
    expect(session.error).toContain('disk full')
    expect(session.failure?.category).toBe('internal')
  })

  it('keeps artifact finalization errors visible when the run later stops', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Created it'
    })

    useSessionStore.getState().recordArtifactError('transport-session-1', 'move failed')
    useSessionStore.getState().finishRun('transport-session-1')

    const session = useSessionStore.getState().sessions[0]

    expect(session.status).toBe('error')
    expect(session.error).toBe('Generated file finalization failed: move failed')
    expect(session.activeRun).toBeUndefined()
    expect(session.messages[1].status).toBe('complete')
  })

  it('tracks permission waiting without losing the active run', () => {
    const result = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Edit the file'
    })

    useSessionStore.getState().setPermissionPending('transport-session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      activeRun: {
        promptMessageId: result?.messageId,
        startedAt: Date.now()
      }
    })

    useSessionStore.getState().clearPermissionPending('transport-session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('running')
  })

  it('mirrors restored permission authority through continuing, rearm, and settlement', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Run npm test'
    })
    useSessionStore.getState().finishRun('transport-session-1')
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
            originatingPromptMessageId: session.messages[0].id,
            fingerprint: 'a'.repeat(64),
            createdAt: 1
          }
        }
      }))
    }))

    useSessionStore.getState().clearPermissionPending('transport-session-1', {
      authority: 'continuing',
      requestId: 'permission-restored'
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      runtimeContext: { permission: { state: 'continuing' } }
    })

    useSessionStore.getState().setPermissionPending('transport-session-1', { rearmAuthority: true })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      runtimeContext: { permission: { state: 'pending' } }
    })

    useSessionStore
      .getState()
      .clearPermissionPending('transport-session-1', { authority: 'settled' })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ status: 'idle' })
    expect(useSessionStore.getState().sessions[0].runtimeContext?.permission).toBeUndefined()
  })

  it('tracks user-input waiting and resumes a runtime-owned continuation immediately', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Help me choose an approach'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    useSessionStore.getState().setAgentPromptInFlight('transport-session-1', true)
    expect(useSessionStore.getState().sessions[0].status).toBe('running')

    useSessionStore.getState().setElicitationPending('transport-session-1', true)
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-for-user')

    useSessionStore.getState().setElicitationPending('transport-session-1', false)
    expect(useSessionStore.getState().sessions[0].status).toBe('running')

    useSessionStore.getState().setAgentPromptInFlight('transport-session-1', false)
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
  })

  it('projects simultaneous blocking interactions in Permission, Ask, then Plan order', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Run the workflow'
    })
    useSessionStore.getState().setElicitationPending('transport-session-1', true)
    useSessionStore.getState().setPermissionPending('transport-session-1')

    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-permission')

    useSessionStore
      .getState()
      .setActivePlanProjection('transport-session-1', createPlanProjection('version-1'))
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-permission')

    useSessionStore.getState().clearPermissionPending('transport-session-1')
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-for-user')

    useSessionStore.getState().setElicitationPending('transport-session-1', false)
    expect(useSessionStore.getState().sessions[0].status).toBe('waiting-plan-approval')
  })

  it('does not restore obsolete Ask and Plan waits after a new turn starts', () => {
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-restored-interactions',
          projectId: 'project-1',
          title: 'Restored interactions',
          cwd: '/workspace',
          status: 'waiting-for-user',
          interactionState: { permission: false, elicitation: true, plan: true },
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      selectedSessionId: 'session-restored-interactions'
    })

    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-restored-interactions',
      content: 'Continue with the selected choices'
    })
    useSessionStore.getState().setPermissionPending('session-restored-interactions')
    useSessionStore.getState().clearPermissionPending('session-restored-interactions')

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'running',
      interactionState: { permission: false, elicitation: false, plan: false }
    })
  })

  it('keeps Main-owned Ask and Plan waits until an authoritative resume projection', () => {
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-restored-interactions',
          projectId: 'project-1',
          title: 'Restored interactions',
          cwd: '/workspace',
          status: 'waiting-for-user',
          interactionState: { permission: false, elicitation: true, plan: true },
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      selectedSessionId: 'session-restored-interactions'
    })

    useSessionStore.getState().markResumed('session-restored-interactions')
    useSessionStore.getState().setPermissionPending('session-restored-interactions')
    useSessionStore.getState().clearPermissionPending('session-restored-interactions')

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-for-user',
      interactionState: { permission: false, elicitation: true, plan: true }
    })
  })

  it('restores simultaneous durable Permission, Ask, and Plan state without persisting the transient index', () => {
    const restored: PersistedChatSession = {
      id: 'session-restored-interactions',
      projectId: 'project-1',
      title: 'Restored interactions',
      cwd: '/workspace',
      status: 'waiting-permission',
      runtimeContext: {
        version: 1,
        revision: 1,
        permission: {
          state: 'pending',
          request: {
            requestId: 'permission-restored',
            sessionId: 'session-restored-interactions',
            toolCallId: 'permission-tool',
            title: 'Run npm test',
            options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
          },
          originatingPromptMessageId: 'prompt-1',
          fingerprint: 'a'.repeat(64),
          createdAt: 1
        },
        plan: {
          artifactId: 'plan-artifact',
          artifactVersionId: 'plan-version',
          artifactChecksum: 'b'.repeat(64),
          approval: 'pending',
          stepStatuses: {}
        }
      },
      messages: [
        {
          id: 'prompt-1',
          role: 'user',
          content: 'Run the workflow',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      activities: [
        {
          id: 'ask-tool',
          kind: 'tool',
          title: 'Choose an approach',
          status: 'in_progress',
          eventIds: [],
          sortIndex: 1,
          elicitation: {
            message: 'Choose an approach',
            fields: [{ id: 'question_0', label: 'Approach', kind: 'text' }],
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'choice-restored' }
          },
          createdAt: 1,
          updatedAt: 1
        }
      ],
      createdAt: 1,
      updatedAt: 2
    }

    useSessionStore.getState().hydrateSessions([restored])

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-permission',
      interactionState: { permission: true, elicitation: true, plan: true }
    })
    expect(toPersistedSession(useSessionStore.getState().sessions[0])).not.toHaveProperty(
      'interactionState'
    )

    useSessionStore.getState().clearPermissionPending('session-restored-interactions', {
      authority: 'settled'
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-for-user',
      interactionState: { permission: false, elicitation: true, plan: true }
    })

    useSessionStore.getState().setElicitationPending('session-restored-interactions', false)
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      interactionState: { permission: false, elicitation: false, plan: true }
    })
  })

  it('keeps Plan approval waiting sticky across late generate_plan activity updates', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan'
    })
    useSessionStore
      .getState()
      .setActivePlanProjection('transport-session-1', createPlanProjection('version-1'))

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'generate-plan-call',
      eventId: 'generate-plan-completed',
      providerToolName: 'generate_plan',
      status: 'completed'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      activePlanProjection: { lifecycle: 'awaiting_approval' }
    })
  })

  it('does not derive Session activity from legacy Plan continuation fields', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const approvedWithLegacyContinuation = {
      ...createPlanProjection('version-1'),
      approval: 'approved' as const,
      lifecycle: 'approved' as const,
      continuationState: 'queued' as const,
      requiresExplicitContinuation: false
    }

    useSessionStore
      .getState()
      .setActivePlanProjection('transport-session-1', approvedWithLegacyContinuation)

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      activePlanProjection: { approval: 'approved' }
    })
  })

  it('keeps Plan approval waiting when the Agent interaction times out', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan'
    })
    useSessionStore
      .getState()
      .setActivePlanProjection('transport-session-1', createPlanProjection('version-1'))

    useSessionStore.getState().finishRun('transport-session-1')

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'waiting-plan-approval',
      activeRun: undefined,
      activePlanProjection: { lifecycle: 'awaiting_approval', approval: 'pending' }
    })
  })

  it('keeps pending Plan approval available when the active run fails', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Waiting for Plan approval'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'generate-plan-call',
      eventId: 'generate-plan-started',
      providerToolName: 'generate_plan',
      status: 'pending'
    })
    const durablePlan = createPlanProjection('version-1')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        runtimeContext: {
          version: 1,
          revision: durablePlan.revision,
          plan: {
            artifactId: durablePlan.artifactId,
            artifactVersionId: durablePlan.artifactVersionId,
            artifactChecksum: durablePlan.artifactChecksum,
            originatingPromptMessageId: durablePlan.originatingPromptMessageId,
            approval: 'pending',
            stepStatuses: {}
          }
        }
      }))
    }))

    useSessionStore
      .getState()
      .failRun('transport-session-1', 'timed out awaiting tools/call after 300s')

    const session = useSessionStore.getState().sessions[0]
    expect(session).toMatchObject({
      status: 'waiting-plan-approval',
      activeRun: undefined
    })
    expect(session.activePlanProjection).toBeUndefined()
    expect(session.error).toBeUndefined()
    expect(session.failure).toBeUndefined()
    expect(session.messages[1]).toMatchObject({ status: 'error', failedAt: expect.any(Number) })
    expect(session.activities?.[0]).toMatchObject({ status: 'failed' })
  })

  it('keeps preceding CodeBuddy prose before a later tool call', () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'codebuddy-tool-order',
      content: 'Create and save a plot',
      agentFrameworkId: 'codebuddy'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'codebuddy-tool-order',
      streamId: 'provider-message-1',
      eventId: 'message-event-1',
      promptMessageId: prompt?.messageId,
      content: 'The plot is ready.'
    })
    vi.advanceTimersByTime(1)
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'codebuddy-tool-order',
      toolCallId: 'write-artifact-1',
      eventId: 'tool-event-1',
      timestamp: Date.now(),
      promptMessageId: prompt?.messageId,
      providerToolName: 'open-science-artifacts/write_artifact_file',
      status: 'in_progress'
    })

    const session = useSessionStore.getState().sessions[0]
    const message = session.messages.find((item) => item.role === 'agent')
    const activity = session.activities?.[0]
    expect(message).toBeDefined()
    expect(activity).toBeDefined()
    expect(message?.sortIndex).toBeLessThan(activity?.sortIndex ?? 0)

    const persisted = toPersistedSession(session)
    expect(persisted.messages.find((item) => item.role === 'agent')?.createdAt).toBeLessThan(
      persisted.activities?.[0]?.createdAt ?? 0
    )
  })

  it('keeps pending Plan approval available when the active run is interrupted', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a plan'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Waiting for Plan approval'
    })
    useSessionStore
      .getState()
      .setActivePlanProjection('transport-session-1', createPlanProjection('version-1'))

    useSessionStore
      .getState()
      .interruptRun('transport-session-1', 'connection-lost', 'Connection lost')

    const session = useSessionStore.getState().sessions[0]
    expect(session).toMatchObject({
      status: 'waiting-plan-approval',
      activeRun: undefined,
      activePlanProjection: { lifecycle: 'awaiting_approval', approval: 'pending' }
    })
    expect(session.error).toBeUndefined()
    expect(session.interrupted).toBeUndefined()
    expect(session.resumeRecovery).toBeUndefined()
    expect(session.messages[0]).toMatchObject({ role: 'user', interrupted: true })
    expect(session.messages[1]).toMatchObject({ status: 'error', failedAt: expect.any(Number) })
  })

  it('upserts transient tool activities without duplicating repeated events', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      toolKind: 'fetch',
      providerToolName: 'WebSearch',
      title: '"open-science repositories"',
      status: 'pending'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-2',
      status: 'completed'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-2',
      status: 'completed'
    })

    expect(useSessionStore.getState().sessions[0].activities).toEqual([
      expect.objectContaining({
        id: 'tool-web-1',
        kind: 'tool',
        toolKind: 'fetch',
        providerToolName: 'WebSearch',
        title: '"open-science repositories"',
        status: 'completed',
        eventIds: ['event-1', 'event-2']
      })
    ])
  })

  it('preserves the terminal tool timestamp when later metadata arrives', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      status: 'completed'
    })
    const completedAt = useSessionStore.getState().sessions[0].activities?.[0].updatedAt
    vi.setSystemTime(new Date(Date.now() + 1_000))

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-2',
      status: 'completed',
      rawOutput: { result: 'ok' }
    })

    expect(useSessionStore.getState().sessions[0].activities?.[0]).toMatchObject({
      updatedAt: completedAt,
      rawOutput: { result: 'ok' }
    })
  })

  it('assigns real tool activities to the declared activity group and persists the group', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Inspect and update the app'
    })

    useSessionStore
      .getState()
      .beginActivityGroup(
        'transport-session-1',
        'group-call-1',
        'Inspect the current implementation'
      )
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-read-1',
      eventId: 'event-read-1',
      toolKind: 'read',
      status: 'completed'
    })
    useSessionStore
      .getState()
      .beginActivityGroup('transport-session-1', 'group-call-2', 'Apply the focused change')
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-edit-1',
      eventId: 'event-edit-1',
      toolKind: 'edit',
      status: 'completed'
    })
    useSessionStore.getState().completeActivityGroup('transport-session-1')

    const session = useSessionStore.getState().sessions[0]
    expect(session.activities).toEqual([
      expect.objectContaining({ id: 'tool-read-1', activityGroupId: 'group-call-1' }),
      expect.objectContaining({ id: 'tool-edit-1', activityGroupId: 'group-call-2' })
    ])
    expect(session.activityGroups).toEqual([
      expect.objectContaining({
        id: 'group-call-1',
        title: 'Inspect the current implementation',
        activityIds: ['tool-read-1'],
        completedAt: expect.any(Number)
      }),
      expect.objectContaining({
        id: 'group-call-2',
        title: 'Apply the focused change',
        activityIds: ['tool-edit-1'],
        completedAt: expect.any(Number)
      })
    ])
    expect(toPersistedSession(session).activityGroups).toEqual(session.activityGroups)
  })

  it.each(['activity', 'group', 'frame'] as const)(
    'preserves the path referenced by a retained %s',
    (dependency) => {
      const messages: PersistedChatSession['messages'] = [
        {
          id: 'old-prompt',
          role: 'user',
          content: 'Inspect',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'old-answer',
          role: 'agent',
          content: 'Done',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ]
      const graph = createLinearConversationGraph({
        sessionId: 'referenced',
        messages,
        createdAt: 1,
        updatedAt: 5
      })
      if (dependency === 'activity')
        graph.activities.push({
          id: 'retained-tool',
          kind: 'tool',
          title: 'Read',
          status: 'completed',
          sortIndex: 1,
          eventIds: [],
          createdAt: 2,
          updatedAt: 2,
          agentFrameId: graph.rootFrameId,
          messageBranchId: graph.branches[0].id,
          promptMessageId: 'old-prompt',
          runtimeSegmentId: graph.runtimeSegments[0].id
        })
      else if (dependency === 'group')
        graph.activityGroups.push({
          id: 'retained-group',
          title: 'Inspect',
          sortIndex: 1,
          activityIds: [],
          agentFrameId: graph.rootFrameId,
          messageBranchId: graph.branches[0].id,
          promptMessageId: 'old-prompt',
          createdAt: 2,
          updatedAt: 2
        })
      else {
        graph.frames.push({
          id: 'delegate',
          parentFrameId: graph.rootFrameId,
          originMessageId: 'old-prompt',
          originBindingState: 'validated',
          kind: 'delegate',
          status: 'completed',
          activeBranchId: 'delegate-branch',
          createdAt: 2
        })
        graph.branches.push({
          id: 'delegate-branch',
          agentFrameId: 'delegate',
          createdAt: 2,
          updatedAt: 2
        })
      }
      validateConversationGraph(graph)
      const session: PersistedChatSession = {
        id: 'referenced',
        projectId: 'project-1',
        title: 'Referenced',
        cwd: '/workspace',
        status: 'idle',
        revision: 4,
        messages,
        conversationGraph: graph,
        createdAt: 1,
        updatedAt: 5
      }
      useSessionStore.getState().hydrateSessions([session])
      const replacement = messages.map((message) => ({
        ...message,
        id: message.id.replace('old-', 'new-')
      }))
      useSessionStore.getState().upsertPersistedSession({
        ...session,
        revision: 5,
        messages: replacement,
        conversationGraph: createLinearConversationGraph({
          sessionId: session.id,
          messages: replacement,
          createdAt: 1,
          updatedAt: 5
        })
      })
      const projected = useSessionStore.getState().sessions[0]
      expect(() => validateConversationGraph(projected.conversationGraph!)).not.toThrow()
      expect(projected.conversationGraph?.activities).toEqual(graph.activities)
      expect(projected.conversationGraph?.activityGroups).toEqual(graph.activityGroups)
      expect(projected.conversationGraph?.frames.map(({ id }) => id)).toEqual(
        graph.frames.map(({ id }) => id)
      )
      expect(() =>
        useSessionStore.getState().appendUserMessage({ sessionId: session.id, content: 'Continue' })
      ).not.toThrow()
      expect(() =>
        validateConversationGraph(
          toPersistedSession(useSessionStore.getState().sessions[0]).conversationGraph!
        )
      ).not.toThrow()
    }
  )

  it.each(['root', 'child', 'updated-child'] as const)(
    'keeps a fork from the old completion valid while %s is selected',
    (selection) => {
      const messages: PersistedChatSession['messages'] = [
        {
          id: 'prompt',
          role: 'user',
          content: 'Inspect',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'old-completion',
          role: 'agent',
          content: 'Done',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ]
      const original = createLinearConversationGraph({
        sessionId: 'forked',
        messages,
        createdAt: 1,
        updatedAt: 5
      })
      const rootBranch = original.branches[0]
      original.branches.push({
        id: 'child',
        agentFrameId: original.rootFrameId,
        parentBranchId: rootBranch.id,
        forkMessageId: 'old-completion',
        headMessageId: 'old-completion',
        createdAt: 5,
        updatedAt: 5
      })
      original.activities.push({
        id: 'child-tool',
        kind: 'tool',
        title: 'Inspect child',
        status: 'completed',
        agentFrameId: original.rootFrameId,
        messageBranchId: 'child',
        promptMessageId: 'prompt',
        runtimeSegmentId: original.runtimeSegments[0].id,
        activityGroupId: 'child-group',
        sortIndex: 1,
        eventIds: [],
        createdAt: 5,
        updatedAt: 5
      })
      original.activityGroups.push({
        id: 'child-group',
        title: 'Child tools',
        agentFrameId: original.rootFrameId,
        messageBranchId: 'child',
        promptMessageId: 'prompt',
        activityIds: ['child-tool'],
        sortIndex: 1,
        createdAt: 5,
        updatedAt: 5,
        completedAt: 5
      })
      if (selection === 'child') original.frames[0].activeBranchId = 'child'
      validateConversationGraph(original)
      const session: PersistedChatSession = {
        id: 'forked',
        projectId: 'project-1',
        title: 'Forked',
        cwd: '/workspace',
        status: 'idle',
        revision: 4,
        messages,
        conversationGraph: original,
        createdAt: 1,
        updatedAt: 5
      }
      useSessionStore.getState().hydrateSessions([session])
      const replacement = [messages[0], { ...messages[1], id: 'new-completion' }]
      const incomingGraph = createLinearConversationGraph({
        sessionId: session.id,
        messages: replacement,
        createdAt: 1,
        updatedAt: 5
      })
      if (selection === 'updated-child')
        incomingGraph.branches.push({
          ...original.branches[1],
          forkMessageId: 'new-completion',
          headMessageId: 'new-completion'
        })
      validateConversationGraph(incomingGraph)
      useSessionStore.getState().upsertPersistedSession({
        ...session,
        revision: 5,
        messages: replacement,
        conversationGraph: incomingGraph
      })
      const projected = useSessionStore.getState().sessions[0]
      expect(() => validateConversationGraph(projected.conversationGraph!)).not.toThrow()
      expect(projected.conversationGraph?.activities).toEqual(original.activities)
      expect(projected.conversationGraph?.activityGroups).toEqual(original.activityGroups)
      expect(
        projected.conversationGraph?.branches.find(({ id }) => id === rootBranch.id)?.headMessageId
      ).toBe(selection === 'updated-child' ? 'new-completion' : 'old-completion')
      expect(projected.conversationGraph?.frames[0].activeBranchId).toBe(
        original.frames[0].activeBranchId
      )
      expect(() =>
        useSessionStore
          .getState()
          .appendUserMessage({ sessionId: session.id, content: 'Continue this branch' })
      ).not.toThrow()
      expect(() =>
        validateConversationGraph(
          toPersistedSession(useSessionStore.getState().sessions[0]).conversationGraph!
        )
      ).not.toThrow()
    }
  )

  it.each([false, true])(
    'projects tool results and groups from a delayed save receipt (echo first: %s)',
    (echoFirst) => {
      const store = useSessionStore.getState()
      store.appendUserMessage({ sessionId: 'transport-session-1', content: 'Query the connector' })
      store.beginActivityGroup('transport-session-1', 'group-call-1', 'Query references')
      store.upsertToolActivity({
        sessionId: 'transport-session-1',
        toolCallId: 'tool-connector-1',
        eventId: 'event-start',
        toolKind: 'read',
        status: 'in_progress'
      })
      const source = useSessionStore.getState().sessions[0]
      const pending = toPersistedSession(source)
      store.upsertToolActivity({
        sessionId: source.id,
        toolCallId: 'tool-connector-1',
        eventId: 'event-end',
        status: 'completed',
        rawOutput: { references: ['paper-1'] }
      })
      store.completeActivityGroup(source.id)
      const durable = { ...toPersistedSession(useSessionStore.getState().sessions[0]), revision: 5 }
      store.hydrateSessions([{ ...pending, revision: 4 }])
      if (echoFirst)
        store.applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          session: durable,
          mode: 'archive-authority'
        })
      store.applyDurableSessionProjection({ source, session: durable })

      const projected = useSessionStore.getState().sessions[0]
      expect(projected.activities).toEqual([
        expect.objectContaining({
          id: 'tool-connector-1',
          activityGroupId: 'group-call-1',
          status: 'completed',
          eventIds: ['event-start', 'event-end'],
          rawOutput: { references: ['paper-1'] }
        })
      ])
      expect(projected.activityGroups).toEqual([
        expect.objectContaining({
          id: 'group-call-1',
          activityIds: ['tool-connector-1'],
          completedAt: durable.activityGroups![0].completedAt
        })
      ])
      const saved = toPersistedSession(projected)
      expect(saved.conversationGraph?.activities).toEqual(durable.conversationGraph?.activities)
      expect(saved.conversationGraph?.activityGroups).toEqual(
        durable.conversationGraph?.activityGroups
      )
    }
  )

  it('keeps grouped activities persistable after a newer Task completion without the group', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Query the connector'
    })
    useSessionStore
      .getState()
      .beginActivityGroup('transport-session-1', 'group-call-1', 'Query project references')
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-connector-1',
      eventId: 'event-connector-1',
      status: 'completed'
    })
    useSessionStore.getState().completeActivityGroup('transport-session-1')
    useSessionStore.getState().finishRun('transport-session-1')
    const local = toPersistedSession(useSessionStore.getState().sessions[0])
    const withoutGroup = <Activity extends PersistedToolActivity>({
      activityGroupId,
      ...activity
    }: Activity): Omit<Activity, 'activityGroupId'> => {
      void activityGroupId
      return { ...activity, updatedAt: activity.updatedAt + 1 }
    }

    useSessionStore.getState().upsertPersistedSession({
      ...local,
      revision: (local.revision ?? 0) + 1,
      updatedAt: local.updatedAt + 1,
      activities: local.activities?.map(withoutGroup),
      activityGroups: undefined,
      conversationGraph: {
        ...local.conversationGraph!,
        activities: local.conversationGraph!.activities.map(withoutGroup),
        activityGroups: []
      }
    })

    const persisted = toPersistedSession(useSessionStore.getState().sessions[0])
    expect(persisted.activities).toEqual([
      expect.objectContaining({ id: 'tool-connector-1', activityGroupId: 'group-call-1' })
    ])
    expect(persisted.activityGroups).toEqual([
      expect.objectContaining({ id: 'group-call-1', activityIds: ['tool-connector-1'] })
    ])
  })

  it.each([
    'consistent',
    'ungrouped',
    'missing-back-reference',
    'unknown-group',
    'unlisted-member',
    'missing-activity',
    'different-frame',
    'different-branch',
    'different-prompt',
    'duplicate-membership'
  ])('reconciles activity group membership: %s', (scenario) => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Inspect the project'
    })
    useSessionStore.getState().beginActivityGroup('transport-session-1', 'group-1', 'Inspect')
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-1',
      eventId: 'event-1',
      status: 'completed'
    })
    useSessionStore.getState().completeActivityGroup('transport-session-1')
    const local = toPersistedSession(useSessionStore.getState().sessions[0])
    const incoming = structuredClone(local)
    const graph = incoming.conversationGraph!
    const activity = graph.activities[0]
    const group = graph.activityGroups[0]
    if (scenario === 'ungrouped') {
      delete activity.activityGroupId
      graph.activityGroups = []
    }
    if (scenario === 'missing-back-reference') delete activity.activityGroupId
    if (scenario === 'unknown-group') activity.activityGroupId = 'unknown-group'
    if (scenario === 'unlisted-member') group.activityIds = []
    if (scenario === 'missing-activity') group.activityIds.push('missing-tool')
    if (scenario === 'different-frame') group.agentFrameId = 'other-frame'
    if (scenario === 'different-branch') group.messageBranchId = 'other-branch'
    if (scenario === 'different-prompt') group.promptMessageId = 'other-prompt'
    if (scenario === 'duplicate-membership') {
      delete activity.activityGroupId
      graph.activityGroups.push({ ...group, id: 'group-2', activityIds: [...group.activityIds] })
    }
    const before = structuredClone(incoming)
    // Exercise the shared merge boundary with deliberately inconsistent membership projections.
    const merged = mergePersistedRuntimeIdentityProjection(incoming, incoming, {
      incomingOwnsFrameConflicts: false
    }).conversationGraph!
    const keepsMembership = [
      'consistent',
      'missing-back-reference',
      'missing-activity',
      'duplicate-membership'
    ].includes(scenario)
    expect(merged.activities[0].activityGroupId).toBe(keepsMembership ? 'group-1' : undefined)
    expect(merged.activityGroups.map(({ activityIds }) => activityIds)).toEqual(
      scenario === 'ungrouped'
        ? []
        : scenario === 'duplicate-membership'
          ? [['tool-1'], []]
          : [keepsMembership ? ['tool-1'] : []]
    )
    expect(incoming).toEqual(before)
    if (!scenario.startsWith('different-'))
      expect(() => validateConversationGraph(merged)).not.toThrow()
    expect(
      mergePersistedRuntimeIdentityProjection(
        { ...incoming, conversationGraph: merged },
        { ...incoming, conversationGraph: merged },
        { incomingOwnsFrameConflicts: false }
      ).conversationGraph
    ).toEqual(merged)
  })

  it('does not notify the store when no started activity group can be completed', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Answer without tools'
    })
    const before = useSessionStore.getState()
    const listener = vi.fn()
    const unsubscribe = useSessionStore.subscribe(listener)

    useSessionStore.getState().completeActivityGroup('transport-session-1')

    expect(useSessionStore.getState()).toBe(before)
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('preserves tool activity content and locations across updates', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      toolKind: 'fetch',
      providerToolName: 'WebSearch',
      title: '"open-science repositories"',
      status: 'pending',
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'Searching web'
          }
        }
      ],
      toolLocations: [
        {
          path: 'https://example.com'
        }
      ]
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-2',
      providerToolName: 'WebSearch',
      status: 'completed'
    })

    expect(useSessionStore.getState().sessions[0].activities?.[0]).toMatchObject({
      providerToolName: 'WebSearch',
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'Searching web'
          }
        }
      ],
      toolLocations: [
        {
          path: 'https://example.com'
        }
      ],
      status: 'completed'
    })
  })

  it('merges raw input, raw output, and terminal metadata across tool updates', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Run the tests'
    })

    // The initial tool_call carries arguments; later updates stream output and exit metadata.
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-bash-1',
      eventId: 'event-1',
      toolKind: 'execute',
      providerToolName: 'Bash',
      title: 'npm test',
      status: 'pending',
      rawInput: { command: 'npm test' }
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-bash-1',
      eventId: 'event-2',
      terminalOutput: 'All tests passed',
      terminalExitCode: 0
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-bash-1',
      eventId: 'event-3',
      status: 'completed',
      rawOutput: { stdout: 'All tests passed' }
    })

    expect(useSessionStore.getState().sessions[0].activities?.[0]).toMatchObject({
      rawInput: { command: 'npm test' },
      rawOutput: { stdout: 'All tests passed' },
      terminalOutput: 'All tests passed',
      terminalExitCode: 0,
      status: 'completed'
    })
  })

  it('keeps missing web activity titles empty so the UI can render only the web verb', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      toolKind: 'search',
      status: 'pending'
    })

    expect(useSessionStore.getState().sessions[0].activities?.[0]).toMatchObject({
      title: ''
    })
  })

  it('does not revive finished sessions or regress terminal tool activity statuses', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      timestamp: 10,
      toolKind: 'fetch',
      title: '"open-science repositories"',
      status: 'in_progress'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-terminal',
      timestamp: 20,
      status: 'completed'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-2',
      timestamp: 30,
      status: 'pending'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      activities: [
        expect.objectContaining({
          status: 'completed',
          eventIds: ['event-1', 'event-terminal', 'event-2'],
          createdAt: 10,
          updatedAt: 20
        })
      ]
    })
  })

  it('ignores stale new tool activities after a run has finished or failed', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Search the literature'
    })
    useSessionStore.getState().finishRun('transport-session-1')

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'stale-tool-after-finish',
      eventId: 'event-1',
      toolKind: 'fetch',
      status: 'pending'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'idle',
      activities: undefined
    })

    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Try again'
    })
    useSessionStore.getState().failRun('transport-session-1', 'Network failed')

    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'stale-tool-after-error',
      eventId: 'event-2',
      toolKind: 'search',
      status: 'in_progress'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      status: 'error',
      activities: undefined
    })
  })

  it('persists a bounded projection of tool activities in session snapshots', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Save this',
      cwd: '/workspace/project'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-web-1',
      eventId: 'event-1',
      toolKind: 'fetch',
      title: '"open-science repositories"',
      status: 'pending'
    })

    const persistedSession = toPersistedSession(useSessionStore.getState().sessions[0])

    expect(persistedSession.activities).toEqual([
      expect.objectContaining({
        id: 'tool-web-1',
        kind: 'tool',
        title: '"open-science repositories"',
        status: 'pending',
        toolKind: 'fetch'
      })
    ])
  })

  it('drops oversized raw payloads from persisted activities but keeps the row', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Save a big file'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'transport-session-1',
      toolCallId: 'tool-save-1',
      eventId: 'event-1',
      toolKind: 'other',
      providerToolName: 'write_artifact_file',
      title: 'Write artifact file',
      status: 'completed',
      // A base64 file payload far exceeds the raw-input cap and must not be persisted.
      toolContent: undefined
    })
    // Inject an oversized rawInput directly on the stored activity to exercise the cap.
    const bigActivity = useSessionStore
      .getState()
      .sessions[0].activities?.find((activity) => activity.id === 'tool-save-1')

    expect(bigActivity).toBeDefined()

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'transport-session-1'
          ? {
              ...session,
              activities: session.activities?.map((activity) =>
                activity.id === 'tool-save-1'
                  ? { ...activity, rawInput: { filename: 'big.png', content: 'A'.repeat(50_000) } }
                  : activity
              )
            }
          : session
      )
    }))

    const persistedActivity = toPersistedSession(useSessionStore.getState().sessions[0])
      .activities?.[0]

    expect(persistedActivity?.id).toBe('tool-save-1')
    expect(persistedActivity?.rawInput).toBeUndefined()
  })

  it('restores persisted tool activities when hydrating sessions', () => {
    useSessionStore.getState().hydrateSessions(
      [
        {
          id: 'restored-session',
          projectId: 'default',
          title: 'Restored',
          cwd: '/workspace',
          status: 'idle',
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'run it',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            }
          ],
          activities: [
            {
              id: 'activity-1',
              kind: 'tool',
              title: 'ls -la',
              status: 'completed',
              sortIndex: 2,
              eventIds: ['event-1'],
              providerToolName: 'Bash',
              toolKind: 'execute',
              createdAt: 2,
              updatedAt: 2
            }
          ],
          createdAt: 1,
          updatedAt: 2
        }
      ],
      { version: SESSION_MANIFEST_VERSION, lastSessionId: 'restored-session' }
    )

    expect(useSessionStore.getState().sessions[0].activities).toEqual([
      expect.objectContaining({
        id: 'activity-1',
        kind: 'tool',
        title: 'ls -la',
        status: 'completed',
        providerToolName: 'Bash',
        toolKind: 'execute'
      })
    ])
  })

  // Note: normalizing interrupted (open) activities to "failed" now happens at the repository load
  // boundary (sanitizeSession), covered by the session-persistence repository round-trip test.

  it('ignores streamed agent chunks for missing sessions', () => {
    const result = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'missing-session',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'stale'
    })

    expect(result).toBeUndefined()
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('renames and deletes sessions while keeping selection valid', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'First session'
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-2',
      content: 'Second session'
    })

    useSessionStore.getState().renameSession('transport-session-1', 'Renamed session')
    useSessionStore.getState().deleteSession('transport-session-2')

    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0].title).toBe('Renamed session')
    expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
  })

  it('toggles the pinned flag without disturbing updatedAt, and persists it', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'pin-session',
      content: 'Pin me'
    })
    const originalUpdatedAt = useSessionStore.getState().sessions[0].updatedAt

    useSessionStore.getState().togglePinned('pin-session')
    const pinned = useSessionStore.getState().sessions[0]
    expect(pinned.pinned).toBe(true)
    // Pinning is an organizational action, so it must not bump the "last active" timestamp.
    expect(pinned.updatedAt).toBe(originalUpdatedAt)
    expect(toPersistedSession(pinned).pinned).toBe(true)

    useSessionStore.getState().togglePinned('pin-session')
    expect(useSessionStore.getState().sessions[0].pinned).toBe(false)
    expect(toPersistedSession(useSessionStore.getState().sessions[0]).pinned).toBe(false)
  })

  it("keeps selection within the deleted session's project", () => {
    useSessionStore
      .getState()
      .appendUserMessage({ sessionId: 'a-1', content: 'A one', projectId: 'project-a' })
    useSessionStore
      .getState()
      .appendUserMessage({ sessionId: 'a-2', content: 'A two', projectId: 'project-a' })
    useSessionStore
      .getState()
      .appendUserMessage({ sessionId: 'b-1', content: 'B one', projectId: 'project-b' })

    // Select and delete a session in project A while project B holds the globally newest session.
    useSessionStore.getState().selectSession('a-2')
    useSessionStore.getState().deleteSession('a-2')

    // Selection falls back to the remaining project-a session, never to project-b's newer 'b-1'.
    expect(useSessionStore.getState().selectedSessionId).toBe('a-1')
  })

  it('removes all sessions for a deleted project and repairs selection', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'keep-1',
      content: 'Keep',
      projectId: 'project-keep'
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'drop-1',
      content: 'Drop one',
      projectId: 'project-drop'
    })
    useSessionStore.getState().appendUserMessage({
      sessionId: 'drop-2',
      content: 'Drop two',
      projectId: 'project-drop'
    })
    // Selection is currently on a session that belongs to the project being removed.
    expect(useSessionStore.getState().selectedSessionId).toBe('drop-2')

    useSessionStore.getState().removeSessionsForProject('project-drop')

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['keep-1'])
    expect(useSessionStore.getState().selectedSessionId).toBe('keep-1')
  })

  it('clears selection without deleting sessions', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Keep this session'
    })

    useSessionStore.getState().clearSelection()

    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
  })

  it('attaches generated artifacts to the current agent message', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    const agentChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Done'
    })

    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile()]
    })

    const session = useSessionStore.getState().sessions[0]
    const agentMessage = session.messages[1]

    expect(attached?.messageId).toBe(agentChunk?.messageId)
    expect(agentMessage.artifactIds).toEqual(['artifact-session-1:run-1:result.txt'])
    expect(agentMessage.content).toBe('Done')
    expect(session.artifacts).toEqual([
      expect.objectContaining({
        id: 'artifact-session-1:run-1:result.txt',
        kind: 'managed-file',
        path: expect.stringContaining('/.pending/run-1/result.txt'),
        fileUrl: expect.stringContaining('file:///')
      })
    ])
  })

  it('creates a file-only agent message when a run emits artifacts without text', () => {
    const userMessage = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create an image'
    })
    // A replayed/post-stop Artifact must create its file-only owner directly in the durable graph.
    useSessionStore.getState().finishRun('transport-session-1')

    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      promptMessageId: userMessage?.messageId,
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile({ name: 'image.png', mimeType: 'image/png' })]
    })

    const session = useSessionStore.getState().sessions[0]
    const message = session.messages[1]

    expect(attached?.messageId).toBe(message.id)
    expect(message).toMatchObject({
      role: 'agent',
      content: '',
      status: 'complete',
      streamId: 'run-1',
      responseToMessageId: userMessage?.messageId,
      artifactIds: ['artifact-session-1:run-1:result.txt']
    })
    expect(
      session.conversationGraph?.messages.find((item) => item.id === message.id)
    ).toMatchObject({
      role: 'agent',
      status: 'complete',
      parentMessageId: userMessage?.messageId,
      artifactIds: ['artifact-session-1:run-1:result.txt']
    })
  })

  it('keeps file-only artifact ownership stable across independent renderer projections', () => {
    const userMessage = useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create an image'
    })
    useSessionStore.getState().finishRun('transport-session-1')
    const initialSession = toPersistedSession(useSessionStore.getState().sessions[0])
    const input = {
      sessionId: 'transport-session-1',
      runId: 'run-1',
      promptMessageId: userMessage?.messageId,
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile({ name: 'image.png', mimeType: 'image/png' })]
    }

    const firstProjection = useSessionStore.getState().attachRunArtifacts(input)
    useSessionStore.getState().hydrateSessions([initialSession])
    const secondProjection = useSessionStore.getState().attachRunArtifacts(input)

    expect(secondProjection?.messageId).toBe(firstProjection?.messageId)
  })

  it('replaces pending artifact metadata with finalized message files', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile()]
    })

    const finalizedArtifacts = [
      createArtifactFile({
        id: 'transport-session-1:message-1:result.txt',
        sessionId: 'transport-session-1',
        messageId: 'message-1',
        runId: undefined,
        path: '/Users/example/.open-science/artifacts/default-project/transport-session-1/message-1/result.txt',
        fileUrl:
          'file:///Users/example/.open-science/artifacts/default-project/transport-session-1/message-1/result.txt'
      })
    ]
    useSessionStore.getState().replaceMessageArtifacts({
      sessionId: 'transport-session-1',
      messageId: attached?.messageId ?? '',
      artifacts: finalizedArtifacts
    })

    const session = useSessionStore.getState().sessions[0]
    const message = session.messages[1]

    expect(message.artifactIds).toEqual(['transport-session-1:message-1:result.txt'])
    expect(session.artifacts?.map((artifact) => artifact.id)).toEqual([
      'transport-session-1:message-1:result.txt'
    ])
    expect(
      session.conversationGraph?.messages.find((item) => item.id === attached?.messageId)
        ?.artifactIds
    ).toEqual(['transport-session-1:message-1:result.txt'])
    expect(session.filesRevision).toBe(1)

    useSessionStore.getState().replaceMessageArtifacts({
      sessionId: 'transport-session-1',
      messageId: attached?.messageId ?? '',
      artifacts: finalizedArtifacts
    })
    expect(useSessionStore.getState().sessions[0]).toBe(session)
  })

  it('refreshes a message artifact when only its native Version changes', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [
        createArtifactFile({
          id: 'artifact-lineage-1',
          artifactId: 'artifact-lineage-1',
          versionId: 'artifact-version-1',
          versionNumber: 1,
          path: '/artifacts/default-project/transport-session-1/message-1/report.md',
          fileUrl: 'file:///artifacts/default-project/transport-session-1/message-1/report.md'
        })
      ]
    })

    useSessionStore.getState().replaceMessageArtifacts({
      sessionId: 'transport-session-1',
      messageId: attached?.messageId ?? '',
      artifacts: [
        createArtifactFile({
          id: 'artifact-lineage-1',
          artifactId: 'artifact-lineage-1',
          versionId: 'artifact-version-2',
          versionNumber: 2,
          path: '/artifacts/default-project/transport-session-1/message-1/report.md',
          fileUrl: 'file:///artifacts/default-project/transport-session-1/message-1/report.md'
        })
      ]
    })

    expect(useSessionStore.getState().sessions[0].artifacts?.[0]).toMatchObject({
      artifactId: 'artifact-lineage-1',
      versionId: 'artifact-version-2',
      versionNumber: 2
    })
    expect(useSessionStore.getState().sessions[0].filesRevision).toBe(1)
  })

  it('replaces pending artifact metadata with an empty finalized artifact list', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile()]
    })

    useSessionStore.getState().replaceMessageArtifacts({
      sessionId: 'transport-session-1',
      messageId: attached?.messageId ?? '',
      artifacts: []
    })

    const session = useSessionStore.getState().sessions[0]
    const message = session.messages[1]

    expect(message.artifactIds).toEqual([])
    expect(session.artifacts).toEqual([])
  })

  it('returns the existing message when an artifact event is replayed after finish', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Create a report'
    })
    const agentChunk = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'transport-session-1',
      streamId: 'assistant-message-1',
      eventId: 'event-1',
      content: 'Done'
    })
    const firstAttached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile()]
    })

    expect(firstAttached).toEqual(agentChunk)
    useSessionStore.getState().finishRun('transport-session-1')
    const finishedSession = useSessionStore.getState().sessions[0]

    const replayed = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'transport-session-1',
      runId: 'run-1',
      eventId: 'artifact-event-1',
      artifacts: [createArtifactFile()]
    })

    expect(replayed).toEqual(firstAttached)
    expect(useSessionStore.getState().sessions[0]).toEqual(finishedSession)
    expect(useSessionStore.getState().sessions[0].messages).toHaveLength(2)
  })

  it('hydrates persisted sessions and repairs missing selections', () => {
    useSessionStore.getState().hydrateSessions(
      [
        {
          id: 'transport-session-1',
          projectId: 'default',
          title: 'Persisted session',
          cwd: '/workspace/project',
          status: 'idle',
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'Persisted prompt',
              status: 'complete',
              eventIds: [],
              uploads: [
                {
                  id: 'upload-1',
                  sessionId: 'transport-session-1',
                  name: 'notes.txt',
                  originalName: 'notes.txt',
                  path: '/Users/example/.open-science/uploads/default-project/transport-session-1/notes.txt',
                  mimeType: 'text/plain',
                  size: 10
                }
              ],
              createdAt: Date.now(),
              updatedAt: Date.now()
            }
          ],
          artifacts: [
            {
              id: 'artifact-1',
              kind: 'workspace-file',
              path: '/workspace/project/report.md',
              name: 'report.md'
            }
          ],
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      ],
      { version: SESSION_MANIFEST_VERSION, lastSessionId: 'missing-session' }
    )

    expect(useSessionStore.getState().selectedSessionId).toBe('transport-session-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'transport-session-1',
      cwd: '/workspace/project',
      artifacts: [
        {
          id: 'artifact-1',
          path: '/workspace/project/report.md'
        }
      ],
      messages: [
        {
          content: 'Persisted prompt',
          uploads: [
            {
              id: 'upload-1',
              path: '/Users/example/.open-science/uploads/default-project/transport-session-1/notes.txt'
            }
          ]
        }
      ]
    })
  })

  it('serializes a session into the per-session persistence shape', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Save this',
      cwd: '/workspace/project',
      projectId: 'project-a'
    })

    const persisted = toPersistedSession(useSessionStore.getState().sessions[0])

    expect(persisted).toMatchObject({
      id: 'transport-session-1',
      projectId: 'project-a',
      cwd: '/workspace/project',
      messages: [
        {
          content: 'Save this'
        }
      ]
    })
    expect(persisted).not.toHaveProperty('isPending')
  })

  it('stores and persists the conversation approval profile', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Run this',
      cwd: '/workspace/project',
      projectId: 'project-a',
      permissionProfile: 'auto'
    })

    expect(useSessionStore.getState().sessions[0].permissionProfile).toBe('auto')

    useSessionStore.getState().setPermissionProfile('transport-session-1', 'full')

    expect(toPersistedSession(useSessionStore.getState().sessions[0]).permissionProfile).toBe(
      'full'
    )
  })

  it('marks unbound pending sessions so persistence can skip them', () => {
    useSessionStore.getState().appendPendingUserMessage({
      content: 'Save after ACP creates the session',
      cwd: '/workspace/project'
    })

    // The persistence bridge relies on isPending to keep unbound sessions off disk.
    expect(useSessionStore.getState().sessions[0].isPending).toBe(true)
  })

  it('stamps a new session with the provided project id', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'transport-session-1',
      content: 'Scope me',
      cwd: '/workspace/project',
      projectId: 'project-abc'
    })

    expect(useSessionStore.getState().sessions[0].projectId).toBe('project-abc')
    expect(toPersistedSession(useSessionStore.getState().sessions[0]).projectId).toBe('project-abc')
  })

  it('persists a bound pending session with the runtime session id only', () => {
    const pending = useSessionStore.getState().appendPendingUserMessage({
      content: 'Save after ACP creates the session',
      cwd: '/workspace/project',
      projectId: 'project-abc',
      delegationPolicy: 'allow'
    })

    useSessionStore.getState().bindPendingSession({
      pendingSessionId: pending?.sessionId ?? '',
      sessionId: 'transport-session-1',
      cwd: '/workspace/project'
    })

    const boundSession = useSessionStore.getState().sessions[0]

    expect(boundSession.isPending).toBe(false)
    expect(boundSession.delegationPolicyAuthorityPending).toBe(true)

    const persisted = toPersistedSession(boundSession)

    expect(persisted).toMatchObject({
      id: 'transport-session-1',
      projectId: 'project-abc',
      cwd: '/workspace/project',
      messages: [
        {
          id: pending?.messageId,
          content: 'Save after ACP creates the session'
        }
      ]
    })
    expect(persisted).not.toHaveProperty('isPending')
    expect(persisted).not.toHaveProperty('delegationPolicyAuthorityPending')
    expect(persisted.conversationGraph).toMatchObject({
      rootFrameId: 'root-frame-transport-session-1',
      activeFrameId: 'root-frame-transport-session-1'
    })
  })

  it('keeps a staged upload path until the main process publishes its immutable Version', () => {
    const attachment = createUploadAttachment({
      id: 'staged-upload-1',
      path: '/Users/example/OpenScience-DEV/uploads/default-project/.pending/staged.csv'
    })
    const pending = useSessionStore.getState().appendPendingUserMessage({
      content: 'Analyze the uploaded file',
      attachments: [attachment],
      cwd: '/workspace/project',
      projectId: 'project-abc'
    })

    useSessionStore.getState().bindPendingSession({
      pendingSessionId: pending?.sessionId ?? '',
      sessionId: 'transport-session-1',
      cwd: '/workspace/project'
    })

    const persisted = toPersistedSession(useSessionStore.getState().sessions[0])

    expect(persisted.messages[0].uploads?.[0]).toMatchObject({
      id: 'staged-upload-1',
      path: attachment.path
    })
  })

  describe('fix loop active flag', () => {
    it('setFixLoopActive sets the flag per session', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-a',
        content: 'Start'
      })
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-b',
        content: 'Other session'
      })

      useSessionStore.getState().setFixLoopActive('session-a', true)

      const sessions = useSessionStore.getState().sessions
      const sessionA = sessions.find((s) => s.id === 'session-a')
      const sessionB = sessions.find((s) => s.id === 'session-b')

      expect(sessionA?.fixLoopActive).toBe(true)
      expect(sessionB?.fixLoopActive).toBeUndefined()
    })

    it('setFixLoopActive clears the flag when set to false', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-a',
        content: 'Start'
      })
      useSessionStore.getState().setFixLoopActive('session-a', true)
      useSessionStore.getState().setFixLoopActive('session-a', false)

      const session = useSessionStore.getState().sessions.find((s) => s.id === 'session-a')
      expect(session?.fixLoopActive).toBe(false)
    })

    it('canSendMessage is blocked while fixLoopActive is true', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-a',
        content: 'Start'
      })
      useSessionStore.getState().finishRun('session-a')
      useSessionStore.getState().setFixLoopActive('session-a', true)

      const session = useSessionStore.getState().sessions.find((s) => s.id === 'session-a')
      // fixLoopActive blocks send; canSendMessage is computed externally but depends on this flag
      expect(session?.fixLoopActive).toBe(true)
    })

    it('fixLoopActive is cleared after the loop ends (false)', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-a',
        content: 'Start'
      })
      useSessionStore.getState().setFixLoopActive('session-a', true)
      useSessionStore.getState().setFixLoopActive('session-a', false)

      const session = useSessionStore.getState().sessions.find((s) => s.id === 'session-a')
      expect(session?.fixLoopActive).toBe(false)
    })

    it('fixLoopActive flag does not affect other sessions', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-a',
        content: 'Session A'
      })
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-b',
        content: 'Session B'
      })
      useSessionStore.getState().finishRun('session-a')
      useSessionStore.getState().finishRun('session-b')

      useSessionStore.getState().setFixLoopActive('session-a', true)

      const sessionA = useSessionStore.getState().sessions.find((s) => s.id === 'session-a')
      const sessionB = useSessionStore.getState().sessions.find((s) => s.id === 'session-b')

      expect(sessionA?.fixLoopActive).toBe(true)
      expect(sessionB?.fixLoopActive).toBeUndefined()
    })
  })

  describe('interrupted session resume', () => {
    const hydrateInterrupted = (overrides: Partial<PersistedChatSession> = {}): void => {
      useSessionStore.getState().hydrateSessions(
        [
          {
            id: 'resumable-session',
            projectId: 'default',
            title: 'Interrupted',
            cwd: '/workspace',
            status: 'error',
            error: INTERRUPTED_SESSION_ERROR,
            messages: [],
            createdAt: 1,
            updatedAt: 2,
            ...overrides
          }
        ],
        { version: SESSION_MANIFEST_VERSION, lastSessionId: 'resumable-session' }
      )
    }

    it('flags a restored interrupted session so the UI can offer resume', () => {
      hydrateInterrupted()

      expect(useSessionStore.getState().sessions[0].interrupted).toBe(true)
    })

    it('leaves the flag unset when the error is not the interrupted marker', () => {
      hydrateInterrupted({ error: 'Something else failed' })

      expect(useSessionStore.getState().sessions[0].interrupted).toBeUndefined()
    })

    it('never persists the transient interrupted flag', () => {
      hydrateInterrupted()

      const persisted = toPersistedSession(useSessionStore.getState().sessions[0])

      expect(persisted).not.toHaveProperty('interrupted')
    })

    it('clears stale Session recovery when a successful Agent turn finishes', () => {
      hydrateInterrupted({
        status: 'running',
        activeRun: { promptMessageId: 'prompt-1', startedAt: 10 },
        resumeRecovery: {
          kind: 'resume-required',
          cause: 'app-restart',
          promptMessageId: 'prompt-1'
        },
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Complete the task',
            status: 'complete',
            interrupted: true,
            eventIds: [],
            createdAt: 10,
            updatedAt: 10
          },
          {
            id: 'response-1',
            role: 'agent',
            content: 'Completed response',
            status: 'streaming',
            responseToMessageId: 'prompt-1',
            eventIds: [],
            createdAt: 11,
            updatedAt: 11
          }
        ]
      })

      useSessionStore.getState().finishRun('resumable-session', undefined, 'prompt-1')
      const session = useSessionStore.getState().sessions[0]

      expect(session.status).toBe('idle')
      expect(session.error).toBeUndefined()
      expect(session.resumeRecovery).toBeUndefined()
      expect(session.interrupted).toBeUndefined()
      expect(session.messages[0]).toMatchObject({ id: 'prompt-1', interrupted: true })
      expect(session.messages[1]).toMatchObject({ status: 'complete' })
    })

    it('markResumed updates provider binding while preserving Main-owned interruption', () => {
      hydrateInterrupted({
        providerSessionId: 'provider-session-old',
        providerContinuityToken: 'bridge-generation-old',
        resumeRecovery: {
          kind: 'resume-required',
          cause: 'app-restart',
          promptMessageId: 'prompt-1'
        },
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Continue the analysis',
            status: 'complete',
            eventIds: [],
            createdAt: 10,
            completedAt: 11,
            updatedAt: 11
          },
          {
            id: 'response-1',
            role: 'agent',
            content: 'The first turn completed.',
            status: 'complete',
            responseToMessageId: 'prompt-1',
            eventIds: [],
            turnUsage: {
              inputTokens: 31,
              cacheTokens: 15,
              outputTokens: 14,
              turnCount: 3
            },
            createdAt: 12,
            completedAt: 13,
            updatedAt: 13
          }
        ]
      })

      useSessionStore.getState().markResumed('resumable-session', {
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:codex-isolated',
        providerSessionId: 'provider-session-new',
        providerContinuityToken: 'bridge-generation-new',
        pendingHistoryReplay: { kind: 'before-message', messageId: 'prompt-1' }
      })
      const session = useSessionStore.getState().sessions[0]

      expect(session.interrupted).toBe(true)
      expect(session.error).toBe('Session was interrupted before the app closed.')
      expect(session.status).toBe('error')
      expect(session.agentFrameworkId).toBe('codex')
      expect(session.agentBackendId).toBe('codex:codex-isolated')
      expect(session.providerSessionId).toBe('provider-session-new')
      expect(session.providerContinuityToken).toBe('bridge-generation-new')
      expect(session.resumeRecovery?.promptMessageId).toBe('prompt-1')
      expect(session.pendingHistoryReplay).toEqual({
        kind: 'before-message',
        messageId: 'prompt-1'
      })
      expect(session.messages[1]).toMatchObject({
        responseToMessageId: 'prompt-1',
        completedAt: 13,
        turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14, turnCount: 3 }
      })
      expect(toPersistedSession(session).agentFrameworkId).toBe('codex')
      expect(toPersistedSession(session).agentBackendId).toBe('codex:codex-isolated')
      expect(toPersistedSession(session).messages[1]).toMatchObject({
        responseToMessageId: 'prompt-1',
        completedAt: 13,
        turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14, turnCount: 3 }
      })
    })

    it('keeps recovery durable until a resumed continuation is accepted', () => {
      hydrateInterrupted({
        agentFrameworkId: 'codex',
        agentBackendId: 'codex:provider-a',
        resumeRecovery: {
          kind: 'resume-required',
          cause: 'app-restart',
          promptMessageId: 'prompt-1'
        },
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Continue the analysis',
            status: 'complete',
            eventIds: [],
            interrupted: true,
            createdAt: 10,
            updatedAt: 11
          }
        ]
      })

      const prepared = useSessionStore.getState().prepareInterruptedTurnContinuation(
        'resumable-session',
        'prompt-1',
        {
          agentFrameworkId: 'codex',
          agentBackendId: 'codex:provider-a',
          providerSessionId: 'provider-session-new',
          providerContinuityToken: 'bridge-generation-new'
        },
        true
      )
      const running = useSessionStore.getState().sessions[0]

      expect(prepared?.runtimeSegmentId).toBeTruthy()
      expect(running).toMatchObject({
        status: 'running',
        interrupted: true,
        resumeRecovery: { promptMessageId: 'prompt-1' },
        pendingHistoryReplay: { kind: 'before-message', messageId: 'prompt-1' },
        activeRun: { promptMessageId: 'prompt-1' },
        activeRunRuntimeSegmentId: prepared?.runtimeSegmentId
      })
      expect(toPersistedSession(running).resumeRecovery).toMatchObject({
        promptMessageId: 'prompt-1'
      })
      expect(toPersistedSession(running).pendingHistoryReplay).toEqual({
        kind: 'before-message',
        messageId: 'prompt-1'
      })

      useSessionStore.getState().completeInterruptedTurnResume('resumable-session')
      const accepted = useSessionStore.getState().sessions[0]
      expect(accepted.status).toBe('running')
      expect(accepted.activeRun?.promptMessageId).toBe('prompt-1')
      expect(accepted.interrupted).toBeUndefined()
      expect(accepted.resumeRecovery).toBeUndefined()
      expect(accepted.pendingHistoryReplay).toBeUndefined()
      expect(accepted.messages[0]).toMatchObject({ interrupted: true })
    })

    it('abandons stale Resume authority when the user starts a newer turn', () => {
      hydrateInterrupted({
        resumeRecovery: {
          kind: 'resume-required',
          cause: 'app-restart',
          promptMessageId: 'prompt-1'
        },
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Analyze the first cohort',
            status: 'complete',
            eventIds: [],
            interrupted: true,
            createdAt: 10,
            updatedAt: 11
          }
        ]
      })

      const appended = useSessionStore.getState().appendUserMessage({
        sessionId: 'resumable-session',
        content: 'Analyze the second cohort instead'
      })
      const session = useSessionStore.getState().sessions[0]

      expect(appended?.messageId).toBeTruthy()
      expect(session.interrupted).toBeUndefined()
      expect(session.resumeRecovery).toBeUndefined()
      expect(session.activeRun?.promptMessageId).toBe(appended?.messageId)
      expect(session.messages).toHaveLength(2)
      expect(session.messages[0]).toMatchObject({ id: 'prompt-1', interrupted: true })
      expect(toPersistedSession(session).resumeRecovery).toBeUndefined()
    })

    it('markDisconnected flags a live drop and settles the half-streamed reply, keeping the user turn', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'transport-session-1',
        content: 'Read the files',
        cwd: '/workspace/project'
      })
      useSessionStore.getState().appendAgentMessageChunk({
        sessionId: 'transport-session-1',
        streamId: 'assistant-message-1',
        eventId: 'event-1',
        content: 'I started'
      })

      useSessionStore.getState().markDisconnected('transport-session-1')

      const session = useSessionStore.getState().sessions[0]

      expect(session.status).toBe('error')
      expect(session.interrupted).toBe(true)
      expect(session.error).toBe('Connection lost — Resume to reconnect and continue.')
      expect(session.activeRun).toBeUndefined()
      expect(session.resumeRecovery).toMatchObject({
        kind: 'resume-required',
        cause: 'connection-lost',
        promptMessageId: session.messages[0].id
      })
      // The exact user node remains visible and is never re-sent by Resume; the partial reply fails off.
      expect(session.messages[0]).toMatchObject({
        role: 'user',
        content: 'Read the files',
        interrupted: true
      })
      expect(
        session.conversationGraph?.messages.find((message) => message.id === session.messages[0].id)
      ).toMatchObject({ interrupted: true })
      expect(session.messages[1]).toMatchObject({ content: 'I started', status: 'error' })
      const persisted = toPersistedSession(session)
      expect(persisted.resumeRecovery).toEqual(session.resumeRecovery)
      expect(
        persisted.conversationGraph?.messages.find(
          (message) => message.id === session.messages[0].id
        )
      ).toMatchObject({ interrupted: true })
    })

    it('interruptRun preserves a cancelled prompt for Resume', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'transport-session-1',
        content: 'Read the files',
        cwd: '/workspace/project'
      })
      const promptMessageId = useSessionStore.getState().sessions[0].activeRun?.promptMessageId

      useSessionStore
        .getState()
        .interruptRun(
          'transport-session-1',
          'cancelled',
          'This turn was interrupted. Resume to continue.'
        )

      const session = useSessionStore.getState().sessions[0]
      expect(session.resumeRecovery).toEqual({
        kind: 'resume-required',
        cause: 'cancelled',
        promptMessageId
      })
      expect(session.messages[0]).toMatchObject({ id: promptMessageId, interrupted: true })
      expect(toPersistedSession(session).resumeRecovery).toEqual(session.resumeRecovery)
    })

    it('markDisconnected preserves a specific reason in the Resume banner', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'transport-session-1',
        content: 'Read the files',
        cwd: '/workspace/project'
      })

      useSessionStore.getState().markDisconnected('transport-session-1', 'Connection timeout')

      const session = useSessionStore.getState().sessions[0]

      expect(session.status).toBe('error')
      expect(session.interrupted).toBe(true)
      // The specific cause is kept while retaining the Resume affordance.
      expect(session.error).toBe('Connection timeout — Resume to reconnect and continue.')
    })

    it('markDisconnected falls back to a generic message for a blank reason', () => {
      useSessionStore.getState().appendUserMessage({
        sessionId: 'transport-session-1',
        content: 'Read the files',
        cwd: '/workspace/project'
      })

      useSessionStore.getState().markDisconnected('transport-session-1', '   ')

      const session = useSessionStore.getState().sessions[0]

      expect(session.error).toBe('Connection lost — Resume to reconnect and continue.')
    })
  })
})

describe('session store public contract', () => {
  const projectRoot = resolve(__dirname, '../../../..')
  const rendererRoot = resolve(__dirname, '..')
  const storeModule = resolve(__dirname, 'session-store')
  const normalizePath = (path: string): string => path.replace(/\\/g, '/')
  const modulePath = (path: string): string => normalizePath(path.replace(/\.[cm]?[jt]sx?$/, ''))
  const importSpecifiersFrom = (path: string): string[] => {
    const specifiers: string[] = []
    const sourceFile = createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ScriptTarget.Latest,
      true,
      extname(path) === '.tsx' ? ScriptKind.TSX : ScriptKind.TS
    )
    const visit = (node: Node): void => {
      if (
        (isImportDeclaration(node) || isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        isStringLiteralLike(node.moduleSpecifier)
      ) {
        specifiers.push(node.moduleSpecifier.text)
      } else if (isCallExpression(node)) {
        const [argument] = node.arguments
        const isRequire = isIdentifier(node.expression) && node.expression.text === 'require'
        const isDynamicImport = node.expression.kind === SyntaxKind.ImportKeyword
        if ((isRequire || isDynamicImport) && argument && isStringLiteralLike(argument)) {
          specifiers.push(argument.text)
        }
      }
      forEachChild(node, visit)
    }
    visit(sourceFile)
    return specifiers
  }

  const productionSourcePaths = (): string[] => {
    const paths: string[] = []
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name)
        if (entry.isDirectory()) {
          visit(path)
        } else if (
          /\.[cm]?tsx?$/.test(entry.name) &&
          !/\.(?:test|spec|test-support)\.[cm]?tsx?$/.test(entry.name)
        ) {
          paths.push(path)
        }
      }
    }
    visit(rendererRoot)
    return paths
  }

  const directConsumerPaths = (): string[] =>
    productionSourcePaths()
      .filter((path) => {
        return importSpecifiersFrom(path).some((specifier) => {
          const target = specifier.startsWith('@/')
            ? resolve(rendererRoot, specifier.slice(2))
            : specifier.startsWith('@renderer/')
              ? resolve(rendererRoot, specifier.slice('@renderer/'.length))
              : specifier.startsWith('.')
                ? resolve(dirname(path), specifier)
                : undefined
          return target !== undefined && modulePath(target) === modulePath(storeModule)
        })
      })
      .map((path) => normalizePath(relative(projectRoot, path)))
      .sort()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-04T08:00:00.000Z'))
    useSessionStore.setState(createInitialSessionState())
  })

  it('keeps the initial data shape independent and empty', () => {
    const first = createInitialSessionState()
    const second = createInitialSessionState()

    expect(first).toEqual({
      sessions: [],
      selectedSessionId: undefined,
      streamingMessages: {}
    })
    expect(Object.keys(first).sort()).toEqual([
      'selectedSessionId',
      'sessions',
      'streamingMessages'
    ])
    expect(first.sessions).not.toBe(second.sessions)
  })

  it('keeps the public action surface stable', () => {
    const actionNames = Object.entries(useSessionStore.getState())
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name)
      .sort()

    expect(actionNames).toEqual(
      [
        'activateMessageBranch',
        'appendAgentMessageChunk',
        'appendAgentMessageChunks',
        'appendPendingUserMessage',
        'appendRoutedUserMessage',
        'appendUserMessage',
        'applyDelegationPolicyAuthority',
        'applyDurableSessionProjection',
        'attachRunArtifacts',
        'beginActivityGroup',
        'beginCompaction',
        'bindPendingSession',
        'branchInNewSession',
        'clearArtifactError',
        'clearBranchContextReset',
        'clearPendingContextReplay',
        'clearPendingHistoryReplay',
        'clearPermissionPending',
        'clearSelection',
        'clearSpecialistSwitchResetRequired',
        'completeActivityGroup',
        'completeInterruptedTurnResume',
        'deleteSession',
        'failCompaction',
        'failRun',
        'finishCompaction',
        'finishRun',
        'hydrateSessionSummaries',
        'hydrateSessions',
        'interruptRun',
        'invalidateActivePlanProjection',
        'markDisconnected',
        'markResumed',
        'markSpecialistSwitchResetRequired',
        'openContextResetRuntimeSegment',
        'prepareInterruptedTurnContinuation',
        'recordArtifactError',
        'removeMessage',
        'removeSessionsForProject',
        'renameSession',
        'replaceMessageArtifacts',
        'replaceMessagePdfContext',
        'replaceMessageUploads',
        'requestSessionDetailsRecovery',
        'reviseSessionFromElicitation',
        'selectSession',
        'setActivePlanProjection',
        'setAgentConfiguration',
        'setAgentPromptInFlight',
        'setAgentStatus',
        'setAutoReviewEnabled',
        'setAwaitingFirstAgentOutput',
        'setBranchSwitchBlocked',
        'setContextUsage',
        'setElicitationDraftAnswers',
        'setElicitationEditDraft',
        'setElicitationHistoryReplayRequest',
        'setElicitationPending',
        'setFixLoopActive',
        'setMemoryEnabled',
        'setPermissionPending',
        'setPermissionProfile',
        'setSessionSpecialistId',
        'togglePinned',
        'truncateSessionFromMessage',
        'updateSessionArchive',
        'upsertPersistedSession',
        'upsertToolActivity'
      ].sort()
    )
  })

  it('keeps production consumers on the public store facade', () => {
    expect(directConsumerPaths()).toEqual([
      'src/renderer/src/components/NotificationBell.tsx',
      'src/renderer/src/components/NotificationLiveToast.tsx',
      'src/renderer/src/components/SessionPackageOperation.tsx',
      'src/renderer/src/components/desktop-runtime-recovery.tsx',
      'src/renderer/src/components/global-search/GlobalSearchDialog.tsx',
      'src/renderer/src/hooks/useApplicationEventBindings.ts',
      'src/renderer/src/hooks/useLifecycleSync.ts',
      'src/renderer/src/hooks/useUnreadTaskViewSync.ts',
      'src/renderer/src/lib/acp/runtime-event-presentation.ts',
      'src/renderer/src/lib/acp/useWorkspaceAgentRuntime.ts',
      'src/renderer/src/lib/acp/useWorkspaceElicitation.ts',
      'src/renderer/src/lib/acp/workspace-elicitation-runtime.ts',
      'src/renderer/src/lib/acp/workspace-events.ts',
      'src/renderer/src/lib/acp/workspace-prompt-preparation.ts',
      'src/renderer/src/lib/acp/workspace-runtime-command-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-event-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-prompt-preparation-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-save-as-skill-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-selection-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-session-branch-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-session-cleanup-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-session-lifecycle-owner.ts',
      'src/renderer/src/lib/acp/workspace-runtime-session-memory-owner.ts',
      'src/renderer/src/lib/acp/workspace-subagent-runtime-presentation.ts',
      'src/renderer/src/lib/active-session-display.ts',
      'src/renderer/src/lib/compute/useJobAnalysisEffect.ts',
      'src/renderer/src/lib/deep-link.ts',
      'src/renderer/src/lib/preview-persistence/preview-persistence.ts',
      'src/renderer/src/lib/replay/timeline.ts',
      'src/renderer/src/lib/session-fork.ts',
      'src/renderer/src/lib/session-persistence/session-history.ts',
      'src/renderer/src/lib/session-persistence/session-persistence.ts',
      'src/renderer/src/pages/home/HomePage.tsx',
      'src/renderer/src/pages/settings/ArchivedPanel.tsx',
      'src/renderer/src/pages/settings/SettingsPage.tsx',
      'src/renderer/src/pages/workspace/ArtifactProvenancePanel.tsx',
      'src/renderer/src/pages/workspace/ConversationPanel.tsx',
      'src/renderer/src/pages/workspace/ConversationPicker.tsx',
      'src/renderer/src/pages/workspace/DeleteSessionDialog.tsx',
      'src/renderer/src/pages/workspace/NotebookMemoryNoticeBridge.tsx',
      'src/renderer/src/pages/workspace/NotebookPreview.tsx',
      'src/renderer/src/pages/workspace/NotebookResourcePanel.tsx',
      'src/renderer/src/pages/workspace/PreviewFileSurface.tsx',
      'src/renderer/src/pages/workspace/PreviewPanel.tsx',
      'src/renderer/src/pages/workspace/ProjectComputeInbox.tsx',
      'src/renderer/src/pages/workspace/SessionArtifactsPreview.tsx',
      'src/renderer/src/pages/workspace/SessionDiscussionSource.tsx',
      'src/renderer/src/pages/workspace/SessionHistoryLoadButton.tsx',
      'src/renderer/src/pages/workspace/SessionReplayPreview.tsx',
      'src/renderer/src/pages/workspace/SideChatWorkbench.tsx',
      'src/renderer/src/pages/workspace/SubagentReleaseSurfaces.tsx',
      'src/renderer/src/pages/workspace/WorkspaceAgentLoadingRow.tsx',
      'src/renderer/src/pages/workspace/WorkspaceMessageItem.tsx',
      'src/renderer/src/pages/workspace/WorkspaceMessageScroller.tsx',
      'src/renderer/src/pages/workspace/WorkspacePage.tsx',
      'src/renderer/src/pages/workspace/WorkspaceSidebar.tsx',
      'src/renderer/src/pages/workspace/WorkspaceSidebarContainer.tsx',
      'src/renderer/src/pages/workspace/composer/SessionMentionPopup.tsx',
      'src/renderer/src/pages/workspace/image-edit/ImageEditingProvider.tsx',
      'src/renderer/src/pages/workspace/image-edit/ImageEditor.tsx',
      'src/renderer/src/pages/workspace/image-edit/image-editor-state.ts',
      'src/renderer/src/pages/workspace/previews/LibraryChatButton.tsx',
      'src/renderer/src/pages/workspace/previews/PreviewToolContent.tsx',
      'src/renderer/src/pages/workspace/previews/renderers/PdfPreview.tsx',
      'src/renderer/src/pages/workspace/previews/renderers/PlanJsonPreview.tsx',
      'src/renderer/src/pages/workspace/project-file-mention.ts',
      'src/renderer/src/pages/workspace/project-files-granted-root-menu-row.tsx',
      'src/renderer/src/pages/workspace/project-files-query-model.ts',
      'src/renderer/src/pages/workspace/schedules/ScheduleDialog.tsx',
      'src/renderer/src/pages/workspace/schedules/ScheduleMessageCard.tsx',
      'src/renderer/src/pages/workspace/schedules/SchedulePage.tsx',
      'src/renderer/src/pages/workspace/schedules/ScheduleRunStatus.tsx',
      'src/renderer/src/pages/workspace/schedules/use-schedule-selection.ts',
      'src/renderer/src/pages/workspace/schedules/use-schedules.ts',
      'src/renderer/src/pages/workspace/session-plan/respond-to-session-plan.ts',
      'src/renderer/src/pages/workspace/use-pdf-context-action.ts',
      'src/renderer/src/pages/workspace/use-project-file-mention-availability.ts',
      'src/renderer/src/pages/workspace/use-side-chat-controller.ts',
      'src/renderer/src/pages/workspace/use-workspace-branch-switch-guard.ts',
      'src/renderer/src/pages/workspace/useManagedVersionWorkflow.ts',
      'src/renderer/src/pages/workspace/workspace-compute-host-access-controller.ts',
      'src/renderer/src/pages/workspace/workspace-message-queue-controller.ts',
      'src/renderer/src/pages/workspace/workspace-session-actions.ts',
      'src/renderer/src/pages/workspace/workspace-session-agent-configuration-controller.ts',
      'src/renderer/src/pages/workspace/workspace-session-controller.ts',
      'src/renderer/src/pages/workspace/workspace-session-details-controller.ts',
      'src/renderer/src/pages/workspace/workspace-session-discussion.ts',
      'src/renderer/src/pages/workspace/workspace-tab-layout.tsx',
      'src/renderer/src/pages/workspace/workspace-tab-presentation.ts',
      'src/renderer/src/stores/archive-undo-store.ts',
      'src/renderer/src/stores/navigation-store.ts',
      'src/renderer/src/stores/preview-workbench-store.ts'
    ])
  })

  it('does not rebuild Project Files from Session-store consumers', () => {
    expect(directConsumerPaths()).not.toEqual(
      expect.arrayContaining([
        'src/renderer/src/pages/workspace/project-files-library.ts',
        'src/renderer/src/pages/workspace/use-project-artifact-files.ts'
      ])
    )
  })

  it('hydrates newest-first while preserving manifest and explicit selection semantics', () => {
    const older: PersistedChatSession = {
      id: 'older-session',
      projectId: 'project-a',
      title: 'Older',
      cwd: 'project-a',
      status: 'idle',
      messages: [],
      createdAt: 10,
      updatedAt: 20
    }
    const newer: PersistedChatSession = {
      ...older,
      id: 'newer-session',
      title: 'Newer',
      createdAt: 30,
      updatedAt: 40
    }

    useSessionStore.getState().hydrateSessions([older, newer], {
      version: SESSION_MANIFEST_VERSION,
      lastSessionId: 'older-session'
    })

    expect(useSessionStore.getState().sessions.map(({ id }) => id)).toEqual([
      'newer-session',
      'older-session'
    ])
    expect(useSessionStore.getState().selectedSessionId).toBe('older-session')
    expect(
      useSessionStore.getState().sessions.map(({ permissionProfile }) => permissionProfile)
    ).toEqual([DEFAULT_PERMISSION_PROFILE, DEFAULT_PERMISSION_PROFILE])

    useSessionStore.getState().hydrateSessions([older, newer], undefined, {
      sessionId: undefined
    })
    expect(useSessionStore.getState().selectedSessionId).toBeUndefined()
  })

  it('projects durable state without renderer-only hydration and runtime fields', () => {
    const persistedInput: PersistedChatSession = {
      id: 'persisted-session',
      projectId: 'project-a',
      title: 'Persisted',
      cwd: 'project-a',
      status: 'idle',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Persist this message',
          status: 'complete',
          eventIds: ['event-1'],
          createdAt: 11,
          updatedAt: 12
        }
      ],
      runtimeContext: { version: 1, revision: 7 },
      createdAt: 10,
      updatedAt: 20
    }
    useSessionStore.getState().hydrateSessions([persistedInput])
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => ({
        ...session,
        isPending: true,
        pendingRetryable: true,
        pendingBindingSessionId: 'durable-seed',
        unsavedTitle: true,
        interrupted: true,
        fixLoopActive: true,
        compacting: true,
        agentStatus: 'Waiting',
        awaitingFirstAgentOutput: true,
        agentPromptInFlight: true,
        branchContextResetRequired: true,
        specialistSwitchResetRequired: true,
        elicitationHistoryReplayRequestId: 'choice-replay',
        branchSwitchBlocked: true,
        pendingContextReplayMessageId: 'message-1',
        activePlanProjection: createPlanProjection('active-version'),
        messages: session.messages.map((message) => ({ ...message, sortIndex: 99 }))
      }))
    }))

    const durable = toPersistedSession(useSessionStore.getState().sessions[0])

    expect(durable).toMatchObject({
      id: 'persisted-session',
      projectId: 'project-a',
      title: 'Persisted',
      cwd: 'project-a',
      status: 'idle',
      permissionProfile: DEFAULT_PERMISSION_PROFILE,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Persist this message',
          status: 'complete',
          eventIds: ['event-1'],
          createdAt: 11,
          updatedAt: 12
        }
      ],
      createdAt: 10,
      updatedAt: 20
    })
    expect(durable).not.toHaveProperty('activePlanProjection')
    expect(durable.messages[0]).not.toHaveProperty('sortIndex')
    for (const transientKey of [
      'isPending',
      'pendingRetryable',
      'pendingBindingSessionId',
      'unsavedTitle',
      'interrupted',
      'fixLoopActive',
      'compacting',
      'agentStatus',
      'awaitingFirstAgentOutput',
      'agentPromptInFlight',
      'specialistSwitchResetRequired',
      'elicitationHistoryReplayRequestId',
      'branchSwitchBlocked',
      'pendingContextReplayMessageId',
      'runtimeContext'
    ]) {
      expect(durable).not.toHaveProperty(transientKey)
    }
  })
})

describe('branchInNewSession', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-04T08:00:00.000Z'))
    useSessionStore.setState(createInitialSessionState())
  })

  it('copies history through a completed Agent Message into a selected idle Session', () => {
    const firstPrompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'first question',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    const firstAnswer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'first-stream',
      eventId: 'first-event',
      content: 'first answer'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'second question'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'second-stream',
      eventId: 'second-event',
      content: 'second answer'
    })
    useSessionStore.getState().finishRun('source-session')

    const result = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      sourceMessageId: firstAnswer?.messageId ?? ''
    })

    expect(result).toEqual({ sessionId: expect.stringMatching(/^branch-local-/) })
    expect(useSessionStore.getState().selectedSessionId).toBe(result?.sessionId)
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: result?.sessionId,
      isPending: true,
      title: 'first question',
      status: 'idle',
      pendingHistoryReplay: { kind: 'all' },
      branchSource: {
        sessionId: 'source-session',
        headMessageId: firstAnswer?.messageId
      }
    })
    expect(useSessionStore.getState().sessions[0].activeRun).toBeUndefined()
    expect(useSessionStore.getState().sessions[0].messages.map((message) => message.id)).toEqual([
      firstPrompt?.messageId,
      firstAnswer?.messageId
    ])
  })

  it('copies only the active path into a fresh pending graph without mutating the source', () => {
    const first = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'first question',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'first-stream',
      eventId: 'first-event',
      content: 'first answer'
    })
    useSessionStore.getState().finishRun('source-session')

    const originalSecond = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'original second question'
    })
    useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'original-second-stream',
      eventId: 'original-second-event',
      content: 'original second answer'
    })
    useSessionStore.getState().finishRun('source-session')

    useSessionStore
      .getState()
      .truncateSessionFromMessage('source-session', originalSecond?.messageId ?? '')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'edited second question'
    })
    useSessionStore
      .getState()
      .beginActivityGroup('source-session', 'tool-group', 'Inspect files', edited?.messageId)
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'source-session',
      toolCallId: 'tool-call',
      eventId: 'tool-event',
      promptMessageId: edited?.messageId,
      title: 'Read package.json',
      status: 'completed',
      rawInput: { path: 'package.json' },
      rawOutput: { content: '{}' }
    })
    const editedAnswer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'edited-stream',
      eventId: 'edited-event',
      content: 'edited second answer'
    })
    useSessionStore.getState().finishRun('source-session')

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session'
          ? {
              ...session,
              status: 'error',
              error: 'old failure',
              failure: { category: 'service' as const, diagnostics: {} },
              interrupted: true,
              agentStatus: 'stale status',
              branchContextResetRequired: true,
              specialistSwitchResetRequired: true,
              contextUsage: { used: 500, size: 1_000 },
              pinned: true,
              delegationPolicy: 'deny' as const,
              autoReviewEnabled: true,
              memoryEnabled: false,
              enabledComputeHosts: ['ssh:build'],
              computeConcurrencyLimit: 2,
              filesRevision: 7,
              artifacts: [
                {
                  id: 'artifact-version-1',
                  kind: 'managed-file',
                  path: '/workspace/project/result.txt',
                  name: 'result.txt'
                }
              ],
              messages: session.messages.map((message) =>
                message.id === editedAnswer?.messageId
                  ? { ...message, artifactIds: ['artifact-version-1'] }
                  : message
              ),
              conversationGraph: session.conversationGraph
                ? {
                    ...session.conversationGraph,
                    messages: session.conversationGraph.messages.map((message) =>
                      message.id === editedAnswer?.messageId
                        ? { ...message, artifactIds: ['artifact-version-1'] }
                        : message
                    )
                  }
                : undefined
            }
          : session
      )
    }))

    const sourceBefore = structuredClone(useSessionStore.getState().sessions[0])
    const result = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: '  continue from the edited answer\nwith this request  ',
      permissionProfile: 'full',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:shared',
      agentModel: 'gpt-5.4'
    })

    expect(result?.sessionId).toMatch(/^pending-session-/)
    expect(useSessionStore.getState().selectedSessionId).toBe(result?.sessionId)
    expect(useSessionStore.getState().sessions[1]).toEqual(sourceBefore)

    const branched = useSessionStore.getState().sessions[0]
    const sourceFrame = sourceBefore.conversationGraph?.frames.find(
      (frame) => frame.id === sourceBefore.conversationGraph?.activeFrameId
    )
    const sourceBranch = sourceBefore.conversationGraph?.branches.find(
      (branch) => branch.id === sourceFrame?.activeBranchId
    )
    expect(branched).toMatchObject({
      id: result?.sessionId,
      isPending: true,
      title: 'continue from the edited answer with this request',
      projectId: 'default-project',
      cwd: '/workspace/project',
      status: 'running',
      permissionProfile: 'full',
      agentFrameworkId: 'codex',
      agentBackendId: 'codex:shared',
      agentModel: 'gpt-5.4',
      autoReviewEnabled: true,
      delegationPolicy: 'deny',
      memoryEnabled: false,
      enabledComputeHosts: ['ssh:build'],
      computeConcurrencyLimit: 2,
      branchSource: {
        sessionId: 'source-session',
        agentFrameId: sourceFrame?.id,
        messageBranchId: sourceBranch?.id,
        headMessageId: sourceBranch?.headMessageId
      },
      activeRun: { promptMessageId: result?.messageId, startedAt: Date.now() }
    })
    expect(branched.messages.map((message) => message.content)).toEqual([
      'first question',
      'first answer',
      'edited second question',
      'edited second answer',
      'continue from the edited answer\nwith this request'
    ])
    expect(branched.messages.map((message) => message.id)).toEqual([
      first?.messageId,
      sourceBefore.messages[1].id,
      edited?.messageId,
      editedAnswer?.messageId,
      result?.messageId
    ])
    expect(branched.messages.slice(0, -1).every((message) => message.eventIds.length === 0)).toBe(
      true
    )
    expect(branched.messages.slice(0, -1).every((message) => message.streamId === undefined)).toBe(
      true
    )
    expect(branched.messages.at(-2)?.artifactIds).toEqual(['artifact-version-1'])
    const copiedActivity = branched.activities?.[0]
    const copiedGroup = branched.activityGroups?.[0]
    expect(copiedActivity).toMatchObject({
      eventIds: [],
      rawInput: { path: 'package.json' }
    })
    expect(copiedActivity?.id).not.toBe('tool-call')
    expect(copiedGroup?.id).not.toBe('tool-group')
    expect(copiedActivity?.activityGroupId).toBe(copiedGroup?.id)
    expect(copiedGroup?.activityIds).toEqual([copiedActivity?.id])
    expect(branched.messages[2].sortIndex).toBeLessThan(copiedActivity?.sortIndex ?? 0)
    expect(copiedActivity?.sortIndex).toBeLessThan(branched.messages[3].sortIndex ?? 0)
    expect(branched.conversationGraph?.branches).toHaveLength(1)
    expect(branched.conversationGraph?.frames).toHaveLength(1)
    expect(branched.conversationGraph?.messages.map((message) => message.id)).toEqual(
      branched.messages.map((message) => message.id)
    )
    expect(branched).not.toHaveProperty('artifacts')
    expect(branched).not.toHaveProperty('filesRevision')
    expect(branched).not.toHaveProperty('contextUsage')
    expect(branched).not.toHaveProperty('pinned')
    expect(branched).not.toHaveProperty('interrupted')
    expect(branched).not.toHaveProperty('error')
    expect(branched).not.toHaveProperty('agentStatus')
    expect(branched).not.toHaveProperty('branchContextResetRequired')
    expect(branched).not.toHaveProperty('specialistSwitchResetRequired')
  })

  it('namespaces copied activity relationships away from fresh runtime ids', () => {
    const sourcePrompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'inspect the source',
      cwd: '/workspace/project'
    })
    useSessionStore
      .getState()
      .beginActivityGroup('source-session', 'tool-group', 'Source tools', sourcePrompt?.messageId)
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'source-session',
      toolCallId: 'tool-call',
      eventId: 'source-tool-event',
      promptMessageId: sourcePrompt?.messageId,
      title: 'Read source file',
      status: 'completed'
    })
    useSessionStore.getState().finishRun('source-session')

    const branched = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: 'continue in a new session'
    })
    const childBeforeRuntimeCall = useSessionStore.getState().sessions[0]
    const copiedActivity = childBeforeRuntimeCall.activities?.[0]
    const copiedGroup = childBeforeRuntimeCall.activityGroups?.[0]

    expect(copiedActivity?.id).not.toBe('tool-call')
    expect(copiedGroup?.id).not.toBe('tool-group')
    expect(copiedActivity?.activityGroupId).toBe(copiedGroup?.id)
    expect(copiedGroup?.activityIds).toEqual([copiedActivity?.id])

    useSessionStore
      .getState()
      .beginActivityGroup(branched?.sessionId ?? '', 'tool-group', 'New tools', branched?.messageId)
    useSessionStore.getState().upsertToolActivity({
      sessionId: branched?.sessionId ?? '',
      toolCallId: 'tool-call',
      eventId: 'new-tool-event',
      promptMessageId: branched?.messageId,
      title: 'Read new file',
      status: 'completed'
    })

    const childAfterRuntimeCall = useSessionStore.getState().sessions[0]
    expect(childAfterRuntimeCall.activities).toHaveLength(2)
    expect(childAfterRuntimeCall.activities?.map((activity) => activity.id)).toEqual([
      copiedActivity?.id,
      'tool-call'
    ])
    expect(childAfterRuntimeCall.activityGroups?.map((group) => group.id)).toEqual([
      copiedGroup?.id,
      'tool-group'
    ])
  })

  it('uses the attachment-only title fallback and leaves a running source untouched', () => {
    const source = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'existing source'
    })
    useSessionStore.getState().finishRun('source-session')

    const attachmentOnly = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: ' ',
      attachments: [createUploadAttachment()]
    })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: attachmentOnly?.sessionId,
      title: 'Attached first.png',
      messages: [
        expect.objectContaining({ id: source?.messageId }),
        expect.objectContaining({
          id: attachmentOnly?.messageId,
          uploads: [expect.objectContaining({ id: 'upload-1' })]
        })
      ]
    })

    const running = useSessionStore.getState().appendUserMessage({
      sessionId: 'running-source',
      content: 'still running'
    })
    const before = useSessionStore.getState()
    expect(
      useSessionStore.getState().branchInNewSession({
        sourceSessionId: 'running-source',
        content: 'do not branch'
      })
    ).toBeUndefined()
    expect(useSessionStore.getState()).toBe(before)
    expect(running).toBeDefined()
  })

  it('clears a pending replay marker when its prompt is removed or already missing', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'stable source'
    })
    useSessionStore.getState().finishRun('source-session')

    const removed = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: 'resume this branch'
    })
    useSessionStore.getState().failRun(removed?.sessionId ?? '', 'creation failed')
    useSessionStore.getState().removeMessage(removed?.sessionId ?? '', removed?.messageId ?? '')
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === removed?.sessionId)
        ?.pendingContextReplayMessageId
    ).toBeUndefined()

    const truncated = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: 'edit this branch'
    })
    useSessionStore.getState().failRun(truncated?.sessionId ?? '', 'creation failed')
    useSessionStore
      .getState()
      .truncateSessionFromMessage(truncated?.sessionId ?? '', truncated?.messageId ?? '')
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === truncated?.sessionId)
        ?.pendingContextReplayMessageId
    ).toBeUndefined()

    const stale = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: 'missing branch prompt'
    })
    if (!stale) throw new Error('Expected a pending branched Session.')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === stale.sessionId
          ? {
              ...session,
              messages: session.messages.filter((message) => message.id !== stale.messageId)
            }
          : session
      )
    }))
    useSessionStore.getState().appendUserMessage({
      sessionId: stale.sessionId,
      content: 'replacement branch prompt'
    })

    const retried = useSessionStore
      .getState()
      .sessions.find((session) => session.id === stale.sessionId)
    expect(retried?.pendingContextReplayMessageId).toBeUndefined()
    expect(
      retried?.messages.filter((message) => message.content === 'replacement branch prompt')
    ).toHaveLength(1)
  })

  it('preserves inactive conversation branches when retrying a pending replay prompt', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'stable source'
    })
    useSessionStore.getState().finishRun('source-session')

    const pending = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      content: 'retry this branch'
    })
    if (!pending) throw new Error('Expected a pending branched Session.')
    useSessionStore.getState().failRun(pending.sessionId, 'creation failed')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) => {
        if (session.id !== pending.sessionId || !session.conversationGraph) return session
        const activeBranch = session.conversationGraph.branches.find(
          ({ id }) => id === session.conversationGraph?.frames[0].activeBranchId
        )
        if (!activeBranch) throw new Error('Expected an active conversation Branch.')
        return {
          ...session,
          conversationGraph: {
            ...session.conversationGraph,
            branches: [
              ...session.conversationGraph.branches,
              {
                ...activeBranch,
                id: 'preserved-inactive-branch',
                parentBranchId: activeBranch.id,
                headMessageId: session.messages[0]?.id,
                updatedAt: Date.now() - 1
              }
            ]
          }
        }
      })
    }))

    useSessionStore.getState().appendUserMessage({
      sessionId: pending.sessionId,
      content: 'retry this branch'
    })

    const retried = useSessionStore
      .getState()
      .sessions.find((session) => session.id === pending.sessionId)
    expect(retried?.conversationGraph?.branches).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'preserved-inactive-branch' })])
    )
  })

  it('refuses a source whose conversation graph has failed synchronization', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'stable source'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session'
          ? { ...session, conversationGraphSyncBlocked: true }
          : session
      )
    }))
    const sourceBefore = structuredClone(useSessionStore.getState().sessions[0])

    expect(
      useSessionStore.getState().branchInNewSession({
        sourceSessionId: 'source-session',
        content: 'must not snapshot an invalid graph'
      })
    ).toBeUndefined()
    expect(useSessionStore.getState().sessions).toEqual([sourceBefore])
  })

  it('refuses a source that is waiting for Plan approval', () => {
    useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'prepare a Plan'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session' ? { ...session, status: 'waiting-plan-approval' } : session
      )
    }))
    const sourceBefore = structuredClone(useSessionStore.getState().sessions[0])

    expect(
      useSessionStore.getState().branchInNewSession({
        sourceSessionId: 'source-session',
        content: 'bypass the pending Plan'
      })
    ).toBeUndefined()
    expect(useSessionStore.getState().sessions).toEqual([sourceBefore])
  })

  it('branches from persisted history while the source Provider still needs replay', () => {
    const prompt = useSessionStore.getState().appendUserMessage({
      sessionId: 'source-session',
      content: 'stable source',
      cwd: '/workspace/project',
      projectId: 'default-project'
    })
    const answer = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'source-session',
      streamId: 'source-stream',
      eventId: 'source-event',
      content: 'stable answer'
    })
    useSessionStore.getState().finishRun('source-session')
    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'source-session'
          ? { ...session, pendingHistoryReplay: { kind: 'all' as const } }
          : session
      )
    }))
    const result = useSessionStore.getState().branchInNewSession({
      sourceSessionId: 'source-session',
      sourceMessageId: answer?.messageId ?? ''
    })

    expect(result).toEqual({ sessionId: expect.stringMatching(/^branch-local-/) })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: result?.sessionId,
      isPending: true,
      pendingHistoryReplay: { kind: 'all' },
      messages: [
        expect.objectContaining({ id: prompt?.messageId }),
        expect.objectContaining({ id: answer?.messageId })
      ]
    })
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === 'source-session')
        ?.pendingHistoryReplay
    ).toEqual({ kind: 'all' })
  })
})

describe('truncateSessionFromMessage', () => {
  const baseTime = 1710000000000

  const createMessage = (
    id: string,
    role: 'user' | 'agent',
    createdAt: number,
    overrides: Partial<ChatMessage> = {}
  ): ChatMessage => ({
    id,
    role,
    content: `${id} content`,
    status: 'complete' as const,
    eventIds: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides
  })

  const createActivity = (id: string, createdAt: number): ToolActivity => ({
    id,
    kind: 'tool' as const,
    title: `activity ${id}`,
    status: 'completed' as const,
    eventIds: [`${id}-event`],
    sortIndex: createdAt,
    createdAt,
    updatedAt: createdAt
  })

  const seedSession = (overrides: Partial<ChatSession> = {}): void => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [
        {
          id: 'session-1',
          projectId: 'default-project',
          title: 'session-1',
          cwd: '/workspace/project',
          status: 'idle' as const,
          messages: [
            createMessage('user-1', 'user', baseTime),
            createMessage('agent-1', 'agent', baseTime + 100),
            createMessage('user-2', 'user', baseTime + 200),
            createMessage('agent-2', 'agent', baseTime + 300)
          ],
          createdAt: baseTime,
          updatedAt: baseTime + 300,
          ...overrides
        }
      ],
      selectedSessionId: 'session-1'
    })
  }

  beforeEach(() => {
    useSessionStore.setState(createInitialSessionState())
  })

  it('switches the compatibility projection at the cut while retaining the original Branch', () => {
    seedSession({
      status: 'error',
      error: 'previous failure',
      activeRun: { promptMessageId: 'user-2', startedAt: baseTime + 200 },
      interrupted: true
    })

    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')

    const session = useSessionStore.getState().sessions[0]
    expect(session.messages.map((message) => message.id)).toEqual(['user-1', 'agent-1'])
    expect(session.status).toBe('idle')
    expect(session.activeRun).toBeUndefined()
    expect(session.error).toBeUndefined()
    expect(session.interrupted).toBeUndefined()
    expect(session.conversationGraph?.messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      'user-2',
      'agent-2'
    ])
    expect(session.conversationGraph?.branches).toHaveLength(2)
  })

  it('cuts later activities by creation time and keeps earlier ones', () => {
    seedSession({
      activities: [
        createActivity('act-1', baseTime + 150),
        createActivity('act-2', baseTime + 250),
        createActivity('act-3', baseTime + 350)
      ]
    })

    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')

    expect(
      useSessionStore.getState().sessions[0].activities?.map((activity) => activity.id)
    ).toEqual(['act-1'])
  })

  it('prunes activity group references when edited resend removes their activities', () => {
    seedSession({
      activities: [
        {
          ...createActivity('act-1', baseTime + 150),
          activityGroupId: 'group-1',
          promptMessageId: 'user-1'
        },
        {
          ...createActivity('act-2', baseTime + 250),
          activityGroupId: 'group-1',
          promptMessageId: 'user-1'
        },
        {
          ...createActivity('act-3', baseTime + 350),
          activityGroupId: 'group-2',
          promptMessageId: 'user-2'
        }
      ],
      activityGroups: [
        {
          id: 'group-1',
          title: 'First group',
          sortIndex: 1,
          activityIds: ['act-1', 'act-2'],
          promptMessageId: 'user-1',
          createdAt: baseTime + 140,
          updatedAt: baseTime + 250,
          completedAt: baseTime + 260
        },
        {
          id: 'group-2',
          title: 'Second group',
          sortIndex: 2,
          activityIds: ['act-3'],
          promptMessageId: 'user-2',
          createdAt: baseTime + 340,
          updatedAt: baseTime + 350,
          completedAt: baseTime + 360
        }
      ]
    })

    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')

    expect(useSessionStore.getState().sessions[0].activityGroups).toEqual([
      expect.objectContaining({ id: 'group-1', activityIds: ['act-1'] })
    ])
  })

  it('advances filesRevision only when removed messages carry file references', () => {
    seedSession({
      filesRevision: 3,
      messages: [
        createMessage('user-1', 'user', baseTime),
        createMessage('agent-1', 'agent', baseTime + 100),
        createMessage('user-2', 'user', baseTime + 200, {
          uploads: [createUploadAttachment()]
        })
      ]
    })

    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    expect(useSessionStore.getState().sessions[0].filesRevision).toBe(4)

    seedSession({ filesRevision: 3 })
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    expect(useSessionStore.getState().sessions[0].filesRevision).toBe(3)
  })

  const seedEditableElicitation = (): void => {
    seedSession({
      activities: [
        {
          ...createActivity('choice-1', baseTime + 200),
          status: 'in_progress',
          elicitation: {
            message: 'Choose',
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'request-1' },
            fields: [
              {
                id: 'question_0',
                label: 'Choice',
                kind: 'single-select',
                options: [
                  { value: 'a', label: 'A' },
                  { value: 'b', label: 'B' }
                ]
              },
              { id: 'question_0_custom', label: 'Other', kind: 'text' }
            ]
          }
        }
      ]
    })
  }
  const editSnapshot = {
    requestId: 'request-1',
    activeQuestionIndex: 0,
    values: { question_0_custom: 'Unsubmitted text' }
  }

  it('keeps a structured skip when switching away from an unfinished choice', () => {
    seedEditableElicitation()
    useSessionStore.getState().setElicitationEditDraft('session-1', 'choice-1', 'request-1', {
      ...editSnapshot,
      values: { question_0: { status: 'skipped' } }
    })
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['choice-1'].values
    ).toEqual({
      question_0: { status: 'skipped' },
      question_0_custom: undefined
    })
  })

  it('keeps ordinary form inputs before the activity arrives and clears only matching edits', () => {
    seedSession({ activities: [] })
    const owner = useSessionStore.getState()
    const request = {
      sessionId: 'session-1',
      toolCallId: 'form',
      requestId: 'request-1',
      message: 'Dataset settings',
      fields: [
        { id: 'enabled', label: 'Enabled', kind: 'boolean' as const },
        { id: 'count', label: 'Count', kind: 'integer' as const },
        { id: 'weight', label: 'Weight', kind: 'number' as const },
        { id: 'note', label: 'Note', kind: 'text' as const, minLength: 5 },
        {
          id: 'tags',
          label: 'Tags',
          kind: 'multi-select' as const,
          minItems: 2,
          options: [
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta' }
          ]
        }
      ]
    }
    const draft = {
      ...editSnapshot,
      values: { enabled: false, count: 0, weight: 0.5, note: 'part', tags: ['b'] }
    }
    owner.setElicitationEditDraft(
      'session-1',
      'form',
      'request-1',
      {
        ...draft,
        activeQuestionIndex: 1
      },
      request
    )
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.form).toBeUndefined()
    owner.setElicitationEditDraft('session-1', 'form', 'request-1', draft, request)
    owner.setElicitationEditDraft('session-1', 'form', 'old-request', undefined)
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.form).toEqual(draft)
    owner.setElicitationEditDraft('session-1', 'form', 'request-1', undefined)
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.form).toBeUndefined()
  })

  it('retains a live edit when a save receipt arrives before its activity', () => {
    seedSession({ activities: [] })
    const owner = useSessionStore.getState()
    owner.setElicitationPending('session-1', true, { liveProjection: 'writer' })
    const draft = { ...editSnapshot, values: { dataset: 'beta' } }
    owner.setElicitationEditDraft('session-1', 'form', 'request-1', draft, {
      sessionId: 'session-1',
      toolCallId: 'form',
      requestId: 'request-1',
      message: 'Dataset',
      fields: [
        {
          id: 'dataset',
          label: 'Dataset',
          kind: 'single-select',
          options: [{ value: 'beta', label: 'Beta' }]
        }
      ]
    })
    const source = useSessionStore.getState().sessions[0]
    expect(source.elicitationEditDrafts?.form).toEqual(draft)
    owner.applyDurableSessionProjection({
      source,
      session: toPersistedSession(source),
      mode: 'replace-persisted-if-current'
    })
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts?.form).toEqual(draft)
  })

  it('keeps bounded elicitation edits in memory across save acknowledgements', () => {
    seedEditableElicitation()
    const before = useSessionStore.getState().sessions[0]
    useSessionStore.getState().setElicitationEditDraft('session-1', 'choice-1', 'request-1', {
      ...editSnapshot,
      values: { question_0_custom: 'x'.repeat(5000), unknown: 'discard' }
    })
    const source = useSessionStore.getState().sessions[0]
    expect(source.updatedAt).toBe(before.updatedAt)
    expect(source.activities).toBe(before.activities)
    expect(source.elicitationEditDrafts?.['choice-1'].values).toEqual({
      question_0: undefined,
      question_0_custom: 'x'.repeat(4000)
    })
    expect(source.activities?.[0].elicitation).not.toHaveProperty('answers')
    expect(source.activities?.[0].elicitation).not.toHaveProperty('draftAnswers')
    const persisted = toPersistedSession(source)
    expect(persisted).not.toHaveProperty('elicitationEditDrafts')
    expect(JSON.stringify(persisted)).not.toContain('x'.repeat(4000))
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: persisted,
      mode: 'replace-persisted-if-current'
    })
    expect(useSessionStore.getState().sessions[0].elicitationEditDrafts).toEqual(
      source.elicitationEditDrafts
    )
  })

  it('rejects stale elicitation edits and clears snapshots when the request settles', () => {
    seedEditableElicitation()
    const owner = useSessionStore.getState()
    const notify = vi.fn()
    const unsubscribe = useSessionStore.subscribe(notify)
    owner.setElicitationEditDraft('session-1', 'choice-1', 'old-request', editSnapshot)
    owner.setElicitationEditDraft('session-1', 'missing', 'request-1', editSnapshot)
    owner.setElicitationEditDraft('session-1', 'choice-1', 'request-1', {
      ...editSnapshot,
      activeQuestionIndex: 99
    })
    expect(notify).not.toHaveBeenCalled()
    owner.setElicitationEditDraft('session-1', 'choice-1', 'request-1', editSnapshot)
    expect(notify).toHaveBeenCalledOnce()
    owner.setElicitationEditDraft('session-1', 'choice-1', 'old-request', undefined)
    expect(notify).toHaveBeenCalledOnce()
    const elicitation = useSessionStore.getState().sessions[0].activities![0].elicitation!
    owner.upsertToolActivity({
      sessionId: 'session-1',
      toolCallId: 'choice-1',
      eventId: 'settled',
      elicitation: { ...elicitation, state: 'cancelled' }
    })
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['choice-1']
    ).toBeUndefined()
    owner.setElicitationEditDraft('session-1', 'choice-1', 'request-1', editSnapshot)
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['choice-1']
    ).toBeUndefined()
    unsubscribe()
  })

  it('retains hidden-branch elicitation edits without applying them to another activity', () => {
    seedEditableElicitation()
    const owner = useSessionStore.getState()
    owner.setElicitationEditDraft('session-1', 'choice-1', 'request-1', editSnapshot)
    owner.truncateSessionFromMessage('session-1', 'user-2')
    const source = useSessionStore.getState().sessions[0]
    expect(source.activities?.some((item) => item.id === 'choice-1')).toBe(false)
    const persisted = toPersistedSession(source)
    expect(persisted.conversationGraph?.activities.some((item) => item.id === 'choice-1')).toBe(
      true
    )
    owner.applyDurableSessionProjection({
      source,
      session: persisted,
      mode: 'replace-persisted-if-current'
    })
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['choice-1']
    ).toMatchObject(editSnapshot)
    const before = useSessionStore.getState()
    owner.setElicitationEditDraft('session-1', 'choice-1', 'request-1', {
      ...editSnapshot,
      values: {}
    })
    expect(useSessionStore.getState()).toBe(before)
    owner.activateMessageBranch('session-1', persisted.conversationGraph!.branches[0].id)
    expect(
      useSessionStore.getState().sessions[0].activities?.some((item) => item.id === 'choice-1')
    ).toBe(true)
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['choice-1']
    ).toMatchObject(editSnapshot)
  })

  it('persists completed steps for a pending multi-question elicitation', () => {
    seedSession({
      activities: [
        {
          ...createActivity('choice-1', baseTime + 200),
          elicitation: {
            message: 'Choose two settings',
            fields: [
              {
                id: 'question_0',
                label: 'Scope',
                kind: 'single-select',
                options: [{ value: 'general', label: 'General' }]
              },
              { id: 'question_0_custom', label: 'Other', kind: 'text' },
              {
                id: 'question_1',
                label: 'Language',
                kind: 'single-select',
                options: [{ value: 'chinese', label: 'Chinese' }]
              },
              { id: 'question_1_custom', label: 'Other', kind: 'text' }
            ],
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'choice-request-1' }
          }
        }
      ]
    })

    useSessionStore
      .getState()
      .setElicitationDraftAnswers('session-1', 'choice-1', [
        { fieldId: 'question_0', value: 'general' }
      ])

    const session = useSessionStore.getState().sessions[0]
    expect(session.activities?.[0].elicitation?.draftAnswers).toEqual([
      { fieldId: 'question_0', value: 'general' }
    ])
    expect(toPersistedSession(session).activities?.[0].elicitation?.draftAnswers).toEqual([
      { fieldId: 'question_0', value: 'general' }
    ])

    useSessionStore.getState().setElicitationDraftAnswers('session-1', 'choice-1', [])
    expect(
      useSessionStore.getState().sessions[0].activities?.[0].elicitation?.draftAnswers
    ).toBeUndefined()
  })

  it.each([false, true])(
    'forks immediately before a durable elicitation and preserves the old downstream Branch (receipt: %s)',
    (receipt) => {
      const choiceAt = baseTime + 200
      const choiceSortIndex = 100
      seedSession({
        messages: [
          createMessage('user-1', 'user', baseTime, { sortIndex: 10 }),
          createMessage('agent-1', 'agent', baseTime + 100, { sortIndex: 20 }),
          createMessage('user-2', 'user', choiceAt, { sortIndex: 80 }),
          createMessage('question-preamble', 'agent', choiceAt, { sortIndex: 90 }),
          createMessage('agent-2', 'agent', choiceAt, { sortIndex: 110 })
        ],
        activities: [
          { ...createActivity('act-before', choiceAt), sortIndex: 95 },
          {
            ...createActivity('choice-1', choiceAt),
            sortIndex: choiceSortIndex,
            promptMessageId: 'user-2',
            elicitation: {
              message: 'Choose a direction',
              fields: [
                {
                  id: 'question_0',
                  label: 'Direction',
                  kind: 'single-select',
                  options: [
                    { value: 'A', label: 'A' },
                    { value: 'B', label: 'B' }
                  ]
                }
              ],
              state: 'answered',
              durable: {
                kind: 'agent-user-choice',
                requestId: 'choice-request-1',
                promptMessageId: 'user-2'
              },
              answers: [{ fieldId: 'question_0', value: 'A' }]
            }
          },
          { ...createActivity('act-after', choiceAt), sortIndex: 105 }
        ]
      })

      if (receipt) {
        const source = useSessionStore.getState().sessions[0]
        const durable = toPersistedSession(source)
        useSessionStore.getState().upsertPersistedSession({ ...durable, revision: 4 })
        useSessionStore
          .getState()
          .applyDurableSessionProjection({ source, session: { ...durable, revision: 5 } })
      }
      const revised = useSessionStore
        .getState()
        .reviseSessionFromElicitation('session-1', 'choice-1')

      expect(revised).toBe(true)
      const session = useSessionStore.getState().sessions[0]
      expect(session.messages.map((message) => message.id)).toEqual([
        'user-1',
        'agent-1',
        'user-2',
        'question-preamble'
      ])
      expect(session.activities?.map((activity) => activity.id)).toEqual(['act-before'])
      expect(session.conversationGraph?.branches).toHaveLength(2)
      expect(toPersistedSession(session).messages.map((message) => message.id)).toEqual([
        'user-1',
        'agent-1',
        'user-2',
        'question-preamble'
      ])
      expect(toPersistedSession(session).messages.at(-1)).not.toHaveProperty('sortIndex')
      expect(toPersistedSession(session).activities?.map((activity) => activity.id)).toEqual([
        'act-before'
      ])

      const originalBranchId = session.conversationGraph?.branches[0].id
      useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
      expect(useSessionStore.getState().sessions[0].messages.map((message) => message.id)).toEqual([
        'user-1',
        'agent-1',
        'user-2',
        'question-preamble',
        'agent-2'
      ])
      expect(
        useSessionStore.getState().sessions[0].activities?.map((activity) => activity.id)
      ).toEqual(['act-before', 'choice-1', 'act-after'])
    }
  )

  it('rebuilds renderer ordering for repeated same-timestamp revisions', () => {
    const choiceAt = baseTime + 200
    seedSession({
      messages: [
        createMessage('user-1', 'user', baseTime),
        createMessage('agent-1', 'agent', baseTime + 100),
        createMessage('user-2', 'user', choiceAt),
        createMessage('agent-2', 'agent', choiceAt)
      ],
      activities: [
        {
          ...createActivity('choice-1', choiceAt),
          promptMessageId: 'user-2',
          elicitation: {
            message: 'Choose a direction',
            fields: [
              {
                id: 'question_0',
                label: 'Direction',
                kind: 'single-select',
                options: [
                  { value: 'A', label: 'A' },
                  { value: 'B', label: 'B' }
                ]
              }
            ],
            state: 'answered',
            durable: {
              kind: 'agent-user-choice',
              requestId: 'choice-request-1',
              promptMessageId: 'user-2'
            },
            answers: [{ fieldId: 'question_0', value: 'A' }]
          }
        }
      ]
    })

    expect(useSessionStore.getState().reviseSessionFromElicitation('session-1', 'choice-1')).toBe(
      true
    )
    const originalBranchId =
      useSessionStore.getState().sessions[0].conversationGraph?.branches[0].id
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')

    expect(
      useSessionStore.getState().sessions[0].messages.find((message) => message.id === 'agent-2')
        ?.sortIndex
    ).toBeDefined()
    expect(useSessionStore.getState().reviseSessionFromElicitation('session-1', 'choice-1')).toBe(
      true
    )
    expect(useSessionStore.getState().sessions[0].messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      'user-2'
    ])
  })

  it('ignores unknown session or message ids', () => {
    seedSession()
    const before = useSessionStore.getState().sessions[0]

    useSessionStore.getState().truncateSessionFromMessage('session-unknown', 'user-2')
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'message-unknown')

    expect(useSessionStore.getState().sessions[0]).toBe(before)
  })

  it('switches between original and edited downstream histories as one Branch projection', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    expect(edited).toBeDefined()
    useSessionStore.getState().finishRun('session-1')

    const editedSession = useSessionStore.getState().sessions[0]
    const graph = editedSession.conversationGraph
    expect(graph).toBeDefined()
    const originalBranchId = graph?.branches[0].id
    const editedBranchId = graph?.frames[0].activeBranchId
    expect(editedSession.messages.map((message) => message.content)).toEqual([
      'user-1 content',
      'agent-1 content',
      'edited user-2'
    ])

    usePackageOperationStore.getState().receive({
      id: 'package-operation',
      kind: 'export',
      state: 'running',
      session: { projectId: editedSession.projectId, sessionId: 'session-1' },
      progress: { phase: 'copying' }
    })
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    expect(useSessionStore.getState().sessions[0]).toBe(editedSession)
    usePackageOperationStore.getState().receive(null)

    useSessionStore.getState().setBranchSwitchBlocked('session-1', true)
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.id).toBe(edited?.messageId)

    useSessionStore.getState().setBranchSwitchBlocked('session-1', false)
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    expect(useSessionStore.getState().sessions[0].messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      'user-2',
      'agent-2'
    ])
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)

    useSessionStore.getState().clearBranchContextReset('session-1')
    useSessionStore.getState().activateMessageBranch('session-1', editedBranchId ?? '')
    expect(useSessionStore.getState().sessions[0].messages.at(-1)?.id).toBe(edited?.messageId)
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
  })

  it.each([false, true])(
    'handles a reset save acknowledged after local clear: %s',
    async (clearReset) => {
      vi.useRealTimers()
      seedSession()
      useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'edited user-2'
      })
      useSessionStore.getState().finishRun('session-1')
      useSessionStore.getState().clearBranchContextReset('session-1')
      let durable = toPersistedSession(useSessionStore.getState().sessions[0])
      let acknowledge!: () => void
      let started!: () => void
      const saveStarted = new Promise<void>((resolve) => {
        started = resolve
      })
      const saveAcknowledged = new Promise<void>((resolve) => {
        acknowledge = resolve
      })
      const saveSession = vi.fn(async (submitted: PersistedChatSession) => {
        started()
        await saveAcknowledged
        durable = { ...submitted, revision: (submitted.revision ?? 0) + 1 }
        return durable
      })
      const save = createStoreSaver({
        loadAll: vi.fn(async () => ({
          sessions: [durable],
          manifest: { version: SESSION_MANIFEST_VERSION } as const
        })),
        loadOne: vi.fn(async () => durable),
        saveSession,
        deleteSession: vi.fn(),
        saveManifest: vi.fn()
      })
      useSessionStore
        .getState()
        .activateMessageBranch('session-1', durable.conversationGraph!.branches[0].id)
      const pendingSave = save(useSessionStore.getState())
      await saveStarted
      if (clearReset) useSessionStore.getState().clearBranchContextReset('session-1')
      acknowledge()
      await pendingSave

      expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(
        clearReset ? undefined : true
      )
      await save(useSessionStore.getState())
      useSessionStore.setState(createInitialSessionState())
      useSessionStore.getState().hydrateSessions([durable])
      expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(
        clearReset ? undefined : true
      )
    }
  )

  it.each([false, true])(
    'persists a retained reset unless already durable: %s',
    async (alreadyDurable) => {
      seedSession()
      useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
      useSessionStore.getState().appendUserMessage({
        sessionId: 'session-1',
        content: 'edited user-2'
      })
      useSessionStore.getState().finishRun('session-1')
      useSessionStore.getState().clearBranchContextReset('session-1')
      const base = toPersistedSession(useSessionStore.getState().sessions[0])
      let durable: PersistedChatSession = {
        ...base,
        revision: (base.revision ?? 0) + 1,
        updatedAt: base.updatedAt + 1,
        branchContextResetRequired: alreadyDurable || undefined
      }
      const saveSession = vi.fn(async (submitted: PersistedChatSession) => {
        expect(submitted.revision).toBe(durable.revision)
        durable = { ...submitted, revision: (submitted.revision ?? 0) + 1 }
        return durable
      })
      const save = createStoreSaver({
        loadAll: vi.fn(async () => ({
          sessions: [durable],
          manifest: { version: SESSION_MANIFEST_VERSION } as const
        })),
        loadOne: vi.fn(async () => durable),
        saveSession,
        deleteSession: vi.fn(),
        saveManifest: vi.fn()
      })
      useSessionStore
        .getState()
        .activateMessageBranch('session-1', base.conversationGraph!.branches[0].id)
      const selectedMessages = useSessionStore.getState().sessions[0].messages
      useSessionStore.getState().upsertPersistedSession(durable)
      expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)

      await save(useSessionStore.getState())
      useSessionStore.setState(createInitialSessionState())
      useSessionStore.getState().hydrateSessions([durable])
      expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
      expect(saveSession).toHaveBeenCalledTimes(alreadyDurable ? 0 : 1)
      if (!alreadyDurable) {
        expect(useSessionStore.getState().sessions[0].messages.map(({ id }) => id)).toEqual(
          selectedMessages.map(({ id }) => id)
        )
      }
    }
  )

  it('retains an external branch-reset obligation in the next persisted snapshot', () => {
    seedSession({
      activities: [
        {
          ...createActivity('original-tool', baseTime + 250),
          activityGroupId: 'original-group',
          promptMessageId: 'user-2'
        }
      ],
      activityGroups: [
        {
          id: 'original-group',
          title: 'Original tools',
          sortIndex: 1,
          activityIds: ['original-tool'],
          promptMessageId: 'user-2',
          createdAt: baseTime + 250,
          updatedAt: baseTime + 250,
          completedAt: baseTime + 250
        }
      ]
    })
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'session-1',
      toolCallId: 'edited-tool',
      eventId: 'edited-tool-event',
      title: 'Edited tools',
      status: 'completed'
    })
    useSessionStore.getState().finishRun('session-1')
    useSessionStore.getState().clearBranchContextReset('session-1')
    const stale = toPersistedSession(useSessionStore.getState().sessions[0])
    useSessionStore
      .getState()
      .activateMessageBranch('session-1', stale.conversationGraph!.branches[0].id)
    const incoming = {
      ...toPersistedSession(useSessionStore.getState().sessions[0]),
      revision: (stale.revision ?? 0) + 1
    }
    expect(incoming.branchContextResetRequired).toBe(true)
    expect(stale.branchContextResetRequired).toBeUndefined()

    useSessionStore.getState().hydrateSessions([stale])
    useSessionStore.getState().upsertPersistedSession(incoming)

    const synchronized = useSessionStore.getState().sessions[0]
    expect(synchronized.messages.map(({ id }) => id)).toEqual(stale.messages.map(({ id }) => id))
    expect(synchronized.activities?.map(({ id }) => id)).toEqual(['edited-tool'])
    expect(synchronized.activityGroups).toEqual(stale.activityGroups ?? [])
    expect(synchronized.branchContextResetRequired).toBe(true)
    expect(toPersistedSession(synchronized).branchContextResetRequired).toBe(true)

    // Another renderer cannot discharge this renderer's pending reset obligation.
    useSessionStore.getState().upsertPersistedSession({
      ...incoming,
      revision: incoming.revision + 1,
      branchContextResetRequired: undefined
    })
    expect(useSessionStore.getState().sessions[0].branchContextResetRequired).toBe(true)
    useSessionStore.getState().clearBranchContextReset('session-1')
    expect(
      toPersistedSession(useSessionStore.getState().sessions[0]).branchContextResetRequired
    ).toBeUndefined()
  })

  it('does not activate another Message Branch while a Plan awaits approval', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    useSessionStore.getState().finishRun('session-1')

    const editedSession = useSessionStore.getState().sessions[0]
    const originalBranchId = editedSession.conversationGraph?.branches[0].id
    useSessionStore.getState().setActivePlanProjection('session-1', {
      ...createPlanProjection('version-1'),
      originatingPromptMessageId: edited?.messageId
    })
    const waitingSession = useSessionStore.getState().sessions[0]
    const activeFrame = waitingSession.conversationGraph?.frames.find(
      (frame) => frame.id === waitingSession.conversationGraph?.activeFrameId
    )
    expect(waitingSession.status).toBe('waiting-plan-approval')

    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')

    const unchanged = useSessionStore.getState().sessions[0]
    expect(unchanged).toBe(waitingSession)
    expect(
      unchanged.conversationGraph?.frames.find(
        (frame) => frame.id === unchanged.conversationGraph?.activeFrameId
      )?.activeBranchId
    ).toBe(activeFrame?.activeBranchId)
  })

  it('materializes only the selected Message Branch Plan activities', () => {
    // Transcript projection receives this already-selected compatibility view. Exercise the public
    // Branch switch here, where the Graph is resolved into Session messages and activities.
    seedSession({
      activities: [
        {
          ...createActivity('original-plan', baseTime + 250),
          title: 'generate_plan',
          providerToolName: 'generate_plan',
          rawInput: { decision: 'approved' }
        }
      ]
    })
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    useSessionStore.getState().upsertToolActivity({
      sessionId: 'session-1',
      toolCallId: 'edited-plan',
      eventId: 'edited-plan-event',
      promptMessageId: edited?.messageId,
      title: 'generate_plan',
      providerToolName: 'generate_plan',
      status: 'completed',
      rawInput: { decision: 'rejected' }
    })
    useSessionStore.getState().finishRun('session-1')

    const editedSession = useSessionStore.getState().sessions[0]
    const originalBranchId = editedSession.conversationGraph?.branches[0].id
    const editedBranchId = editedSession.conversationGraph?.frames[0].activeBranchId

    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    expect(
      useSessionStore.getState().sessions[0].activities?.map((activity) => activity.id)
    ).toEqual(['original-plan'])

    useSessionStore.getState().activateMessageBranch('session-1', editedBranchId ?? '')
    expect(
      useSessionStore.getState().sessions[0].activities?.map((activity) => activity.id)
    ).toEqual(['edited-plan'])
  })

  it('does not replay an original Branch event onto an edited Branch', () => {
    seedSession({
      messages: [
        createMessage('user-1', 'user', baseTime),
        createMessage('agent-1', 'agent', baseTime + 100),
        createMessage('user-2', 'user', baseTime + 200),
        createMessage('agent-2', 'agent', baseTime + 300, {
          streamId: 'assistant-2',
          responseToMessageId: 'user-2',
          eventIds: ['event-2']
        })
      ]
    })
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    const beforeReplayState = useSessionStore.getState()
    const beforeReplay = beforeReplayState.sessions[0]

    const replayed = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-2',
      eventId: 'event-2',
      promptMessageId: 'user-2',
      content: 'agent-2 content'
    })

    const afterReplay = useSessionStore.getState().sessions[0]
    expect(replayed?.messageId).toBe('agent-2')
    expect(useSessionStore.getState()).toBe(beforeReplayState)
    expect(afterReplay).toBe(beforeReplay)
    expect(afterReplay.messages.map((message) => message.id)).toEqual([
      'user-1',
      'agent-1',
      edited?.messageId
    ])

    const collidingEvent = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-edited',
      eventId: 'event-2',
      promptMessageId: edited?.messageId,
      content: 'edited agent response'
    })
    expect(collidingEvent?.messageId).not.toBe('agent-2')
    expect(useSessionStore.getState().sessions[0].messages.at(-1)).toMatchObject({
      id: collidingEvent?.messageId,
      responseToMessageId: edited?.messageId,
      content: 'edited agent response'
    })
  })

  it('retains an edited Branch response when an unchanged finalized Artifact is switched away and back', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const edited = useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    const response = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-edited',
      eventId: 'assistant-event-edited',
      content: 'edited agent response'
    })
    const artifact = createArtifactFile({
      id: 'artifact-version-2',
      projectId: 'default-project',
      sessionId: 'session-1',
      runId: 'artifact-run-2',
      name: 'sin.png',
      mimeType: 'image/png'
    })
    const attached = useSessionStore.getState().attachRunArtifacts({
      sessionId: 'session-1',
      runId: 'artifact-run-2',
      promptMessageId: edited?.messageId,
      eventId: 'artifact-event-2',
      artifacts: [artifact]
    })
    expect(attached?.messageId).toBe(response?.messageId)

    // Provenance finalization can return the same immutable Version descriptor that was attached by
    // the pending event. Even when file metadata is unchanged, the new response must enter the Graph.
    useSessionStore.getState().replaceMessageArtifacts({
      sessionId: 'session-1',
      messageId: response?.messageId ?? '',
      artifacts: [artifact]
    })
    useSessionStore.getState().finishRun('session-1')

    const editedSession = useSessionStore.getState().sessions[0]
    const originalBranchId = editedSession.conversationGraph?.branches[0].id
    const editedBranchId = editedSession.conversationGraph?.frames[0].activeBranchId
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    useSessionStore.getState().activateMessageBranch('session-1', editedBranchId ?? '')

    expect(useSessionStore.getState().sessions[0].messages.at(-1)).toMatchObject({
      id: response?.messageId,
      content: 'edited agent response',
      artifactIds: ['artifact-version-2']
    })
  })

  it('settles a completed run as an explicit error when its graph projection is inconsistent', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const branched = useSessionStore.getState().sessions[0]
    const originalGraph = branched.conversationGraph
    expect(originalGraph).toBeDefined()

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1'
          ? {
              ...session,
              status: 'running',
              awaitingFirstAgentOutput: true,
              activeRun: { promptMessageId: 'user-2', startedAt: baseTime + 400 },
              messages: [...session.messages, createMessage('user-2', 'user', baseTime + 200)]
            }
          : session
      )
    }))

    expect(() => useSessionStore.getState().finishRun('session-1')).not.toThrow()

    const settled = useSessionStore.getState().sessions[0]
    expect(settled).toMatchObject({
      status: 'error',
      activeRun: undefined,
      awaitingFirstAgentOutput: undefined,
      failure: { category: 'internal' as const, diagnostics: {} },
      conversationGraphSyncBlocked: true
    })
    expect(settled.error).toContain('Conversation history could not be finalized')
    expect(settled.conversationGraph).toBe(originalGraph)
    expect(() => toPersistedSession(settled)).toThrow(
      'Session persistence is blocked after conversation graph synchronization failed.'
    )
  })

  it('preserves the run failure context when graph synchronization also fails', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    const branched = useSessionStore.getState().sessions[0]
    const originalGraph = branched.conversationGraph

    useSessionStore.setState((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === 'session-1'
          ? {
              ...session,
              status: 'running',
              activeRun: { promptMessageId: 'user-2', startedAt: baseTime + 400 },
              messages: [...session.messages, createMessage('user-2', 'user', baseTime + 200)]
            }
          : session
      )
    }))

    expect(() => useSessionStore.getState().failRun('session-1', 'Provider failed')).not.toThrow()

    const settled = useSessionStore.getState().sessions[0]
    expect(settled).toMatchObject({
      status: 'error',
      activeRun: undefined,
      failure: { category: 'internal' as const, diagnostics: {} },
      conversationGraphSyncBlocked: true
    })
    expect(settled.error).toContain('Provider failed')
    expect(settled.error).toContain('Conversation history could not be finalized')
    expect(settled.conversationGraph).toBe(originalGraph)
  })

  it('retains a failed edited Branch response when switched away and back', () => {
    seedSession()
    useSessionStore.getState().truncateSessionFromMessage('session-1', 'user-2')
    useSessionStore.getState().appendUserMessage({
      sessionId: 'session-1',
      content: 'edited user-2'
    })
    const response = useSessionStore.getState().appendAgentMessageChunk({
      sessionId: 'session-1',
      streamId: 'assistant-edited-failed',
      eventId: 'assistant-event-edited-failed',
      content: 'partial edited response'
    })
    useSessionStore.getState().failRun('session-1', 'Provider failed')

    const failedSession = useSessionStore.getState().sessions[0]
    const originalBranchId = failedSession.conversationGraph?.branches[0].id
    const editedBranchId = failedSession.conversationGraph?.frames[0].activeBranchId
    useSessionStore.getState().activateMessageBranch('session-1', originalBranchId ?? '')
    useSessionStore.getState().activateMessageBranch('session-1', editedBranchId ?? '')

    expect(useSessionStore.getState().sessions[0].messages.at(-1)).toMatchObject({
      id: response?.messageId,
      content: 'partial edited response',
      status: 'error'
    })
  })

  it('marks and clears the specialist switch reset flag', () => {
    seedSession()
    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBeUndefined()

    useSessionStore.getState().markSpecialistSwitchResetRequired('session-1')
    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBe(true)

    useSessionStore.getState().clearSpecialistSwitchResetRequired('session-1')
    expect(useSessionStore.getState().sessions[0].specialistSwitchResetRequired).toBeUndefined()
  })

  it('never persists the transient elicitation history replay request id', () => {
    seedSession()
    useSessionStore.getState().setElicitationHistoryReplayRequest('session-1', 'choice-retry')

    const session = useSessionStore.getState().sessions[0]
    expect(session.elicitationHistoryReplayRequestId).toBe('choice-retry')
    expect(toPersistedSession(session)).not.toHaveProperty('elicitationHistoryReplayRequestId')
  })

  it('keeps the elicitation replay requirement across a durable save acknowledgement', () => {
    seedSession()
    useSessionStore.getState().setElicitationHistoryReplayRequest('session-1', 'choice-retry')

    const source = useSessionStore.getState().sessions[0]
    const durable = {
      ...toPersistedSession(source),
      title: 'Acknowledged title',
      updatedAt: source.updatedAt + 1
    }
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: durable,
      mode: 'replace-persisted-if-current'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Acknowledged title',
      elicitationHistoryReplayRequestId: 'choice-retry'
    })
  })

  it('projects Compute Host access authority without replacing newer local state', () => {
    seedSession()
    const source = useSessionStore.getState().sessions[0]
    useSessionStore.getState().renameSession('session-1', 'Newer local title')

    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: {
        ...toPersistedSession(source),
        enabledComputeHosts: ['ssh:lab', 'ssh:available'],
        selectedComputeHosts: ['ssh:lab'],
        computeConcurrencyLimit: 2,
        updatedAt: source.updatedAt + 1
      },
      mode: 'compute-host-access-authority'
    })

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      title: 'Newer local title',
      enabledComputeHosts: ['ssh:lab', 'ssh:available'],
      selectedComputeHosts: ['ssh:lab'],
      computeConcurrencyLimit: 2
    })
  })
})
