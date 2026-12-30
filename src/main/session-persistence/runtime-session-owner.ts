import { recoverableConversationPrompt } from '../../shared/conversation-recovery'
import { classifyFailure } from '../../shared/failure/classify'
import { hasPendingSandboxNetworkApproval } from '../../shared/sandbox-network-approval'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { isDeepStrictEqual } from 'node:util'
import type { AcpRuntimeEvent } from '../../shared/acp'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import type { ArtifactFile } from '../../shared/artifacts'
import {
  ensureConversationRuntimeSegment,
  resolveActiveConversationActivities,
  resolveActiveConversationMessages
} from '../../shared/conversation-graph'
import {
  activeRuntimeSessionPath,
  hasDurableRuntimeSessionAdmission
} from '../../shared/runtime-session-admission'
import {
  applyRuntimeSessionEvents,
  applyRuntimeSessionEventsWithChanges,
  attachRuntimeSessionArtifacts,
  type RuntimeSessionChanges,
  type RuntimeSessionScope
} from '../../shared/runtime-session-projection'
import {
  INTERRUPTED_TURN_ERROR,
  isHiddenControlMessage,
  isPreparedSessionRun,
  sessionRevision,
  latestTurnAnchor,
  materializeSessionConversationGraph,
  setTurnOutcome,
  type MessageAttribution,
  type PersistedActiveRun,
  type PersistedChatSession
} from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import { DelegationSettlementAdmissionError } from '../../shared/task-continuation'
import { uploadIdentityKey } from '../../shared/uploads'
import { matchPlanDelivery } from '../session-plan/plan-delivery'
import type { RuntimeSessionMutationOptions } from './runtime-session-mutation'
import { SessionSendPreparationExpiredError } from './save-session'
import { recordRestartTurnOutcome } from './turn-outcome-authority'

const log = createLogger('session-persistence')

const DEFAULT_FLUSH_INTERVAL_MS = 2_000
const MAX_RETAINED_TURNS = 500
const MAX_RETAINED_PUBLICATIONS = 500
export const TERMINAL_COMMIT_MAX_ATTEMPTS = 3
export const TERMINAL_COMMIT_RETRY_BUDGET_MS = 30_000
export const TERMINAL_COMMIT_INITIAL_BUDGET_MS = 500
export const TERMINAL_ADMISSION_WAIT_BUDGET_MS = 2_500
export const TERMINAL_CONTINUATION_WAIT_BUDGET_MS = 30_000

export type RuntimeSessionTurnScope = RuntimeSessionScope & {
  projectId: string
  sessionId: string
  executionId: string
}

export type RuntimeSessionArtifactPublication = {
  appSessionId: string
  artifactClaimId: string
  runId: string
  promptMessageId: string
  artifacts: readonly ArtifactFile[]
  executionId: string
}

export type ApplicationReplaySnapshot = Readonly<{ previousSegmentId: string; revision: number }>

export type RuntimeSessionAdmission = {
  providerSessionId?: string
  providerContinuityToken?: string
  agentFrameworkId?: AgentFrameworkId
  agentBackendId?: string
  agentModel?: string
  reviewOwner?: 'task' | 'renderer'
  // Supplied only by the live app continuation after claiming this durable delivery.
  planDeliveryCommandId?: string
  // Main-only identity of the fenced reliable message; never serialized as provider binding.
  delegatedMessageId?: string
  // Main-owned application turns create their prompt and execution authority in one commit.
  applicationPrompt?: {
    reset?: ApplicationReplaySnapshot
    text: string
    attribution: MessageAttribution
    beforeSessionWrite?: () => Promise<void>
  }
  approvedHandoffContinuation?: boolean
  // Set only for a wake emitted by Main's live child settlement dispatcher.
  delegationSettlement?: boolean
}

export type RuntimeSessionOrdinarySend = {
  assertCurrent(): void
  retryRevision?: number
  retryPreparationId?: string
}

export class RuntimeSessionSendExpiredError extends Error {
  constructor(
    readonly scope: RuntimeSessionTurnScope,
    readonly retryRevision: number,
    cause: Error,
    readonly retryPreparationId?: string
  ) {
    super(cause.message, { cause })
    this.name = 'RuntimeSessionSendExpiredError'
  }
}

export type RuntimeSessionContinuationAdmission = {
  signal: AbortSignal
  assertCurrent: () => void
}

export type RuntimeSessionArtifactPublicationReceipt = {
  projectId: string
  sessionId: string
  promptMessageId: string
  artifactClaimId: string
  runId: string
  messageId: string
  artifacts: ArtifactFile[]
}

export class RuntimeSessionArtifactPublicationError extends Error {
  constructor(
    message: string,
    readonly committed: RuntimeSessionArtifactPublicationReceipt,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'RuntimeSessionArtifactPublicationError'
  }
}

const unconfirmedAttachmentMessage = (
  identity: RuntimeSessionArtifactPublicationReceipt
): string => {
  const artifactVersionIds = identity.artifacts.map(({ id, versionId }) => versionId ?? id)
  return `Artifacts were finalized; Session attachment is unconfirmed. Recovery identities: runId=${JSON.stringify(identity.runId)}, messageId=${JSON.stringify(identity.messageId)}, artifactVersionIds=${JSON.stringify(artifactVersionIds)}.`
}

type RuntimeSessionOwnerDependencies = {
  loadSession(scope: RuntimeSessionTurnScope): Promise<PersistedChatSession | undefined>
  mutateSession(
    scope: RuntimeSessionTurnScope,
    mutate: (latest: PersistedChatSession) => PersistedChatSession,
    options?: RuntimeSessionMutationOptions
  ): Promise<PersistedChatSession>
  finalizeArtifacts(request: { claimId: string; messageId: string }): Promise<ArtifactFile[]>
  onCommitted?(session: PersistedChatSession): void
  // Publishes a Main-owned Session snapshot that has no corresponding provider event, such as the
  // durable unreadable-image marker, so the active renderer projects it immediately.
  publishSessionUpdated?(session: PersistedChatSession): void
  onTerminalCommitExhausted?(
    scope: RuntimeSessionTurnScope,
    event: AcpRuntimeEvent,
    retry: () => Promise<void>,
    waitForWriteRelease: () => Promise<void>
  ): void
  scheduleFlush?(flush: () => void, delayMs: number): () => void
  now?: () => number
  flushIntervalMs?: number
}

type Turn = {
  scope: RuntimeSessionTurnScope
  runStartedAt: number
  promptRuntimeSegmentId: string
  pending: AcpRuntimeEvent[]
  acceptedEventIds: Set<string>
  terminalEventIds: Set<string>
  tail: Promise<void>
  flushOperation?: Promise<PersistedChatSession | undefined>
  cancelScheduledFlush?: () => void
  terminalObserved: boolean
  terminalReceipt?: { eventId: string; promise: Promise<void>; resolve: () => void }
  replayConsumptionPending: boolean
  applicationReplay?: PersistedChatSession['pendingHistoryReplay'] | null
  approvedHandoffFailures?: Map<string, () => boolean>
  approvedHandoffContinuation?: () => boolean
  elicitationReceipts: Map<string, number | undefined>
  terminalCommit?: {
    event: AcpRuntimeEvent
    publish: (event: AcpRuntimeEvent) => void
    error: unknown
    attempts: number
    retryStarted?: number
    timer?: ReturnType<typeof setTimeout>
    exhausted?: true
  }
}

type PublicationAttempt = {
  key: string
  scope: RuntimeSessionTurnScope
  eventId: string
  timestamp: number
  publication: RuntimeSessionArtifactPublication
  messageId?: string
  finalizedArtifacts?: ArtifactFile[]
  receipt?: RuntimeSessionArtifactPublicationReceipt
  tail?: Promise<RuntimeSessionArtifactPublicationReceipt>
}

const turnKey = (sessionId: string, promptMessageId: string): string =>
  `${sessionId.length}:${sessionId}${promptMessageId}`

const canonicalArtifactDescriptors = (artifacts: readonly ArtifactFile[]): string[] =>
  artifacts
    .map((artifact) =>
      JSON.stringify({
        id: artifact.id,
        projectId: artifact.projectId,
        sessionId: artifact.sessionId,
        messageId: artifact.messageId,
        runId: artifact.runId,
        name: artifact.name,
        path: artifact.path,
        fileUrl: artifact.fileUrl,
        mimeType: artifact.mimeType,
        size: artifact.size,
        mtimeMs: artifact.mtimeMs,
        artifactId: artifact.artifactId,
        versionId: artifact.versionId,
        versionNumber: artifact.versionNumber,
        checksum: artifact.checksum,
        createdAt: artifact.createdAt,
        producerRunId: artifact.producerRunId,
        environment: artifact.environment
      })
    )
    .sort()

const sameArtifactDescriptorSet = (
  left: readonly ArtifactFile[],
  right: readonly ArtifactFile[]
): boolean => {
  const canonicalLeft = canonicalArtifactDescriptors(left)
  const canonicalRight = canonicalArtifactDescriptors(right)
  return (
    canonicalLeft.length === canonicalRight.length &&
    canonicalLeft.every((descriptor, index) => descriptor === canonicalRight[index])
  )
}

const defaultScheduleFlush = (flush: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(flush, delayMs)
  return () => clearTimeout(timer)
}

const assertCurrentSendPath = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope
): void => {
  const graph = session.conversationGraph
  if (
    !graph ||
    session.id !== scope.sessionId ||
    session.projectId !== scope.projectId ||
    session.archivedAt !== undefined ||
    session.packageOrigin
  )
    throw new Error('The Session is unavailable for this send.')
  const frame = graph.frames.find(({ id }) => id === graph.activeFrameId)
  const prompt = frame && latestTurnAnchor(resolveActiveConversationMessages(graph))
  // A previous turn's delayed assistant output can become the Branch head before or during
  // admission. The latest turn anchor still identifies the current user's prompt.
  if (
    frame?.id !== scope.agentFrameId ||
    frame.activeBranchId !== scope.messageBranchId ||
    prompt?.id !== scope.promptMessageId ||
    prompt.introducedOnBranchId !== scope.messageBranchId ||
    prompt.runtimeSegmentId !== scope.runtimeSegmentId ||
    graph.runtimeSegments.findLast(({ agentFrameId }) => agentFrameId === scope.agentFrameId)
      ?.id !== scope.runtimeSegmentId
  )
    throw new Error('The conversation changed before sending.')
}

const assertUnpublishedSend = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  preparationId: string | undefined,
  retryRevision: number | undefined
): void => {
  assertCurrentSendPath(session, scope)
  if (
    session.runtimeSessionAdmissions?.some(
      ({ promptMessageId }) => promptMessageId === scope.promptMessageId
    )
  )
    throw new Error('The message already has a runtime admission.')
  if (retryRevision !== undefined && sessionRevision(session) !== retryRevision)
    throw new Error('The failed send is no longer current.')
  if (preparationId) {
    if (
      session.promptPreparation?.id !== preparationId ||
      session.promptPreparation.mode !== 'new' ||
      session.promptPreparation.promptMessageId !== scope.promptMessageId ||
      session.status !== 'running' ||
      !isPreparedSessionRun(session)
    )
      throw new Error('The prompt preparation changed before sending.')
  } else if (session.promptPreparation || session.activeRun || session.status !== 'idle') {
    throw new Error('The failed send is no longer current.')
  }
}

export const assertRuntimeSessionSendRetryCurrent = (
  session: PersistedChatSession,
  { scope, retryPreparationId, retryRevision }: RuntimeSessionSendExpiredError
): void => assertUnpublishedSend(session, scope, retryPreparationId, retryRevision)

const assertScopeMatchesSession = (
  scope: RuntimeSessionTurnScope,
  session: PersistedChatSession,
  requireActiveRun = false,
  promptRuntimeSegmentId = scope.runtimeSegmentId,
  allowSupersededRun = false
): void => {
  if (session.id !== scope.sessionId || session.projectId !== scope.projectId) {
    throw new Error('Runtime Session scope does not match the durable Session owner.')
  }
  if (
    (requireActiveRun && session.activeRun?.promptMessageId !== scope.promptMessageId) ||
    (!allowSupersededRun &&
      session.activeRun &&
      session.activeRun.promptMessageId !== scope.promptMessageId)
  ) {
    throw new Error('Runtime Session turn is unknown or superseded.')
  }
  const graph = session.conversationGraph
  const frame = graph?.frames.find((candidate) => candidate.id === scope.agentFrameId)
  const branch = graph?.branches.find((candidate) => candidate.id === scope.messageBranchId)
  const segment = graph?.runtimeSegments.find(
    (candidate) => candidate.id === scope.runtimeSegmentId
  )
  const prompt = graph?.messages.find((candidate) => candidate.id === scope.promptMessageId)
  if (
    !graph ||
    !frame ||
    !branch ||
    branch.agentFrameId !== frame.id ||
    !segment ||
    segment.agentFrameId !== frame.id ||
    !prompt ||
    prompt.role !== 'user' ||
    prompt.agentFrameId !== frame.id ||
    prompt.introducedOnBranchId !== branch.id ||
    prompt.runtimeSegmentId !== promptRuntimeSegmentId
  ) {
    throw new Error('Runtime Session turn has no durable prompt path.')
  }
}

// Application callers supply intent, not a prepared Session snapshot. The runtime owns both
// the durable prompt and its active run, so no caller or renderer can omit half of admission.
const admitApplicationPrompt = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  admission: RuntimeSessionAdmission,
  now: number
): PersistedChatSession => {
  const application = admission.applicationPrompt
  if (!application) return session
  if (application.attribution.kind !== 'application')
    throw new Error('Runtime application prompt requires application attribution.')
  if (session.pendingHistoryReplay && !application.reset)
    throw new Error('Application prompt requires pending conversation history.')
  if (application.attribution.feature === 'schedule') {
    if (session.conversationGraph?.messages.some((message) => message.id === scope.promptMessageId))
      throw new Error('Scheduled occurrence has already been admitted.')
    if (
      session.activeRun ||
      session.status.startsWith('waiting-') ||
      session.runtimeContext?.plan?.approval === 'pending' ||
      session.runtimeContext?.permission?.state === 'pending' ||
      hasPendingSandboxNetworkApproval(session) ||
      session.resumeRecovery ||
      session.promptPreparation ||
      session.packageOrigin
    )
      throw new Error('The scheduled conversation needs attention before starting another turn.')
  }
  if (session.archivedAt !== undefined)
    throw new Error('Cannot admit an application prompt to an archived Session.')
  if (session.activeRun && session.activeRun.promptMessageId !== scope.promptMessageId)
    throw new Error('Session already has an active run.')
  const graph = session.conversationGraph
  const path = activeRuntimeSessionPath(graph)
  if (
    !graph ||
    !path ||
    path.agentFrameId !== scope.agentFrameId ||
    path.messageBranchId !== scope.messageBranchId ||
    path.runtimeSegmentId !== (application.reset?.previousSegmentId ?? scope.runtimeSegmentId) ||
    (application.reset && sessionRevision(session) !== application.reset.revision)
  )
    throw new Error('Application prompt conversation path changed before admission.')
  const existing = graph.messages.find(({ id }) => id === scope.promptMessageId)
  if (
    existing &&
    (existing.role !== 'user' ||
      existing.content !== application.text ||
      !isDeepStrictEqual(existing.attribution, application.attribution))
  )
    throw new Error('Application prompt conflicts with its durable message.')
  const startedAt = Math.max(now, session.updatedAt + 1)
  // Commit the new segment with the binding and prompt. Never move the inherited messages.
  const newSegment =
    application.reset && application.reset.previousSegmentId !== scope.runtimeSegmentId
  if (
    newSegment &&
    (!admission.agentFrameworkId ||
      graph.runtimeSegments.some((segment) => segment.id === scope.runtimeSegmentId))
  )
    throw new Error('Application replay conflicts with its runtime segment.')
  if (existing && application.attribution.feature === 'background-results') {
    if (
      existing.agentFrameId !== scope.agentFrameId ||
      existing.introducedOnBranchId !== scope.messageBranchId ||
      !existing.runtimeSegmentId ||
      (existing.runtimeSegmentId !== path.runtimeSegmentId &&
        !hasDurableRuntimeSessionAdmission(
          session,
          { ...path, promptMessageId: existing.id },
          existing.runtimeSegmentId
        )) ||
      graph.messages.some(
        (message) =>
          message.role === 'agent' &&
          message.responseToMessageId === existing.id &&
          message.status === 'complete'
      ) ||
      (!newSegment && session.providerSessionId !== admission.providerSessionId)
    )
      throw new Error('Background delivery no longer matches its pending execution.')
  } else if (existing && newSegment) {
    throw new Error('Application replay conflicts with its runtime segment.')
  }
  const next = materializeSessionConversationGraph({
    ...session,
    ...(application.reset &&
      !session.pendingHistoryReplay && {
        pendingHistoryReplay: { kind: 'before-message' as const, messageId: scope.promptMessageId }
      }),
    conversationGraph:
      newSegment && admission.agentFrameworkId
        ? ensureConversationRuntimeSegment(graph, {
            id: scope.runtimeSegmentId,
            frameworkId: admission.agentFrameworkId,
            providerId: session.agentConfiguration?.providerId,
            backendId: admission.agentBackendId,
            model: admission.agentModel,
            startedAt,
            forceNew: true
          })
        : graph,
    status: 'running',
    error: undefined,
    messages: existing
      ? resolveActiveConversationMessages(graph)
      : [
          ...resolveActiveConversationMessages(graph),
          {
            id: scope.promptMessageId,
            role: 'user',
            content: application.text,
            status: 'complete',
            eventIds: [],
            attribution: application.attribution,
            createdAt: startedAt,
            updatedAt: startedAt
          }
        ],
    activeRun: session.activeRun ?? { promptMessageId: scope.promptMessageId, startedAt },
    updatedAt: startedAt
  })
  delete next.resumeRecovery
  return next
}

// A restored provider context starts a new Runtime Segment without rewriting the original
// user Message's provenance. A durable Resume admits that path once; its persisted witness also
// authorizes later decision continuations on the same selected execution Segment.
const resolvePromptRuntimeSegmentId = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  application: RuntimeSessionAdmission['applicationPrompt']
): string => {
  const graph = session.conversationGraph
  const prompt = graph?.messages.find(({ id }) => id === scope.promptMessageId)
  if (!prompt?.runtimeSegmentId || prompt.runtimeSegmentId === scope.runtimeSegmentId)
    return scope.runtimeSegmentId
  const frame = graph?.frames.find(({ id }) => id === scope.agentFrameId)
  const segment = graph?.runtimeSegments
    .filter(({ agentFrameId }) => agentFrameId === scope.agentFrameId)
    .at(-1)
  const originalSegment = graph?.runtimeSegments.find(({ id }) => id === prompt.runtimeSegmentId)
  const hasRecovery = recoverableConversationPrompt(session, scope.promptMessageId) !== undefined
  const hasAdmission =
    graph &&
    hasDurableRuntimeSessionAdmission(
      session,
      { ...scope, rootFrameId: graph.rootFrameId },
      prompt.runtimeSegmentId
    )
  // admitApplicationPrompt validated the original delivery against the previous segment.
  const retry =
    application?.attribution.kind === 'application' &&
    application.attribution.feature === 'background-results' &&
    application.reset &&
    application.reset.previousSegmentId !== scope.runtimeSegmentId
  if (
    (!hasRecovery && !hasAdmission && !retry) ||
    graph?.activeFrameId !== scope.agentFrameId ||
    frame?.activeBranchId !== scope.messageBranchId ||
    segment?.id !== scope.runtimeSegmentId ||
    segment.endedAt !== undefined ||
    !originalSegment ||
    originalSegment.agentFrameId !== scope.agentFrameId ||
    segment.startedAt <= originalSegment.startedAt
  )
    throw new Error('Runtime Session continuation has no durable recovery Segment binding.')
  return prompt.runtimeSegmentId
}

// A Conversation Turn can end its provider Attempt while a durable interaction still owns the
// user's decision: an app-owned question, a permission, or a Plan approval. The Session keeps that
// turn parked on its decision, and the decision admits the next Attempt of the same turn.
// The decision is recorded before Main restarts the turn, so the parked state already carries it:
// an answered question stays the parked interaction of its turn, and an approved restored
// permission advances to `continuing` while the Session reports running.
const isParkedTurn = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  planDeliveryCommandId?: string
): boolean => {
  const graph = session.conversationGraph
  const frame = graph?.frames.find(({ id }) => id === scope.agentFrameId)
  if (
    graph?.activeFrameId !== scope.agentFrameId ||
    frame?.activeBranchId !== scope.messageBranchId
  ) {
    return false
  }
  // Approval has already changed (and feedback has its own prompt). The claimed command,
  // rather than the old waiting status, identifies which continuation may re-arm the run.
  if (planDeliveryCommandId) {
    return Boolean(
      matchPlanDelivery(session.runtimeContext?.plan, {
        commandId: planDeliveryCommandId,
        state: 'delivering',
        originatingPromptMessageId: scope.promptMessageId
      })
    )
  }
  if (hasPendingSandboxNetworkApproval(session)) return true
  const permission = session.runtimeContext?.permission
  if (permission?.state === 'continuing') {
    return permission.originatingPromptMessageId === scope.promptMessageId
  }
  if (permission?.state === 'pending') {
    return (
      session.status.startsWith('waiting-') &&
      permission.originatingPromptMessageId === scope.promptMessageId
    )
  }
  const plan = session.runtimeContext?.plan
  if (plan?.approval === 'pending') {
    return (
      session.status === 'waiting-plan-approval' &&
      plan.originatingPromptMessageId === scope.promptMessageId
    )
  }
  if (!session.status.startsWith('waiting-') && session.status !== 'idle') return false
  return (
    session.conversationGraph?.activities.some(
      (activity) =>
        activity.elicitation?.durable?.kind === 'agent-user-choice' &&
        (session.runtimeTranscriptOwner !== 'main' ||
          activity.elicitation.continuationPending === true) &&
        activity.promptMessageId === scope.promptMessageId &&
        activity.agentFrameId === scope.agentFrameId &&
        activity.messageBranchId === scope.messageBranchId &&
        (session.status.startsWith('waiting-') ||
          (session.runtimeTranscriptLastRun?.promptMessageId === scope.promptMessageId &&
            (activity.elicitation.respondedAt ?? -1) >= session.runtimeTranscriptLastRun.startedAt))
    ) === true
  )
}

// The run to arm when the decision on a parked turn admits its continuation. The continued Attempt
// must be newer than the run it replaces so run identities stay ordered for renderer commands, and
// a turn parked on another turn's decision, or a settled one, is never re-admitted.
const continuationRunFor = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  now: number,
  planDeliveryCommandId?: string
): PersistedActiveRun | undefined => {
  if (session.activeRun) return undefined
  if (!isParkedTurn(session, scope, planDeliveryCommandId)) return undefined
  return {
    promptMessageId: scope.promptMessageId,
    startedAt: Math.max(now, (session.runtimeTranscriptLastRun?.startedAt ?? 0) + 1)
  }
}

const delegationSettlementRunFor = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  now: number
): PersistedActiveRun => {
  const graph = session.conversationGraph
  const previous = session.runtimeTranscriptLastRun
  // The settlement scheduler captures the prompt's own Segment. Reliable message delivery can
  // create a new Segment on the same branch; an older wake must not borrow that execution scope.
  const segment = graph?.runtimeSegments.findLast(
    ({ agentFrameId }) => agentFrameId === scope.agentFrameId
  )
  if (
    !graph ||
    graph.rootFrameId !== scope.agentFrameId ||
    graph.activeFrameId !== scope.agentFrameId ||
    graph.frames.find(({ id }) => id === scope.agentFrameId)?.activeBranchId !==
      scope.messageBranchId ||
    segment?.id !== scope.runtimeSegmentId ||
    segment.endedAt !== undefined ||
    previous?.promptMessageId !== scope.promptMessageId
  )
    throw new DelegationSettlementAdmissionError()
  const prompt = latestTurnAnchor(resolveActiveConversationMessages(graph))
  if (prompt?.id !== scope.promptMessageId) throw new DelegationSettlementAdmissionError()
  if (hasPendingSandboxNetworkApproval(session))
    throw new DelegationSettlementAdmissionError('network_approval_pending')
  if (
    prompt.turnOutcome?.kind !== 'completed' ||
    session.activeRun ||
    session.status !== 'idle' ||
    session.archivedAt !== undefined ||
    session.packageOrigin ||
    session.resumeRecovery ||
    session.promptPreparation ||
    session.runtimeContext?.permission?.state === 'pending' ||
    session.runtimeContext?.plan?.approval === 'pending'
  )
    throw new Error('The parent Session is not ready for a background continuation.')
  return {
    promptMessageId: scope.promptMessageId,
    startedAt: Math.max(now, previous.startedAt + 1)
  }
}

// A reliable parent delivery starts another execution of its originating turn. Its durable
// command is the authority; a caller-supplied provenance Segment alone cannot re-arm a turn.
const admitDelegatedMessage = (
  session: PersistedChatSession,
  scope: RuntimeSessionTurnScope,
  admission: RuntimeSessionAdmission,
  now: number
): PersistedChatSession => {
  if (!admission.delegatedMessageId) return session
  const graph = session.conversationGraph
  const root = graph?.frames.find(({ id }) => id === graph.rootFrameId)
  const branch = graph?.branches.find(({ id }) => id === root?.activeBranchId)
  const delegated = session.runtimeContext?.delegatedWork
  const command = delegated?.messageCommands?.find(
    ({ messageId }) => messageId === admission.delegatedMessageId
  )
  const prompt = graph?.messages.find(({ id }) => id === scope.promptMessageId)
  if (
    session.activeRun ||
    session.status !== 'idle' ||
    delegated?.messageCommandsQuarantine ||
    !command ||
    command.direction !== 'to_parent' ||
    command.targetFrameId !== scope.agentFrameId ||
    command.rootOriginMessageId !== scope.promptMessageId ||
    command.rootBranchId !== scope.messageBranchId ||
    command.receipt.status !== 'queued' ||
    command.receipt.dispatchStartedAt === undefined ||
    !command.receipt.dispatchEpoch ||
    root?.id !== scope.agentFrameId ||
    graph?.activeFrameId !== root.id ||
    branch?.id !== scope.messageBranchId ||
    `${branch.id}:${branch.createdAt}` !== command.rootBranchRevision ||
    !prompt?.runtimeSegmentId ||
    scope.runtimeSegmentId !== `delegated-message-${command.messageId}` ||
    graph.runtimeSegments.some(({ id }) => id === scope.runtimeSegmentId)
  )
    throw new Error('Runtime Session has no admissible parent message command.')
  // Validate the original path before introducing the new execution's Segment.
  assertScopeMatchesSession({ ...scope, runtimeSegmentId: prompt.runtimeSegmentId }, session)
  const startedAt = Math.max(now, (session.runtimeTranscriptLastRun?.startedAt ?? 0) + 1)
  return {
    ...session,
    status: 'running',
    activeRun: { promptMessageId: scope.promptMessageId, startedAt },
    conversationGraph: {
      ...graph,
      runtimeSegments: [
        ...graph.runtimeSegments,
        {
          id: scope.runtimeSegmentId,
          agentFrameId: scope.agentFrameId,
          frameworkId:
            admission.agentFrameworkId ??
            session.agentFrameworkId ??
            graph.runtimeSegments.find(({ id }) => id === prompt.runtimeSegmentId)!.frameworkId,
          startedAt
        }
      ]
    }
  }
}

export class RuntimeSessionOwner {
  private readonly turns = new Map<string, Turn>()
  private readonly publications = new Map<string, PublicationAttempt>()
  private readonly now: () => number

  constructor(private readonly dependencies: RuntimeSessionOwnerDependencies) {
    this.now = dependencies.now ?? Date.now
  }

  authorizeApprovedHandoffContinuation(
    sessionId: string,
    promptMessageId: string,
    executionId: string,
    isCurrent: () => boolean
  ): number | undefined {
    const turn = this.turns.get(turnKey(sessionId, promptMessageId))
    if (turn?.scope.executionId !== executionId) return undefined
    turn.approvedHandoffContinuation = isCurrent
    return turn.runStartedAt
  }

  private approvedHandoffRunFor(
    session: PersistedChatSession,
    scope: RuntimeSessionTurnScope,
    admission: RuntimeSessionAdmission
  ): PersistedActiveRun | undefined {
    if (!admission.approvedHandoffContinuation || session.activeRun) return undefined
    const previous = this.turns.get(turnKey(scope.sessionId, scope.promptMessageId))
    const prompt = session.conversationGraph?.messages.find(
      ({ id }) => id === scope.promptMessageId
    )
    const witness = session.runtimeTranscriptLastRun
    if (
      !previous?.approvedHandoffContinuation?.() ||
      !previous.terminalObserved ||
      !session.runtimeSessionAdmissions?.some(
        (receipt) =>
          receipt.executionId === previous.scope.executionId &&
          receipt.promptMessageId === scope.promptMessageId &&
          receipt.agentFrameId === scope.agentFrameId &&
          receipt.messageBranchId === scope.messageBranchId &&
          receipt.runtimeSegmentId === scope.runtimeSegmentId
      ) ||
      previous.scope.agentFrameId !== scope.agentFrameId ||
      previous.scope.messageBranchId !== scope.messageBranchId ||
      previous.scope.runtimeSegmentId !== scope.runtimeSegmentId ||
      session.conversationGraph?.activeFrameId !== scope.agentFrameId ||
      session.conversationGraph.frames.find(({ id }) => id === scope.agentFrameId)
        ?.activeBranchId !== scope.messageBranchId ||
      session.conversationGraph.runtimeSegments
        .filter(({ agentFrameId }) => agentFrameId === scope.agentFrameId)
        .at(-1)?.id !== scope.runtimeSegmentId ||
      witness?.promptMessageId !== scope.promptMessageId ||
      witness.startedAt !== previous.runStartedAt ||
      (prompt?.turnOutcome?.kind !== 'cancelled' && prompt?.turnOutcome?.kind !== 'failed')
    )
      return undefined
    return {
      promptMessageId: scope.promptMessageId,
      startedAt: Math.max(this.now(), witness.startedAt + 1)
    }
  }

  private pendingTerminalTurns(sessionId: string): Turn[] {
    return [...this.turns.values()].filter(
      (turn) =>
        turn.scope.sessionId === sessionId &&
        (turn.terminalCommit || (turn.terminalObserved && turn.pending.length > 0))
    )
  }

  private async waitForStorage<Result>(
    operation: Promise<Result>,
    signal: AbortSignal,
    deadline: number
  ): Promise<Result> {
    let onAbort!: () => void
    let timer: ReturnType<typeof setTimeout> | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          reject(new Error('Main runtime completion has not committed yet.'))
        },
        Math.max(0, deadline - Date.now())
      )
    })
    try {
      return await Promise.race([operation, aborted, timedOut])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  async waitForTerminalWrites(
    sessionId: string,
    signal: AbortSignal,
    deadline = Date.now() + TERMINAL_CONTINUATION_WAIT_BUDGET_MS
  ): Promise<void> {
    signal.throwIfAborted()
    const startedAt = Date.now()
    let waiting = false
    try {
      for (;;) {
        signal.throwIfAborted()
        if (Date.now() >= deadline)
          throw new Error('Main runtime completion has not committed yet.')
        const pending = this.pendingTerminalTurns(sessionId).map((turn) => {
          // A delayed flush has no unsettled tail yet. Start it here and observe its real
          // failure, while leaving retained terminal batches available for atomic adoption.
          const operation =
            turn.flushOperation ??
            (turn.terminalCommit ? turn.tail : this.flush(sessionId, turn.scope.promptMessageId))
          return { turn, tail: turn.tail, operation }
        })
        if (pending.length > 0 && !waiting) {
          waiting = true
          try {
            log.debug('Waiting for runtime terminal writes before continuation', { sessionId })
          } catch (loggingError) {
            void loggingError
          }
        }
        await this.waitForStorage(
          Promise.all(pending.map(({ operation }) => operation)),
          signal,
          deadline
        )
        signal.throwIfAborted()
        if (
          pending.every(
            ({ turn, tail }) =>
              turn.tail === tail && (turn.pending.length === 0 || turn.terminalCommit)
          ) &&
          this.pendingTerminalTurns(sessionId).every((turn) =>
            pending.some((entry) => entry.turn === turn)
          )
        )
          return
      }
    } catch (error) {
      try {
        if (!signal.aborted && Date.now() >= deadline) {
          log.warn('Runtime terminal write wait timed out', {
            sessionId,
            elapsedMs: Date.now() - startedAt
          })
        } else if (signal.aborted && waiting) {
          log.debug('Runtime terminal write wait cancelled', {
            sessionId,
            elapsedMs: Date.now() - startedAt
          })
        }
      } catch (loggingError) {
        void loggingError
      }
      throw error
    }
  }

  async assertAdmissionAvailable(sessionId: string): Promise<void> {
    const pending = this.pendingTerminalTurns(sessionId).map((turn) => turn.tail)
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Main runtime completion has not committed yet.')),
            TERMINAL_ADMISSION_WAIT_BUDGET_MS
          )
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  // Prompt preparation proves which uploaded images could not be decoded. Persist that fact on the
  // containing Message so every renderer shows the same warning, including after a reload. A failed
  // marker write is logged by the caller and never changes the prompt outcome.
  async markPromptUploadsUnreadable(input: {
    projectId: string
    sessionId: string
    promptMessageId: string
    uploads: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  }): Promise<void> {
    const identities = new Set(input.uploads.map(uploadIdentityKey))
    if (identities.size === 0) return
    const scope: RuntimeSessionTurnScope = {
      projectId: input.projectId,
      sessionId: input.sessionId,
      promptMessageId: input.promptMessageId,
      agentFrameId: '',
      messageBranchId: '',
      runtimeSegmentId: '',
      executionId: `attachment-integrity:${input.promptMessageId}`
    }
    const markMessage = <
      Message extends { id: string; uploads?: Array<{ id: string; versionId?: string }> }
    >(
      message: Message
    ): Message => {
      if (message.id !== input.promptMessageId) return message
      const matches = (upload: { id: string; versionId?: string }): boolean =>
        identities.has(uploadIdentityKey(upload))
      if (!message.uploads?.some(matches)) return message
      return {
        ...message,
        uploads: message.uploads.map((upload) =>
          matches(upload) ? { ...upload, imageUnreadable: true as const } : upload
        )
      }
    }
    const committed = await this.dependencies.mutateSession(scope, (latest) => ({
      ...latest,
      messages: latest.messages.map(markMessage),
      ...(latest.conversationGraph
        ? {
            conversationGraph: {
              ...latest.conversationGraph,
              messages: latest.conversationGraph.messages.map(markMessage)
            }
          }
        : {})
    }))
    this.publishSessionUpdated(committed)
  }

  // Prompt preparation found image-only PDF content while the local OCR component was absent.
  // Persist the exact logical file and immutable Version so the renderer can offer installation
  // after a reload without marking newer versions of the same file.
  async markPromptUploadsOcrRequired(input: {
    projectId: string
    sessionId: string
    promptMessageId: string
    uploads: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  }): Promise<void> {
    const identities = new Set(input.uploads.map(uploadIdentityKey))
    if (identities.size === 0) return
    const scope: RuntimeSessionTurnScope = {
      projectId: input.projectId,
      sessionId: input.sessionId,
      promptMessageId: input.promptMessageId,
      agentFrameId: '',
      messageBranchId: '',
      runtimeSegmentId: '',
      executionId: `attachment-ocr:${input.promptMessageId}`
    }
    const markMessage = <
      Message extends { id: string; uploads?: Array<{ id: string; versionId?: string }> }
    >(
      message: Message
    ): Message => {
      if (message.id !== input.promptMessageId) return message
      const matches = (upload: { id: string; versionId?: string }): boolean =>
        identities.has(uploadIdentityKey(upload))
      if (!message.uploads?.some(matches)) return message
      return {
        ...message,
        uploads: message.uploads.map((upload) =>
          matches(upload) ? { ...upload, pdfOcrRequired: true as const } : upload
        )
      }
    }
    const committed = await this.dependencies.mutateSession(scope, (latest) => ({
      ...latest,
      messages: latest.messages.map(markMessage),
      ...(latest.conversationGraph
        ? {
            conversationGraph: {
              ...latest.conversationGraph,
              messages: latest.conversationGraph.messages.map(markMessage)
            }
          }
        : {})
    }))
    this.publishSessionUpdated(committed)
  }

  async begin(
    scope: RuntimeSessionTurnScope,
    admission: RuntimeSessionAdmission = {},
    continuation?: RuntimeSessionContinuationAdmission,
    ordinarySend?: RuntimeSessionOrdinarySend
  ): Promise<PersistedChatSession> {
    // Continuations have a fresh storage budget after Skill/reload preparation. Controls stay
    // separate from admission because its remaining provider bindings are persisted below.
    const deadline = Date.now() + TERMINAL_CONTINUATION_WAIT_BUDGET_MS
    const assertCurrent = (): void => {
      ordinarySend?.assertCurrent()
      if (!continuation) return
      continuation.signal.throwIfAborted()
      continuation.assertCurrent()
      if (Date.now() >= deadline) throw new Error('Main runtime completion has not committed yet.')
    }
    const wait = <Result>(operation: Promise<Result>): Promise<Result> =>
      continuation ? this.waitForStorage(operation, continuation.signal, deadline) : operation
    assertCurrent()
    if (continuation)
      await this.waitForTerminalWrites(scope.sessionId, continuation.signal, deadline)
    else await this.assertAdmissionAvailable(scope.sessionId)
    assertCurrent()
    // Detached responses are published against the stopped interaction. Plan feedback
    // then starts a different prompt, while approval/question answers reuse the old one.
    // A queued follow-up must not wait behind detached terminal retries. Include prior terminal
    // batches in its admission write, preserving both transcripts in one durable mutation.
    const previousTurn = this.turns.get(turnKey(scope.sessionId, scope.promptMessageId))
    const priorBatches: Array<{ turn: Turn; batch: AcpRuntimeEvent[] }> = []
    for (const turn of this.turns.values()) {
      if (turn.scope.sessionId === scope.sessionId && turn.terminalObserved) {
        if (turn.terminalCommit) priorBatches.push({ turn, batch: turn.pending.slice() })
        else await wait(this.flush(scope.sessionId, turn.scope.promptMessageId))
      }
    }
    assertCurrent()
    let loaded = await wait(this.dependencies.loadSession(scope))
    assertCurrent()
    if (!loaded) throw new Error('Runtime Session turn is not durable.')
    const retryRevision = ordinarySend?.retryRevision
    const preparation = loaded.promptPreparation
    const preparationId =
      ordinarySend?.retryPreparationId ??
      (retryRevision === undefined ? preparation?.id : undefined)
    const prompt = loaded.conversationGraph?.messages.find(({ id }) => id === scope.promptMessageId)
    const managedSend =
      ordinarySend &&
      (retryRevision !== undefined ||
        (preparation?.mode === 'new' &&
          preparation.promptMessageId === scope.promptMessageId &&
          prompt?.role === 'user' &&
          !prompt.supersedesMessageId &&
          !prompt.attribution &&
          !isHiddenControlMessage(prompt)))
    const assertUnpublished = (session: PersistedChatSession): void =>
      assertUnpublishedSend(session, scope, preparationId, retryRevision)
    if (managedSend) assertUnpublished(loaded)
    for (const { turn, batch } of priorBatches) loaded = this.applyTurnEvents(loaded, turn, batch)
    const sameExecution =
      previousTurn?.scope.executionId === scope.executionId &&
      previousTurn.scope.agentFrameId === scope.agentFrameId &&
      previousTurn.scope.messageBranchId === scope.messageBranchId &&
      previousTurn.scope.runtimeSegmentId === scope.runtimeSegmentId &&
      !(
        admission.approvedHandoffContinuation &&
        previousTurn.terminalObserved &&
        previousTurn.approvedHandoffContinuation?.()
      )
    if (!sameExecution) {
      loaded = admitApplicationPrompt(loaded, scope, admission, this.now())
      loaded = admitDelegatedMessage(loaded, scope, admission, this.now())
    }
    const resolveContinuationRun = (
      session: PersistedChatSession
    ): PersistedActiveRun | undefined =>
      retryRevision !== undefined && !preparationId
        ? {
            promptMessageId: scope.promptMessageId,
            startedAt: Math.max(this.now(), (session.runtimeTranscriptLastRun?.startedAt ?? 0) + 1)
          }
        : admission.delegationSettlement && !sameExecution
          ? delegationSettlementRunFor(session, scope, this.now())
          : (continuationRunFor(session, scope, this.now(), admission.planDeliveryCommandId) ??
            this.approvedHandoffRunFor(session, scope, admission))
    const continuationRun = resolveContinuationRun(loaded)
    const promptRuntimeSegmentId = sameExecution
      ? previousTurn.promptRuntimeSegmentId
      : admission.delegatedMessageId
        ? loaded.conversationGraph!.messages.find(({ id }) => id === scope.promptMessageId)!
            .runtimeSegmentId!
        : resolvePromptRuntimeSegmentId(loaded, scope, admission.applicationPrompt)
    assertScopeMatchesSession(scope, loaded, continuationRun === undefined, promptRuntimeSegmentId)
    const admittedRun = loaded.activeRun ?? continuationRun

    const key = turnKey(scope.sessionId, scope.promptMessageId)
    const existing = this.turns.get(key)
    if (existing) {
      if (existing.scope.executionId !== scope.executionId || continuationRun) {
        const nextRunStartedAt = admittedRun?.startedAt
        if (
          !existing.terminalObserved ||
          (existing.pending.length > 0 && !existing.terminalCommit) ||
          nextRunStartedAt === undefined ||
          nextRunStartedAt <= existing.runStartedAt
        ) {
          throw new Error('Runtime Session turn is already owned by another execution.')
        }
        existing.cancelScheduledFlush?.()
      } else {
        return loaded
      }
    }
    for (const turn of this.turns.values()) {
      if (turn === existing && turn.scope.executionId !== scope.executionId) continue
      if (turn.scope.sessionId === scope.sessionId) {
        if (turn.terminalObserved && (turn.pending.length === 0 || turn.terminalCommit)) {
          continue
        }
        throw new Error('Runtime Session turn is superseded by another registered turn.')
      }
    }
    // The coordinator stamps Main's runtime ownership in this identity mutation. Await it before
    // provider dispatch so a renderer save can never become the first durable writer for the turn.
    const admissionStarted = Promise.withResolvers<void>()
    await admission.applicationPrompt?.beforeSessionWrite?.()
    assertCurrent()
    const mutate = (latest: PersistedChatSession): PersistedChatSession => {
      // This callback can be queued behind a global operation. A rejected wait must never
      // gain durable execution authority when that operation eventually releases the lane.
      assertCurrent()
      if (managedSend) assertUnpublished(latest)
      admissionStarted.resolve()
      for (const { turn, batch } of priorBatches) latest = this.applyTurnEvents(latest, turn, batch)
      latest = admitApplicationPrompt(latest, scope, admission, this.now())
      latest = admitDelegatedMessage(latest, scope, admission, this.now())
      // Recheck against the durable record Main is about to write, including the parent path for
      // a settlement wake. A re-armed run must be newer than the run it replaces.
      const resumedRun = resolveContinuationRun(latest)
      if (
        !admission.delegatedMessageId &&
        resolvePromptRuntimeSegmentId(latest, scope, admission.applicationPrompt) !==
          promptRuntimeSegmentId
      )
        throw new Error('Runtime Session prompt Segment changed before admission.')
      assertScopeMatchesSession(scope, latest, resumedRun === undefined, promptRuntimeSegmentId)
      const {
        reviewOwner = 'renderer',
        planDeliveryCommandId: _planDeliveryCommandId,
        delegatedMessageId: _delegatedMessageId,
        applicationPrompt: _applicationPrompt,
        approvedHandoffContinuation: _approvedHandoffContinuation,
        delegationSettlement: _delegationSettlement,
        ...runtimeBinding
      } = admission
      void _planDeliveryCommandId
      void _delegatedMessageId
      void _applicationPrompt
      void _approvedHandoffContinuation
      void _delegationSettlement
      const durableAdmission = {
        executionId: scope.executionId,
        promptMessageId: scope.promptMessageId,
        promptRuntimeSegmentId,
        rootFrameId: latest.conversationGraph!.rootFrameId,
        agentFrameId: scope.agentFrameId,
        messageBranchId: scope.messageBranchId,
        runtimeSegmentId: scope.runtimeSegmentId
      }
      const previousAdmission = latest.runtimeSessionAdmissions?.find(
        ({ executionId }) => executionId === scope.executionId
      )
      if (
        previousAdmission &&
        Object.entries(durableAdmission).some(
          ([key, value]) => previousAdmission[key as keyof typeof durableAdmission] !== value
        )
      )
        throw new Error('Runtime Session execution conflicts with its durable admission.')
      let next: PersistedChatSession = {
        ...latest,
        ...(resumedRun ? { activeRun: resumedRun, status: 'running' as const } : {}),
        ...runtimeBinding,
        runtimeSessionAdmissions: previousAdmission
          ? latest.runtimeSessionAdmissions
          : [...(latest.runtimeSessionAdmissions ?? []), durableAdmission],
        runtimeTranscriptReviewOwner: {
          promptMessageId: scope.promptMessageId,
          owner: reviewOwner
        },
        updatedAt: Math.max(latest.updatedAt, this.now())
      }
      if (next.promptPreparation?.promptMessageId === scope.promptMessageId)
        delete next.promptPreparation
      next = setTurnOutcome(next, scope.promptMessageId, undefined)
      if (next.resumeRecovery?.promptMessageId === scope.promptMessageId) {
        delete next.resumeRecovery
      }
      return next
    }
    const committing = this.mutateSession(
      scope,
      'begin-turn',
      mutate,
      managedSend
        ? {
            beginOrdinarySend: {
              retryExpiredPreparation: retryRevision === undefined,
              assertCurrent,
              assertUnpublished
            }
          }
        : undefined
    )
    if (continuation) {
      await wait(Promise.race([admissionStarted.promise, committing.then(() => undefined)]))
    }
    // Once the physical admission write starts, await its result rather than abandoning it.
    // Prompt workflow owns cancellation before dispatch after an already-started write finishes.
    let session: PersistedChatSession
    try {
      session = await committing
    } catch (error) {
      if (!managedSend || !(error instanceof SessionSendPreparationExpiredError)) throw error
      assertCurrent()
      if (!preparationId) throw new RuntimeSessionSendExpiredError(scope, error.revision, error)
      let released: PersistedChatSession
      try {
        released = await this.dependencies.mutateSession(scope, (latest) => {
          assertCurrent()
          if (sessionRevision(latest) !== error.revision) throw error
          assertUnpublished(latest)
          return recordRestartTurnOutcome(latest, latest)
        })
      } catch (cleanupError) {
        // A prolonged storage problem can also block the compensating write. The exact
        // original preparation is still usable only if authority still proves it unchanged.
        assertCurrent()
        const latest = await this.dependencies.loadSession(scope)
        if (!latest || sessionRevision(latest) !== error.revision) throw cleanupError
        assertUnpublished(latest)
        assertCurrent()
        throw new RuntimeSessionSendExpiredError(scope, error.revision, error, preparationId)
      }
      if (released.promptPreparation || released.activeRun || released.status !== 'idle')
        throw error
      assertCurrent()
      throw new RuntimeSessionSendExpiredError(scope, sessionRevision(released), error)
    }
    for (const { turn, batch } of priorBatches) {
      turn.pending = turn.pending.filter((event) => !batch.some(({ id }) => id === event.id))
      if (turn.terminalCommit && turn.pending.length === 0) {
        clearTimeout(turn.terminalCommit.timer)
        this.publishTerminal(
          { ...turn.terminalCommit.event, publicationOwner: 'main' },
          turn.terminalCommit.publish
        )
        turn.terminalCommit = undefined
      }
    }
    existing?.cancelScheduledFlush?.()
    if (existing?.terminalCommit) clearTimeout(existing.terminalCommit.timer)
    this.turns.set(key, {
      scope: { ...scope },
      // Admission guarantees a run: the turn already owns one, or its continuation re-armed it.
      runStartedAt: session.activeRun!.startedAt,
      promptRuntimeSegmentId,
      pending: [],
      acceptedEventIds: new Set(),
      terminalEventIds: new Set(),
      tail: Promise.resolve(),
      terminalObserved: false,
      elicitationReceipts: new Map(
        (session.conversationGraph?.activities ?? [])
          .filter(
            (activity) =>
              activity.promptMessageId === scope.promptMessageId &&
              activity.elicitation?.continuationPending
          )
          .map((activity) => [activity.id, activity.elicitation?.respondedAt])
      ),
      replayConsumptionPending: false,
      ...(admission.applicationPrompt && {
        applicationReplay: admission.applicationPrompt.reset
          ? (session.pendingHistoryReplay ?? null)
          : null
      })
    })
    this.trimTurns()
    return session
  }

  async assertSendDispatchCurrent(scope: RuntimeSessionTurnScope): Promise<void> {
    const turn = this.turns.get(turnKey(scope.sessionId, scope.promptMessageId))
    const latest = await this.dependencies.loadSession(scope)
    if (
      !latest ||
      !turn ||
      this.turns.get(turnKey(scope.sessionId, scope.promptMessageId)) !== turn ||
      turn.scope.executionId !== scope.executionId ||
      turn.terminalObserved ||
      latest.activeRun?.startedAt !== turn.runStartedAt ||
      !latest.runtimeSessionAdmissions?.some(
        (admission) =>
          admission.executionId === scope.executionId &&
          admission.promptMessageId === scope.promptMessageId &&
          admission.messageBranchId === scope.messageBranchId &&
          admission.agentFrameId === scope.agentFrameId &&
          admission.runtimeSegmentId === scope.runtimeSegmentId &&
          admission.promptRuntimeSegmentId === turn.promptRuntimeSegmentId
      )
    )
      throw new Error('The runtime admission is no longer current.')
    assertScopeMatchesSession(scope, latest, true, turn.promptRuntimeSegmentId)
    assertCurrentSendPath(latest, scope)
  }

  async preparePermissionTranscript(
    request: AcpPermissionRequest,
    promptMessageId: string
  ): Promise<PersistedChatSession | undefined> {
    const key = turnKey(request.sessionId, promptMessageId)
    const turn = this.turns.get(key)
    const flushed = await this.flush(request.sessionId, promptMessageId)
    if (request.isMcp !== true) return flushed
    if (!turn) throw new Error('Permission request has no registered Runtime Session execution.')
    // The ACP permission RPC contains the actual tool call. Its preceding notification can still
    // be suspended behind provider-acceptance persistence, so flushing that lane alone is not proof.
    const committed = await this.mutateSession(turn.scope, 'prepare-permission', (latest) => {
      assertScopeMatchesSession(turn.scope, latest, true, turn.promptRuntimeSegmentId)
      const graph = latest.conversationGraph!
      const frame = graph.frames.find(({ id }) => id === turn.scope.agentFrameId)
      if (
        this.turns.get(key) !== turn ||
        turn.terminalObserved ||
        latest.activeRun?.startedAt !== turn.runStartedAt ||
        graph.activeFrameId !== turn.scope.agentFrameId ||
        frame?.activeBranchId !== turn.scope.messageBranchId
      )
        throw new Error('Permission request belongs to a superseded Runtime Session execution.')
      const existing = graph.activities.find(({ id }) => id === request.toolCallId)
      if (existing) {
        if (
          existing.promptMessageId !== promptMessageId ||
          existing.agentFrameId !== turn.scope.agentFrameId ||
          existing.messageBranchId !== turn.scope.messageBranchId ||
          existing.runtimeSegmentId !== turn.scope.runtimeSegmentId ||
          (existing.status !== 'pending' && existing.status !== 'in_progress')
        )
          throw new Error('Permission tool call conflicts with its durable activity identity.')
        return latest
      }
      if (request.status && request.status !== 'pending' && request.status !== 'in_progress')
        throw new Error('Permission request cannot reopen a terminal tool call.')
      return applyRuntimeSessionEvents(latest, turn.scope, [
        {
          id: `permission-tool:${request.requestId}`,
          kind: 'tool',
          level: 'info',
          timestamp: Math.max(this.now(), turn.runStartedAt),
          sessionId: request.sessionId,
          promptMessageId,
          toolCallId: request.toolCallId,
          title: request.title,
          providerToolName: request.providerToolName ?? request.mcpIdentity,
          toolKind: request.toolKind,
          toolLocations: request.toolLocations,
          rawInput: request.rawInput,
          status: request.status ?? 'in_progress'
        }
      ])
    })
    this.notifyCommitted(committed)
    return committed
  }

  async consumeReplay(
    sessionId: string,
    promptMessageId: string
  ): Promise<PersistedChatSession | undefined> {
    const turn = this.turns.get(turnKey(sessionId, promptMessageId))
    if (!turn) return undefined
    turn.replayConsumptionPending = true
    return this.flush(sessionId, promptMessageId)
  }

  private steeringTurn(
    sessionId: string,
    promptMessageId: string,
    executionId: string
  ): Turn | undefined {
    const turn = this.turns.get(turnKey(sessionId, promptMessageId))
    if (turn?.scope.executionId !== executionId || this.now() < turn.runStartedAt) return
    for (const other of this.turns.values()) {
      if (
        other !== turn &&
        other.scope.sessionId === sessionId &&
        other.runStartedAt >= turn.runStartedAt
      )
        return
    }
    return turn
  }

  async canSteer(
    sessionId: string,
    promptMessageId: string,
    executionId: string
  ): Promise<boolean> {
    const turn = this.steeringTurn(sessionId, promptMessageId, executionId)
    if (!turn || turn.terminalObserved) return false
    const latest = await this.dependencies.loadSession(turn.scope)
    return (
      this.steeringTurn(sessionId, promptMessageId, executionId) === turn &&
      !turn.terminalObserved &&
      latest?.activeRun?.promptMessageId === promptMessageId &&
      latest.activeRun.startedAt === turn.runStartedAt &&
      this.steeringBranchMatches(latest, turn.scope)
    )
  }

  private steeringBranchMatches(
    session: PersistedChatSession,
    scope: RuntimeSessionTurnScope
  ): boolean {
    const graph = session.conversationGraph
    return (
      graph?.activeFrameId === scope.agentFrameId &&
      graph.frames.find(({ id }) => id === scope.agentFrameId)?.activeBranchId ===
        scope.messageBranchId
    )
  }

  admitSteering(
    event: AcpRuntimeEvent
  ): 'live' | 'unconfirmed' | Promise<'committed' | 'unconfirmed'> {
    const { sessionId, promptMessageId, promptExecutionId } = event
    if (!sessionId || !promptMessageId || !promptExecutionId) return 'unconfirmed'
    const turn = this.steeringTurn(sessionId, promptMessageId, promptExecutionId)
    if (!turn) return 'unconfirmed'
    if (!turn.terminalObserved) return 'live'
    return this.commitLateSteering(turn, event)
  }

  private async commitLateSteering(
    turn: Turn,
    event: AcpRuntimeEvent
  ): Promise<'committed' | 'unconfirmed'> {
    const { scope } = turn
    const { sessionId, promptMessageId, executionId } = scope
    try {
      const signal = AbortSignal.timeout(TERMINAL_CONTINUATION_WAIT_BUDGET_MS)
      await this.waitForTerminalWrites(sessionId, signal)
      const saved = await this.waitForStorage(
        this.mutateSession(scope, 'flush-events', (latest) => {
          signal.throwIfAborted()
          if (
            this.steeringTurn(sessionId, promptMessageId, executionId) !== turn ||
            latest.activeRun ||
            latest.runtimeTranscriptLastRun?.promptMessageId !== promptMessageId ||
            latest.runtimeTranscriptLastRun.startedAt !== turn.runStartedAt ||
            !this.steeringBranchMatches(latest, scope)
          )
            return latest
          assertScopeMatchesSession(scope, latest, false, turn.promptRuntimeSegmentId)
          return applyRuntimeSessionEvents(latest, scope, [event])
        }),
        signal,
        Date.now() + TERMINAL_CONTINUATION_WAIT_BUDGET_MS
      )
      return saved.messages.some(
        (message) =>
          message.id === event.messageId && message.responseToMessageId === promptMessageId
      )
        ? 'committed'
        : 'unconfirmed'
    } catch {
      return 'unconfirmed'
    }
  }

  accept(event: AcpRuntimeEvent): void {
    if (!event.sessionId || !event.promptMessageId || event.publicationOwner === 'main') return
    // Thought chunks are private reasoning and are intentionally excluded from the durable
    // transcript projection. Do not queue them for the runtime-session flush loop: a long turn can
    // otherwise keep cloning and scheduling persistence batches for data that is discarded anyway.
    if (event.kind === 'thought') return
    const turn = this.turns.get(turnKey(event.sessionId, event.promptMessageId))
    if (
      !turn ||
      (event.promptExecutionId !== undefined &&
        event.promptExecutionId !== turn.scope.executionId) ||
      event.timestamp < turn.runStartedAt ||
      turn.acceptedEventIds.has(event.id) ||
      turn.terminalEventIds.has(event.id)
    )
      return
    turn.acceptedEventIds.add(event.id)
    turn.pending.push(structuredClone(event))
    if (event.kind === 'stop' || event.kind === 'error') {
      turn.terminalObserved = true
      // Terminal events are committed before being republished to renderer observers. Retain their
      // identities for this bounded turn lifetime so the publication callback cannot requeue the
      // same terminal after a successful flush has released streaming-event deduplication state.
      turn.terminalEventIds.add(event.id)
    }
    if (!turn.cancelScheduledFlush && !turn.terminalCommit) {
      const schedule = this.dependencies.scheduleFlush ?? defaultScheduleFlush
      turn.cancelScheduledFlush = schedule(() => {
        turn.cancelScheduledFlush = undefined
        void this.flush(turn.scope.sessionId, turn.scope.promptMessageId).catch(() => undefined)
      }, this.dependencies.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS)
    }
  }

  // The first attempt is synchronous with finalization. Failures retain the exact event identity;
  // their retries are explicitly activated after the coordinator releases prompt admission.
  async commitTerminal(
    event: AcpRuntimeEvent,
    publish: (event: AcpRuntimeEvent) => void
  ): Promise<void> {
    const turn = this.turns.get(turnKey(event.sessionId ?? '', event.promptMessageId ?? ''))
    if (!turn) throw new Error('Terminal event has no registered Runtime Session turn.')
    if (event.promptExecutionId !== undefined && event.promptExecutionId !== turn.scope.executionId)
      return
    event = {
      ...event,
      // A Web client can start a run ahead of the backend clock. Only the matching
      // execution can override the timestamp fence used by accept() for stale events.
      timestamp:
        event.promptExecutionId === turn.scope.executionId
          ? Math.max(event.timestamp, turn.runStartedAt)
          : event.timestamp,
      terminalScope: {
        projectId: turn.scope.projectId,
        executionId: turn.scope.executionId,
        startedAt: turn.runStartedAt,
        agentFrameId: turn.scope.agentFrameId,
        messageBranchId: turn.scope.messageBranchId,
        runtimeSegmentId: turn.scope.runtimeSegmentId
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    turn.terminalReceipt = { eventId: event.id, promise, resolve }
    this.accept(event)
    try {
      await this.flushTerminalWithin(turn, TERMINAL_COMMIT_INITIAL_BUDGET_MS, event.id)
      this.publishTerminal({ ...event, publicationOwner: 'main' }, publish)
    } catch (error) {
      const previous = turn.terminalCommit
      if (previous?.timer) clearTimeout(previous.timer)
      turn.cancelScheduledFlush?.()
      turn.cancelScheduledFlush = undefined
      turn.terminalCommit = { event, publish, error, attempts: 1 }
    }
  }

  // Only the approved handoff may replace the cancellation used to drain its originating
  // Attempt. Ordinary late provider errors must continue to respect the cancellation fence.
  async commitApprovedHandoffFailure(
    event: AcpRuntimeEvent,
    publish: (event: AcpRuntimeEvent) => void,
    isCurrent: () => boolean,
    originalStartedAt: number
  ): Promise<void> {
    const turn = this.turns.get(turnKey(event.sessionId ?? '', event.promptMessageId ?? ''))
    if (
      !turn ||
      event.promptExecutionId !== turn.scope.executionId ||
      turn.runStartedAt !== originalStartedAt ||
      !isCurrent()
    )
      return
    turn.approvedHandoffFailures ??= new Map()
    turn.approvedHandoffFailures.set(event.id, isCurrent)
    await this.commitTerminal(event, publish)
    this.retryTerminalCommits(turn.scope.sessionId)
  }

  private applyTurnEvents(
    latest: PersistedChatSession,
    turn: Turn,
    events: readonly AcpRuntimeEvent[]
  ): PersistedChatSession {
    if (!events.some(({ id }) => turn.approvedHandoffFailures?.has(id)))
      return applyRuntimeSessionEvents(latest, turn.scope, events)
    let next = latest
    let ordinary: AcpRuntimeEvent[] = []
    const flushOrdinary = (): void => {
      if (ordinary.length) next = applyRuntimeSessionEvents(next, turn.scope, ordinary)
      ordinary = []
    }
    for (const event of events) {
      const isCurrent = turn.approvedHandoffFailures?.get(event.id)
      if (!isCurrent) {
        ordinary.push(event)
        continue
      }
      flushOrdinary()
      const scope = turn.scope
      const prompt = next.conversationGraph?.messages.find(({ id }) => id === scope.promptMessageId)
      const witness = next.activeRun ?? next.runtimeTranscriptLastRun
      const frame = next.conversationGraph?.frames.find(({ id }) => id === scope.agentFrameId)
      const admission = next.runtimeSessionAdmissions?.find(
        ({ executionId }) => executionId === scope.executionId
      )
      if (
        !isCurrent() ||
        this.turns.get(turnKey(scope.sessionId, scope.promptMessageId)) !== turn ||
        next.conversationGraph?.activeFrameId !== scope.agentFrameId ||
        frame?.activeBranchId !== scope.messageBranchId ||
        next.conversationGraph.runtimeSegments
          .filter(({ agentFrameId }) => agentFrameId === scope.agentFrameId)
          .at(-1)?.id !== scope.runtimeSegmentId ||
        !admission ||
        admission.promptMessageId !== scope.promptMessageId ||
        admission.agentFrameId !== scope.agentFrameId ||
        admission.messageBranchId !== scope.messageBranchId ||
        admission.runtimeSegmentId !== scope.runtimeSegmentId ||
        !witness ||
        witness.promptMessageId !== scope.promptMessageId ||
        witness.startedAt !== turn.runStartedAt ||
        (!next.activeRun && prompt?.turnOutcome?.kind !== 'cancelled')
      )
        continue
      // Re-arm only in this mutation's projection, never in durable admission or provider state.
      // That lets the ordinary terminal projection settle messages/tools and legacy fields while
      // retaining the generic cancelled-provider guard for every other event.
      next = applyRuntimeSessionEvents(
        { ...next, activeRun: { ...witness }, resumeRecovery: undefined },
        scope,
        [event]
      )
    }
    flushOrdinary()
    return next
  }

  private publishTerminal(event: AcpRuntimeEvent, publish: (event: AcpRuntimeEvent) => void): void {
    try {
      publish(event)
    } catch (error) {
      try {
        log.warn(
          'Runtime terminal committed; observer publication failed.',
          diagnosticErrorFields(error)
        )
      } catch {
        /* An observer cannot turn a durable commit into a persistence failure. */
      }
    }
  }

  private async flushTerminalWithin(turn: Turn, budget: number, eventId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const flush = this.flush(turn.scope.sessionId, turn.scope.promptMessageId)
    // The lane continues indexing and may drain more events. Only this terminal event's
    // authoritative commit can acknowledge it before the full flush completes.
    const receipt = turn.terminalReceipt
    const flushed = receipt?.eventId === eventId ? Promise.race([receipt.promise, flush]) : flush
    // A write that outlives its budget may still commit. Judge it by its eventual result so a slow
    // success publishes the real terminal instead of leaving only the uncommitted live release.
    void flushed.then(
      () => {
        if (timedOut) this.publishLateCommit(turn, eventId)
      },
      () => undefined
    )
    try {
      await Promise.race([
        flushed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            reject(new Error('Runtime Session terminal commit timed out.'))
          }, budget)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private publishLateCommit(turn: Turn, eventId: string): void {
    const commit = turn.terminalCommit
    if (!commit || commit.event.id !== eventId) return
    clearTimeout(commit.timer)
    turn.terminalCommit = undefined
    this.publishTerminal({ ...commit.event, publicationOwner: 'main' }, commit.publish)
  }

  async retryTerminalCommitNow(
    sessionId: string,
    promptMessageId: string,
    executionId: string
  ): Promise<void> {
    const turn = this.turns.get(turnKey(sessionId, promptMessageId))
    const commit = turn?.terminalCommit
    if (!turn || !commit || turn.scope.executionId !== executionId) return
    await this.flushTerminalWithin(turn, TERMINAL_ADMISSION_WAIT_BUDGET_MS, commit.event.id)
    if (turn.terminalCommit !== commit) return
    turn.terminalCommit = undefined
    this.publishTerminal({ ...commit.event, publicationOwner: 'main' }, commit.publish)
  }

  retryTerminalCommits(sessionId: string): void {
    for (const turn of this.turns.values()) {
      const commit = turn.terminalCommit
      if (turn.scope.sessionId !== sessionId || !commit || commit.retryStarted !== undefined)
        continue
      commit.retryStarted = Date.now()
      commit.timer = setTimeout(() => {
        this.retryTerminalCommit(turn, commit).catch((error) => {
          this.logTerminalFailure('Runtime terminal commit retry failed.', error)
        })
      }, 0)
    }
  }

  private async retryTerminalCommit(
    turn: Turn,
    commit: NonNullable<Turn['terminalCommit']>
  ): Promise<void> {
    while (turn.terminalCommit === commit && commit.attempts < TERMINAL_COMMIT_MAX_ATTEMPTS) {
      const remaining = TERMINAL_COMMIT_RETRY_BUDGET_MS - (Date.now() - commit.retryStarted!)
      if (remaining <= 0) break
      commit.attempts += 1
      try {
        await this.flushTerminalWithin(turn, remaining, commit.event.id)
        if (turn.terminalCommit !== commit) return
        turn.terminalCommit = undefined
        this.publishTerminal({ ...commit.event, publicationOwner: 'main' }, commit.publish)
        return
      } catch (error) {
        commit.error = error
      }
    }
    if (turn.terminalCommit !== commit) return
    commit.exhausted = true
    turn.cancelScheduledFlush?.()
    turn.cancelScheduledFlush = undefined
    // Stop background flush scheduling. Durable state remains untouched and restart recovery owns it.
    const message = commit.error instanceof Error ? commit.error.message : String(commit.error)
    const missing =
      message === 'Cannot update a missing runtime Session.' ||
      message === 'Cannot mutate a session that has been deleted.'
    const liveEvent: AcpRuntimeEvent = {
      id: `${commit.event.id}:uncommitted`,
      sessionId: commit.event.sessionId,
      promptMessageId: commit.event.promptMessageId,
      promptExecutionId: turn.scope.executionId,
      terminalScope: commit.event.terminalScope,
      timestamp: commit.event.timestamp,
      title: commit.event.title,
      kind: 'error',
      level: 'error',
      text: INTERRUPTED_TURN_ERROR,
      interruptionCause: 'terminal-commit-failed',
      terminalCommitFailure: missing ? 'missing-record' : 'storage',
      terminalCommitError: message,
      failure: classifyFailure({ origin: 'session' }),
      publicationOwner: 'main'
    }
    try {
      this.dependencies.onTerminalCommitExhausted?.(
        turn.scope,
        liveEvent,
        () =>
          this.retryTerminalCommitNow(
            turn.scope.sessionId,
            turn.scope.promptMessageId,
            turn.scope.executionId
          ),
        () => this.assertAdmissionAvailable(turn.scope.sessionId)
      )
    } catch (error) {
      // The live release must still reach observers, or the Session would stay running.
      this.logTerminalFailure('Runtime terminal exhaustion could not be recorded.', error)
    }
    this.publishTerminal(liveEvent, commit.publish)
  }

  private logTerminalFailure(message: string, error: unknown): void {
    try {
      log.error(message, diagnosticErrorFields(error))
    } catch {
      /* Diagnostics cannot replace the terminal outcome being handled. */
    }
  }

  flush(sessionId: string, promptMessageId: string): Promise<PersistedChatSession | undefined> {
    const turn = this.turns.get(turnKey(sessionId, promptMessageId))
    if (!turn) return Promise.resolve(undefined)
    turn.cancelScheduledFlush?.()
    turn.cancelScheduledFlush = undefined
    const operation = turn.tail.then(() => this.flushTurn(turn))
    turn.flushOperation = operation
    turn.tail = operation.then(
      () => {
        if (turn.flushOperation === operation) turn.flushOperation = undefined
      },
      () => {
        if (turn.flushOperation === operation) turn.flushOperation = undefined
      }
    )
    return operation
  }

  private async flushTurn(turn: Turn): Promise<PersistedChatSession | undefined> {
    let committed: PersistedChatSession | undefined
    while (turn.pending.length > 0 || turn.replayConsumptionPending) {
      const batch = turn.pending.slice()
      const consumeReplay = turn.replayConsumptionPending
      let projection: PersistedChatSession | undefined
      let changes: RuntimeSessionChanges | undefined
      const applyBatch = (latest: PersistedChatSession): PersistedChatSession => {
        projection = undefined
        changes = undefined
        if (this.turns.get(turnKey(turn.scope.sessionId, turn.scope.promptMessageId)) !== turn)
          return latest
        // Admission may have included this batch while an older physical write was waiting for
        // the Session lane. Never replay its deltas over the newly committed execution.
        const pendingIds = new Set(turn.pending.map(({ id }) => id))
        const remainingBatch = batch.filter(({ id }) => pendingIds.has(id))
        if (remainingBatch.length === 0 && !consumeReplay) return latest
        assertScopeMatchesSession(
          turn.scope,
          latest,
          false,
          turn.promptRuntimeSegmentId,
          turn.terminalObserved
        )
        if (
          latest.activeRun?.promptMessageId === turn.scope.promptMessageId &&
          latest.activeRun.startedAt > turn.runStartedAt
        )
          return latest
        // A guarded handoff batch may return latest unchanged. Replay receipt cleanup still
        // owns a fresh root so the pure-mutation path never deletes fields from its input.
        const reduced: { session: PersistedChatSession; changes?: RuntimeSessionChanges } =
          consumeReplay || remainingBatch.some(({ id }) => turn.approvedHandoffFailures?.has(id))
            ? { session: this.applyTurnEvents(latest, turn, remainingBatch) }
            : applyRuntimeSessionEventsWithChanges(latest, turn.scope, remainingBatch)
        const next = { ...reduced.session }
        changes = reduced.changes
        if (consumeReplay) {
          // An application receipt can only settle the replay prepared for this execution.
          const path = activeRuntimeSessionPath(next.conversationGraph)
          if (
            turn.applicationReplay === undefined ||
            (turn.applicationReplay &&
              isDeepStrictEqual(turn.applicationReplay, next.pendingHistoryReplay) &&
              path?.agentFrameId === turn.scope.agentFrameId &&
              path.messageBranchId === turn.scope.messageBranchId &&
              path.runtimeSegmentId === turn.scope.runtimeSegmentId)
          ) {
            delete next.pendingHistoryReplay
            delete next.codexHistoryReplayDestination
            delete next.branchContextResetRequired
          }
          // Only decisions from before this Attempt were delivered by its prompt. A new question
          // answered during this Attempt belongs to a later continuation and keeps its receipt.
          const settle = <T extends NonNullable<PersistedChatSession['activities']>[number]>(
            activity: T
          ): T => {
            if (
              !activity.elicitation?.continuationPending ||
              !turn.elicitationReceipts.has(activity.id) ||
              turn.elicitationReceipts.get(activity.id) !== activity.elicitation.respondedAt
            )
              return activity
            const {
              continuationPending: _pending,
              continuationRecovery: _recovery,
              ...elicitation
            } = activity.elicitation
            void _pending
            void _recovery
            return { ...activity, elicitation }
          }
          if (next.conversationGraph) {
            next.conversationGraph = {
              ...next.conversationGraph,
              activities: next.conversationGraph.activities.map(settle)
            }
            // Flat activities intentionally omit turn identity. Derive them from the settled
            // graph so the persisted receipt and renderer projection cannot disagree.
            next.activities = resolveActiveConversationActivities(next.conversationGraph).activities
          }
          next.updatedAt = Math.max(next.updatedAt, this.now())
        }
        projection = next
        return next
      }
      const receipt = turn.terminalReceipt
      const acknowledge =
        receipt && batch.some(({ id }) => id === receipt.eventId) ? receipt.resolve : undefined
      committed = await this.mutateSession(turn.scope, 'flush-events', applyBatch, {
        // The projection is produced by applyBatch during the mutation, so bind the hint lazily.
        getChanges: (candidate) =>
          projection &&
          candidate.conversationGraph === projection.conversationGraph &&
          candidate.messages === projection.messages &&
          candidate.activities === projection.activities &&
          candidate.activityGroups === projection.activityGroups
            ? changes
            : undefined,
        ...(acknowledge ? { onJsonCommitted: acknowledge } : {})
      })
      const committedIds = new Set(batch.map(({ id }) => id))
      turn.pending = turn.pending.filter(({ id }) => !committedIds.has(id))
      for (const id of committedIds) turn.approvedHandoffFailures?.delete(id)
      if (consumeReplay) turn.replayConsumptionPending = false
      this.notifyCommitted(committed)
    }
    // Durable Message eventIds now own replay deduplication for flushed events. Keep only IDs that
    // arrived during the last mutation so an active streaming turn does not retain one Set entry
    // for every token/event.
    turn.acceptedEventIds = new Set(turn.pending.map(({ id }) => id))
    return committed
  }

  async publish(
    publication: RuntimeSessionArtifactPublication,
    event: { eventId?: string; timestamp?: number } = {}
  ): Promise<RuntimeSessionArtifactPublicationReceipt> {
    const turn = this.turns.get(turnKey(publication.appSessionId, publication.promptMessageId))
    if (!turn) throw new Error('Artifact publication has no registered Runtime Session turn.')
    if (publication.executionId !== turn.scope.executionId) {
      throw new Error('Artifact publication belongs to a superseded Runtime Session execution.')
    }
    const key = `${turnKey(publication.appSessionId, publication.promptMessageId)}:${publication.artifactClaimId}`
    let attempt = this.publications.get(key)
    if (attempt) {
      if (
        attempt.scope.executionId !== publication.executionId ||
        attempt.publication.runId !== publication.runId ||
        !sameArtifactDescriptorSet(attempt.publication.artifacts, publication.artifacts)
      ) {
        throw new Error('Artifact claim identity was reused with different publication facts.')
      }
    } else {
      attempt = {
        key,
        scope: turn.scope,
        eventId: event.eventId ?? `artifact:${publication.artifactClaimId}`,
        timestamp: event.timestamp ?? this.now(),
        publication: { ...publication, artifacts: [...publication.artifacts] }
      }
      this.publications.set(key, attempt)
      this.trimPublications()
    }
    if (attempt.receipt) return attempt.receipt
    if (!attempt.tail) {
      attempt.tail = this.publishAttempt(turn, attempt).finally(() => {
        attempt!.tail = undefined
      })
    }
    return attempt.tail
  }

  private async publishAttempt(
    turn: Turn,
    attempt: PublicationAttempt
  ): Promise<RuntimeSessionArtifactPublicationReceipt> {
    await this.flush(turn.scope.sessionId, turn.scope.promptMessageId)

    if (!attempt.messageId) {
      let stagedMessageId: string | undefined
      const staged = await this.mutateSession(turn.scope, 'stage-artifacts', (latest) => {
        assertScopeMatchesSession(turn.scope, latest, false, turn.promptRuntimeSegmentId)
        const attached = attachRuntimeSessionArtifacts(latest, turn.scope, {
          // This durable marker proves which claim was attached before irreversible finalization.
          // The actual runtime event id is attached with the finalized descriptors below.
          eventId: `artifact-claim:${attempt.publication.artifactClaimId}`,
          runId: attempt.publication.runId,
          artifacts: attempt.publication.artifacts,
          timestamp: attempt.timestamp
        })
        stagedMessageId = attached.messageId
        return attached.session
      })
      if (!stagedMessageId)
        throw new Error('Artifact publication did not resolve an owner Message.')
      attempt.messageId = stagedMessageId
      this.notifyCommitted(staged)
    }

    if (!attempt.finalizedArtifacts) {
      attempt.finalizedArtifacts = await this.dependencies.finalizeArtifacts({
        claimId: attempt.publication.artifactClaimId,
        messageId: attempt.messageId
      })
    }

    const committedIdentity = {
      projectId: turn.scope.projectId,
      sessionId: turn.scope.sessionId,
      promptMessageId: turn.scope.promptMessageId,
      artifactClaimId: attempt.publication.artifactClaimId,
      runId: attempt.publication.runId,
      messageId: attempt.messageId,
      artifacts: [...attempt.finalizedArtifacts]
    }
    try {
      const session = await this.mutateSession(turn.scope, 'attach-artifacts', (latest) => {
        assertScopeMatchesSession(turn.scope, latest, false, turn.promptRuntimeSegmentId)
        return attachRuntimeSessionArtifacts(latest, turn.scope, {
          messageId: attempt.messageId,
          eventId: attempt.eventId,
          runId: attempt.publication.runId,
          artifacts: attempt.finalizedArtifacts!,
          timestamp: attempt.timestamp
        }).session
      })
      const receipt = committedIdentity
      attempt.receipt = receipt
      this.trimPublications()
      this.notifyCommitted(session)
      return receipt
    } catch (cause) {
      throw new RuntimeSessionArtifactPublicationError(
        unconfirmedAttachmentMessage(committedIdentity),
        committedIdentity,
        { cause }
      )
    }
  }

  private async mutateSession(
    scope: RuntimeSessionTurnScope,
    phase:
      'begin-turn' | 'prepare-permission' | 'flush-events' | 'stage-artifacts' | 'attach-artifacts',
    mutate: (latest: PersistedChatSession) => PersistedChatSession,
    options?: RuntimeSessionMutationOptions
  ): Promise<PersistedChatSession> {
    try {
      return await this.dependencies.mutateSession(scope, mutate, {
        ...(phase === 'flush-events' || phase === 'stage-artifacts' || phase === 'attach-artifacts'
          ? { immutableCanonicalTranscript: true as const }
          : {}),
        ...(options?.getChanges ? { getChanges: options.getChanges } : {}),
        ...(options?.beginOrdinarySend ? { beginOrdinarySend: options.beginOrdinarySend } : {}),
        ...(options?.onJsonCommitted ? { onJsonCommitted: options.onJsonCommitted } : {})
      })
    } catch (error) {
      try {
        log.warn('Runtime Session mutation failed', {
          operation: 'runtime-session-mutation',
          phase,
          projectId: scope.projectId,
          sessionId: scope.sessionId,
          promptMessageId: scope.promptMessageId,
          executionId: scope.executionId,
          agentFrameId: scope.agentFrameId,
          messageBranchId: scope.messageBranchId,
          runtimeSegmentId: scope.runtimeSegmentId,
          ...diagnosticErrorFields(error)
        })
      } catch {
        // Logging cannot change the rejection or discard the batch retained for retry.
      }
      throw error
    }
  }

  private publishSessionUpdated(session: PersistedChatSession): void {
    try {
      this.dependencies.publishSessionUpdated?.(session)
    } catch {
      // Publication is observational and cannot erase a durable marker.
    }
  }

  private notifyCommitted(session: PersistedChatSession): void {
    try {
      this.dependencies.onCommitted?.(session)
    } catch {
      // Notification is observational and cannot erase a durable commit.
    }
  }

  private trimTurns(): void {
    if (this.turns.size <= MAX_RETAINED_TURNS) return
    for (const [key, turn] of this.turns) {
      if (!turn.terminalObserved || turn.pending.length > 0) continue
      this.turns.delete(key)
      if (this.turns.size <= MAX_RETAINED_TURNS) return
    }
  }

  private trimPublications(): void {
    if (this.publications.size <= MAX_RETAINED_PUBLICATIONS) return
    for (const [key, attempt] of this.publications) {
      if (!attempt.receipt) continue
      this.publications.delete(key)
      if (this.publications.size <= MAX_RETAINED_PUBLICATIONS) return
    }
  }
}
