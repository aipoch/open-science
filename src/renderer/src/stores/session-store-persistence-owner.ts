import { hasPendingSandboxNetworkApproval } from '../../../shared/sandbox-network-approval'
import type { ToolCallContent, ToolCallLocation, ToolKind } from '@agentclientprotocol/sdk'
import type { StoreApi } from 'zustand'
import type { ChatArtifact, ChatMessage, ChatSession, ToolActivity } from './session-store-contract'
export type {
  ChatArtifact,
  ChatMessage,
  ChatSession,
  ElicitationEditDraft,
  SessionStatus,
  ToolActivity,
  ToolActivityStatus
} from './session-store-contract'

import {
  activateConversationBranch,
  projectConversationMessage,
  resolveActiveConversationActivities,
  resolveActiveConversationMessages
} from '../../../shared/conversation-graph'
import { DEFAULT_PERMISSION_PROFILE } from '../../../shared/permission-profiles'
import { applySessionConversationCommands } from '../../../shared/session-conversation-command'
import {
  deriveSessionAttention,
  INTERRUPTED_SESSION_ERROR,
  materializeSessionConversationGraph,
  normalizeDelegationPolicy,
  projectSessionAttention,
  sanitizeActivityGroup,
  sanitizePlanHistoryProjections,
  sanitizeToolActivity,
  sessionRevision
} from '../../../shared/session-persistence'
import type { PersistedSessionManifest } from '../../../shared/session-persistence-envelope'
import type {
  PersistedActivityGroup,
  PersistedArtifact,
  PersistedChatMessage,
  PersistedMessageRole,
  PersistedMessageStatus,
  PersistedToolActivity
} from '../../../shared/session-message-contract'
import type { PersistedActiveRun } from '../../../shared/session-run-contract'
import type { PersistedChatSession, SessionSummary } from '../../../shared/session-persistence'
import type { ActivePlanProjection } from '../../../shared/session-plan/contract'
import {
  acknowledgeSessionConversationCommands,
  pendingSessionConversationCommands,
  recordSessionConversationAuthority
} from './session-conversation-intents'
import {
  inferSessionInteractionState,
  resolveSessionInteractionStatus
} from './session-store-interaction-state'
import {
  mergeDelegatedWorkAuthorityProjection,
  mergeDurableUploadProjection,
  mergeNewerPersistedSessionByIdentity,
  mergePersistedRuntimeIdentityProjection,
  mergeRuntimeConversationAuthority,
  retainRuntimePlanProjection
} from './session-store-persistence-merge'
import * as sessionDetails from './session-store-session-details'

export type ChatMessageRole = PersistedMessageRole
export type ChatMessageStatus = PersistedMessageStatus

export type ActiveRun = PersistedActiveRun

// Renderer memory only: edits are separate from confirmed, durable draftAnswers.

export type StreamingMessageContent = {
  sessionId: string
  // Full in-flight text (the base Message content plus every chunk appended since the Message
  // last changed identity), held outside session.messages so pure text-growth ticks keep the
  // Session object and messages array referentially stable.
  content: string
  // Full applied event id list (the base Message's eventIds plus in-flight ids) for replay dedup.
  eventIds: string[]
  updatedAt: number
}

// Keyed by message id. Agent message ids are deterministic per (session, stream, prompt), so the
// key is known before the Message object exists and is unique across Sessions.
export type StreamingMessageContentByMessageId = Record<string, StreamingMessageContent>

export type SessionStoreData = {
  sessions: ChatSession[]
  selectedSessionId: string | undefined
  streamingMessages: StreamingMessageContentByMessageId
  sessionDetailsRecoveryRequest?: { projectId: string; sessionId: string }
}

export type SessionHydrationSelection = { sessionId: string | undefined }

export type ApplyDurableSessionProjectionInput = {
  source: ChatSession
  session: PersistedChatSession
  mode?:
    | 'merge-upload-identities'
    | 'replace-persisted-if-current'
    | 'permission-authority'
    | 'runtime-context-authority'
    | 'compute-host-access-authority'
    | 'delegated-authority'
    | 'session-details-authority'
    | 'runtime-transcript-authority'
    | 'prompt-rollback-authority'
    | 'archive-authority'
}

export type SessionPersistenceActions = {
  applyDelegationPolicyAuthority: (session: PersistedChatSession) => void
  applyDurableSessionProjection: (input: ApplyDurableSessionProjectionInput) => void
  hydrateSessions: (
    sessions: PersistedChatSession[],
    manifest?: PersistedSessionManifest,
    selection?: SessionHydrationSelection
  ) => void
  hydrateSessionSummaries: (
    summaries: SessionSummary[],
    selected: PersistedChatSession | undefined,
    manifest?: PersistedSessionManifest,
    selection?: SessionHydrationSelection,
    preserveLiveState?: boolean
  ) => void
  upsertPersistedSession: (session: PersistedChatSession) => void
}

const externallyHydratedSessionAuthorities = new WeakMap<ChatSession, PersistedChatSession>()

const markExternallyHydratedSession = (
  session: ChatSession,
  authority: PersistedChatSession
): void => {
  externallyHydratedSessionAuthorities.set(session, structuredClone(authority))
  recordSessionConversationAuthority(session, authority)
}

// Recovery replaces runtime authority while retaining only unsubmitted editable drafts. Keep the
// authority marker on the new projection so the persistence saver cannot echo hydration as a write.
export const retainSessionRecoveryDrafts = (
  session: ChatSession,
  previous: ChatSession
): ChatSession => {
  if (
    !previous.unsavedTitle &&
    !previous.elicitationEditDrafts &&
    previous.firstPromptDraft === undefined
  )
    return session
  const retained: ChatSession = {
    ...session,
    elicitationEditDrafts: previous.elicitationEditDrafts,
    firstPromptDraft: previous.firstPromptDraft,
    ...(previous.unsavedTitle ? { title: previous.title, unsavedTitle: true } : {})
  }
  const authority = externallyHydratedSessionAuthorities.get(session)
  if (authority) markExternallyHydratedSession(retained, authority)
  return retained
}

export const createInitialSessionState = (): SessionStoreData => ({
  sessions: [],
  selectedSessionId: undefined,
  streamingMessages: {}
})

// Activity timestamps include unsaved local edits. Only the durable revision orders archive state;
// equal versioned snapshots are echoes. Legacy unversioned snapshots retain arrival-order behavior.
const projectSessionMetadataAuthority = (
  source: ChatSession,
  incoming: PersistedChatSession
): ChatSession => {
  // A pending context reset survives metadata projections until this renderer performs it.
  const current =
    incoming.branchContextResetRequired && !source.branchContextResetRequired
      ? { ...source, branchContextResetRequired: true }
      : source
  const currentRevision = sessionRevision(current)
  const incomingRevision = sessionRevision(incoming)
  if (
    incomingRevision < currentRevision ||
    (currentRevision > 0 && incomingRevision === currentRevision)
  ) {
    return current
  }
  if (
    current.archivedAt === incoming.archivedAt &&
    currentRevision === incomingRevision &&
    current.enabledComputeHosts === incoming.enabledComputeHosts &&
    current.selectedComputeHosts === incoming.selectedComputeHosts &&
    current.computeConcurrencyLimit === incoming.computeConcurrencyLimit
  )
    return current
  // These fields are main-owned in every full durable snapshot, including receipts for other
  // domains. Project them before advancing the shared revision so a later Host receipt can be
  // rejected without losing a change already present in the newer snapshot.
  const projected = {
    ...current,
    revision: incomingRevision,
    ...(incoming.deletedDiscussionSourceId
      ? {
          parentSessionId: undefined,
          deletedDiscussionSourceId: incoming.deletedDiscussionSourceId
        }
      : {}),
    enabledComputeHosts: incoming.enabledComputeHosts && [...incoming.enabledComputeHosts],
    selectedComputeHosts: incoming.selectedComputeHosts && [...incoming.selectedComputeHosts],
    computeConcurrencyLimit: incoming.computeConcurrencyLimit
  }
  if (incoming.archivedAt === undefined) delete projected.archivedAt
  else projected.archivedAt = incoming.archivedAt
  return projected
}

// Folds one Session's in-flight streaming entries back into its Message objects. Terminal
// projections (finish/interrupt/fail) call this first so the final Message content, event ids,
// and conversation-graph sync observe the complete turn exactly as if chunks had been committed
// to the Message directly.
export const materializeStreamingMessageContent = (
  session: ChatSession,
  streamingMessages: StreamingMessageContentByMessageId
): ChatSession => {
  let messages: ChatMessage[] | undefined
  for (let index = 0; index < session.messages.length; index += 1) {
    const message = session.messages[index]
    const entry = streamingMessages[message.id]
    if (!entry) continue
    if (!messages) messages = session.messages.slice()
    messages[index] = {
      ...message,
      content: entry.content,
      eventIds: entry.eventIds,
      updatedAt: Math.max(message.updatedAt, entry.updatedAt)
    }
  }
  return messages ? { ...session, messages } : session
}

export const removeStreamingMessageContentForSession = (
  streamingMessages: StreamingMessageContentByMessageId,
  sessionId: string
): StreamingMessageContentByMessageId => {
  const keys = Object.keys(streamingMessages).filter(
    (key) => streamingMessages[key].sessionId === sessionId
  )
  if (keys.length === 0) return streamingMessages
  const next = { ...streamingMessages }
  for (const key of keys) delete next[key]
  return next
}

// Drops a Session's entries whose Message no longer exists (edit/truncate/branch activation), so a
// later turn that reuses the deterministic Message id cannot resurrect superseded text.
export const pruneStreamingMessageContent = (
  streamingMessages: StreamingMessageContentByMessageId,
  sessionId: string,
  retainedMessageIds: ReadonlySet<string>
): StreamingMessageContentByMessageId => {
  const keys = Object.keys(streamingMessages).filter(
    (key) => streamingMessages[key].sessionId === sessionId && !retainedMessageIds.has(key)
  )
  if (keys.length === 0) return streamingMessages
  const next = { ...streamingMessages }
  for (const key of keys) delete next[key]
  return next
}

export const stripTransientMessageState = (message: ChatMessage): PersistedChatMessage => {
  const { sortIndex, ...persistedMessage } = message

  void sortIndex

  return persistedMessage
}

// Serializes one in-memory session into the durable per-file projection saved by the main process.
// In-flight streaming text is folded into its Message first so a flush mid-stream never loses
// chunks that have not been committed to session.messages yet.
export const toPersistedSession = (
  session: ChatSession,
  streamingMessages?: StreamingMessageContentByMessageId
): PersistedChatSession => {
  if (session.contentLoaded === false) {
    throw new Error('Session content must be loaded before persistence.')
  }
  if (session.conversationGraphSyncBlocked) {
    throw new Error(
      'Session persistence is blocked after conversation graph synchronization failed.'
    )
  }

  const {
    activities,
    activityGroups,
    isPending,
    pendingRetryable,
    pendingBindingSessionId,
    pendingDiagnosticSessionId,
    firstPromptDraft,
    wslSetup,
    delegationPolicyAuthorityPending,
    unsavedTitle,
    interrupted,
    fixLoopActive,
    compacting,
    agentStatus,
    awaitingFirstAgentOutput,
    agentPromptInFlight,
    activeRunRuntimeSegmentId,
    specialistSwitchResetRequired,
    elicitationHistoryReplayRequestId,
    elicitationEditDrafts,
    branchSwitchBlocked,
    conversationGraphSyncBlocked,
    pendingContextReplayMessageId,
    interactionState,
    liveInteractionState,
    activePlanProjection,
    contentLoaded,
    needsStartupRecovery,
    historyPage,
    activeMessageCount,
    artifactCount,
    presentedActivityAt,
    attention,
    recordProblems,
    planHistoryProjections,
    runtimeContext,
    artifacts,
    messages,
    ...persistedSession
  } = session

  void isPending
  void pendingRetryable
  void firstPromptDraft
  void pendingBindingSessionId
  void pendingDiagnosticSessionId
  void wslSetup
  void delegationPolicyAuthorityPending
  void unsavedTitle
  void interrupted
  void fixLoopActive
  void compacting
  void agentStatus
  void awaitingFirstAgentOutput
  void agentPromptInFlight
  void activeRunRuntimeSegmentId
  void specialistSwitchResetRequired
  void elicitationEditDrafts
  void elicitationHistoryReplayRequestId
  void branchSwitchBlocked
  void conversationGraphSyncBlocked
  void pendingContextReplayMessageId
  void interactionState
  void liveInteractionState
  void activePlanProjection
  void contentLoaded
  void needsStartupRecovery
  void historyPage
  void activeMessageCount
  void artifactCount
  void presentedActivityAt
  void attention
  void recordProblems
  void runtimeContext

  const persistedPlanHistory = sanitizePlanHistoryProjections(planHistoryProjections)
  const persistedActivities = activities
    ?.map(sanitizeToolActivity)
    .filter((activity): activity is PersistedToolActivity => !!activity)
  const persistedActivityGroups = activityGroups
    ?.map(sanitizeActivityGroup)
    .filter((group): group is PersistedActivityGroup => !!group)

  const persistedMessages = streamingMessages
    ? messages.map((message) => {
        const entry = streamingMessages[message.id]
        return entry && entry.sessionId === session.id
          ? {
              ...message,
              content: entry.content,
              eventIds: entry.eventIds,
              updatedAt: Math.max(message.updatedAt, entry.updatedAt)
            }
          : message
      })
    : messages

  return materializeSessionConversationGraph({
    ...(artifacts
      ? {
          artifacts: artifacts.map(({ isPublished, ...artifact }) => {
            void isPublished
            return artifact
          })
        }
      : {}),
    ...persistedSession,
    messages: persistedMessages.map(stripTransientMessageState),
    ...(persistedPlanHistory ? { planHistoryProjections: persistedPlanHistory } : {}),
    ...(persistedActivities && persistedActivities.length > 0
      ? { activities: persistedActivities }
      : {}),
    ...(persistedActivityGroups && persistedActivityGroups.length > 0
      ? { activityGroups: persistedActivityGroups }
      : {})
  })
}

// Restores a persisted tool activity into the richer runtime shape the UI derives its rows from.
export const hydrateToolActivity = (activity: PersistedToolActivity): ToolActivity => ({
  ...activity,
  toolKind: activity.toolKind as ToolKind | undefined,
  toolContent: activity.toolContent as ToolCallContent[] | undefined,
  toolLocations: activity.toolLocations as ToolCallLocation[] | undefined
})

// Maps a persisted session (with bounded activities) back into the in-memory chat session shape.
export const hydrateSession = (session: PersistedChatSession): ChatSession => {
  const hydrated: ChatSession = {
    ...session,
    ...sessionDetails.projectLegacySessionDetails(session),
    permissionProfile: session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
    activities: session.activities?.map(hydrateToolActivity),
    interrupted:
      session.resumeRecovery?.kind === 'resume-required' ||
      session.error === INTERRUPTED_SESSION_ERROR
        ? true
        : undefined
  }
  return {
    ...hydrated,
    attention: deriveSessionAttention(hydrated),
    interactionState: inferSessionInteractionState(hydrated)
  }
}

export const hydrateSessionSummary = (
  summary: Omit<SessionSummary, 'number'> & Pick<ChatSession, 'number'>
): ChatSession => ({
  number: summary.number,
  id: summary.id,
  projectId: summary.projectId,
  ...(summary.parentSessionId ? { parentSessionId: summary.parentSessionId } : {}),
  title: summary.title,
  cwd: '',
  status: summary.presentedStatus,
  pinned: summary.pinned,
  ...(summary.archivedAt !== undefined ? { archivedAt: summary.archivedAt } : {}),
  revision: summary.revision,
  messages: [],
  filesRevision: summary.filesRevision,
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
  contentLoaded: false,
  needsStartupRecovery: summary.needsStartupRecovery,
  activeMessageCount: summary.activeMessageCount,
  artifactCount: summary.artifactCount,
  ...(summary.wslSetup ? { wslSetup: true as const } : {}),
  ...(summary.presentedActivityAt !== undefined
    ? { presentedActivityAt: summary.presentedActivityAt }
    : {}),
  interactionState: {
    permission: summary.presentedStatus === 'waiting-permission',
    elicitation: summary.presentedStatus === 'waiting-for-user',
    plan: summary.presentedStatus === 'waiting-plan-approval'
  },
  recordProblems: summary.recordProblems,
  ...(summary.presentedStatus === 'error'
    ? { attention: { recordProblems: summary.recordProblems ?? [] } }
    : {})
})

const mergeSessionSummaryWithLiveState = (
  summary: ChatSession,
  current: ChatSession
): ChatSession => {
  const summaryIsNewer = (summary.revision ?? 0) > (current.revision ?? 0)
  const preservesActiveStatus =
    current.activeRun !== undefined ||
    current.status === 'running' ||
    current.status.startsWith('waiting-')
  return {
    ...summary,
    ...current,
    number: summary.number,
    id: summary.id,
    projectId: summary.projectId,
    parentSessionId: summary.parentSessionId,
    title: current.unsavedTitle || !summaryIsNewer ? current.title : summary.title,
    pinned: summaryIsNewer ? summary.pinned : current.pinned,
    archivedAt: summaryIsNewer ? summary.archivedAt : current.archivedAt,
    revision: Math.max(current.revision ?? 0, summary.revision ?? 0),
    filesRevision: Math.max(current.filesRevision ?? 0, summary.filesRevision ?? 0),
    createdAt: summary.createdAt,
    updatedAt: Math.max(current.updatedAt, summary.updatedAt),
    status: preservesActiveStatus || !summaryIsNewer ? current.status : summary.status,
    contentLoaded: current.contentLoaded,
    needsStartupRecovery: summary.needsStartupRecovery,
    activeMessageCount: summaryIsNewer ? summary.activeMessageCount : current.activeMessageCount,
    artifactCount: summaryIsNewer ? summary.artifactCount : current.artifactCount,
    recordProblems: summaryIsNewer ? summary.recordProblems : current.recordProblems,
    ...(summaryIsNewer && summary.wslSetup ? { wslSetup: true as const } : {})
  }
}

export const hasLocalSessionWork = (session: ChatSession): boolean =>
  session.activeRun !== undefined ||
  session.status === 'running' ||
  session.status.startsWith('waiting-') ||
  session.unsavedTitle === true ||
  session.firstPromptDraft !== undefined ||
  session.elicitationEditDrafts !== undefined

const replaceIdleSessionWithNewerSummary = (
  summary: ChatSession,
  current: ChatSession
): ChatSession => {
  if (hasLocalSessionWork(current) || (summary.revision ?? 0) <= (current.revision ?? 0))
    return mergeSessionSummaryWithLiveState(summary, current)

  if (current.contentLoaded === false) return summary

  const authority = {
    ...toPersistedSession(current),
    title: summary.title,
    status: summary.status,
    pinned: summary.pinned,
    ...(summary.archivedAt !== undefined ? { archivedAt: summary.archivedAt } : {}),
    revision: summary.revision,
    filesRevision: summary.filesRevision,
    updatedAt: summary.updatedAt
  }
  markExternallyHydratedSession(summary, authority)
  return summary
}

const matchesPersistedPlanProjection = (
  projection: ActivePlanProjection | undefined,
  session: PersistedChatSession
): projection is ActivePlanProjection => {
  const runtimeContext = session.runtimeContext
  const plan = runtimeContext?.plan
  return Boolean(
    projection &&
    plan &&
    projection.revision === runtimeContext.revision &&
    projection.artifactId === plan.artifactId &&
    projection.artifactVersionId === plan.artifactVersionId &&
    projection.artifactChecksum === plan.artifactChecksum &&
    projection.approval === plan.approval
  )
}

const projectRuntimePlanHistoryAuthority = (
  incoming: Pick<PersistedChatSession, 'planHistoryProjections' | 'runtimeContext'>
): ActivePlanProjection[] | undefined => {
  const byArtifactVersionId = new Map<string, ActivePlanProjection>()
  // Runtime lifecycle events carry a complete Main-owned Session projection. An omitted history is
  // therefore an authoritative clear; genuinely older echoes are rejected by the revision guard.
  for (const projection of incoming.planHistoryProjections ?? []) {
    byArtifactVersionId.set(projection.artifactVersionId, projection)
  }

  const currentRuntimeArtifactVersionId = incoming.runtimeContext?.plan?.artifactVersionId
  return sanitizePlanHistoryProjections(
    [...byArtifactVersionId.values()].filter(
      ({ artifactVersionId }) => artifactVersionId !== currentRuntimeArtifactVersionId
    )
  )
}

// A save acknowledgement contains durable descriptors only. Preserve a publication fact only for
// the same immutable Version; a different Version must obtain its own authoritative descriptor.
const retainArtifactPublication = (
  artifacts: PersistedArtifact[] | undefined,
  source: ChatSession
): ChatArtifact[] | undefined => {
  const currentById = new Map((source.artifacts ?? []).map((artifact) => [artifact.id, artifact]))
  return artifacts?.map((artifact) => {
    const current = currentById.get(artifact.id)
    return current?.versionId &&
      current.versionId === artifact.versionId &&
      current.artifactId === artifact.artifactId &&
      current.isPublished !== undefined
      ? { ...artifact, isPublished: current.isPublished }
      : artifact
  })
}

const withTransientSessionState = (
  session: PersistedChatSession,
  source: ChatSession
): ChatSession => {
  if (source.historyPage && session.conversationGraph) {
    const displayedBranch = session.conversationGraph.branches.find(
      ({ id }) => id === source.historyPage!.messageBranchId
    )
    // Pages carry only the selected Branch identity. Keep that window-local selection when the
    // first complete snapshot arrives. If it no longer exists, adopt the authority's selection;
    // in either case, never union messages from different Branches.
    let graph = session.conversationGraph
    if (displayedBranch) {
      try {
        graph = activateConversationBranch(
          { ...session.conversationGraph, activeFrameId: displayedBranch.agentFrameId },
          displayedBranch.id
        )
      } catch {
        // A remote parent Branch change may hide this page's child Frame. Its complete snapshot
        // still has a valid active selection, which is the fallback when the local scope is gone.
      }
    }
    session = {
      ...session,
      conversationGraph: graph,
      messages: resolveActiveConversationMessages(graph).map(projectConversationMessage),
      ...resolveActiveConversationActivities(graph)
    }
  }
  const sourceMessages = new Map(source.messages.map((message) => [message.id, message]))
  const hydrated = hydrateSession(session)
  return {
    ...hydrated,
    // Save receipts can rebuild the Session to attach durable upload identities. Preserve
    // the same Plan until its full activity projection arrives, just as runtime echoes do.
    activePlanProjection: retainRuntimePlanProjection(source, session),
    ...(hydrated.artifacts
      ? { artifacts: retainArtifactPublication(hydrated.artifacts, source) }
      : {}),
    messages: hydrated.messages.map((message) => ({
      ...message,
      sortIndex: sourceMessages.get(message.id)?.sortIndex
    })),
    isPending: source.isPending,
    pendingRetryable: source.pendingRetryable,
    firstPromptDraft: source.firstPromptDraft,
    pendingBindingSessionId: source.pendingBindingSessionId,
    pendingDiagnosticSessionId: source.pendingDiagnosticSessionId,
    wslSetup: source.wslSetup,
    needsStartupRecovery: source.needsStartupRecovery,
    interrupted: source.interrupted ?? hydrated.interrupted,
    fixLoopActive: source.fixLoopActive,
    compacting: source.compacting,
    agentStatus: source.agentStatus,
    awaitingFirstAgentOutput: source.awaitingFirstAgentOutput,
    agentPromptInFlight: source.agentPromptInFlight,
    activeRunRuntimeSegmentId: source.activeRunRuntimeSegmentId,
    branchContextResetRequired:
      source.branchContextResetRequired || hydrated.branchContextResetRequired,
    specialistSwitchResetRequired: source.specialistSwitchResetRequired,
    elicitationHistoryReplayRequestId: source.elicitationHistoryReplayRequestId,
    elicitationEditDrafts: Object.fromEntries(
      Object.entries(source.elicitationEditDrafts ?? {}).filter(([id, draft]) => {
        const activity =
          hydrated.activities?.find((item) => item.id === id) ??
          hydrated.conversationGraph?.activities.find((item) => item.id === id)
        // A live request can precede its activity. The runtime clears it when the request leaves.
        if (!activity?.elicitation && source.liveInteractionState?.elicitation) {
          return (
            !source.activities?.some((item) => item.id === id && item.elicitation) &&
            !source.conversationGraph?.activities.some((item) => item.id === id && item.elicitation)
          )
        }
        return (
          activity?.elicitation?.state === 'pending' &&
          (!activity.elicitation.durable ||
            activity.elicitation.durable.requestId === draft.requestId)
        )
      })
    ),
    branchSwitchBlocked: source.branchSwitchBlocked,
    conversationGraphSyncBlocked: source.conversationGraphSyncBlocked,
    pendingContextReplayMessageId: source.pendingContextReplayMessageId,
    interactionState:
      source.contentLoaded === false ? hydrated.interactionState : source.interactionState,
    liveInteractionState: source.liveInteractionState,
    // Recompute durable Attention from the fresh save receipt so a successful
    // newer turn clears the previous turn's badge. Keep only the local graph-sync
    // problem from the source projection; it is intentionally renderer-scoped.
    attention: projectSessionAttention({
      latestVisibleTurn: hydrated.attention?.turn,
      recordProblems: [
        ...(hydrated.attention?.recordProblems ?? []),
        ...(source.conversationGraphSyncBlocked ? (['conversation-graph-sync'] as const) : [])
      ]
    })
  }
}

const projectDurablePlanAuthority = (
  current: ChatSession,
  durable: PersistedChatSession
): ChatSession => {
  const incomingRevision = durable.runtimeContext?.revision
  const currentRevision = current.runtimeContext?.revision
  const hasPlanAuthority =
    durable.runtimeContext?.plan !== undefined || current.runtimeContext?.plan !== undefined
  if (
    !hasPlanAuthority ||
    incomingRevision === undefined ||
    (currentRevision !== undefined && incomingRevision < currentRevision)
  ) {
    return current
  }

  const interactionState = {
    ...inferSessionInteractionState(current),
    plan: durable.runtimeContext?.plan?.approval === 'pending'
  }
  const status = current.compacting
    ? current.status
    : resolveSessionInteractionStatus(
        { ...current, runtimeContext: durable.runtimeContext },
        interactionState,
        current.liveInteractionState?.presentationOnly !== true
      )
  return {
    ...current,
    status,
    interactionState,
    runtimeContext: durable.runtimeContext,
    activePlanProjection: matchesPersistedPlanProjection(current.activePlanProjection, durable)
      ? current.activePlanProjection
      : retainRuntimePlanProjection(current, durable),
    updatedAt: Math.max(current.updatedAt, durable.updatedAt)
  }
}

const projectDelegationPolicyAuthority = (
  current: ChatSession,
  authority: PersistedChatSession
): ChatSession | undefined => {
  const metadata = projectSessionMetadataAuthority(current, authority)
  if (sessionRevision(authority) < sessionRevision(current)) {
    return metadata === current ? undefined : metadata
  }

  return {
    ...metadata,
    revision: sessionRevision(authority),
    delegationPolicy: normalizeDelegationPolicy(authority.delegationPolicy),
    delegationPolicyAuthorityPending: undefined,
    updatedAt: Math.max(current.updatedAt, authority.updatedAt)
  }
}

export const createSessionPersistenceOwner = <State extends SessionStoreData>(
  set: StoreApi<State>['setState']
): SessionPersistenceActions => ({
  applyDelegationPolicyAuthority: (session) => {
    set((state) => {
      const current = state.sessions.find((candidate) => candidate.id === session.id)
      if (!current) {
        const hydrated = hydrateSession(session)
        markExternallyHydratedSession(hydrated, session)
        return {
          sessions: [hydrated, ...state.sessions].sort(
            (left, right) => right.updatedAt - left.updatedAt
          )
        } as Partial<State>
      }

      const projected = projectDelegationPolicyAuthority(current, session)
      if (!projected) return state

      markExternallyHydratedSession(projected, session)
      return {
        sessions: state.sessions.map((candidate) =>
          candidate.id === session.id ? projected : candidate
        )
      } as Partial<State>
    })
  },

  hydrateSessions: (sessions, manifest, selection) => {
    const hydrated = [...sessions]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((session) => {
        const hydrated = hydrateSession(session)
        markExternallyHydratedSession(hydrated, session)
        return hydrated
      })
    const hasExplicitSelection = selection !== undefined
    const requestedSelection = hasExplicitSelection ? selection.sessionId : manifest?.lastSessionId
    const selectedSessionId = hydrated.some((session) => session.id === requestedSelection)
      ? requestedSelection
      : hasExplicitSelection
        ? undefined
        : hydrated[0]?.id

    set({ sessions: hydrated, selectedSessionId } as Partial<State>)
  },

  hydrateSessionSummaries: (
    summaries,
    selected,
    manifest,
    selection,
    preserveLiveState = false
  ) => {
    const selectedById = selected ? new Map([[selected.id, selected]]) : new Map()
    set((state) => {
      const currentById = new Map(state.sessions.map((session) => [session.id, session]))
      const hydrated = [...summaries]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map((summary) => {
          const authority = selectedById.get(summary.id)
          if (authority) {
            const hydrated = hydrateSession(authority)
            if (summary.wslSetup) hydrated.wslSetup = true
            markExternallyHydratedSession(hydrated, authority)
            return hydrated
          }
          const summarySession = hydrateSessionSummary(summary)
          const current = preserveLiveState ? currentById.get(summary.id) : undefined
          return current
            ? replaceIdleSessionWithNewerSummary(summarySession, current)
            : summarySession
        })
      const hasExplicitSelection = selection !== undefined
      const requestedSelection = hasExplicitSelection
        ? selection.sessionId
        : manifest?.lastSessionId
      const selectedSessionId = hydrated.some((session) => session.id === requestedSelection)
        ? requestedSelection
        : hasExplicitSelection
          ? undefined
          : hydrated[0]?.id
      return { sessions: hydrated, selectedSessionId } as Partial<State>
    })
  },

  upsertPersistedSession: (session) => {
    acknowledgeSessionConversationCommands(session)
    set((state) => {
      const existing = state.sessions.find((candidate) => candidate.id === session.id)
      if (existing?.contentLoaded === false) {
        const loaded = withTransientSessionState(session, existing)
        const archive = projectSessionMetadataAuthority(existing, session)
        const incomingIsNewer = sessionRevision(session) > sessionRevision(existing)
        const hydrated: ChatSession = {
          ...loaded,
          number: existing.number ?? loaded.number,
          title: !incomingIsNewer || existing.unsavedTitle ? existing.title : loaded.title,
          pinned: incomingIsNewer ? loaded.pinned : existing.pinned,
          archivedAt: archive.archivedAt,
          revision: Math.max(existing.revision ?? 0, loaded.revision ?? 0),
          filesRevision: Math.max(existing.filesRevision ?? 0, loaded.filesRevision ?? 0),
          updatedAt: Math.max(existing.updatedAt, loaded.updatedAt),
          ...(existing.wslSetup ? { wslSetup: true } : {}),
          ...(existing.unsavedTitle ? { unsavedTitle: true } : {})
        }
        markExternallyHydratedSession(hydrated, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? hydrated : candidate
          ),
          streamingMessages: pruneStreamingMessageContent(
            state.streamingMessages,
            session.id,
            new Set(hydrated.messages.map((message) => message.id))
          )
        } as Partial<State>
      }
      const incomingSessionRevision = sessionRevision(session)
      const existingSessionRevision = existing ? sessionRevision(existing) : -1
      if (
        existing &&
        (existingSessionRevision > incomingSessionRevision ||
          (existingSessionRevision === incomingSessionRevision &&
            existing.updatedAt >= session.updatedAt))
      ) {
        const incomingRuntimeRevision = session.runtimeContext?.revision ?? -1
        const existingRuntimeRevision = existing.runtimeContext?.revision ?? -1
        const runtimeAdvanced = incomingRuntimeRevision > existingRuntimeRevision
        const sameTimestamp = existing.updatedAt === session.updatedAt
        const runtimeIdentityMerge =
          sameTimestamp && incomingRuntimeRevision === existingRuntimeRevision
        const filesAdvanced = (session.filesRevision ?? 0) > (existing.filesRevision ?? 0)
        const fileIdentityMerge =
          sameTimestamp && (session.filesRevision ?? 0) === (existing.filesRevision ?? 0)
        const archive = projectSessionMetadataAuthority(existing, session)
        const metadataChanged =
          existing.archivedAt !== archive.archivedAt ||
          existing.branchContextResetRequired !== archive.branchContextResetRequired
        const flat = sameTimestamp
          ? mergeDurableUploadProjection(existing.messages, existing.messages, session.messages)
          : { messages: existing.messages, changed: false }
        if (
          !runtimeAdvanced &&
          !runtimeIdentityMerge &&
          !filesAdvanced &&
          !fileIdentityMerge &&
          !metadataChanged &&
          !flat.changed
        ) {
          return state
        }
        const artifactsById = new Map(
          [
            ...(existing.artifacts ?? []),
            ...(retainArtifactPublication(session.artifacts, existing) ?? [])
          ].map((artifact) => [artifact.id, artifact])
        )
        const projected: ChatSession = {
          ...archive,
          messages: flat.messages,
          ...(runtimeAdvanced || runtimeIdentityMerge
            ? mergePersistedRuntimeIdentityProjection(existing, session, {
                // A continuation removes completedAt without changing the Frame's createdAt, so
                // runtime revision—not Frame timestamps—owns lifecycle.
                incomingOwnsFrameConflicts: runtimeAdvanced,
                // A delayed delegated completion can advance its own runtime revision without
                // owning newer root-session state such as Reading context.
                incomingOwnsRuntimeContext: !(
                  existing.updatedAt > session.updatedAt && session.runtimeContext?.delegatedWork
                )
              })
            : {}),
          ...(filesAdvanced || fileIdentityMerge
            ? {
                filesRevision: Math.max(existing.filesRevision ?? 0, session.filesRevision ?? 0),
                artifacts: [...artifactsById.values()]
              }
            : {})
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      const incomingProjection =
        existing &&
        (incomingSessionRevision > existingSessionRevision ||
          (incomingSessionRevision === existingSessionRevision &&
            session.updatedAt > existing.updatedAt))
          ? mergeNewerPersistedSessionByIdentity(existing, session)
          : session
      const hydratedSession = existing
        ? withTransientSessionState(incomingProjection, existing)
        : hydrateSession(session)
      const currentPlanProjection = matchesPersistedPlanProjection(
        existing?.activePlanProjection,
        incomingProjection
      )
        ? { activePlanProjection: existing.activePlanProjection }
        : {}
      const retainedPlanHistory =
        !hydratedSession.planHistoryProjections && existing?.planHistoryProjections
          ? { planHistoryProjections: existing.planHistoryProjections }
          : {}
      const unsavedLocalTitle =
        existing?.unsavedTitle === true && existing.title !== session.title
          ? { title: existing.title, unsavedTitle: true as const }
          : {}
      // A newer idle snapshot may have been captured before this client's prompt was appended.
      // Its missing prompt cannot acknowledge or cancel that local run. Check the complete graph,
      // since a terminal snapshot can acknowledge the prompt while displaying a different Branch.
      const unacknowledgedRun =
        existing?.status === 'running' &&
        existing.activeRun &&
        session.status === 'idle' &&
        !session.archivedAt &&
        !(session.conversationGraph?.messages ?? session.messages).some(
          (message) => message.id === existing.activeRun?.promptMessageId
        )
          ? { activeRun: existing.activeRun, status: existing.status }
          : {}
      const hydratedWithTransientState = {
        ...hydratedSession,
        archivedAt: existing
          ? projectSessionMetadataAuthority(existing, session).archivedAt
          : session.archivedAt,
        ...retainedPlanHistory,
        ...currentPlanProjection,
        ...unsavedLocalTitle,
        ...unacknowledgedRun
      }
      markExternallyHydratedSession(hydratedWithTransientState, session)
      const nextSessions = [
        hydratedWithTransientState,
        ...state.sessions.filter((candidate) => candidate.id !== session.id)
      ].sort((left, right) => right.updatedAt - left.updatedAt)

      return {
        sessions: nextSessions,
        streamingMessages: pruneStreamingMessageContent(
          state.streamingMessages,
          session.id,
          new Set(hydratedWithTransientState.messages.map((message) => message.id))
        )
      } as Partial<State>
    })
  },

  applyDurableSessionProjection: ({ source, session, mode = 'merge-upload-identities' }) => {
    set((state) => {
      const current = state.sessions.find((candidate) => candidate.id === session.id)
      if (!current) return state
      if (mode === 'prompt-rollback-authority') {
        if (sessionRevision(session) < sessionRevision(current)) return state
        acknowledgeSessionConversationCommands(session)
        let authority = session
        const pending = pendingSessionConversationCommands(session.id)
        if (pending.length) {
          try {
            authority = applySessionConversationCommands(authority, pending)
          } catch (error) {
            // Main already committed this rollback. Keeping the pre-rollback projection would leave
            // a ghost prompt and run, so adopt Main's authority and drop only the commands that
            // cannot replay on it from this projection; they stay queued for their own outcome.
            console.warn(
              'Pending conversation commands could not replay on the rollback authority',
              error
            )
            for (const command of pending) {
              try {
                authority = applySessionConversationCommands(authority, [command])
              } catch {
                // This command conflicts with committed authority and is not projected.
              }
            }
          }
        }
        // This response is Main's narrow conditional rollback, not a renderer baseline snapshot.
        // Replay unrelated pending commands, but never union the removed optimistic identities back.
        const localBranch = current.conversationGraph?.frames.find(
          (frame) => frame.id === current.conversationGraph?.rootFrameId
        )?.activeBranchId
        if (
          localBranch &&
          authority.conversationGraph?.branches.some((branch) => branch.id === localBranch)
        ) {
          authority = {
            ...authority,
            conversationGraph: activateConversationBranch(authority.conversationGraph, localBranch)
          }
        }
        const projected = withTransientSessionState(authority, current)
        projected.interrupted = hydrateSession(authority).interrupted
        // A rejected continuation can leave its transient segment pointing outside the
        // restored graph. Keep it only for the same live run and its owning frame.
        if (
          !projected.activeRun ||
          projected.activeRun.promptMessageId !== current.activeRun?.promptMessageId ||
          projected.activeRun.startedAt !== current.activeRun.startedAt ||
          !projected.conversationGraph?.runtimeSegments.some(
            (segment) =>
              segment.id === projected.activeRunRuntimeSegmentId &&
              segment.agentFrameId === projected.conversationGraph?.activeFrameId
          )
        ) {
          projected.activeRunRuntimeSegmentId = undefined
        }
        projected.branchContextResetRequired = authority.branchContextResetRequired
        projected.agentStatus = undefined
        projected.awaitingFirstAgentOutput = undefined
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          ),
          streamingMessages: pruneStreamingMessageContent(
            state.streamingMessages,
            session.id,
            new Set(projected.messages.map(({ id }) => id))
          )
        } as Partial<State>
      }
      if (mode === 'runtime-transcript-authority') {
        // Main lifecycle delivery can trail a direct command/save receipt. Once the live store has
        // observed a newer durable revision, an older transcript projection cannot replace it.
        if (sessionRevision(session) < sessionRevision(current)) return state
        acknowledgeSessionConversationCommands(session)
        const pending = pendingSessionConversationCommands(session.id)
        let authority = session
        if (pending.length > 0) {
          try {
            authority = applySessionConversationCommands(session, pending)
          } catch {
            // An out-of-order lifecycle receipt can predate a command already acknowledged by a
            // newer response. Keep the live projection until a receipt containing its prerequisite
            // graph arrives; replaying a snapshot merge would discard the pending user intent.
            return state
          }
        }
        // Main owns the transcript contents, while Branch selection remains window-local until
        // this client explicitly navigates. Merge every durable identity without replacing the
        // root Branch currently holding an editor or composer draft.
        const projected = withTransientSessionState(
          mergeNewerPersistedSessionByIdentity(current, authority),
          current
        )
        // Recovery aliases follow Main's committed state, including a successful attach with no
        // eligible user anchor. Retaining this renderer-only flag would leave Resume visible.
        projected.interrupted = hydrateSession(authority).interrupted
        if (!authority.activeRun) {
          projected.agentStatus = undefined
          projected.awaitingFirstAgentOutput = undefined
          projected.agentPromptInFlight = undefined
        }
        // Main can persist a delta before its live event is delivered. Once the graph
        // covers the last local event, replay will skip that delta. Drop the stale
        // slice so the next append starts from the committed text.
        const pendingMessageIds = new Set<string>()
        for (const message of projected.messages) {
          const last = state.streamingMessages[message.id]?.eventIds.at(-1)
          if (last && !message.eventIds.includes(last)) pendingMessageIds.add(message.id)
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          ),
          streamingMessages: pruneStreamingMessageContent(
            state.streamingMessages,
            session.id,
            pendingMessageIds
          )
        } as Partial<State>
      }

      acknowledgeSessionConversationCommands(session)
      let archive = projectSessionMetadataAuthority(current, session)
      if (
        (mode === 'merge-upload-identities' || mode === 'replace-persisted-if-current') &&
        source.branchContextResetRequired &&
        !current.branchContextResetRequired &&
        archive.branchContextResetRequired
      ) {
        // This save predates the completed reset; its acknowledgement cannot undo that clear.
        archive = { ...archive, branchContextResetRequired: undefined }
      }

      if (
        (mode === 'permission-authority' || mode === 'runtime-context-authority') &&
        current.runtimeContext?.revision !== undefined &&
        session.runtimeContext?.revision !== undefined &&
        session.runtimeContext.revision < current.runtimeContext.revision
      ) {
        if (archive === current) return state
        markExternallyHydratedSession(archive, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? archive : candidate
          )
        } as Partial<State>
      }

      if (mode === 'archive-authority') {
        const projected = archive
        if (projected === current) return state
        const previousAuthority = externallyHydratedSessionAuthorities.get(current)
        if (previousAuthority) {
          // Refreshing archive metadata is not a local edit. Preserve dirty sessions as dirty,
          // and do not let a delayed receipt replace a newer persistence acknowledgement.
          markExternallyHydratedSession(
            projected,
            sessionRevision(previousAuthority) > sessionRevision(session)
              ? previousAuthority
              : session
          )
        }
        return {
          sessions: state.sessions.map((candidate) =>
            candidate === current ? projected : candidate
          )
        } as Partial<State>
      }

      if (mode === 'compute-host-access-authority') {
        if (sessionRevision(session) < sessionRevision(current)) {
          if (archive === current) return state
          return {
            sessions: state.sessions.map((candidate) =>
              candidate === current ? archive : candidate
            )
          } as Partial<State>
        }
        const projected: ChatSession = {
          ...archive,
          revision: Math.max(sessionRevision(current), sessionRevision(session)),
          updatedAt: Math.max(current.updatedAt, session.updatedAt)
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      if (mode === 'session-details-authority') {
        const projected = sessionDetails.projectSessionDetailsAuthority(archive, session)
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      if (mode === 'permission-authority') {
        const permissionPending =
          (current.liveInteractionState?.presentationOnly !== true &&
            current.liveInteractionState?.permission === true) ||
          session.runtimeContext?.permission?.state === 'pending' ||
          hasPendingSandboxNetworkApproval(session)
        const interactionState = {
          ...inferSessionInteractionState(current),
          permission: permissionPending
        }
        const status = resolveSessionInteractionStatus(
          { ...current, runtimeContext: session.runtimeContext },
          interactionState,
          current.liveInteractionState?.presentationOnly !== true
        )
        const projected: ChatSession = {
          ...archive,
          revision: Math.max(sessionRevision(current), sessionRevision(session)),
          status,
          interactionState,
          runtimeContext: session.runtimeContext,
          // Permission snapshots do not own the Session Plan. They commonly arrive while
          // step progress is being written and omit runtimeContext.plan; deriving the Plan
          // from that partial snapshot would briefly clear the Composer progress chip.
          activePlanProjection: current.activePlanProjection,
          updatedAt: Math.max(current.updatedAt, session.updatedAt)
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      if (mode === 'runtime-context-authority') {
        const incomingRevision = session.runtimeContext?.revision

        const activePlanProjection = matchesPersistedPlanProjection(
          current.activePlanProjection,
          session
        )
          ? current.activePlanProjection
          : retainRuntimePlanProjection(current, session)
        const projectionIsNewer =
          activePlanProjection !== undefined &&
          incomingRevision !== undefined &&
          activePlanProjection.revision > incomingRevision
        const interactionState = {
          ...inferSessionInteractionState(current),
          permission:
            (current.liveInteractionState?.presentationOnly !== true &&
              current.liveInteractionState?.permission === true) ||
            session.runtimeContext?.permission?.state === 'pending' ||
            hasPendingSandboxNetworkApproval(session),
          plan: projectionIsNewer
            ? activePlanProjection.approval === 'pending'
            : session.runtimeContext?.plan?.approval === 'pending'
        }
        const status = current.compacting
          ? current.status
          : resolveSessionInteractionStatus(
              { ...current, runtimeContext: session.runtimeContext },
              interactionState,
              current.liveInteractionState?.presentationOnly !== true
            )
        const projected: ChatSession = {
          ...archive,
          ...mergeRuntimeConversationAuthority(current, session),
          revision: Math.max(sessionRevision(current), sessionRevision(session)),
          status,
          interactionState,
          runtimeContext: session.runtimeContext,
          activePlanProjection,
          planHistoryProjections: projectRuntimePlanHistoryAuthority(session),
          updatedAt: Math.max(current.updatedAt, session.updatedAt)
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      if (mode === 'delegated-authority') {
        const authority = mergeDelegatedWorkAuthorityProjection(current, session)
        const projected: ChatSession = {
          ...archive,
          ...authority,
          revision: Math.max(sessionRevision(current), sessionRevision(session))
        }
        markExternallyHydratedSession(projected, session)
        return {
          sessions: state.sessions.map((candidate) =>
            candidate.id === session.id ? projected : candidate
          )
        } as Partial<State>
      }

      const preserveLocalBranch =
        mode === 'merge-upload-identities' &&
        current.conversationGraph &&
        session.conversationGraph &&
        current.conversationGraph.frames.find(
          (frame) => frame.id === current.conversationGraph?.rootFrameId
        )?.activeBranchId !==
          session.conversationGraph.frames.find(
            (frame) => frame.id === session.conversationGraph?.rootFrameId
          )?.activeBranchId
      let projected: ChatSession
      if (current === source && mode === 'replace-persisted-if-current') {
        projected = withTransientSessionState(session, current)
      } else if (
        current !== source &&
        externallyHydratedSessionAuthorities.has(current) &&
        sessionRevision(session) >= sessionRevision(current)
      ) {
        // A Task snapshot can arrive while a renderer save is queued. Its newer
        // receipt must reconcile the conversation too, not just its revision.
        const merged = withTransientSessionState(
          mergeNewerPersistedSessionByIdentity(current, session),
          current
        )
        projected = projectDurablePlanAuthority(
          {
            ...current,
            messages: merged.messages,
            activities: merged.activities,
            activityGroups: merged.activityGroups,
            conversationGraph: merged.conversationGraph
          },
          session
        )
      } else if (current === source && !preserveLocalBranch) {
        const flat = mergeDurableUploadProjection(
          source.messages,
          source.messages,
          session.messages
        )
        const graph = source.conversationGraph
          ? mergeDurableUploadProjection(
              source.conversationGraph.messages,
              source.conversationGraph.messages,
              session.conversationGraph?.messages ?? session.messages
            )
          : undefined
        const authorityProjected = projectDurablePlanAuthority(current, session)
        if (
          !flat.changed &&
          !graph?.changed &&
          authorityProjected === current &&
          archive === current &&
          sessionRevision(session) <= sessionRevision(current)
        )
          return state
        projected =
          flat.changed || graph?.changed
            ? projectDurablePlanAuthority(withTransientSessionState(session, current), session)
            : authorityProjected
      } else {
        const flat = mergeDurableUploadProjection(
          current.messages,
          source.messages,
          session.messages
        )
        const graph = current.conversationGraph
          ? mergeDurableUploadProjection(
              current.conversationGraph.messages,
              source.conversationGraph?.messages ?? source.messages,
              session.conversationGraph?.messages ?? session.messages
            )
          : undefined
        const merged: ChatSession = {
          ...current,
          messages: flat.messages,
          ...(graph?.changed
            ? {
                conversationGraph: {
                  ...current.conversationGraph!,
                  messages: graph.messages
                }
              }
            : {})
        }
        projected = projectDurablePlanAuthority(merged, session)
        if (
          !flat.changed &&
          !graph?.changed &&
          projected === merged &&
          sessionRevision(session) <= sessionRevision(current)
        ) {
          const acknowledged = sessionDetails.withAcknowledgedUnsavedTitle(archive, session)
          if (acknowledged === current) return state
          markExternallyHydratedSession(acknowledged, session)
          return {
            sessions: state.sessions.map((candidate) =>
              candidate.id === session.id ? acknowledged : candidate
            )
          } as Partial<State>
        }
      }

      // A current save acknowledgement must not replace the dispatch's in-memory run owner.
      // Source identity prevents an old receipt from reclaiming a rearmed Message, even when
      // two attempts have the same timestamp. Changed durable run fields still take effect.
      if (
        current === source &&
        current.activeRun &&
        projected.activeRun?.promptMessageId === current.activeRun.promptMessageId &&
        projected.activeRun.startedAt === current.activeRun.startedAt
      ) {
        projected = { ...projected, activeRun: current.activeRun }
      }

      projected = sessionDetails.withAcknowledgedUnsavedTitle(
        {
          ...projected,
          archivedAt: archive.archivedAt,
          enabledComputeHosts: archive.enabledComputeHosts,
          selectedComputeHosts: archive.selectedComputeHosts,
          computeConcurrencyLimit: archive.computeConcurrencyLimit,
          branchContextResetRequired: archive.branchContextResetRequired,
          // Whole-Session saves and continuation acknowledgements do not own Delegation policy.
          // Keep the last dedicated mutation result even when a later ordinary projection carries
          // a newer Session revision from unrelated running activity.
          delegationPolicy: current.delegationPolicy,
          delegationPolicyAuthorityPending: current.delegationPolicyAuthorityPending,
          revision: Math.max(
            sessionRevision(current),
            sessionRevision(projected),
            sessionRevision(session)
          )
        },
        session
      )
      markExternallyHydratedSession(projected, session)
      return {
        sessions: state.sessions.map((candidate) =>
          candidate.id === session.id ? projected : candidate
        )
      } as Partial<State>
    })
  }
})

export const isExternallyHydratedSession = (session: ChatSession): boolean =>
  externallyHydratedSessionAuthorities.has(session)

export const getExternallyHydratedSessionAuthority = (
  session: ChatSession
): PersistedChatSession | undefined => externallyHydratedSessionAuthorities.get(session)
