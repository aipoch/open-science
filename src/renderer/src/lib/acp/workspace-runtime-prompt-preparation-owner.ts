import { DEFAULT_AGENT_FRAMEWORK_ID } from '../../../../shared/agent-framework-id'
import { classifyFailure } from '../../../../shared/failure/classify'
import { i18next } from '../../i18n'
import { errorDetail } from '../error-detail'
import type { AcpStateSnapshot } from '../../../../shared/acp'
import type { AcpMessageImage } from '../../../../shared/acp-image-contract'
import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import {
  CLAUDE_CLI_INCOMPATIBLE_MESSAGE,
  EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE,
  unwrapIpcErrorDetail,
  RESUME_MODEL_INCOMPATIBLE_MESSAGE,
  RESUME_RECONNECT_FAILED_MESSAGE,
  RESUME_TIMED_OUT_MESSAGE,
  RESUME_UNSUPPORTED_MESSAGE,
  RESUME_WORKSPACE_MISSING_MESSAGE
} from '../../../../shared/failure/messages'
import type { AgentFrameworkId, SessionAgentConfiguration } from '../../../../shared/settings'
import { imageAttachmentMimeType, type UploadedAttachment } from '../../../../shared/uploads'
import {
  projectSessionActionability,
  resolveWorkspaceElicitation,
  resolveRootPermissionPending
} from '../../stores/session-actionability'
import { useSessionStore } from '../../stores/session-store'
import type { ChatMessage, ChatSession } from '../../stores/session-store-contract'
import {
  buildWorkspaceHistoryReplay,
  buildWorkspaceHistoryAttachmentBindings,
  resolveHistoryReplayTarget,
  type HistoryReplayDescriptor
} from './history-preamble'
import type { useAcpRuntime } from './useAcpRuntime'
import {
  useWorkspaceOperationErrors,
  reportWorkspaceOperationError,
  readCodexResumeRecovery
} from './workspace-operation-error'
import {
  acquireWorkspacePromptPreparation,
  isWorkspacePromptPreparationInFlight
} from './workspace-prompt-preparation-lock'

type WorkspacePromptPreparationRuntime = Pick<
  ReturnType<typeof useAcpRuntime>,
  'state' | 'resumeSession' | 'resetSessionContext'
>

type HistoryReplayContext = {
  historyPreamble?: string
  historyAttachments?: UploadedAttachment[]
  historyAttachmentBindings?: UploadedAttachment[]
  historyImages?: AcpMessageImage[]
}

import type { WorkspaceSendAttemptTrace } from './workspace-send-attempt'

type PrepareExistingWorkspacePromptRequest = {
  trace?: WorkspaceSendAttemptTrace
  isCurrent?: () => boolean
  sessionId: string
  requireExistingSession?: boolean
  cwd?: string
  projectId?: string
  permissionProfile?: PermissionProfileId
  selectedRuntime: {
    frameworkId?: AgentFrameworkId
    backendId?: string
    agentModel?: string
    agentConfiguration?: SessionAgentConfiguration
    supportsImageInput?: boolean
    supportsImageRelay?: boolean
  }
  replay: {
    descriptor?: HistoryReplayDescriptor
    cutMessageId?: string
    excludeMessageId?: string
    force?: boolean
    includeResumeFallback?: boolean
  }
  onPreparationStateChange?: (sessionId: string, inFlight: boolean) => void
  drainRuntimeEvents?: (sessionId?: string) => Promise<void>
}

type PreparedWorkspacePromptReplay = HistoryReplayContext & {
  resumeFallback?: HistoryReplayContext
  contextReset: boolean
}

type PreparedExistingWorkspacePrompt = {
  runtimeSegmentOpened: boolean
  appendOwnership: {
    projectId?: string
    agentFrameworkId?: AgentFrameworkId
    agentBackendId?: string
  }
  replay: () => PreparedWorkspacePromptReplay
  acceptPrompt: (messageId: string) => void
}

type ExistingWorkspacePromptAdmission = Readonly<{
  sessionId: string
  session: ChatSession | undefined
  runtimeState: Pick<
    AcpStateSnapshot,
    'pendingPermissions' | 'pendingElicitations' | 'promptInFlightSessionIds'
  >
  allowCompactionRecovery: boolean
}>

const markPendingSessionRetryable = (sessionId: string): void => {
  useSessionStore.setState((state) => {
    const source = state.sessions.find(({ id }) => id === sessionId)
    if (!source || (!source.isPending && !source.firstPromptDraft) || source.pendingRetryable)
      return state
    return {
      sessions: state.sessions.map((session) =>
        session === source ? { ...session, pendingRetryable: true } : session
      )
    }
  })
}

const consumePendingSessionRetry = (sessionId: string): void => {
  useSessionStore.setState((state) => {
    if (!state.sessions.some((session) => session.id === sessionId && session.pendingRetryable))
      return state
    return {
      sessions: state.sessions.map((session) =>
        session.id === sessionId ? { ...session, pendingRetryable: undefined } : session
      )
    }
  })
}

const canPrepareExistingWorkspacePrompt = ({
  sessionId,
  session,
  runtimeState,
  allowCompactionRecovery
}: ExistingWorkspacePromptAdmission): boolean =>
  !isWorkspacePromptPreparationInFlight(sessionId) &&
  !runtimeState.promptInFlightSessionIds.includes(sessionId) &&
  (!session?.compacting || allowCompactionRecovery) &&
  (!session ||
    projectSessionActionability(
      // Recovery owns the failed turn and has already replaced/compacted its provider context.
      // The prior prompt's idle snapshot may lag the terminal event and reset response. Ignore
      // only that presentation flag; active runs and pending interactions still block admission.
      allowCompactionRecovery && session.compacting
        ? { ...session, agentPromptInFlight: false }
        : session,
      {
        elicitationPending: resolveWorkspaceElicitation(session, runtimeState.pendingElicitations)
          .elicitationPending,
        rootPermissionPending: resolveRootPermissionPending(
          runtimeState.pendingPermissions,
          sessionId
        )
      }
    ).actions.startTurn.allowed)

const canAdmitExistingWorkspacePrompt = (
  runtimeState: ExistingWorkspacePromptAdmission['runtimeState'],
  command: { sessionId?: string; allowCompactionRecovery?: boolean }
): boolean => {
  const sessionId = command.sessionId
  return Boolean(
    sessionId &&
    canPrepareExistingWorkspacePrompt({
      sessionId,
      session: useSessionStore.getState().sessions.find((session) => session.id === sessionId),
      runtimeState,
      allowCompactionRecovery: command.allowCompactionRecovery === true
    })
  )
}

const sessionAgentTargetMatches = (
  selected: PrepareExistingWorkspacePromptRequest['selectedRuntime'],
  session: ChatSession | undefined
): boolean => {
  const selectedConfiguration = selected.agentConfiguration
  const sessionConfiguration = session?.agentConfiguration
  if (!selected.frameworkId || !selectedConfiguration || !session || !sessionConfiguration) {
    return false
  }
  return (
    selected.frameworkId === session.agentFrameworkId &&
    (selected.backendId === undefined || selected.backendId === session.agentBackendId) &&
    selected.agentModel === session.agentModel &&
    selectedConfiguration.providerId === sessionConfiguration.providerId &&
    selectedConfiguration.model === sessionConfiguration.model &&
    selectedConfiguration.reasoningEffort === sessionConfiguration.reasoningEffort
  )
}

const isReplayImage = (attachment: Pick<UploadedAttachment, 'name' | 'mimeType'>): boolean =>
  imageAttachmentMimeType(attachment.name, attachment.mimeType) !== undefined

const hasHistoryImages = (messages: ChatMessage[], includeUploads = true): boolean =>
  messages.some(
    (message) =>
      (message.images?.length ?? 0) > 0 ||
      (includeUploads && message.uploads?.some(isReplayImage) === true)
  )

const supportsReplayImages = (
  runtime: PrepareExistingWorkspacePromptRequest['selectedRuntime']
): boolean | undefined =>
  runtime.supportsImageInput === false
    ? runtime.supportsImageRelay === true
    : runtime.supportsImageInput

const buildReplay = (
  messages: ChatMessage[],
  descriptor: HistoryReplayDescriptor | undefined,
  frameworkId: AgentFrameworkId | undefined,
  projectId: string | undefined,
  supportsImageInput: boolean | undefined
): HistoryReplayContext | undefined =>
  buildWorkspaceHistoryReplay(
    messages,
    descriptor ?? { target: resolveHistoryReplayTarget(frameworkId) },
    projectId,
    supportsImageInput
  )

const shutdownNotebookForBranchChange = async (
  sessionId: string,
  workspaceCwd: string,
  projectId?: string
): Promise<void> => {
  if (typeof window === 'undefined' || !window.api?.notebook?.shutdown) return
  await window.api.notebook.shutdown({ sessionId, workspaceCwd, projectId })
}

const RESUME_UNKNOWN_ERROR_MESSAGE = 'Agent session resume failed: Unknown error'

const getResumeFailureMessage = (error: unknown): string => {
  const codexRecovery = readCodexResumeRecovery(error)
  if (codexRecovery) {
    return codexRecovery.recoverableTransport
      ? i18next.t('This conversation uses a different connection mode')
      : i18next.t('This conversation uses a different setup')
  }
  const message = errorDetail(error) ?? String(error)

  const failure = classifyFailure({ origin: 'operation', code: 'resume-operation', text: message })
  if (failure.reason === 'session/previous-execution-active')
    return i18next.t(
      'The previous execution is still using this conversation. Retry to stop it before continuing.'
    )

  if (failure.reason === 'configuration/claude-cli') return CLAUDE_CLI_INCOMPATIBLE_MESSAGE

  if (failure.reason === 'environment/workspace-missing') return RESUME_WORKSPACE_MISSING_MESSAGE
  if (failure.reason === 'session/resume-timeout') return RESUME_TIMED_OUT_MESSAGE
  if (failure.reason === 'configuration/resume-unsupported') return RESUME_UNSUPPORTED_MESSAGE
  if (failure.reason === 'session/reconnect-failed') {
    return RESUME_RECONNECT_FAILED_MESSAGE
  }
  if (failure.reason === 'configuration/selected-provider-unavailable') {
    return EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE
  }
  if (failure.reason === 'configuration/model-unavailable') {
    return RESUME_MODEL_INCOMPATIBLE_MESSAGE
  }

  const detail = unwrapIpcErrorDetail(message)
  if (detail === 'RequestError: Internal error' || detail === 'Internal error') {
    return RESUME_UNKNOWN_ERROR_MESSAGE
  }
  return detail ? `Agent session resume failed: ${detail}` : RESUME_UNKNOWN_ERROR_MESSAGE
}

const prepareExistingWorkspacePrompt = async (
  runtime: WorkspacePromptPreparationRuntime,
  request: PrepareExistingWorkspacePromptRequest
): Promise<PreparedExistingWorkspacePrompt | undefined> => {
  const { sessionId } = request
  if (request.isCurrent?.() === false) return undefined
  const currentSession = useSessionStore
    .getState()
    .sessions.find((session) => session.id === sessionId)
  const selectedRuntimeChanged = Boolean(
    (request.selectedRuntime.frameworkId &&
      currentSession?.agentFrameworkId &&
      request.selectedRuntime.frameworkId !== currentSession.agentFrameworkId) ||
    (request.selectedRuntime.backendId &&
      currentSession?.agentBackendId &&
      request.selectedRuntime.backendId !== currentSession.agentBackendId)
  )
  const selectedModelChanged = Boolean(
    request.selectedRuntime.agentConfiguration &&
    request.selectedRuntime.agentModel !== currentSession?.agentModel
  )
  const runtimeDetached =
    !runtime.state.sessionIds.includes(sessionId) ||
    Boolean(runtime.state.sessionResumeRequiredIds?.includes(sessionId))
  // Resume when the explicit target differs or the visible Session belongs to a retiring runtime.
  // Same-target Send now must not resume while the selected runtime still owns the Session.
  const runtimeMustAdoptSession =
    Boolean(
      request.selectedRuntime.frameworkId &&
      request.selectedRuntime.agentConfiguration &&
      !sessionAgentTargetMatches(request.selectedRuntime, currentSession)
    ) ||
    selectedRuntimeChanged ||
    runtimeDetached
  const branchResetRequired = Boolean(
    request.replay.cutMessageId || currentSession?.branchContextResetRequired
  )
  const replayFramework =
    request.selectedRuntime.frameworkId ??
    currentSession?.agentFrameworkId ??
    DEFAULT_AGENT_FRAMEWORK_ID
  const referenceOnlyFramework =
    replayFramework === 'opencode' || replayFramework === 'open-science-agent'
  const resumeNeedsImageFiltering =
    request.selectedRuntime.supportsImageInput === false &&
    (((selectedRuntimeChanged || selectedModelChanged) &&
      hasHistoryImages(currentSession?.messages ?? [])) ||
      (runtimeDetached &&
        hasHistoryImages(currentSession?.messages ?? [], !referenceOnlyFramework)))
  const replaySupportsImageInput = supportsReplayImages(request.selectedRuntime)
  const preparationRequired = branchResetRequired || runtimeMustAdoptSession

  const releasePreparation = preparationRequired
    ? acquireWorkspacePromptPreparation(sessionId, request.onPreparationStateChange)
    : undefined
  if (preparationRequired && !releasePreparation) return undefined

  let branchContextResetPerformed = false
  let agentContextResetPerformed = false
  let shouldResumeSession = false
  let contextResetFromResume = false
  let runtimeSegmentOpened = false
  const specialistSwitchReplay = Boolean(currentSession?.specialistSwitchResetRequired)
  if (specialistSwitchReplay) {
    useSessionStore.getState().clearSpecialistSwitchResetRequired(sessionId)
  }

  try {
    if (branchResetRequired) {
      const resetCwd = request.cwd || currentSession?.cwd || runtime.state.cwd
      if (!resetCwd) {
        reportWorkspaceOperationError(sessionId, RESUME_WORKSPACE_MISSING_MESSAGE)
        return undefined
      }

      await shutdownNotebookForBranchChange(sessionId, resetCwd, request.projectId)
      if (request.isCurrent?.() === false) return undefined
      if (!runtimeMustAdoptSession) {
        const reset = await runtime.resetSessionContext(
          sessionId,
          resetCwd,
          request.projectId,
          currentSession?.permissionProfile ?? request.permissionProfile,
          currentSession?.memoryEnabled !== false
        )
        if (request.isCurrent?.() === false) return undefined
        useSessionStore.getState().markResumed(
          sessionId,
          {
            agentFrameworkId: reset?.frameworkId,
            agentBackendId: reset?.backendId,
            providerSessionId: reset?.providerSessionId,
            providerContinuityToken: reset?.providerContinuityToken,
            wslSetup: reset?.wslSetup,
            pendingHistoryReplay: currentSession?.pendingHistoryReplay ?? { kind: 'all' }
          },
          { preserveCompaction: Boolean(request.isCurrent && currentSession?.compacting) }
        )
        agentContextResetPerformed = true
      }
      branchContextResetPerformed = true
    }

    shouldResumeSession = !agentContextResetPerformed && runtimeMustAdoptSession
    request.trace?.record({
      phase: 'bind-session',
      result: 'completed',
      detail: shouldResumeSession ? 'resume-required' : 'reuse-live'
    })
    if (shouldResumeSession) {
      const resumeCwd = request.cwd || runtime.state.cwd
      if (!resumeCwd) {
        reportWorkspaceOperationError(sessionId, RESUME_WORKSPACE_MISSING_MESSAGE)
        return undefined
      }

      const resumeArguments = [
        sessionId,
        resumeCwd,
        request.projectId,
        currentSession?.permissionProfile ?? request.permissionProfile,
        currentSession?.agentFrameworkId,
        currentSession?.agentBackendId,
        currentSession?.specialistId,
        currentSession?.providerSessionId,
        currentSession?.providerContinuityToken,
        currentSession?.specialistBindingPending
      ] as const
      const target =
        request.selectedRuntime.frameworkId && request.selectedRuntime.agentConfiguration
          ? {
              frameworkId: request.selectedRuntime.frameworkId,
              ...request.selectedRuntime.agentConfiguration
            }
          : undefined
      const identity = request.trace?.identity
      const memoryEnabled = currentSession?.memoryEnabled !== false
      const resume = (): ReturnType<typeof runtime.resumeSession> =>
        identity
          ? runtime.resumeSession(...resumeArguments, target, memoryEnabled, identity)
          : runtime.resumeSession(...resumeArguments, target, memoryEnabled)
      const resumeResult = await (request.trace?.wait('resume-session', resume) ?? resume())
      if (request.isCurrent?.() === false) return undefined
      contextResetFromResume = Boolean(resumeResult?.contextReset)
      useSessionStore.getState().markResumed(
        sessionId,
        resumeResult
          ? {
              agentFrameworkId: resumeResult.frameworkId,
              agentBackendId: resumeResult.backendId,
              providerSessionId: resumeResult.providerSessionId,
              providerContinuityToken: resumeResult.providerContinuityToken,
              wslSetup: resumeResult.wslSetup,
              ...(contextResetFromResume
                ? {
                    pendingHistoryReplay:
                      currentSession?.pendingHistoryReplay ?? ({ kind: 'all' } as const)
                  }
                : {})
            }
          : undefined,
        { preserveCompaction: Boolean(request.isCurrent && currentSession?.compacting) }
      )

      if ((branchContextResetPerformed || resumeNeedsImageFiltering) && !contextResetFromResume) {
        const reset = await runtime.resetSessionContext(
          sessionId,
          resumeCwd,
          request.projectId,
          currentSession?.permissionProfile ?? request.permissionProfile,
          currentSession?.memoryEnabled !== false
        )
        if (request.isCurrent?.() === false) return undefined
        useSessionStore.getState().markResumed(
          sessionId,
          {
            agentFrameworkId: reset?.frameworkId,
            agentBackendId: reset?.backendId,
            providerSessionId: reset?.providerSessionId,
            providerContinuityToken: reset?.providerContinuityToken,
            wslSetup: reset?.wslSetup,
            pendingHistoryReplay: currentSession?.pendingHistoryReplay ?? { kind: 'all' }
          },
          { preserveCompaction: Boolean(request.isCurrent && currentSession?.compacting) }
        )
        contextResetFromResume = true
      }
    }
    // Resetting a Branch also retires its prior turn. Drain accepted stops before appending
    // the new prompt, or the persistence flush can settle it before provider dispatch.
    if (shouldResumeSession || agentContextResetPerformed) {
      await request.drainRuntimeEvents?.(sessionId)
    }
    if (request.isCurrent?.() === false) return undefined
    if (agentContextResetPerformed || contextResetFromResume) {
      if (!useSessionStore.getState().openContextResetRuntimeSegment(sessionId)) {
        throw new Error('Agent context reset Runtime Segment could not be created.')
      }
      runtimeSegmentOpened = true
      if (contextResetFromResume)
        useWorkspaceOperationErrors.setState((state) => ({
          contextResets: { ...state.contextResets, [sessionId]: true }
        }))
    }
  } catch (error) {
    if (request.isCurrent?.() === false) return undefined
    reportWorkspaceOperationError(sessionId, getResumeFailureMessage(error), {
      rawError: error,
      providerTarget:
        request.selectedRuntime.agentConfiguration ?? currentSession?.agentConfiguration
    })
    request.trace?.record({
      phase: 'composer-feedback',
      result: 'completed',
      detail: 'error-reported'
    })
    return undefined
  } finally {
    releasePreparation?.()
  }

  if (request.isCurrent?.() === false) return undefined
  const preparedSession = useSessionStore
    .getState()
    .sessions.find((session) => session.id === sessionId)
  // A known existing session deleted during async adoption must not be recreated. An attached runtime
  // id without a local projection still uses appendUserMessage's existing generic creation seam.
  if ((currentSession || request.requireExistingSession) && !preparedSession) return undefined

  const replayCutMessageId = request.replay.cutMessageId ?? request.replay.excludeMessageId
  const historyCutIndex = replayCutMessageId
    ? (preparedSession?.messages.findIndex((message) => message.id === replayCutMessageId) ?? -1)
    : -1
  if (replayCutMessageId && historyCutIndex < 0) return undefined

  const pendingHistoryReplay = preparedSession?.pendingHistoryReplay
  const resumeReplayCutMessageId =
    pendingHistoryReplay?.kind === 'before-message' ? pendingHistoryReplay.messageId : undefined
  const resumeReplayCutIndex = resumeReplayCutMessageId
    ? (preparedSession?.messages.findIndex((message) => message.id === resumeReplayCutMessageId) ??
      -1)
    : -1
  // If the selected Branch no longer contains an interrupted prompt cutoff, replay the Branch in full.
  const historyMessages = (
    preparedSession && historyCutIndex >= 0
      ? preparedSession.messages.slice(0, historyCutIndex)
      : preparedSession && resumeReplayCutIndex >= 0
        ? preparedSession.messages.slice(0, resumeReplayCutIndex)
        : preparedSession?.messages
  )?.filter((message) => message.id !== preparedSession?.pendingContextReplayMessageId)
  const contextReset = Boolean(
    branchContextResetPerformed ||
    contextResetFromResume ||
    request.replay.force ||
    specialistSwitchReplay ||
    preparedSession?.pendingContextReplayMessageId ||
    pendingHistoryReplay
  )

  const createReplay = (): PreparedWorkspacePromptReplay => {
    const frameworkId =
      request.selectedRuntime.frameworkId ??
      preparedSession?.agentFrameworkId ??
      DEFAULT_AGENT_FRAMEWORK_ID
    const referenceOnly = frameworkId === 'opencode' || frameworkId === 'open-science-agent'
    const includeResumeFallback = Boolean(request.replay.includeResumeFallback && historyMessages)
    const selected =
      historyMessages && (contextReset || includeResumeFallback || referenceOnly)
        ? buildReplay(
            historyMessages,
            request.replay.descriptor,
            frameworkId,
            request.projectId,
            replaySupportsImageInput
          )
        : undefined
    const replay = contextReset ? selected : undefined
    const filteredAttachments = (
      value: HistoryReplayContext | undefined
    ): UploadedAttachment[] | undefined => {
      if (replaySupportsImageInput !== false) return value?.historyAttachments
      const attachments = referenceOnly
        ? value?.historyAttachments
        : value?.historyAttachments?.filter(
            (attachment) => attachment.taskInput || !isReplayImage(attachment)
          )
      return attachments?.length ? attachments : undefined
    }
    return {
      historyAttachmentBindings: referenceOnly
        ? contextReset
          ? selected?.historyAttachments?.filter((upload) => upload.versionId)
          : historyMessages &&
            buildWorkspaceHistoryAttachmentBindings(historyMessages, request.projectId)
        : undefined,
      historyPreamble: replay?.historyPreamble,
      historyAttachments: filteredAttachments(replay),
      historyImages: replaySupportsImageInput === false ? undefined : replay?.historyImages,
      resumeFallback: includeResumeFallback
        ? {
            historyPreamble: selected?.historyPreamble,
            historyAttachments: filteredAttachments(selected),
            historyImages: replaySupportsImageInput === false ? undefined : selected?.historyImages
          }
        : undefined,
      contextReset
    }
  }

  return {
    runtimeSegmentOpened,
    appendOwnership: {
      projectId: preparedSession?.projectId,
      agentFrameworkId: shouldResumeSession
        ? request.selectedRuntime.frameworkId
        : preparedSession?.agentFrameworkId,
      agentBackendId: shouldResumeSession
        ? request.selectedRuntime.backendId
        : preparedSession?.agentBackendId
    },
    replay: createReplay,
    acceptPrompt: (messageId) => {
      if (branchContextResetPerformed) {
        useSessionStore.getState().clearBranchContextReset(sessionId)
      }
      if (preparedSession?.pendingContextReplayMessageId) {
        useSessionStore.getState().clearPendingContextReplay(sessionId, messageId)
      }
      if (pendingHistoryReplay) {
        useSessionStore.getState().clearPendingHistoryReplay(sessionId, pendingHistoryReplay)
      }
    }
  }
}

export {
  acquireWorkspacePromptPreparation,
  canAdmitExistingWorkspacePrompt,
  canPrepareExistingWorkspacePrompt,
  consumePendingSessionRetry,
  getResumeFailureMessage,
  isWorkspacePromptPreparationInFlight,
  markPendingSessionRetryable,
  prepareExistingWorkspacePrompt,
  shutdownNotebookForBranchChange
}
export type { PreparedExistingWorkspacePrompt, PrepareExistingWorkspacePromptRequest }
