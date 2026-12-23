import type { PendingElicitationRequest } from '../../../shared/acp'
import { matchesElicitationPrompt } from '../../../shared/elicitation'
import { hasPendingSandboxNetworkApproval } from '../../../shared/sandbox-network-approval'
import {
  deriveSessionAttention,
  latestTurnPromptIds,
  projectSessionAttention
} from '../../../shared/session-persistence'
import type { SessionAttention } from '../../../shared/session-attention-contract'
import type {
  PersistedChatSession,
  SessionDeletionResult,
  SessionWaitReason
} from '../../../shared/session-persistence'
import type { SessionInteractionState } from './session-interaction-contract'
import type { ChatSession, SessionStatus } from './session-store-contract'
export type { SessionInteractionState } from './session-interaction-contract'

export type { SessionWaitReason } from '../../../shared/session-persistence'

export const sessionDeletionError = (
  result: Extract<SessionDeletionResult, { status: 'failed' }>
): 'runtime' | 'detached' | 'persistence' =>
  result.reason === 'runtime' && result.runtimeDetached ? 'detached' : result.reason

export type SessionBlockingInteraction = 'permission' | 'credential' | 'elicitation' | 'plan'

export type SessionActionDisabledReason =
  | 'session-running'
  | 'session-pending'
  | 'permission-pending'
  | 'credential-pending'
  | 'elicitation-pending'
  | 'plan-approval-pending'

export type SessionActionAvailability = Readonly<{
  allowed: boolean
  disabledReason?: SessionActionDisabledReason
}>

export type SessionActionabilityFacts = Readonly<{
  presentedWaitReason?: SessionWaitReason
  hasRunningWork?: boolean
  rootPermissionPending?: boolean
  credentialPending?: boolean
  elicitationPending?: boolean
  planPending?: boolean
}>

export type SessionActionabilityProjection = Readonly<{
  presentedStatus: SessionStatus
  attention?: SessionAttention
  activity: 'inactive' | 'running' | 'waiting'
  attentionOwner: 'none' | 'agent' | 'user'
  waitReason?: SessionWaitReason
  blockingInteraction?: SessionBlockingInteraction
  actions: Readonly<{
    startTurn: SessionActionAvailability
    revise: SessionActionAvailability
    branchFromMessage: SessionActionAvailability
    changeAgentControls: SessionActionAvailability
    changeAutoReview: SessionActionAvailability
    changeSpecialist: SessionActionAvailability
    changeMemory: SessionActionAvailability
    archive: SessionActionAvailability
  }>
}>

type SessionInteractionSource = Readonly<{
  id?: ChatSession['id']
  packageOrigin?: ChatSession['packageOrigin']
  status: SessionStatus
  interactionState?: SessionInteractionState
  liveInteractionState?: ChatSession['liveInteractionState']
  runtimeContext?: ChatSession['runtimeContext']
  activities?: readonly {
    id?: string
    promptMessageId?: string
    elicitation?: {
      state: string
      durable?: {
        kind: string
        promptMessageId?: string
        provenanceContext?: { messageBranchId?: string }
      }
      continuationPending?: boolean
      continuationRecovery?: unknown
    }
  }[]
  activeRun?: Pick<NonNullable<ChatSession['activeRun']>, 'promptMessageId'>
  agentPromptInFlight?: boolean
  isPending?: boolean
  pendingRetryable?: boolean
  pendingBindingSessionId?: string
  pendingHistoryReplay?: unknown
  attention?: SessionAttention
  messages?: PersistedChatSession['messages']
  conversationGraph?: PersistedChatSession['conversationGraph']
  recordProblems?: PersistedChatSession['recordProblems']
  contentLoaded?: boolean
  conversationGraphSyncBlocked?: boolean
}>

type SessionPermissionRequest = Readonly<{
  sessionId: string
  delegated?: unknown
}>

export const resolveRootPermissionPending = (
  pendingPermissions: readonly SessionPermissionRequest[],
  sessionId: string | undefined
): boolean | undefined => {
  if (!sessionId) return undefined
  const sessionRequests = pendingPermissions.filter((request) => request.sessionId === sessionId)
  if (sessionRequests.length === 0) return undefined
  return sessionRequests.some((request) => request.delegated === undefined)
}

export const isSessionWaitReason = (status: string): status is SessionWaitReason =>
  status === 'waiting-permission' ||
  status === 'waiting-for-user' ||
  status === 'waiting-plan-approval'

export const pendingBindingTarget = (session: ChatSession): string | undefined =>
  session.isPending ? session.pendingBindingSessionId : undefined

export const pendingBindingSessionIds = (sessions: readonly ChatSession[]): Set<string> => {
  const ids = new Set<string>()
  for (const session of sessions) {
    const target = pendingBindingTarget(session)
    if (target) ids.add(target)
  }
  return ids
}

// Decide again at publication because the catalog may change during a history read.
export const resolvePendingBindingBaseline = (
  existing: ChatSession | undefined,
  prepared: PersistedChatSession
): 'use-existing' | 'use-prepared' | 'reload-newer' | 'mismatch' => {
  if (!existing) return 'use-prepared'
  if (existing.projectId !== prepared.projectId || existing.id !== prepared.id) return 'mismatch'
  const current = existing.revision ?? 0
  const baseline = prepared.revision ?? 0
  if (existing.contentLoaded === false) return current > baseline ? 'reload-newer' : 'use-prepared'
  return current >= baseline ? 'use-existing' : 'use-prepared'
}

export const sessionAwaitsHistoryReplay = (
  session: Pick<SessionInteractionSource, 'isPending' | 'pendingHistoryReplay'> | undefined
): boolean => Boolean(session?.isPending || session?.pendingHistoryReplay)

export const hasPendingDurableElicitation = (session: SessionInteractionSource): boolean =>
  (session.status === 'waiting-for-user' || session.status === 'waiting-permission') &&
  session.activities?.some(
    (activity) =>
      activity.elicitation?.state === 'pending' &&
      activity.elicitation.durable?.kind === 'agent-user-choice'
  ) === true

export const inferSessionInteractionState = (
  session: SessionInteractionSource
): SessionInteractionState =>
  session.interactionState && isSessionWaitReason(session.status)
    ? session.interactionState
    : {
        permission:
          session.runtimeContext?.permission?.state === 'pending' ||
          hasPendingSandboxNetworkApproval(session) ||
          session.status === 'waiting-permission',
        elicitation: session.status === 'waiting-for-user' || hasPendingDurableElicitation(session),
        plan:
          session.status === 'waiting-plan-approval' ||
          ((session.status === 'waiting-permission' || session.status === 'waiting-for-user') &&
            session.runtimeContext?.plan?.approval === 'pending')
      }

export const resolveSessionInteractionStatus = (
  session: SessionInteractionSource,
  interactionState: SessionInteractionState = inferSessionInteractionState(session),
  includeLiveInteractions = true
): SessionStatus => {
  const liveInteractionState = includeLiveInteractions ? session.liveInteractionState : undefined
  if (interactionState.permission || liveInteractionState?.permission) return 'waiting-permission'
  if (interactionState.elicitation || liveInteractionState?.elicitation) return 'waiting-for-user'
  if (interactionState.plan) return 'waiting-plan-approval'
  if (!isSessionWaitReason(session.status)) return session.status
  return session.activeRun || session.agentPromptInFlight ? 'running' : 'idle'
}

// Historical requests can arrive before their activity. Unknown ownership keeps the wait.
export const isCurrentQuestionBranch = (
  session: Pick<SessionInteractionSource, 'conversationGraph'>,
  toolCallId: string | undefined,
  durable: { provenanceContext?: { messageBranchId?: string } } | undefined
): boolean => {
  const graph = session.conversationGraph
  if (!graph) return true
  const activeBranch = graph.frames.find(
    (frame) => frame.id === graph.activeFrameId
  )?.activeBranchId
  const owner =
    durable?.provenanceContext?.messageBranchId ??
    graph.activities.find((activity) => activity.id === toolCallId)?.messageBranchId
  return !activeBranch || !owner || owner === activeBranch
}

export const isCurrentSavedQuestion = (
  session: SessionInteractionSource,
  activity: NonNullable<SessionInteractionSource['activities']>[number]
): boolean => {
  if (!isCurrentQuestionBranch(session, activity.id, activity.elicitation?.durable)) return false
  const activePromptId = session.activeRun?.promptMessageId
  const currentPromptIds = activePromptId
    ? new Set([activePromptId])
    : latestTurnPromptIds(session.messages ?? [])
  const authority = session.conversationGraph?.activities.find(({ id }) => id === activity.id)
  return matchesElicitationPrompt(authority ?? activity, currentPromptIds)
}

export const isImportedSession = (session: ChatSession): boolean =>
  Boolean(session.packageOrigin) ||
  (session.contentLoaded === false && session.id.startsWith('import-'))

export const pendingWorkspaceElicitations = (
  session: ChatSession | undefined
): PendingElicitationRequest[] => {
  if (!session || isImportedSession(session)) return []
  const requests = (session.activities ?? []).flatMap((activity) => {
    const elicitation = activity.elicitation
    return elicitation &&
      (elicitation.state === 'pending' ||
        elicitation.continuationRecovery ||
        (elicitation.continuationPending &&
          (elicitation.state === 'answered' || elicitation.state === 'declined'))) &&
      elicitation.durable &&
      isCurrentSavedQuestion(session, activity)
      ? [
          {
            requestId: elicitation.durable.requestId,
            sessionId: session.id,
            toolCallId: activity.id,
            message: elicitation.message,
            fields: elicitation.fields,
            durable: elicitation.durable
          }
        ]
      : []
  })
  // A recorded pending projection can outlive its request. Only a live wait, a recoverable
  // Session wait, or Main's current durable question while its live request is lost may reserve
  // the composer. Observer projections and running/idle/error history cannot.
  const mainDurableRecovery =
    session.runtimeTranscriptOwner === 'main' &&
    session.status === 'running' &&
    session.liveInteractionState?.presentationOnly !== true &&
    !session.error &&
    !session.resumeRecovery &&
    requests.length > 0
  const waiting =
    session.liveInteractionState?.elicitation ||
    ((session.status === 'waiting-for-user' || session.status === 'waiting-permission') &&
      session.interactionState?.elicitation !== false) ||
    mainDurableRecovery
  return waiting ? requests : []
}

export const resolveWorkspaceElicitation = (
  activeSession: ChatSession | undefined,
  pendingElicitations: readonly PendingElicitationRequest[] = []
): {
  sessionPendingElicitations: PendingElicitationRequest[]
  pendingElicitationRequest: PendingElicitationRequest | undefined
  elicitationPending: boolean | undefined
} => {
  const sessionPendingElicitations =
    activeSession && !isImportedSession(activeSession)
      ? pendingElicitations.filter((request) => request.sessionId === activeSession.id)
      : []
  // Runtime requests and activity events can reach the renderer in either order. Whichever arrives
  // first must reserve the single bottom interaction lane so the ordinary composer never competes
  // with a question that is waiting for an answer. A projection without a live request is
  // actionable only when its durable context can reconstruct that request.
  const livePendingElicitationRequest = sessionPendingElicitations.find((request) => {
    if (!activeSession) return false
    const activity = activeSession.activities?.find(({ id }) => id === request.toolCallId)
    if (activity?.elicitation && activity.elicitation.state !== 'pending') return false
    return isCurrentSavedQuestion(activeSession, {
      id: request.toolCallId,
      promptMessageId: activity?.promptMessageId,
      elicitation: {
        state: 'pending',
        durable: request.durable ?? activity?.elicitation?.durable
      }
    })
  })
  const pendingElicitationRequest: PendingElicitationRequest | undefined =
    livePendingElicitationRequest ?? pendingWorkspaceElicitations(activeSession)[0]
  // A wait without request details may still belong to the current turn.
  return {
    sessionPendingElicitations,
    pendingElicitationRequest,
    elicitationPending: pendingElicitationRequest
      ? true
      : sessionPendingElicitations.length
        ? false
        : undefined
  }
}

const hasOnlyHistoricalQuestions = (session: SessionInteractionSource): boolean => {
  // Hydration projects only activities on this branch into the flat list. Read the
  // graph as well, preferring newer flat activity state for the same tool call.
  const flat = session.activities ?? []
  const projectedIds = new Set(flat.map(({ id }) => id))
  const questions = [
    ...flat,
    ...(session.conversationGraph?.activities.filter(({ id }) => !projectedIds.has(id)) ?? [])
  ].filter(
    ({ elicitation }) =>
      elicitation?.state === 'pending' ||
      elicitation?.continuationPending ||
      elicitation?.continuationRecovery
  )
  return (
    questions.length > 0 &&
    questions.every((activity) => !isCurrentSavedQuestion(session, activity))
  )
}

const actionAvailability = (
  disabledReason: SessionActionDisabledReason | undefined
): SessionActionAvailability =>
  disabledReason ? { allowed: false, disabledReason } : { allowed: true }

const disabledReasonForInteraction = (
  interaction: SessionBlockingInteraction | undefined
): SessionActionDisabledReason | undefined => {
  if (interaction === 'permission') return 'permission-pending'
  if (interaction === 'credential') return 'credential-pending'
  if (interaction === 'elicitation') return 'elicitation-pending'
  if (interaction === 'plan') return 'plan-approval-pending'
  return undefined
}

export const projectSessionActionability = (
  session: SessionInteractionSource,
  facts: SessionActionabilityFacts = {}
): SessionActionabilityProjection => {
  const isImported = Boolean(session.packageOrigin)
  const interactionState = inferSessionInteractionState(session)
  const sessionAwaitsAnswer =
    interactionState.elicitation || session.liveInteractionState?.elicitation === true
  const elicitationPending =
    facts.elicitationPending ??
    (session.liveInteractionState?.elicitation === true ||
      (interactionState.elicitation && !hasOnlyHistoricalQuestions(session)))
  const status =
    sessionAwaitsAnswer && !elicitationPending
      ? resolveSessionInteractionStatus(
          session,
          {
            ...interactionState,
            permission:
              interactionState.permission || session.liveInteractionState?.permission === true,
            elicitation: false
          },
          false
        )
      : resolveSessionInteractionStatus(session, interactionState)
  const statusWaitReason = isSessionWaitReason(status) ? status : facts.presentedWaitReason
  const waitReason =
    facts.rootPermissionPending === true
      ? 'waiting-permission'
      : statusWaitReason === 'waiting-permission'
        ? statusWaitReason
        : facts.credentialPending === true || facts.elicitationPending === true
          ? 'waiting-for-user'
          : (statusWaitReason ?? (facts.planPending === true ? 'waiting-plan-approval' : undefined))
  // Durable transcript updates can lag Main's live prompt ownership. Keep foreground actions
  // locked until that ownership settles, while preserving actionable user waits above it.
  const running =
    !waitReason &&
    (status === 'running' ||
      Boolean(session.activeRun) ||
      session.agentPromptInFlight === true ||
      facts.hasRunningWork === true)
  const durableRootPermissionPending =
    session.runtimeContext?.permission?.state === 'pending' ||
    hasPendingSandboxNetworkApproval(session)
  const permissionPending =
    durableRootPermissionPending ||
    (facts.rootPermissionPending ??
      (interactionState.permission || session.liveInteractionState?.permission === true))
  const credentialPending = facts.credentialPending === true
  const planPending = facts.planPending ?? interactionState.plan
  const blockingInteraction: SessionBlockingInteraction | undefined = permissionPending
    ? 'permission'
    : credentialPending
      ? 'credential'
      : elicitationPending
        ? 'elicitation'
        : planPending
          ? 'plan'
          : undefined
  const interactionDisabledReason = disabledReasonForInteraction(blockingInteraction)
  const historyReplayPending = Boolean(session.pendingHistoryReplay)
  const creationPending =
    Boolean(session.isPending) &&
    (!session.pendingRetryable || Boolean(session.pendingBindingSessionId))
  const sessionPending = creationPending || historyReplayPending
  const turnDisabledReason = creationPending
    ? 'session-pending'
    : running
      ? 'session-running'
      : interactionDisabledReason
  const revisionDisabledReason = running ? 'session-running' : interactionDisabledReason
  const attentionDisabledReason =
    interactionDisabledReason ??
    (waitReason
      ? waitReason === 'waiting-permission'
        ? 'permission-pending'
        : waitReason === 'waiting-for-user'
          ? 'elicitation-pending'
          : 'plan-approval-pending'
      : undefined)
  const replayOrPendingReason = sessionPending ? 'session-pending' : undefined
  // These settings can persist or reset runtime context; keep transient Session IDs
  // out of those paths even after creation fails.
  const replayIndependentChangeDisabledReason = session.isPending
    ? 'session-pending'
    : running
      ? 'session-running'
      : (attentionDisabledReason ?? interactionDisabledReason)
  const activity = waitReason ? 'waiting' : running ? 'running' : 'inactive'
  const durableAttention =
    session.contentLoaded === false || !session.messages
      ? session.attention
      : deriveSessionAttention(session as PersistedChatSession)
  const attention =
    projectSessionAttention({
      latestVisibleTurn: durableAttention?.turn,
      recordProblems: [
        ...(session.recordProblems ?? durableAttention?.recordProblems ?? []),
        ...(session.conversationGraphSyncBlocked ? (['conversation-graph-sync'] as const) : [])
      ]
    }) ?? (session.contentLoaded === false ? durableAttention : undefined)
  const executionAvailability = (
    reason: SessionActionDisabledReason | undefined
  ): SessionActionAvailability =>
    session.packageOrigin ? { allowed: false } : actionAvailability(reason)

  return {
    presentedStatus: isImported
      ? attention
        ? 'error'
        : 'idle'
      : (waitReason ??
        (running ? 'running' : attention ? 'error' : !session.messages ? status : 'idle')),
    attention,
    // Package runtime fields describe recorded work and never own current UI interaction.
    activity: isImported ? 'inactive' : activity,
    attentionOwner: isImported ? 'none' : waitReason ? 'user' : running ? 'agent' : 'none',
    waitReason: isImported ? undefined : waitReason,
    blockingInteraction: isImported ? undefined : blockingInteraction,
    actions: {
      startTurn: executionAvailability(turnDisabledReason),
      revise: executionAvailability(revisionDisabledReason),
      branchFromMessage: executionAvailability(
        session.isPending
          ? 'session-pending'
          : running
            ? 'session-running'
            : attentionDisabledReason
      ),
      changeAgentControls: executionAvailability(
        replayOrPendingReason ??
          (running ? 'session-running' : (attentionDisabledReason ?? interactionDisabledReason))
      ),
      // Replay-independent settings may change while the provider still awaits transcript replay.
      changeAutoReview: executionAvailability(replayIndependentChangeDisabledReason),
      changeSpecialist: executionAvailability(replayIndependentChangeDisabledReason),
      changeMemory: executionAvailability(replayIndependentChangeDisabledReason),
      archive: actionAvailability(
        isImported ? undefined : running ? 'session-running' : attentionDisabledReason
      )
    }
  }
}

export const isSessionDeletionAllowed = (session: ChatSession): boolean =>
  (!session.isPending && !session.firstPromptDraft) ||
  (session.pendingRetryable === true &&
    projectSessionActionability(session).activity === 'inactive')
