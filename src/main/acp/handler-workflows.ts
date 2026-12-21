import { currentSendAttempt, traceMainSendWait, withSendAttempt } from '../send-attempt-diagnostics'
import type { AdmittedSessionResume } from './runtime-coordinator'
import {
  assertRuntimeSessionSendRetryCurrent,
  RuntimeSessionSendExpiredError
} from '../session-persistence/runtime-session-owner'
import { readSendAttemptIdentity } from '../../shared/send-attempt-diagnostics'
import { notebookUserOperation, withNotebookUserOperation } from '../notebook/execution-intent'
import { DelegateMessagePreAcceptanceError } from '../delegation/execution-port'
import { composerSend, isDesktopComposerCaller, withComposerSend } from './prompt-preparation-owner'
import { ApplicationCommandError } from '../../shared/application-command-contract'
import {
  shouldPersistSessionAgentConfiguration,
  type SessionAgentTargetResolver
} from './session-agent-target'
import { CodexSessionProviderMismatchError } from './session-resume-policy'
import { parseCodexSessionProviderMismatchParameters } from '../../shared/application-command-contract'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { redactSensitiveText } from '@aipoch/diagnostics'
import { createLogger, diagnosticErrorFields, errorLogFields } from '@aipoch/diagnostics/node'
import type {
  AcpContinueInterruptedTurnRequest,
  AcpCreateSessionRequest,
  AcpCreateSessionResponse,
  AcpPromptRequest,
  AcpPromptPreparationFailure,
  AcpResetSessionContextRequest,
  AcpResumeSessionRequest,
  AcpRuntimeState,
  AcpSaveAsSkillRequest
} from '../../shared/acp'
import {
  getActiveConversationContext,
  resolveMessageBranchPath
} from '../../shared/conversation-graph'
import { hasCurrentRunningDelegatedAttempt } from '../../shared/delegated-work-projection'
import type {
  HistoryReplayDescriptor,
  HistoryReplayTarget
} from '../../shared/history-replay-contract'
import { isHiddenControlMessage, type PersistedChatSession } from '../../shared/session-persistence'
import type { TaskNotificationService } from '../notifications/task-notifications'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import type { AcpCreateSessionWorkflow } from './create-session-workflow'
import { continueInterruptedTurn, SAVE_AS_SKILL_PROMPT } from './interrupted-turn-continuation'
import { buildSaveAsSkillHistoryReplay } from './save-as-skill-history'
import { isLocalSessionBranch } from '../../shared/session-branch-source'
import { freshSessionAttachment } from './session-agent-target'
import { bindResumeRequestToProject } from './session-project-binding'

const log = createLogger('acp')
const resumeLogHashKey = randomBytes(32)
const SAFE_RESUME_RPC_CODES = new Set([-32700, -32600, -32601, -32602, -32603, -32002])
const SAFE_RESUME_ERROR_KINDS = new Set([
  'resource_not_found',
  'not_found',
  'session_not_found',
  'conversation_not_found',
  'session_missing',
  'conversation_missing',
  'session_resume_failed',
  'conversation_restore_failed'
])
const SAFE_RESUME_SERVICES = new Set(['session', 'provider', 'mcp', 'transport'])

type ValidateAdmission = (resume: AdmittedSessionResume) => Promise<void>

type AcpHandlerWorkflowRuntime = {
  getState(): AcpRuntimeState
  hasLiveSession(projectId: string, sessionId: string): boolean
  captureSessionBackend(sessionId: string): AcpBackendGenerationView | undefined
  resumeSession(request: AcpResumeSessionRequest): Promise<AcpCreateSessionResponse>
  resetSessionContext(
    request: AcpResumeSessionRequest,
    persistAttachment?: (
      attached: AcpCreateSessionResponse,
      destination: string | undefined
    ) => Promise<void>
  ): Promise<AcpCreateSessionResponse>
  startPrompt(request: AcpPromptRequest, recoverDetached?: ValidateAdmission): Promise<void>
  getLatestUserPrompt(sessionId: string, promptMessageId: string): AcpPromptRequest | undefined
  startContinuation(request: AcpPromptRequest): Promise<void>
  startContinuationWhenDispatchAdmitted(
    request: AcpPromptRequest,
    validate: ValidateAdmission,
    delegatedMessageId?: string,
    onAdmissionQueued?: () => void,
    admitDispatch?: (operation: () => Promise<void>) => Promise<void>
  ): Promise<unknown>
}

type PromptNotifications = Pick<TaskNotificationService, 'trackPrompt' | 'untrackPrompt'>

type SessionArchiveAvailability = {
  withSessionAvailable<Result>(
    projectId: string,
    sessionId: string,
    operation: () => Promise<Result>
  ): Promise<Result>
  withSessionAvailableById<Result>(
    sessionId: string,
    operation: (projectId: string) => Promise<Result>
  ): Promise<Result>
}

type PromptState = AcpRuntimeState & { promptPreparationFailure?: AcpPromptPreparationFailure }

type AcpHandlerWorkflows = {
  createSession(request: AcpCreateSessionRequest): Promise<AcpCreateSessionResponse>
  resumeSession(request: AcpResumeSessionRequest): Promise<AcpCreateSessionResponse>
  resetSessionContext(request: AcpResetSessionContextRequest): Promise<AcpCreateSessionResponse>
  continueInterruptedTurn(request: AcpContinueInterruptedTurnRequest): Promise<PromptState>
  saveAsSkill(request: AcpSaveAsSkillRequest): Promise<AcpRuntimeState>
  sendPrompt(request: AcpPromptRequest): Promise<PromptState>
}

type InterruptedTurnSessionSource = {
  loadSession(projectId: string, sessionId: string): Promise<PersistedChatSession | undefined>
  prepareRuntimeResume?(projectId: string, sessionId: string): Promise<void>
  completeRuntimeAttachment?(
    projectId: string,
    sessionId: string,
    attached: AcpCreateSessionResponse,
    confirmedHistoryReplay?: { destination: string | undefined }
  ): Promise<void>
}

type PromptRecoverySource = InterruptedTurnSessionSource & {
  sessionProjectId(sessionId: string): Promise<string | undefined>
  loadPreparedSendAuthority?(
    projectId: string,
    sessionId: string
  ): Promise<PersistedChatSession | undefined>
  resolveSessionAgentTarget: SessionAgentTargetResolver
}

const retryPreparedPrompt = (): ApplicationCommandError =>
  new ApplicationCommandError(
    'session-revision-conflict',
    'The Session changed before sending. Retry to prepare the turn again.'
  )

class PreparedSendReconnectError extends Error {
  constructor(cause: Error) {
    super(redactSensitiveText(cause.message), { cause })
    this.name = 'PreparedSendReconnectError'
  }
}

const TEMPORARY_RECONNECT_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET'
])

const isTemporaryReconnectFailure = (error: unknown): error is Error => {
  if (
    !(error instanceof Error) ||
    error instanceof ApplicationCommandError ||
    error.name === 'AbortError'
  )
    return false
  return [error, safeRead(error, 'cause')].some((cause) => {
    if (!(cause instanceof Error) || cause.name === 'AbortError') return false
    const code = safeRead(cause, 'code')
    return (
      cause.name === 'TimeoutError' ||
      cause.message === 'ACP session resume timed out.' ||
      cause.message === 'ACP connection closed' ||
      (typeof code === 'string' && TEMPORARY_RECONNECT_CODES.has(code))
    )
  })
}

const recoverDetachedPrompt = async (
  source: PromptRecoverySource,
  request: AcpPromptRequest,
  resume: AdmittedSessionResume,
  projectId: string | undefined,
  interrupted = false,
  retry?: { failure: RuntimeSessionSendExpiredError; assertCurrent(): void }
): Promise<void> => {
  const readRetrySession = async (
    proof: NonNullable<typeof retry>
  ): Promise<PersistedChatSession> => {
    if (projectId !== proof.failure.scope.projectId || !source.loadPreparedSendAuthority)
      throw retryPreparedPrompt()
    proof.assertCurrent()
    const session = await source.loadPreparedSendAuthority(projectId, request.sessionId)
    proof.assertCurrent()
    if (!session) throw retryPreparedPrompt()
    assertRuntimeSessionSendRetryCurrent(session, proof.failure)
    return session
  }
  const session = retry
    ? await readRetrySession(retry)
    : projectId && (await source.loadSession(projectId, request.sessionId))
  if (
    !session ||
    session.id !== request.sessionId ||
    session.projectId !== projectId ||
    !session.agentConfiguration ||
    !session.agentFrameworkId ||
    !session.agentBackendId ||
    !session.providerSessionId ||
    session.specialistBindingPending
  )
    throw retryPreparedPrompt()
  if (!interrupted) {
    const provenance = request.provenanceContext
    const graph = session.conversationGraph
    if (!graph || !provenance?.promptMessageId) throw retryPreparedPrompt()
    const context = getActiveConversationContext(graph, provenance.promptMessageId)
    if (
      session.promptPreparation?.promptMessageId !== provenance.promptMessageId ||
      context.agentFrameId !== provenance.agentFrameId ||
      context.messageBranchId !== provenance.messageBranchId ||
      context.runtimeSegmentId !== provenance.runtimeSegmentId ||
      (session.pendingHistoryReplay && !request.contextReset)
    )
      throw retryPreparedPrompt()
  }
  const agentTarget = await source.resolveSessionAgentTarget(session)
  if (
    !agentTarget ||
    agentTarget.frameworkId !== session.agentFrameworkId ||
    shouldPersistSessionAgentConfiguration(session.agentConfiguration, agentTarget)
  )
    throw retryPreparedPrompt()
  let attachmentVerified = false
  retry?.assertCurrent()
  try {
    await resume(
      {
        sessionId: session.id,
        projectId: session.projectId,
        cwd: session.cwd,
        previousFrameworkId: session.agentFrameworkId,
        previousBackendId: session.agentBackendId,
        providerSessionId: session.providerSessionId,
        providerContinuityToken: session.providerContinuityToken,
        specialistId: session.specialistId,
        permissionProfile: session.permissionProfile,
        memoryEnabled: session.memoryEnabled !== false,
        agentTarget
      },
      (response) => {
        if (
          response.contextReset ||
          response.sessionId !== session.id ||
          response.frameworkId !== session.agentFrameworkId ||
          response.backendId !== session.agentBackendId ||
          response.providerSessionId !== session.providerSessionId ||
          response.providerContinuityToken !== session.providerContinuityToken
        )
          throw retryPreparedPrompt()
        attachmentVerified = true
      }
    )
  } catch (error) {
    if (!retry || attachmentVerified || !isTemporaryReconnectFailure(error)) throw error
    // Recheck durable authority under the pending start and its cancellation lease. When this
    // callback fails the coordinator cannot enter begin-turn or try to dispatch this request.
    await readRetrySession(retry)
    throw new PreparedSendReconnectError(error)
  }
}

type SaveAsSkillAdmission = (sessionId: string) => void | Promise<void>

const safeRead = (value: object, key: string): unknown => {
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

const saveAsSkillReplayTargetForBackend = (
  backend: AcpBackendGenerationView
): HistoryReplayTarget => {
  if (backend.framework.id === 'codex') {
    return backend.modelRoute === 'codex-bridge' ? 'codex-bridge' : 'codex-response'
  }
  return backend.framework.id
}

const prepareSaveAsSkillContinuation = (
  runtime: Pick<AcpHandlerWorkflowRuntime, 'captureSessionBackend' | 'hasLiveSession'>,
  session: PersistedChatSession | undefined,
  request: AcpSaveAsSkillRequest
): { session: PersistedChatSession; continuation: AcpPromptRequest } => {
  if (!session || session.projectId !== request.projectId || session.id !== request.sessionId) {
    throw new Error('Save as skill Session is unavailable.')
  }
  const sessionBackend = runtime.captureSessionBackend(session.id)
  if (
    !sessionBackend ||
    (session.agentFrameworkId && session.agentFrameworkId !== sessionBackend.framework.id) ||
    (session.agentBackendId && session.agentBackendId !== sessionBackend.backendId)
  ) {
    throw new Error('Save as skill Session backend is unavailable or changed.')
  }
  const replayDescriptor: HistoryReplayDescriptor = {
    target: saveAsSkillReplayTargetForBackend(sessionBackend),
    ...(sessionBackend.context.window ? { contextWindow: sessionBackend.context.window } : {})
  }
  const preparedControlRun =
    session.status === 'running' && session.activeRun?.promptMessageId === request.promptMessageId
  // Repository reads normalize a persisted prepared control into recovery before runtime admission.
  // A simultaneous replay is accepted only when it passes the verified context-reset checks below.
  const recoveredPreparedControlRun =
    session.resumeRecovery?.kind === 'resume-required' &&
    session.resumeRecovery.cause !== 'cancelled' &&
    session.resumeRecovery.promptMessageId === request.promptMessageId &&
    runtime.hasLiveSession(session.projectId, session.id)
  const graph = session.conversationGraph
  const frame = graph?.frames.find(({ id }) => id === graph.activeFrameId)
  const activeBranchMessages =
    graph && frame ? resolveMessageBranchPath(graph, frame.activeBranchId) : []
  const controlMessage = activeBranchMessages.at(-1)
  const previousMessage = activeBranchMessages.at(-2)
  const preparedControlTurn = Boolean(
    (preparedControlRun || recoveredPreparedControlRun) &&
    controlMessage?.id === request.promptMessageId &&
    controlMessage.role === 'user' &&
    controlMessage.turnIntent === 'save-as-skill' &&
    previousMessage?.role === 'agent' &&
    previousMessage.status === 'complete'
  )
  const controlRuntimeSegment = graph?.runtimeSegments.find(
    ({ id }) => id === controlMessage?.runtimeSegmentId
  )
  const latestFrameRuntimeSegment = graph?.runtimeSegments
    .filter(({ agentFrameId }) => agentFrameId === frame?.id)
    .at(-1)
  const verifiedContextReset = Boolean(
    controlMessage?.runtimeSegmentId &&
    previousMessage?.runtimeSegmentId &&
    controlMessage.runtimeSegmentId !== previousMessage.runtimeSegmentId &&
    controlRuntimeSegment?.id === latestFrameRuntimeSegment?.id &&
    controlRuntimeSegment?.agentFrameId === frame?.id &&
    controlRuntimeSegment?.frameworkId === sessionBackend.framework.id &&
    (!session.agentFrameworkId || session.agentFrameworkId === sessionBackend.framework.id)
  )
  const preparedContextResetReplay = Boolean(
    (preparedControlRun || recoveredPreparedControlRun) &&
    preparedControlTurn &&
    session.pendingHistoryReplay?.kind === 'all' &&
    verifiedContextReset
  )
  if (
    (session.pendingHistoryReplay && !preparedContextResetReplay) ||
    (session.resumeRecovery && !recoveredPreparedControlRun)
  ) {
    throw new Error('Save as skill requires a prepared Session.')
  }
  if (hasCurrentRunningDelegatedAttempt(session)) {
    throw new Error('Save as skill is unavailable while delegated work is still running.')
  }
  if (
    !graph ||
    !frame ||
    frame.id !== request.agentFrameId ||
    frame.activeBranchId !== request.messageBranchId
  ) {
    throw new Error('Save as skill stopped because the active conversation branch changed.')
  }
  if (!preparedControlTurn) {
    throw new Error('Save as skill requires a prepared control turn.')
  }

  const historyReplay = buildSaveAsSkillHistoryReplay(
    session,
    activeBranchMessages.slice(0, -1).filter((message) => !isHiddenControlMessage(message)),
    replayDescriptor,
    sessionBackend.context.supportsImageInput || request.supportsImageRelay === true
  )
  if (!historyReplay) {
    throw new Error('Save as skill conversation history could not be replayed.')
  }
  const provenanceContext = getActiveConversationContext(graph, request.promptMessageId)
  return {
    session,
    continuation: {
      sessionId: session.id,
      text: SAVE_AS_SKILL_PROMPT,
      memoryEnabled: session.memoryEnabled !== false,
      suppressUserMessage: true,
      provenanceContext,
      resumeFallback: {
        historyPreamble: historyReplay.historyPreamble,
        historyAttachments: historyReplay.historyAttachments,
        historyImages: historyReplay.historyImages
      },
      ...(verifiedContextReset
        ? {
            historyPreamble: historyReplay.historyPreamble,
            historyAttachments: historyReplay.historyAttachments,
            historyImages: historyReplay.historyImages,
            contextReset: true
          }
        : {})
    }
  }
}

const normalizedDiagnosticToken = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
  return normalized || undefined
}

const resumeSessionHash = (sessionId: string): string =>
  createHmac('sha256', resumeLogHashKey).update(sessionId).digest('hex').slice(0, 12)

const resumeErrorDiagnosticFields = (error: unknown): Record<string, unknown> => {
  const fields: Record<string, unknown> = diagnosticErrorFields(error)
  if (error instanceof CodexSessionProviderMismatchError) {
    const mismatch = parseCodexSessionProviderMismatchParameters(error.parameters)
    const facts = error.diagnostic
    return {
      configuredTransport: facts?.configuredTransport,
      codexAutoUseHttps: facts?.codexAutoUseHttps,
      effectiveProviderId: mismatch?.currentProvider,
      savedProviderId: mismatch?.savedProvider,
      codexCliVersion: facts?.codexCliVersion,
      codexAcpVersion: facts?.codexAcpVersion,
      policyDisposition: 'authoritative',
      policyReason: 'codex-provider-mismatch'
    }
  }
  if (typeof error !== 'object' || error === null) return fields

  const code = safeRead(error, 'code')
  if (typeof code === 'number' && Number.isFinite(code)) {
    fields.rpcCode = SAFE_RESUME_RPC_CODES.has(code) ? code : 'other'
  }

  const data = safeRead(error, 'data')
  if (typeof data !== 'object' || data === null) return fields

  const errorKind = normalizedDiagnosticToken(safeRead(data, 'errorKind'))
  if (errorKind) fields.errorKind = SAFE_RESUME_ERROR_KINDS.has(errorKind) ? errorKind : 'other'
  const service = normalizedDiagnosticToken(safeRead(data, 'service'))
  if (service) fields.service = SAFE_RESUME_SERVICES.has(service) ? service : 'other'
  return fields
}

const logResumeDiagnostic = (
  level: 'info' | 'error',
  message: string,
  data: Record<string, unknown>
): void => {
  try {
    log[level](message, data)
  } catch {
    // Diagnostics must never change the Resume result observed by the caller.
  }
}

const createPreparedSendRecovery = (
  runtime: AcpHandlerWorkflowRuntime,
  taskNotifications: PromptNotifications | undefined,
  interruptedTurnSessions: InterruptedTurnSessionSource | PromptRecoverySource | undefined
): {
  sendPrompt(request: AcpPromptRequest): Promise<PromptState>
  retry(request: AcpContinueInterruptedTurnRequest): Promise<PromptState>
} => {
  type RetryReceipt = {
    token: string
    request: AcpPromptRequest
    failure: RuntimeSessionSendExpiredError
  }
  type SendReservation = { receipt?: RetryReceipt }
  const sendRetries = new Map<string, SendReservation>()
  const startSend = async (
    request: AcpPromptRequest,
    reservation: SendReservation,
    retry?: RuntimeSessionSendExpiredError
  ): Promise<PromptState> => {
    const operation = notebookUserOperation(request)
    const sendAttempt = readSendAttemptIdentity(request.sendAttempt)
    const provenance = request.provenanceContext
    const composer =
      (retry !== undefined ||
        (request.recoverPreparation === true && isDesktopComposerCaller(request))) &&
      operation &&
      sendAttempt &&
      provenance?.agentFrameId &&
      sendAttempt.promptMessageId === provenance.promptMessageId &&
      provenance.messageBranchId &&
      provenance.runtimeSegmentId &&
      !request.notebookSubmission
    const assertReservationCurrent = (): void => {
      if (sendRetries.get(request.sessionId) !== reservation) throw retryPreparedPrompt()
    }
    const guardedRequest = composer
      ? withComposerSend(request, {
          assertCallerCurrent: () => {
            operation.assertCurrent()
            if (retry) assertReservationCurrent()
          },
          retryRevision: retry?.retryRevision,
          retryPreparationId: retry?.retryPreparationId
        })
      : request
    const send = composerSend(guardedRequest)
    const assertRecoveryCurrent = (): void => {
      assertReservationCurrent()
      operation?.assertCurrent()
      send?.cancellationSignal?.throwIfAborted()
    }
    const tracked = taskNotifications?.trackPrompt(guardedRequest)
    try {
      await withSendAttempt(
        request.sendAttempt,
        { sessionId: request.sessionId, promptMessageId: provenance?.promptMessageId },
        () =>
          traceMainSendWait('dispatch-prompt', async () => {
            if (interruptedTurnSessions && 'resolveSessionAgentTarget' in interruptedTurnSessions) {
              await runtime.startPrompt(guardedRequest, async (resume) =>
                recoverDetachedPrompt(
                  interruptedTurnSessions,
                  guardedRequest,
                  resume,
                  await interruptedTurnSessions.sessionProjectId(request.sessionId),
                  retry !== undefined,
                  retry && { failure: retry, assertCurrent: assertRecoveryCurrent }
                )
              )
            } else await runtime.startPrompt(guardedRequest)
          })
      )
    } catch (error) {
      if (tracked) taskNotifications?.untrackPrompt(request.sessionId, tracked)
      const failure = error instanceof DelegateMessagePreAcceptanceError ? error.cause : error
      const reconnect = failure instanceof PreparedSendReconnectError ? failure : undefined
      const proof = failure instanceof RuntimeSessionSendExpiredError ? failure : reconnect && retry
      if (!composer || !proof) throw error
      assertRecoveryCurrent()
      const { scope, retryPreparationId } = proof
      const token = randomUUID()
      reservation.receipt = { token, request: structuredClone(request), failure: proof }
      // Keep one in-memory receipt per Session. Pending sends keep their reservation until they
      // settle, so another window cannot retry the same receipt while reconnect is in flight.
      if (sendRetries.size > 500) {
        for (const [sessionId, entry] of sendRetries) {
          if (entry !== reservation && entry.receipt) {
            sendRetries.delete(sessionId)
            break
          }
        }
      }
      return {
        ...runtime.getState(),
        promptPreparationFailure: {
          kind: reconnect ? 'agent-reconnect-failed' : 'prepare-transaction-expired',
          sessionId: scope.sessionId,
          promptMessageId: scope.promptMessageId,
          messageBranchId: scope.messageBranchId,
          retryToken: token,
          ...(retryPreparationId ? { pendingPreparationId: retryPreparationId } : {}),
          detail: reconnect?.message ?? proof.message
        }
      }
    } finally {
      if (!reservation.receipt && sendRetries.get(request.sessionId) === reservation)
        sendRetries.delete(request.sessionId)
    }
    return runtime.getState()
  }
  return {
    async sendPrompt(request): Promise<PromptState> {
      const reservation: SendReservation = {}
      sendRetries.set(request.sessionId, reservation)
      return startSend(request, reservation)
    },
    async retry(request): Promise<PromptState> {
      const operation = notebookUserOperation(request)
      const reservation = sendRetries.get(request.sessionId)
      const retry = reservation?.receipt
      if (
        !operation ||
        !reservation ||
        !retry ||
        request.preparationRetryToken !== retry.token ||
        request.projectId !== retry.failure.scope.projectId ||
        request.promptMessageId !== retry.failure.scope.promptMessageId ||
        request.contextReset !== undefined
      )
        throw retryPreparedPrompt()
      operation.assertCurrent()
      delete reservation.receipt
      return startSend(
        withNotebookUserOperation(retry.request, operation),
        reservation,
        retry.failure
      )
    }
  }
}

// Owns the application side effects shared by Electron and its captured Web compatibility adapter.
// Transport handlers translate untrusted payloads before invoking this narrow interface.
const createAcpHandlerWorkflows = (
  runtime: AcpHandlerWorkflowRuntime,
  createSessionWorkflow: AcpCreateSessionWorkflow,
  taskNotifications?: PromptNotifications,
  archiveAvailability?: SessionArchiveAvailability,
  interruptedTurnSessions?: InterruptedTurnSessionSource | PromptRecoverySource,
  saveAsSkillAdmission?: SaveAsSkillAdmission,
  sendRecovery = createPreparedSendRecovery(runtime, taskNotifications, interruptedTurnSessions)
): AcpHandlerWorkflows => ({
  async createSession(request): Promise<AcpCreateSessionResponse> {
    try {
      return await withSendAttempt(request.sendAttempt, { projectId: request.projectId }, () =>
        traceMainSendWait('create-session', () => createSessionWorkflow.create(request))
      )
    } catch (error) {
      // Persist create failures without letting a broken diagnostic sink mask the authoritative error.
      try {
        log.error('acp:create-session failed', errorLogFields(error))
      } catch {
        /* diagnostics must never mask the real error */
      }
      throw error
    }
  },

  async resumeSession(request): Promise<AcpCreateSessionResponse> {
    return withSendAttempt(request.sendAttempt, request, async () => {
      const startedAt = Date.now()
      const context = {
        ...currentSendAttempt(),
        operationId: randomUUID(),
        sessionHash: resumeSessionHash(request.sessionId),
        sessionId: request.sessionId,
        projectId: request.projectId,
        frameworkId: request.agentTarget?.frameworkId,
        previousFrameworkId: request.previousFrameworkId
      }
      logResumeDiagnostic('info', 'acp:resume-session started', context)

      try {
        const resume = async (projectId: string): Promise<AcpCreateSessionResponse> => {
          const bound = bindResumeRequestToProject(request, projectId)
          const detached =
            interruptedTurnSessions !== undefined &&
            !runtime.hasLiveSession(projectId, request.sessionId)
          if (detached && interruptedTurnSessions?.prepareRuntimeResume) {
            await traceMainSendWait('resume-cleanup', () =>
              interruptedTurnSessions.prepareRuntimeResume!(projectId, request.sessionId)
            )
          }
          const storedSession =
            detached && bound.providerSessionId === undefined
              ? await interruptedTurnSessions?.loadSession(projectId, request.sessionId)
              : undefined
          const pendingBranch =
            storedSession?.pendingHistoryReplay?.kind === 'all' &&
            (storedSession.forkOrigin || isLocalSessionBranch(storedSession))
              ? storedSession
              : undefined
          // Main can persist the first attachment before the renderer receives the binding.
          const attached = await runtime.resumeSession({
            ...bound,
            ...(pendingBranch && {
              previousFrameworkId: pendingBranch.agentFrameworkId,
              previousBackendId: pendingBranch.agentBackendId,
              providerSessionId: pendingBranch.providerSessionId,
              providerContinuityToken: pendingBranch.providerContinuityToken,
              ...(pendingBranch.providerSessionId === undefined && {
                [freshSessionAttachment]: true
              })
            })
          })
          await interruptedTurnSessions?.completeRuntimeAttachment?.(
            projectId,
            request.sessionId,
            attached
          )
          return attached
        }
        const result = archiveAvailability
          ? await traceMainSendWait('archive-availability', () =>
              archiveAvailability.withSessionAvailableById(request.sessionId, resume)
            )
          : request.projectId
            ? await resume(request.projectId)
            : await runtime.resumeSession(request)
        logResumeDiagnostic('info', 'acp:resume-session completed', {
          ...context,
          durationMs: Math.max(0, Date.now() - startedAt),
          frameworkId: result.frameworkId,
          contextReset: result.contextReset === true
        })
        return result
      } catch (error) {
        logResumeDiagnostic('error', 'acp:resume-session failed', {
          ...context,
          durationMs: Math.max(0, Date.now() - startedAt),
          ...resumeErrorDiagnosticFields(error),
          ...errorLogFields(error)
        })
        throw error
      }
    })
  },

  async resetSessionContext(request): Promise<AcpCreateSessionResponse> {
    const { persistAttachment, ...reset } = request
    if (persistAttachment !== true) return runtime.resetSessionContext(reset)

    const { projectId, sessionId } = reset
    const complete = interruptedTurnSessions?.completeRuntimeAttachment
    if (!projectId || !complete) throw new Error('Session attachment persistence is unavailable.')
    return runtime.resetSessionContext(reset, (attached, destination) =>
      complete(projectId, sessionId, attached, { destination })
    )
  },

  async continueInterruptedTurn(request): Promise<PromptState> {
    if (request.preparationRetryToken !== undefined) return sendRecovery.retry(request)
    if (!interruptedTurnSessions) {
      throw new Error('Interrupted turn continuation is not available.')
    }
    const run = (): Promise<AcpRuntimeState> =>
      continueInterruptedTurn(
        {
          runtime,
          loadSession: (projectId, sessionId) =>
            interruptedTurnSessions.loadSession(projectId, sessionId),
          ...(archiveAvailability
            ? {
                startDispatchAdmittedContinuation: (
                  continuation: AcpPromptRequest,
                  validate: () => Promise<void>
                ) =>
                  runtime.startContinuationWhenDispatchAdmitted(
                    continuation,
                    async (resume) => {
                      await validate()
                      if (
                        'resolveSessionAgentTarget' in interruptedTurnSessions &&
                        !runtime.hasLiveSession(request.projectId, request.sessionId)
                      ) {
                        await recoverDetachedPrompt(
                          interruptedTurnSessions,
                          continuation,
                          resume,
                          request.projectId,
                          true
                        )
                        await validate()
                      }
                    },
                    undefined,
                    undefined,
                    (operation) =>
                      archiveAvailability.withSessionAvailable(
                        request.projectId,
                        request.sessionId,
                        operation
                      )
                  )
              }
            : {}),
          notifications: taskNotifications
        },
        request
      )
    // Check availability before reading, but never hold the Project gate while queuing root work.
    await archiveAvailability?.withSessionAvailable(
      request.projectId,
      request.sessionId,
      async () => undefined
    )
    try {
      return await run()
    } catch (error) {
      logResumeDiagnostic('error', 'acp:continue-interrupted-turn failed', {
        operation: 'continue-interrupted-turn',
        projectId: request.projectId,
        sessionId: request.sessionId,
        promptMessageId: request.promptMessageId,
        runtimeSegmentId: request.contextReset?.runtimeSegmentId,
        ...errorLogFields(error)
      })
      throw error
    }
  },

  async saveAsSkill(request): Promise<AcpRuntimeState> {
    const save = async (): Promise<AcpRuntimeState> => {
      if (!interruptedTurnSessions) throw new Error('Save as skill is not available.')
      const prepared = prepareSaveAsSkillContinuation(
        runtime,
        await interruptedTurnSessions.loadSession(request.projectId, request.sessionId),
        request
      )
      const tracked = taskNotifications?.trackPrompt({
        sessionId: prepared.session.id,
        text: 'Save as skill'
      })
      try {
        await runtime.startContinuationWhenDispatchAdmitted(
          prepared.continuation,
          async () => {
            await saveAsSkillAdmission?.(request.sessionId)
            const admitted = prepareSaveAsSkillContinuation(
              runtime,
              await interruptedTurnSessions.loadSession(request.projectId, request.sessionId),
              request
            )
            if (!isDeepStrictEqual(admitted.continuation, prepared.continuation)) {
              throw new Error('Save as skill Session changed before provider admission.')
            }
          },
          undefined,
          undefined,
          archiveAvailability
            ? (operation) =>
                archiveAvailability.withSessionAvailable(
                  request.projectId,
                  request.sessionId,
                  operation
                )
            : undefined
        )
      } catch (error) {
        if (tracked) taskNotifications?.untrackPrompt(prepared.session.id, tracked)
        throw error
      }
      return runtime.getState()
    }
    await archiveAvailability?.withSessionAvailable(
      request.projectId,
      request.sessionId,
      async () => undefined
    )
    return save()
  },

  sendPrompt: sendRecovery.sendPrompt
})

export { createAcpHandlerWorkflows }
export type { AcpHandlerWorkflows }
