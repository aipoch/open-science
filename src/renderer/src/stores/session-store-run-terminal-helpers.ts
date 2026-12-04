import { classifyFailure } from '../../../shared/failure/classify'
import type { ClassifiedFailure } from '../../../shared/failure/contract'
import type { TeamTurnBilling } from '../../../shared/team'
import { MAX_ACP_RUNTIME_EVENTS, sanitizeAcpContextWindowSample } from '../../../shared/acp'
import type {
  AcpContextWindowSample,
  AcpModelCallUsage,
  AcpTurnTokenUsage
} from '../../../shared/acp-usage-contract'
import type {
  PersistedActivityGroup,
  PersistedChatSession,
  PersistedSessionResumeRecovery
} from '../../../shared/session-persistence'
import { retainRecentSessionEventIds } from '../../../shared/session-persistence'
import type { ChatMessage, ChatSession, ToolActivity } from './session-store-contract'
import {
  projectLiveSessionInteractionState,
  projectSessionInteractionState
} from './session-store-interaction-state'
import { synchronizeSessionGraph } from './session-store-message-graph-helpers'
import {
  completeOpenActivities,
  completeOpenActivityGroups,
  failOpenActivities
} from './session-store-run-activity-helpers'

const ARTIFACT_ERROR_PREFIX = 'Generated file finalization failed'
const TERMINAL_ARTIFACT_ERROR_PREFIX = 'Generated file finalization cannot be retried'
export const isArtifactFinalizationError = (error: string | undefined): boolean =>
  error?.startsWith(ARTIFACT_ERROR_PREFIX) === true ||
  error?.startsWith(TERMINAL_ARTIFACT_ERROR_PREFIX) === true
export const isRetryableArtifactFinalizationError = (error: string | undefined): boolean =>
  error?.startsWith(ARTIFACT_ERROR_PREFIX) ?? false
const CONVERSATION_GRAPH_SYNC_ERROR =
  'Conversation history could not be finalized safely. Restart the app to restore the last saved conversation state, then report this issue.'

export type RunTerminalContextWindowSample = Omit<AcpContextWindowSample, 'runtimeSegmentId'>

const CLEARED_AGENT_RUN_STATE = {
  activeRun: undefined,
  activeRunRuntimeSegmentId: undefined,
  agentStatus: undefined,
  awaitingFirstAgentOutput: undefined,
  agentPromptInFlight: undefined,
  compacting: undefined,
  interactionState: undefined
} satisfies Pick<
  ChatSession,
  | 'activeRun'
  | 'activeRunRuntimeSegmentId'
  | 'agentStatus'
  | 'awaitingFirstAgentOutput'
  | 'agentPromptInFlight'
  | 'compacting'
  | 'interactionState'
>

const hasPendingPlanReview = (session: ChatSession): boolean =>
  session.activePlanProjection
    ? session.activePlanProjection.lifecycle === 'awaiting_approval' &&
      session.activePlanProjection.approval === 'pending'
    : session.runtimeContext?.plan?.approval === 'pending'

const settleConversationGraphSyncFailure = (
  session: ChatSession,
  input: {
    messages: ChatMessage[]
    activities?: ToolActivity[]
    activityGroups?: PersistedActivityGroup[]
    now: number
    cause: unknown
    runError?: string
  }
): ChatSession => {
  console.error('[session-store] conversation graph synchronization failed', {
    sessionId: session.id,
    cause: input.cause
  })
  return {
    ...session,
    status: 'error',
    ...CLEARED_AGENT_RUN_STATE,
    error: input.runError
      ? `${input.runError}\n\n${CONVERSATION_GRAPH_SYNC_ERROR}`
      : CONVERSATION_GRAPH_SYNC_ERROR,
    failure: classifyFailure({ origin: 'operation', text: CONVERSATION_GRAPH_SYNC_ERROR }),
    messages: input.messages,
    activities: input.activities,
    activityGroups: input.activityGroups,
    conversationGraph: session.conversationGraph,
    conversationGraphSyncBlocked: true,
    updatedAt: input.now
  }
}

const completeStreamingMessages = (
  messages: ChatMessage[],
  promptMessageId: string | undefined,
  turnUsage: AcpTurnTokenUsage | undefined,
  modelCallUsage: readonly AcpModelCallUsage[] | undefined,
  now: number,
  teamTurnBilling?: TeamTurnBilling
): ChatMessage[] => {
  const promptResponses = promptMessageId
    ? messages.filter(
        (message) => message.role === 'agent' && message.responseToMessageId === promptMessageId
      )
    : []
  const usageFooterMessageId = promptResponses.at(-1)?.id
  return messages.map((message) => {
    const completesStream = message.status === 'streaming'
    const ownsTurnUsageFooter = message.id === usageFooterMessageId
    const belongsToPrompt =
      promptMessageId !== undefined &&
      message.role === 'agent' &&
      message.responseToMessageId === promptMessageId
    if (!completesStream && !belongsToPrompt) return message
    const recordsCompletion =
      completesStream ||
      (ownsTurnUsageFooter && message.status === 'complete' && message.completedAt === undefined)
    return {
      ...message,
      ...(belongsToPrompt
        ? {
            turnUsage: undefined,
            turnUsageUnavailable: undefined,
            modelCallUsage: undefined,
            teamTurnBilling: undefined
          }
        : {}),
      ...(completesStream ? { status: 'complete' as const } : {}),
      ...(recordsCompletion ? { completedAt: now } : {}),
      ...(ownsTurnUsageFooter && teamTurnBilling ? { teamTurnBilling } : {}),
      ...(ownsTurnUsageFooter
        ? turnUsage
          ? {
              turnUsage,
              modelCallUsage: modelCallUsage?.map((call) => ({ ...call }))
            }
          : { turnUsageUnavailable: true as const }
        : {}),
      updatedAt: now
    }
  })
}

const failStreamingMessages = (messages: ChatMessage[], now = Date.now()): ChatMessage[] =>
  messages.map((message) =>
    message.status === 'streaming'
      ? {
          ...message,
          status: 'error',
          failedAt: message.failedAt ?? now,
          updatedAt: now
        }
      : message
  )

const compactTerminalMessageEventIds = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((message) =>
    message.status !== 'streaming' && message.eventIds.length > MAX_ACP_RUNTIME_EVENTS
      ? { ...message, eventIds: retainRecentSessionEventIds(message.eventIds) }
      : message
  )

const compactTerminalActivityEventIds = (
  activities: ToolActivity[] | undefined
): ToolActivity[] | undefined =>
  activities?.map((activity) =>
    activity.status !== 'pending' &&
    activity.status !== 'in_progress' &&
    activity.eventIds.length > MAX_ACP_RUNTIME_EVENTS
      ? { ...activity, eventIds: retainRecentSessionEventIds(activity.eventIds) }
      : activity
  )

const appendContextWindowSample = (
  session: ChatSession,
  messages: ChatMessage[],
  promptMessageId: string | undefined,
  sample: RunTerminalContextWindowSample | undefined,
  now: number
): ChatMessage[] => {
  if (!promptMessageId || !sample) return messages
  const runtimeSegmentId =
    session.activeRunRuntimeSegmentId ??
    session.conversationGraph?.messages.find((message) => message.id === promptMessageId)
      ?.runtimeSegmentId
  const sanitized = sanitizeAcpContextWindowSample({
    ...sample,
    ...(runtimeSegmentId ? { runtimeSegmentId } : {})
  })
  if (!sanitized) return messages

  return messages.map((message) => {
    if (
      message.id !== promptMessageId ||
      message.role !== 'user' ||
      message.contextWindowSamples?.some((candidate) => candidate.id === sanitized.id)
    ) {
      return message
    }
    return {
      ...message,
      contextWindowSamples: [...(message.contextWindowSamples ?? []), sanitized],
      updatedAt: Math.max(now, message.updatedAt + 1)
    }
  })
}

export const projectAwaitingFirstAgentOutput = (
  session: ChatSession,
  waiting: boolean
): ChatSession => ({
  ...session,
  awaitingFirstAgentOutput: waiting ? true : undefined
})

export const projectAgentPromptInFlight = (
  session: ChatSession,
  inFlight: boolean
): ChatSession => {
  const agentPromptInFlight = inFlight ? true : undefined
  const status =
    inFlight && session.status === 'idle'
      ? 'running'
      : !inFlight && session.status === 'running' && !session.activeRun
        ? 'idle'
        : session.status
  return session.agentPromptInFlight === agentPromptInFlight && session.status === status
    ? session
    : {
        ...session,
        agentPromptInFlight,
        status,
        ...(status !== session.status ? { updatedAt: Date.now() } : {})
      }
}

export const projectElicitationPending = (
  session: ChatSession,
  pending: boolean,
  liveProjection?: 'writer' | 'observer'
): ChatSession => {
  if (liveProjection)
    return projectLiveSessionInteractionState(
      session,
      { elicitation: pending },
      liveProjection === 'observer'
    )
  return projectSessionInteractionState(session, { elicitation: pending })
}

export const projectPermissionPending = (
  session: ChatSession,
  rearmAuthority = false,
  liveProjection?: 'writer' | 'observer'
): ChatSession => {
  if (liveProjection) {
    return projectLiveSessionInteractionState(
      session,
      { permission: true },
      liveProjection === 'observer'
    )
  }
  const runtimeContext = session.runtimeContext
  const permission = runtimeContext?.permission
  if (rearmAuthority && (!runtimeContext || permission?.state !== 'continuing')) return session
  let nextRuntimeContext = runtimeContext
  if (rearmAuthority && runtimeContext && permission) {
    nextRuntimeContext = { ...runtimeContext, permission: { ...permission, state: 'pending' } }
  }
  return projectSessionInteractionState(
    nextRuntimeContext === runtimeContext
      ? session
      : { ...session, runtimeContext: nextRuntimeContext },
    { permission: true }
  )
}

export const projectPermissionCleared = (
  session: ChatSession,
  authority?: 'continuing' | 'settled',
  requestId?: string,
  liveProjection?: 'writer' | 'observer'
): ChatSession => {
  if (liveProjection) {
    return projectLiveSessionInteractionState(
      session,
      { permission: false },
      liveProjection === 'observer'
    )
  }
  const runtimeContext = session.runtimeContext
  const permission = runtimeContext?.permission
  if (
    authority === 'continuing' &&
    (!runtimeContext ||
      permission?.state !== 'pending' ||
      permission.request.requestId !== requestId)
  ) {
    return session
  }
  let nextRuntimeContext = runtimeContext
  if (authority === 'continuing' && runtimeContext && permission) {
    nextRuntimeContext = { ...runtimeContext, permission: { ...permission, state: 'continuing' } }
  } else if (authority === 'settled' && runtimeContext && permission) {
    const settledRuntimeContext = { ...runtimeContext }
    delete settledRuntimeContext.permission
    nextRuntimeContext = settledRuntimeContext
  }
  return projectSessionInteractionState(
    nextRuntimeContext === runtimeContext
      ? session
      : { ...session, runtimeContext: nextRuntimeContext },
    { permission: false }
  )
}

export const projectArtifactError = (
  session: ChatSession,
  error: string,
  retryable = true,
  eventId?: string
): ChatSession => {
  const artifactErrorEventIds = eventId
    ? [
        ...new Set([
          ...(isArtifactFinalizationError(session.error)
            ? (session.artifactErrorEventIds ?? [])
            : []),
          eventId
        ])
      ]
    : session.artifactErrorEventIds
  return {
    ...session,
    status: 'error',
    error: `${retryable ? ARTIFACT_ERROR_PREFIX : TERMINAL_ARTIFACT_ERROR_PREFIX}: ${error}`,
    failure: classifyFailure({ origin: 'operation', text: error }),
    artifactErrorEventIds,
    updatedAt: Date.now()
  }
}

export const projectArtifactErrorCleared = (
  session: ChatSession,
  eventId?: string
): ChatSession => {
  if (!isArtifactFinalizationError(session.error)) return session
  if (eventId && session.artifactErrorEventIds?.length) {
    if (!session.artifactErrorEventIds.includes(eventId)) return session
    const artifactErrorEventIds = session.artifactErrorEventIds.filter(
      (candidate) => candidate !== eventId
    )
    if (artifactErrorEventIds.length > 0) return { ...session, artifactErrorEventIds }
  }
  return {
    ...session,
    status: session.activeRun ? 'running' : 'idle',
    error: undefined,
    failure: undefined,
    artifactErrorEventIds: undefined,
    updatedAt: Date.now()
  }
}

export const projectFinishedRun = (
  session: ChatSession,
  turnUsage?: AcpTurnTokenUsage,
  promptMessageId?: string,
  contextWindowSample?: RunTerminalContextWindowSample,
  modelCallUsage?: readonly AcpModelCallUsage[],
  teamTurnBilling?: TeamTurnBilling
): ChatSession => {
  const keepArtifactError = isArtifactFinalizationError(session.error)
  const now = Math.max(Date.now(), session.updatedAt + 1)
  const terminalPromptMessageId = promptMessageId ?? session.activeRun?.promptMessageId
  const messages = compactTerminalMessageEventIds(
    appendContextWindowSample(
      session,
      completeStreamingMessages(
        session.messages,
        terminalPromptMessageId,
        turnUsage,
        modelCallUsage,
        now,
        teamTurnBilling
      ),
      terminalPromptMessageId,
      contextWindowSample,
      now
    )
  )
  const activities = compactTerminalActivityEventIds(completeOpenActivities(session.activities))
  const activityGroups = completeOpenActivityGroups(session.activityGroups, now)
  let conversationGraph: NonNullable<PersistedChatSession['conversationGraph']>
  try {
    conversationGraph = synchronizeSessionGraph(
      { ...session, messages, activities, activityGroups },
      messages,
      now
    )
  } catch (cause) {
    return settleConversationGraphSyncFailure(session, {
      messages,
      activities,
      activityGroups,
      now,
      cause
    })
  }
  const planAwaitingApproval = hasPendingPlanReview(session)
  return {
    ...session,
    ...CLEARED_AGENT_RUN_STATE,
    status: keepArtifactError ? 'error' : planAwaitingApproval ? 'waiting-plan-approval' : 'idle',
    error: keepArtifactError ? session.error : undefined,
    failure: keepArtifactError ? session.failure : undefined,
    resumeRecovery: undefined,
    interrupted: undefined,
    messages,
    activities,
    activityGroups,
    conversationGraph,
    conversationGraphSyncBlocked: undefined,
    updatedAt: now
  }
}

export const projectFailedRun = (
  session: ChatSession,
  error: string,
  failure?: ClassifiedFailure,
  promptMessageId = session.activeRun?.promptMessageId,
  contextWindowSample?: RunTerminalContextWindowSample,
  teamTurnBilling?: TeamTurnBilling
): ChatSession => {
  const now = Math.max(Date.now(), session.updatedAt + 1)
  const failedMessages = failStreamingMessages(session.messages, now)
  const messages = compactTerminalMessageEventIds(
    appendContextWindowSample(
      session,
      teamTurnBilling
        ? completeStreamingMessages(
            failedMessages,
            promptMessageId,
            undefined,
            undefined,
            now,
            teamTurnBilling
          )
        : failedMessages,
      promptMessageId,
      contextWindowSample,
      now
    )
  )
  const activities = compactTerminalActivityEventIds(failOpenActivities(session.activities))
  const activityGroups = completeOpenActivityGroups(session.activityGroups, now)
  let conversationGraph: NonNullable<PersistedChatSession['conversationGraph']>
  try {
    conversationGraph = synchronizeSessionGraph(
      { ...session, messages, activities, activityGroups },
      messages,
      now
    )
  } catch (cause) {
    return settleConversationGraphSyncFailure(session, {
      messages,
      activities,
      activityGroups,
      now,
      cause,
      runError: error
    })
  }
  const planAwaitingApproval = hasPendingPlanReview(session)
  return {
    ...session,
    ...CLEARED_AGENT_RUN_STATE,
    status: planAwaitingApproval ? 'waiting-plan-approval' : 'error',
    error: planAwaitingApproval ? undefined : error,
    failure: planAwaitingApproval
      ? undefined
      : (failure ?? classifyFailure({ origin: 'operation', text: error })),
    messages,
    activities,
    activityGroups,
    conversationGraph,
    conversationGraphSyncBlocked: undefined,
    updatedAt: now
  }
}

export const projectAgentStatus = (session: ChatSession, text: string): ChatSession =>
  session.status === 'running' ? { ...session, agentStatus: text } : session

// Compaction is a local command gate; terminal run/message/tool settlement belongs to Main.
export const projectCompactionStarted = (session: ChatSession): ChatSession =>
  session.activeRun || session.compacting ? session : { ...session, compacting: true }

export const projectCompactionFinished = (session: ChatSession): ChatSession =>
  session.compacting ? { ...session, compacting: undefined } : session

export const projectCompactionFailed = (session: ChatSession, error: string): ChatSession =>
  session.compacting && !session.activeRun
    ? {
        ...session,
        status: 'error',
        compacting: undefined,
        error,
        failure: classifyFailure({ origin: 'operation', text: error }),
        updatedAt: Date.now()
      }
    : session

export const projectInterruptedRun = (
  session: ChatSession,
  recoveryCause: PersistedSessionResumeRecovery['cause'],
  error: string,
  promptMessageId = session.activeRun?.promptMessageId,
  contextWindowSample?: RunTerminalContextWindowSample,
  turnUsage?: AcpTurnTokenUsage,
  modelCallUsage?: readonly AcpModelCallUsage[],
  teamTurnBilling?: TeamTurnBilling
): ChatSession => {
  const now = Math.max(Date.now(), session.updatedAt + 1)
  const failedMessages = failStreamingMessages(session.messages, now)
  const messages = compactTerminalMessageEventIds(
    appendContextWindowSample(
      session,
      (turnUsage || teamTurnBilling
        ? completeStreamingMessages(
            failedMessages,
            promptMessageId,
            turnUsage,
            modelCallUsage,
            now,
            teamTurnBilling
          )
        : failedMessages
      ).map((message) =>
        message.id === promptMessageId && message.role === 'user'
          ? { ...message, interrupted: true as const, updatedAt: now }
          : message
      ),
      promptMessageId,
      contextWindowSample,
      now
    )
  )
  const activities = compactTerminalActivityEventIds(failOpenActivities(session.activities))
  const activityGroups = completeOpenActivityGroups(session.activityGroups, now)
  const resumeRecovery = {
    kind: 'resume-required' as const,
    cause: recoveryCause,
    ...(promptMessageId ? { promptMessageId } : {})
  }
  let conversationGraph: NonNullable<PersistedChatSession['conversationGraph']>
  try {
    conversationGraph = synchronizeSessionGraph(
      { ...session, messages, activities, activityGroups },
      messages,
      now
    )
    if (promptMessageId) {
      conversationGraph = {
        ...conversationGraph,
        messages: conversationGraph.messages.map((message) =>
          message.id === promptMessageId && message.role === 'user'
            ? { ...message, interrupted: true, updatedAt: now }
            : message
        )
      }
    }
  } catch (cause) {
    return {
      ...settleConversationGraphSyncFailure(session, {
        messages,
        activities,
        activityGroups,
        now,
        cause,
        runError: error
      }),
      interrupted: true,
      resumeRecovery
    }
  }
  const planAwaitingApproval = hasPendingPlanReview(session)
  return {
    ...session,
    ...CLEARED_AGENT_RUN_STATE,
    status: planAwaitingApproval ? 'waiting-plan-approval' : 'error',
    interrupted: planAwaitingApproval ? undefined : true,
    resumeRecovery: planAwaitingApproval ? undefined : resumeRecovery,
    error: planAwaitingApproval ? undefined : error,
    failure: undefined,
    messages,
    activities,
    activityGroups,
    conversationGraph,
    conversationGraphSyncBlocked: undefined,
    updatedAt: now
  }
}
