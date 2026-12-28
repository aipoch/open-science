import {
  ACP_CONTEXT_COMPACTION_ACTIVITY_TOOL_NAME,
  getAcpRuntimeEventImage,
  getAcpRuntimeEventText,
  normalizeClaudeCodeRefusalText,
  sanitizeAcpContextWindowSample,
  type AcpRuntimeEvent
} from './acp'
import {
  MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE,
  MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE,
  MAX_ACP_SESSION_IMAGE_BYTES
} from './acp-image-contract'
import { getActivityGroupTitleFromToolEvent, isActivityGroupToolEvent } from './activity-groups'
import { artifactCreatedAtMs, type ArtifactFile } from './artifacts'
import {
  projectConversationMessage,
  resolveActiveConversationActivities,
  resolveActiveConversationMessages,
  resolveMessageBranchPath,
  validateConversationGraph,
  type PersistedAgentFrame,
  type PersistedBranchActivity,
  type PersistedBranchActivityGroup,
  type PersistedConversationGraph,
  type PersistedMessageBranch,
  type PersistedMessageNode
} from './conversation-graph'
import { createRuntimeAgentMessageId } from './runtime-message-identity'
import { resolveRuntimeToolActivityId } from './runtime-tool-identity'
import {
  retainPreviousTurnOutcome,
  isInLatestTurn,
  legacySessionStateForOutcome,
  retainRecentSessionEventIds,
  type PersistedArtifact,
  type PersistedChatSession,
  type PersistedToolActivityStatus,
  type TurnOutcome
} from './session-persistence'

export type RuntimeSessionScope = {
  promptMessageId: string
  agentFrameId: string
  messageBranchId: string
  runtimeSegmentId: string
}

// Canonical graph after-images collected where the reducer changes an entity. This is an
// internal persistence hint, not a provider event log or a renderer command contract.
export type RuntimeSessionChanges = {
  readonly messages: readonly PersistedMessageNode[]
  readonly activities: readonly PersistedBranchActivity[]
  readonly activityGroups: readonly PersistedBranchActivityGroup[]
  readonly branches: readonly PersistedMessageBranch[]
  // Actual accepted text chunks, before any persistence batching. A message is omitted when any
  // event in this batch needs content normalization or carries non-text state.
  readonly textEvents?: readonly {
    messageId: string
    eventId: string
    text: string
    timestamp: number
  }[]
}

type RuntimeSessionChangeCollector = {
  messages: Map<string, PersistedMessageNode>
  activities: Map<string, PersistedBranchActivity>
  activityGroups: Map<string, PersistedBranchActivityGroup>
  branches: Map<string, PersistedMessageBranch>
  textEvents: NonNullable<RuntimeSessionChanges['textEvents']>[number][]
  nonTextMessageIds: Set<string>
}

const scopedPath = (
  session: PersistedChatSession,
  scope: RuntimeSessionScope
): {
  graph: PersistedConversationGraph
  frame: PersistedAgentFrame
  branch: PersistedMessageBranch
  path: PersistedMessageNode[]
} => {
  const graph = session.conversationGraph
  if (!graph) throw new Error('Runtime Session projection requires a conversation graph.')
  const frame = graph.frames.find(({ id }) => id === scope.agentFrameId)
  const branch = graph.branches.find(({ id }) => id === scope.messageBranchId)
  const segment = graph.runtimeSegments.find(({ id }) => id === scope.runtimeSegmentId)
  if (!frame || !branch || branch.agentFrameId !== frame.id) {
    throw new Error('Runtime Session scope does not identify one Message Branch.')
  }
  if (!segment || segment.agentFrameId !== frame.id) {
    throw new Error('Runtime Session scope does not identify a Runtime Segment.')
  }
  const path = resolveMessageBranchPath(graph, branch.id)
  if (!path.some(({ id, role }) => id === scope.promptMessageId && role === 'user')) {
    throw new Error('Runtime Session prompt is not on the supplied Message Branch.')
  }
  return { graph, frame, branch, path }
}

const cloneRuntimeSessionScope = (
  input: PersistedChatSession,
  scope: RuntimeSessionScope,
  events: readonly AcpRuntimeEvent[] = []
): PersistedChatSession => {
  const { graph } = scopedPath(input, scope)
  const messageIds = new Set<string>()
  const activityIds = new Set<string>()
  for (const event of events) {
    if (event.kind === 'message' && event.role === 'assistant') {
      messageIds.add(
        createRuntimeAgentMessageId(input.id, event.messageId ?? event.id, scope.promptMessageId)
      )
    } else if ((event.kind === 'tool' || event.kind === 'compaction') && event.toolCallId) {
      activityIds.add(resolveRuntimeToolActivityId(event.toolCallId, scope, graph.activities))
    }
  }
  // Projection mutates only this prompt's responses, activities and groups, plus existing IDs
  // addressed by this batch. In particular, a tool ID can still address an older prompt on the
  // same Branch, and terminal usage spans all Runtime Segments of the current prompt. Keep those
  // existing attribution rules while leaving untouched historical content shared.
  return {
    ...input,
    conversationGraph: {
      ...graph,
      frames: [...graph.frames],
      branches: graph.branches.map((branch) =>
        branch.id === scope.messageBranchId ? { ...branch } : branch
      ),
      messages: graph.messages.map((message) =>
        message.id === scope.promptMessageId ||
        messageIds.has(message.id) ||
        (message.agentFrameId === scope.agentFrameId &&
          message.introducedOnBranchId === scope.messageBranchId &&
          message.role === 'agent' &&
          message.responseToMessageId === scope.promptMessageId)
          ? structuredClone(message)
          : message
      ),
      activities: graph.activities.map((activity) =>
        activity.agentFrameId === scope.agentFrameId &&
        activity.messageBranchId === scope.messageBranchId &&
        (activity.promptMessageId === scope.promptMessageId || activityIds.has(activity.id))
          ? structuredClone(activity)
          : activity
      ),
      activityGroups: graph.activityGroups.map((group) =>
        group.agentFrameId === scope.agentFrameId &&
        group.messageBranchId === scope.messageBranchId &&
        group.promptMessageId === scope.promptMessageId
          ? structuredClone(group)
          : group
      ),
      runtimeSegments: [...graph.runtimeSegments]
    }
  }
}

const appendUnique = (
  current: readonly string[] | undefined,
  values: readonly string[]
): string[] => [...new Set([...(current ?? []), ...values])]

const isTerminal = (status: PersistedToolActivityStatus): boolean =>
  status === 'completed' || status === 'failed'

const toolStatus = (value: string | undefined): PersistedToolActivityStatus | undefined =>
  value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed'
    ? value
    : undefined

const persistedArtifact = (
  artifact: ArtifactFile,
  fallbackCreatedAt: number
): PersistedArtifact => {
  const createdAt = artifactCreatedAtMs(artifact.createdAt) ?? fallbackCreatedAt
  return {
    id: artifact.id,
    kind: 'managed-file',
    path: artifact.path,
    fileUrl: artifact.fileUrl,
    name: artifact.name,
    mimeType: artifact.mimeType,
    size: artifact.size,
    createdAt,
    mtimeMs: artifact.mtimeMs,
    ...(artifact.artifactId ? { artifactId: artifact.artifactId } : {}),
    ...(artifact.versionId ? { versionId: artifact.versionId } : {}),
    ...(artifact.versionNumber === undefined ? {} : { versionNumber: artifact.versionNumber }),
    ...(artifact.checksum ? { sha256: artifact.checksum } : {})
  }
}

const artifactsEqual = (left: PersistedArtifact, right: PersistedArtifact): boolean =>
  left.id === right.id &&
  left.kind === right.kind &&
  left.path === right.path &&
  left.fileUrl === right.fileUrl &&
  left.name === right.name &&
  left.mimeType === right.mimeType &&
  left.size === right.size &&
  left.createdAt === right.createdAt &&
  left.mtimeMs === right.mtimeMs &&
  left.sha256 === right.sha256 &&
  left.artifactId === right.artifactId &&
  left.versionId === right.versionId &&
  left.versionNumber === right.versionNumber

const synchronizeFlatProjection = (session: PersistedChatSession): PersistedChatSession => {
  const graph = session.conversationGraph!
  const messages = resolveActiveConversationMessages(graph).map(projectConversationMessage)
  const activityProjection = resolveActiveConversationActivities(graph)
  return {
    ...session,
    messages,
    activities: activityProjection.activities,
    activityGroups: activityProjection.activityGroups
  }
}

const completeGroups = (
  groups: PersistedBranchActivityGroup[],
  scope: RuntimeSessionScope,
  now: number,
  changes?: RuntimeSessionChangeCollector
): void => {
  for (const group of groups) {
    if (
      group.agentFrameId === scope.agentFrameId &&
      group.messageBranchId === scope.messageBranchId &&
      group.promptMessageId === scope.promptMessageId &&
      group.completedAt === undefined &&
      group.activityIds.length > 0
    ) {
      group.completedAt = now
      group.updatedAt = now
      changes?.activityGroups.set(group.id, group)
    }
  }
}

const terminalContextSample = (
  event: AcpRuntimeEvent,
  scope: RuntimeSessionScope
): ReturnType<typeof sanitizeAcpContextWindowSample> => {
  const terminal = event.terminalContextWindow
  if (!terminal) return undefined
  return sanitizeAcpContextWindowSample({
    id: event.id,
    timestamp: event.timestamp,
    termination: terminal.termination,
    contextWindow: terminal.contextWindow,
    modelStepUsage: terminal.modelStepUsage,
    source: event.kind === 'stop' ? 'stop' : 'error',
    runtimeSegmentId: scope.runtimeSegmentId
  })
}

const terminalize = (
  session: PersistedChatSession,
  scope: RuntimeSessionScope,
  event: AcpRuntimeEvent
): void => {
  const graph = session.conversationGraph!
  const cancelled =
    event.kind === 'stop' &&
    event.text === 'cancelled' &&
    event.interruptionCause !== 'notebook-authority-lost'
  const connectionLost =
    event.kind === 'error' &&
    (event.interruptionCause === 'connection-lost' ||
      event.failure?.reason === 'service/response-interrupted')
  const interrupted =
    connectionLost ||
    event.interruptionCause === 'app-restart' ||
    event.interruptionCause === 'notebook-authority-lost' ||
    event.interruptionCause === 'terminal-commit-failed'
  const failed =
    event.kind === 'error' || cancelled || event.interruptionCause === 'notebook-authority-lost'
  const responses = graph.messages.filter(
    (message) =>
      message.agentFrameId === scope.agentFrameId &&
      message.introducedOnBranchId === scope.messageBranchId &&
      message.role === 'agent' &&
      message.responseToMessageId === scope.promptMessageId
  )
  const usageOwner = responses.at(-1)
  for (const message of responses) {
    if (message.status === 'streaming') {
      message.status = failed ? 'error' : 'complete'
      if (failed) message.failedAt = event.timestamp
      else message.completedAt = event.timestamp
    }
    delete message.turnUsage
    delete message.turnUsageUnavailable
    delete message.modelCallUsage
    delete message.teamTurnBilling
    if (message === usageOwner) {
      if (event.teamTurnBilling) message.teamTurnBilling = structuredClone(event.teamTurnBilling)
      if (event.turnUsage) {
        message.turnUsage = structuredClone(event.turnUsage)
        message.modelCallUsage = event.modelCallUsage?.map((usage) => structuredClone(usage))
      } else {
        message.turnUsageUnavailable = true
      }
    }
    message.eventIds = retainRecentSessionEventIds(message.eventIds)
    message.updatedAt = Math.max(message.updatedAt, event.timestamp)
  }
  const prompt = graph.messages.find(({ id }) => id === scope.promptMessageId)
  const sample = terminalContextSample(event, scope)
  if (prompt && sample && !prompt.contextWindowSamples?.some(({ id }) => id === sample.id)) {
    prompt.contextWindowSamples = [...(prompt.contextWindowSamples ?? []), sample]
    prompt.updatedAt = Math.max(prompt.updatedAt, event.timestamp)
  }
  if ((cancelled || interrupted) && prompt) prompt.interrupted = true
  const pendingPermission = session.runtimeContext?.permission
  for (const activity of graph.activities) {
    if (
      activity.agentFrameId === scope.agentFrameId &&
      activity.messageBranchId === scope.messageBranchId &&
      activity.promptMessageId === scope.promptMessageId &&
      !isTerminal(activity.status)
    ) {
      // A durable MCP approval still owns this invocation after the provider Attempt ends.
      // Its decision/continuation, rather than an old stop, settles the tool activity.
      if (
        pendingPermission?.state === 'pending' &&
        pendingPermission.request.isMcp === true &&
        pendingPermission.request.sessionId === session.id &&
        pendingPermission.originatingPromptMessageId === scope.promptMessageId &&
        pendingPermission.request.toolCallId === activity.id
      )
        continue
      activity.status = failed ? 'failed' : 'completed'
      activity.updatedAt = event.timestamp
      activity.eventIds = retainRecentSessionEventIds(activity.eventIds)
    }
  }
  completeGroups(graph.activityGroups, scope, event.timestamp)
  if (
    session.activeRun?.promptMessageId === scope.promptMessageId ||
    (event.artifactFailure &&
      !session.activeRun &&
      (session.runtimeTranscriptLastRun?.promptMessageId === scope.promptMessageId ||
        isInLatestTurn(resolveActiveConversationMessages(graph), scope.promptMessageId)))
  ) {
    const permissionPending = session.runtimeContext?.permission?.state === 'pending'
    const elicitationPending = graph.activities.some(
      (activity) =>
        activity.agentFrameId === scope.agentFrameId &&
        activity.messageBranchId === scope.messageBranchId &&
        activity.promptMessageId === scope.promptMessageId &&
        activity.elicitation?.state === 'pending' &&
        activity.elicitation.durable?.kind === 'agent-user-choice'
    )
    const planPending = session.runtimeContext?.plan?.approval === 'pending'
    const blocked = permissionPending || elicitationPending || planPending
    const outcome: TurnOutcome = cancelled
      ? { kind: 'cancelled', settledAt: event.timestamp, recovery: 'resume' }
      : interrupted
        ? {
            kind: 'interrupted',
            settledAt: event.timestamp,
            cause: event.interruptionCause ?? 'connection-lost',
            error: event.text || event.title,
            failure: event.failure,
            recovery: 'resume'
          }
        : failed
          ? {
              kind: 'failed',
              ...(event.execution ? { execution: event.execution } : {}),
              settledAt: event.timestamp,
              error: event.text || event.title,
              failure: event.failure,
              ...(event.artifactFailure &&
              responses.some((response) =>
                response.artifactIds?.some((id) => {
                  const artifact = session.artifacts?.find((candidate) => candidate.id === id)
                  if (!artifact || artifact.kind !== 'managed-file') return false
                  const segments = artifact.path.split(/[\\/]+/u)
                  return Boolean(artifact.versionId) || segments.at(-3) === '.pending'
                })
              )
                ? { recovery: 'retry-artifact-publication' as const }
                : {})
            }
          : { kind: 'completed', settledAt: event.timestamp }
    if (prompt && !blocked) {
      retainPreviousTurnOutcome(prompt)
      prompt.turnOutcome = outcome
      if (outcome.kind === 'completed' || outcome.kind === 'failed') delete prompt.interrupted
    }
    session.activeRun = undefined
    if (blocked) {
      session.status = permissionPending
        ? 'waiting-permission'
        : elicitationPending
          ? 'waiting-for-user'
          : 'waiting-plan-approval'
      session.error = undefined
      session.failure = undefined
      session.resumeRecovery = undefined
    } else {
      Object.assign(session, legacySessionStateForOutcome(outcome, scope.promptMessageId))
    }
  }
}

export const attachRuntimeSessionArtifacts = (
  inputSession: PersistedChatSession,
  scope: RuntimeSessionScope,
  input: {
    messageId?: string
    eventId: string
    runId: string
    artifacts: readonly ArtifactFile[]
    timestamp: number
  }
): { session: PersistedChatSession; messageId: string } => {
  const session = cloneRuntimeSessionScope(inputSession, scope)
  const { graph, branch } = scopedPath(session, scope)
  let owner = input.messageId
    ? graph.messages.find(
        (message) =>
          message.id === input.messageId &&
          message.agentFrameId === scope.agentFrameId &&
          message.introducedOnBranchId === scope.messageBranchId &&
          message.role === 'agent' &&
          message.responseToMessageId === scope.promptMessageId &&
          message.runtimeSegmentId === scope.runtimeSegmentId
      )
    : undefined
  if (input.messageId && !owner) {
    throw new Error('Runtime Artifact owner Message is outside the supplied Session scope.')
  }
  owner ??= graph.messages.findLast(
    (message) =>
      message.agentFrameId === scope.agentFrameId &&
      message.introducedOnBranchId === scope.messageBranchId &&
      message.role === 'agent' &&
      message.responseToMessageId === scope.promptMessageId &&
      message.runtimeSegmentId === scope.runtimeSegmentId &&
      (message.streamId === input.runId || !input.messageId)
  )
  if (!owner) {
    const id = createRuntimeAgentMessageId(session.id, input.runId, scope.promptMessageId)
    owner = {
      id,
      role: 'agent',
      content: '',
      status: 'complete',
      streamId: input.runId,
      responseToMessageId: scope.promptMessageId,
      eventIds: [],
      createdAt: input.timestamp,
      completedAt: input.timestamp,
      updatedAt: input.timestamp,
      agentFrameId: scope.agentFrameId,
      introducedOnBranchId: scope.messageBranchId,
      parentMessageId: branch.headMessageId,
      runtimeSegmentId: scope.runtimeSegmentId
    }
    graph.messages.push(owner)
    branch.headMessageId = id
  }
  const artifacts = input.artifacts.map((artifact) =>
    persistedArtifact(artifact, owner?.createdAt ?? input.timestamp)
  )
  owner.eventIds = appendUnique(owner.eventIds, [input.eventId])
  owner.artifactIds = appendUnique(
    owner.artifactIds,
    artifacts.map(({ id }) => id)
  )
  owner.updatedAt = Math.max(owner.updatedAt, input.timestamp)
  branch.updatedAt = Math.max(branch.updatedAt, input.timestamp)
  const byId = new Map((session.artifacts ?? []).map((artifact) => [artifact.id, artifact]))
  let artifactsChanged = false
  for (const artifact of artifacts) {
    const current = byId.get(artifact.id)
    if (!current || !artifactsEqual(current, artifact)) artifactsChanged = true
    byId.set(artifact.id, artifact)
  }
  session.artifacts = [...byId.values()]
  if (artifactsChanged) session.filesRevision = (session.filesRevision ?? 0) + 1
  session.updatedAt = Math.max(session.updatedAt, input.timestamp)
  validateConversationGraph(graph)
  return { session: synchronizeFlatProjection(session), messageId: owner.id }
}

const applyRuntimeSessionEventsWithCollector = (
  inputSession: PersistedChatSession,
  scope: RuntimeSessionScope,
  events: readonly AcpRuntimeEvent[],
  changes?: RuntimeSessionChangeCollector
): PersistedChatSession => {
  let session = cloneRuntimeSessionScope(inputSession, scope, events)
  const groupControls = new Set(
    session
      .conversationGraph!.activityGroups.filter(
        (group) =>
          group.agentFrameId === scope.agentFrameId &&
          group.messageBranchId === scope.messageBranchId
      )
      .map(({ id }) => id)
  )
  for (const event of events) {
    if (event.sessionId && event.sessionId !== session.id) continue
    const terminalScope = event.terminalScope
    if (terminalScope) {
      if (
        terminalScope.agentFrameId !== scope.agentFrameId ||
        terminalScope.messageBranchId !== scope.messageBranchId ||
        terminalScope.runtimeSegmentId !== scope.runtimeSegmentId
      )
        continue
      const witness = session.activeRun ?? session.runtimeTranscriptLastRun
      if (
        witness?.promptMessageId === scope.promptMessageId &&
        witness.startedAt !== terminalScope.startedAt
      )
        continue
    }
    const steering = event.kind === 'message' && event.role === 'user' && event.steering
    // A cancelled turn still owns confirmed steering and artifacts from before the cancellation.
    if (
      event.kind !== 'artifact' &&
      !steering &&
      (session.resumeRecovery?.cause === 'cancelled' ||
        session.resumeRecovery?.cause === 'notebook-authority-lost') &&
      session.resumeRecovery.promptMessageId === scope.promptMessageId
    ) {
      continue
    }
    const graph = session.conversationGraph!
    const branch = graph.branches.find(({ id }) => id === scope.messageBranchId)!
    if (event.kind === 'artifact') {
      const attached = attachRuntimeSessionArtifacts(session, scope, {
        messageId: event.messageId,
        eventId: event.id,
        runId: event.runId,
        artifacts: event.artifacts,
        timestamp: event.timestamp
      })
      session = attached.session
      continue
    }
    if (steering) {
      const id = event.messageId
      const content = event.text.trim()
      if (
        event.promptMessageId !== scope.promptMessageId ||
        !id ||
        (!content && !event.uploads?.length && !event.parts?.length) ||
        graph.messages.some((message) => message.id === id)
      )
        continue
      graph.messages.push({
        id,
        role: 'user',
        content,
        status: 'complete',
        responseToMessageId: scope.promptMessageId,
        eventIds: [event.id],
        createdAt: event.timestamp,
        updatedAt: event.timestamp,
        agentFrameId: scope.agentFrameId,
        introducedOnBranchId: scope.messageBranchId,
        parentMessageId: branch.headMessageId,
        revisionRootMessageId: id,
        runtimeSegmentId: scope.runtimeSegmentId,
        ...(event.parts?.length ? { parts: structuredClone(event.parts) } : {}),
        ...(event.uploads?.length ? { uploads: structuredClone(event.uploads) } : {})
      })
      branch.headMessageId = id
      branch.updatedAt = Math.max(branch.updatedAt, event.timestamp)
    } else if (event.kind === 'message' && event.role === 'assistant') {
      const text = getAcpRuntimeEventText(event) ?? ''
      let image = getAcpRuntimeEventImage(event)
      const hasImage = Boolean(image) || event.image !== undefined
      if (!text && !image) continue
      completeGroups(graph.activityGroups, scope, event.timestamp, changes)
      const streamId = event.messageId ?? event.id
      const id = createRuntimeAgentMessageId(session.id, streamId, scope.promptMessageId)
      let message = graph.messages.find(({ id: candidate }) => candidate === id)
      if (message?.eventIds.includes(event.id)) continue
      if (message?.status === 'complete' && event.timestamp <= message.updatedAt) {
        continue
      }
      if (image) {
        const messageImages = message?.images ?? []
        const messageBytes = messageImages.reduce(
          (total, candidate) => total + candidate.byteLength,
          0
        )
        const sessionBytes = graph.messages.reduce(
          (total, candidate) =>
            total + (candidate.images ?? []).reduce((sum, item) => sum + item.byteLength, 0),
          0
        )
        if (
          messageImages.length >= MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE ||
          messageBytes + image.byteLength > MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE ||
          sessionBytes + image.byteLength > MAX_ACP_SESSION_IMAGE_BYTES
        ) {
          image = undefined
          if (!text) continue
        }
      }
      if (!message) {
        message = {
          id,
          role: 'agent',
          content: '',
          status: 'streaming',
          streamId,
          responseToMessageId: scope.promptMessageId,
          eventIds: [],
          createdAt: event.timestamp,
          updatedAt: event.timestamp,
          agentFrameId: scope.agentFrameId,
          introducedOnBranchId: scope.messageBranchId,
          parentMessageId: branch.headMessageId,
          runtimeSegmentId: scope.runtimeSegmentId
        }
        graph.messages.push(message)
        branch.headMessageId = id
      }
      const mergedContent = `${message.content}${text}`
      message.content =
        session.agentFrameworkId === 'claude-code'
          ? normalizeClaudeCodeRefusalText(mergedContent)
          : mergedContent
      if (changes) {
        if (
          message.content !== mergedContent ||
          hasImage ||
          message.images?.length ||
          message.uploads?.length ||
          message.annotations?.length
        ) {
          changes.nonTextMessageIds.add(message.id)
        } else if (text && !changes.nonTextMessageIds.has(message.id)) {
          changes.textEvents.push({
            messageId: message.id,
            eventId: event.id,
            text,
            timestamp: event.timestamp
          })
        }
      }
      if (image) message.images = [...(message.images ?? []), { id: event.id, ...image }]
      message.eventIds.push(event.id)
      message.updatedAt = Math.max(message.updatedAt, event.timestamp)
      branch.updatedAt = Math.max(branch.updatedAt, event.timestamp)
      changes?.messages.set(message.id, message)
      changes?.branches.set(branch.id, branch)
    } else if ((event.kind === 'tool' || event.kind === 'compaction') && event.toolCallId) {
      const toolCallId = resolveRuntimeToolActivityId(event.toolCallId, scope, graph.activities)
      if (event.kind === 'compaction')
        completeGroups(graph.activityGroups, scope, event.timestamp, changes)
      if (
        event.kind === 'tool' &&
        (isActivityGroupToolEvent(event) || groupControls.has(toolCallId))
      ) {
        groupControls.add(toolCallId)
        const title = getActivityGroupTitleFromToolEvent(event)
        if (title && !graph.activityGroups.some(({ id }) => id === toolCallId)) {
          completeGroups(graph.activityGroups, scope, event.timestamp, changes)
          const group: PersistedBranchActivityGroup = {
            id: toolCallId,
            title,
            sortIndex: event.timestamp,
            activityIds: [],
            promptMessageId: scope.promptMessageId,
            createdAt: event.timestamp,
            updatedAt: event.timestamp,
            agentFrameId: scope.agentFrameId,
            messageBranchId: scope.messageBranchId
          }
          graph.activityGroups.push(group)
          changes?.activityGroups.set(group.id, group)
        }
        continue
      }
      let activity = graph.activities.find(
        ({ id, agentFrameId, messageBranchId }) =>
          id === toolCallId &&
          agentFrameId === scope.agentFrameId &&
          messageBranchId === scope.messageBranchId
      )
      if (activity?.eventIds.includes(event.id)) continue
      const status = toolStatus(event.status === 'cancelled' ? 'completed' : event.status)
      if (!activity) {
        const group = graph.activityGroups.findLast(
          (candidate) =>
            candidate.agentFrameId === scope.agentFrameId &&
            candidate.messageBranchId === scope.messageBranchId &&
            candidate.promptMessageId === scope.promptMessageId &&
            candidate.completedAt === undefined
        )
        activity = {
          id: toolCallId,
          kind: 'tool',
          title:
            event.title?.trim() ||
            (event.toolKind === 'fetch' || event.toolKind === 'search' ? '' : 'Tool activity'),
          status: status ?? 'pending',
          eventIds: [],
          sortIndex: event.timestamp,
          createdAt: event.timestamp,
          updatedAt: event.timestamp,
          agentFrameId: scope.agentFrameId,
          messageBranchId: scope.messageBranchId,
          promptMessageId: scope.promptMessageId,
          runtimeSegmentId: scope.runtimeSegmentId,
          ...(group ? { activityGroupId: group.id } : {})
        }
        graph.activities.push(activity)
        if (group) {
          group.activityIds.push(activity.id)
          group.updatedAt = event.timestamp
          changes?.activityGroups.set(group.id, group)
        }
      }
      const wasTerminal = isTerminal(activity.status)
      activity.eventIds.push(event.id)
      activity.title = event.title?.trim() || activity.title
      if (!wasTerminal && status) activity.status = status
      activity.toolDisposition = event.toolDisposition ?? activity.toolDisposition
      activity.executionInvocationId = event.executionInvocationId ?? activity.executionInvocationId
      activity.appOwned = event.appOwned ?? activity.appOwned
      if (event.appOwned === true && event.webInvocation)
        activity.webInvocation = { ...event.webInvocation }
      activity.providerToolName =
        event.kind === 'compaction'
          ? ACP_CONTEXT_COMPACTION_ACTIVITY_TOOL_NAME
          : (event.providerToolName ?? activity.providerToolName)
      activity.toolKind =
        event.kind === 'compaction' ? 'other' : (event.toolKind ?? activity.toolKind)
      activity.toolContent = event.toolContent ?? activity.toolContent
      activity.toolLocations = event.toolLocations ?? activity.toolLocations
      activity.rawInput = event.rawInput ?? activity.rawInput
      activity.rawOutput = event.rawOutput ?? activity.rawOutput
      activity.terminalOutput = event.terminalOutput ?? activity.terminalOutput
      activity.terminalExitCode = event.terminalExitCode ?? activity.terminalExitCode
      activity.elicitation = event.elicitation ?? activity.elicitation
      if (!wasTerminal) activity.updatedAt = event.timestamp
      changes?.activities.set(activity.id, activity)
    } else if (event.kind === 'stop' || event.kind === 'error') {
      terminalize(session, scope, event)
    }
    session.updatedAt = Math.max(session.updatedAt, event.timestamp)
  }
  validateConversationGraph(session.conversationGraph!)
  return synchronizeFlatProjection(session)
}

export const applyRuntimeSessionEvents = (
  inputSession: PersistedChatSession,
  scope: RuntimeSessionScope,
  events: readonly AcpRuntimeEvent[]
): PersistedChatSession => applyRuntimeSessionEventsWithCollector(inputSession, scope, events)

export const applyRuntimeSessionEventsWithChanges = (
  inputSession: PersistedChatSession,
  scope: RuntimeSessionScope,
  events: readonly AcpRuntimeEvent[]
): { session: PersistedChatSession; changes?: RuntimeSessionChanges } => {
  // Terminal, artifact and unknown events can alter additional session fields or entities.
  // Until their full business effects are described, preserve the complete-save fallback.
  const collector: RuntimeSessionChangeCollector | undefined = events.every(
    (event) =>
      (event.kind === 'message' && event.role === 'assistant') ||
      event.kind === 'tool' ||
      event.kind === 'compaction'
  )
    ? {
        messages: new Map(),
        activities: new Map(),
        activityGroups: new Map(),
        branches: new Map(),
        textEvents: [],
        nonTextMessageIds: new Set()
      }
    : undefined
  const session = applyRuntimeSessionEventsWithCollector(inputSession, scope, events, collector)
  const textEvents = collector?.textEvents.filter(
    ({ messageId }) => !collector.nonTextMessageIds.has(messageId)
  )
  return {
    session,
    ...(collector
      ? {
          changes: {
            messages: [...collector.messages.values()],
            activities: [...collector.activities.values()],
            activityGroups: [...collector.activityGroups.values()],
            branches: [...collector.branches.values()],
            ...(textEvents?.length ? { textEvents } : {})
          }
        }
      : {})
  }
}
