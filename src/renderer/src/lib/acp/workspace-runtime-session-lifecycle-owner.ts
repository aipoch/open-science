import { recoverableConversationPrompt } from '../../../../shared/conversation-recovery'
import { isCodexSubscriptionProviderId } from '../../../../shared/settings-runtime'
import { acquireWorkspacePromptPreparation } from './workspace-prompt-preparation-lock'
import {
  attemptWorkspacePromptRollback,
  describeWorkspacePromptRollbackFailure,
  hasPendingWorkspacePromptRollback,
  prepareWorkspacePrompt,
  reconcileExpiredWorkspacePrompt,
  retryPendingWorkspacePromptRollback,
  withdrawWorkspacePrompt
} from './workspace-prompt-preparation'
import {
  reportWorkspaceOperationError,
  clearWorkspaceOperationError,
  useWorkspaceOperationErrors
} from './workspace-operation-error'
import type { AcpRuntimeEvent, AcpSessionAgentTarget } from '../../../../shared/acp'
import type { SessionSendStorageOperation } from '../../../../shared/diagnostics'
import {
  waitForWorkspaceSendStorage,
  WorkspaceSendStorageTimeout
} from './workspace-send-storage-deadline'
import { reportHandledRendererFailure } from '../handled-failure-diagnostics'
import { scheduleCommittedRuntimeTranscriptAutoReview } from './workspace-events'
import { i18next } from '../../i18n'
import { DEFAULT_PERMISSION_PROFILE } from '../../../../shared/permission-profiles'
import {
  resolveTurnOutcome,
  setTurnOutcome,
  isHiddenControlMessage
} from '../../../../shared/session-persistence'
import { toRuntimeUploadedAttachment } from '../../../../shared/uploads'
import { RESUME_WORKSPACE_MISSING_MESSAGE } from '../../../../shared/failure/messages'
import { toPersistedSession, useSessionStore } from '../../stores/session-store'
import type { ChatMessage, ChatSession } from '../../stores/session-store-contract'
import {
  confirmPendingDelegationPolicyAuthority,
  flushSessionPersistence,
  loadPersistedSession
} from '../session-persistence/session-persistence'
import type { useAcpRuntime } from './useAcpRuntime'
import { ensureSessionContentLoaded } from '../session-persistence/session-history'
import { resolveHistoryReplayTarget, type HistoryReplayDescriptor } from './history-preamble'
import { getResumeFailureMessage } from './workspace-runtime-prompt-preparation-owner'
import {
  cancelPreparingWorkspacePrompt,
  isWorkspaceSendRetryInFlight,
  sendWorkspaceMessage,
  type SendWorkspaceMessageIntent
} from './workspace-runtime-command-owner'
import {
  reconfigureWorkspaceMemory,
  replaceWorkspaceProviderIdentity
} from './workspace-runtime-session-memory-owner'

type RuntimeEventDrain = (sessionId?: string) => Promise<void>

type ResumeInterruptedWorkspaceSessionOptions = {
  historyReplayDescriptor?: HistoryReplayDescriptor
  supportsImageInput?: boolean
  agentTarget?: AcpSessionAgentTarget
  promptMessageId?: string
  rejectOnFailure?: boolean
  flushPersistence?: (target?: string) => Promise<void>
}

type ResumeInterruptedWorkspaceSessionResult = {
  continued: boolean
  resumeRecovery: ChatSession['resumeRecovery']
}

type WorkspaceMessageRuntime = Pick<
  ReturnType<typeof useAcpRuntime>,
  'state' | 'createSession' | 'resumeSession' | 'resetSessionContext' | 'sendPrompt'
> &
  Partial<Pick<ReturnType<typeof useAcpRuntime>, 'compactSession' | 'continueInterruptedTurn'>>

type WorkspaceCancellationRuntime = Pick<ReturnType<typeof useAcpRuntime>, 'cancel'>
const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
// Carries a user-visible message that already combines the Resume failure with its failed rollback,
// so the generic Resume classifier cannot reinterpret it.
class ResumeRollbackFailedError extends Error {}
const resumeOperationMessage = (error: unknown): string =>
  error instanceof ResumeRollbackFailedError || error instanceof WorkspaceSendStorageTimeout
    ? error.message
    : getResumeFailureMessage(error)
const workspaceSession = (sessionId: string): ChatSession | undefined =>
  useSessionStore.getState().sessions.find((session) => session.id === sessionId)
const findUnansweredUserTurn = (messages: ChatMessage[]): ChatMessage | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]

    if (message.role !== 'user' || isHiddenControlMessage(message)) continue

    const hasSuccessfulReply = messages
      .slice(index + 1)
      .some((later) => later.role === 'agent' && later.status !== 'error')

    return hasSuccessfulReply ? undefined : message
  }

  return undefined
}

const ensureWorkspaceSessionReady = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string,
  agentTarget?: AcpSessionAgentTarget
): Promise<boolean> => {
  const source = workspaceSession(sessionId)
  if (source?.contentLoaded === false)
    await ensureSessionContentLoaded({ projectId: source.projectId, sessionId })
  if (runtime.state.sessionIds.includes(sessionId) && !agentTarget) return false
  clearWorkspaceOperationError(sessionId)
  const session = workspaceSession(sessionId)
  if (!session) throw new Error(`Session not found: ${sessionId}`)
  const cwd = session.cwd || runtime.state.cwd
  if (!cwd) throw new Error('Choose a workspace folder before resuming this Session.')
  const resumed = await runtime.resumeSession(
    session.id,
    cwd,
    session.projectId,
    session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
    session.agentFrameworkId,
    session.agentBackendId,
    session.specialistId,
    session.providerSessionId,
    session.providerContinuityToken,
    session.specialistBindingPending,
    agentTarget,
    session.memoryEnabled !== false
  )
  useSessionStore.getState().markResumed(
    session.id,
    resumed
      ? {
          agentFrameworkId: resumed.frameworkId,
          agentBackendId: resumed.backendId,
          providerSessionId: resumed.providerSessionId,
          providerContinuityToken: resumed.providerContinuityToken,
          wslSetup: resumed.wslSetup
        }
      : undefined
  )
  return resumed?.contextReset === true
}

// Restoring an interrupted turn can require replaying a long Session journal before
// Main acknowledges each write. Only the two pre-dispatch recovery writes need this budget.
const RECOVERY_WRITE_DEADLINE_MS = 90_000

const waitForRecoveryStorage = <Result>(
  session: Pick<ChatSession, 'projectId' | 'id'>,
  promptMessageId: string | undefined,
  operation: SessionSendStorageOperation,
  work: Promise<Result>
): Promise<Result> =>
  promptMessageId
    ? waitForWorkspaceSendStorage(
        { operation, sessionId: session.id, projectId: session.projectId, promptMessageId },
        work,
        undefined,
        operation === 'prepare-prompt' || operation === 'flush-before-dispatch'
          ? RECOVERY_WRITE_DEADLINE_MS
          : undefined
      )
    : work

const continueInterruptedWorkspaceTurn = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string,
  promptMessageId: string,
  contextReset: boolean,
  options?: ResumeInterruptedWorkspaceSessionOptions,
  update?: Parameters<
    ReturnType<typeof useSessionStore.getState>['prepareInterruptedTurnContinuation']
  >[2]
): Promise<boolean> => {
  const source = workspaceSession(sessionId)
  if (!source) return false
  const prompt = source.messages.find(({ id }) => id === promptMessageId)
  if (!prompt?.turnOutcome) {
    const outcome = resolveTurnOutcome(source, promptMessageId)
    if (outcome) {
      const frozen = setTurnOutcome(source, promptMessageId, outcome)
      useSessionStore.setState((state) => ({
        sessions: state.sessions.map((session) =>
          session === source
            ? { ...session, messages: frozen.messages, conversationGraph: frozen.conversationGraph }
            : session
        )
      }))
    }
  }
  // Capture provider adoption and replay intent before the asynchronous Main preparation witness.
  // If that write fails, the renderer can retry the same attached runtime with the original
  // provider identity and history target still recorded in its local projection.
  if (update || contextReset) {
    useSessionStore.getState().markResumed(
      sessionId,
      update
        ? {
            ...update,
            ...(contextReset
              ? {
                  pendingHistoryReplay: source.pendingHistoryReplay ?? ({ kind: 'all' } as const)
                }
              : {})
          }
        : contextReset
          ? { pendingHistoryReplay: source.pendingHistoryReplay ?? { kind: 'all' } }
          : undefined
    )
  }
  const preparedSource = workspaceSession(sessionId)
  if (!preparedSource) return false
  let preparation: Awaited<ReturnType<typeof prepareWorkspacePrompt>> | undefined
  try {
    const receipt = {
      id: `prompt-preparation-${crypto.randomUUID()}`,
      sessionId,
      promptMessageId,
      authority: toPersistedSession(preparedSource)
    }
    const deadline = new AbortController()
    const preparationWrite = prepareWorkspacePrompt(
      receipt.authority,
      promptMessageId,
      'resume',
      undefined,
      {
        id: receipt.id,
        signal: deadline.signal
      }
    )
    try {
      preparation = await waitForRecoveryStorage(
        preparedSource,
        promptMessageId,
        'prepare-prompt',
        preparationWrite
      )
    } catch (error) {
      if (error instanceof WorkspaceSendStorageTimeout) {
        deadline.abort(error)
        const reconcile = (): Promise<unknown> => reconcileExpiredWorkspacePrompt(receipt)
        void preparationWrite.then(reconcile, reconcile).catch((failure) => {
          reportHandledRendererFailure(
            'Retry preparation reconciliation failed',
            failure,
            'session-save'
          )
        })
      }
      throw error
    }
    const prepared = useSessionStore
      .getState()
      .prepareInterruptedTurnContinuation(
        sessionId,
        promptMessageId,
        update,
        contextReset,
        preparation
      )
    if (!prepared) {
      const { failure } = await attemptWorkspacePromptRollback(preparation)
      if (failure !== undefined) {
        throw new ResumeRollbackFailedError(
          describeWorkspacePromptRollbackFailure(undefined, failure)
        )
      }
      return false
    }

    clearWorkspaceOperationError(sessionId)
    const session = workspaceSession(sessionId)
    if (!session?.projectId) throw new Error('Interrupted Session project is unavailable.')
    if (contextReset && !prepared.runtimeSegmentId) {
      throw new Error('Interrupted Session Runtime Segment could not be created.')
    }

    // Persist the recovery marker, original prompt, and any fresh Runtime Segment before Main reads
    // them. If the app exits before provider acceptance, the same recovery remains retryable.
    await waitForRecoveryStorage(
      session,
      promptMessageId,
      'flush-before-dispatch',
      (options?.flushPersistence ?? flushSessionPersistence)(`session:${sessionId}`)
    )
    if (!runtime.continueInterruptedTurn) {
      throw new Error('Interrupted turn continuation is not available.')
    }
    await runtime.continueInterruptedTurn({
      sessionId,
      projectId: session.projectId,
      promptMessageId,
      ...(contextReset && prepared.runtimeSegmentId
        ? {
            contextReset: {
              runtimeSegmentId: prepared.runtimeSegmentId,
              historyReplayTarget:
                options?.historyReplayDescriptor?.target ??
                resolveHistoryReplayTarget(session.agentFrameworkId),
              ...(options?.historyReplayDescriptor?.contextWindow
                ? { contextWindow: options.historyReplayDescriptor.contextWindow }
                : {}),
              ...(options?.supportsImageInput === undefined
                ? {}
                : { supportsImageInput: options.supportsImageInput })
            }
          }
        : {})
    })
    // Main admitted the continuation. A failed refresh is display lag, never a Resume failure.
    try {
      const authority = await loadPersistedSession({ projectId: session.projectId, sessionId })
      if (authority) {
        const previous = workspaceSession(sessionId)
        useSessionStore.getState().applyDurableSessionProjection({
          source: session,
          session: authority,
          mode: 'runtime-transcript-authority'
        })
        // The refresh can precede the terminal lifecycle event. Both paths must offer the
        // completed turn to the same review gate before its projection becomes the baseline.
        scheduleCommittedRuntimeTranscriptAutoReview(previous, authority)
      }
    } catch (error) {
      reportHandledRendererFailure(
        'Session refresh after an admitted Resume failed',
        error,
        'session-load'
      )
    }
    return true
  } catch (error) {
    if (error instanceof ResumeRollbackFailedError) throw error
    if (preparation) {
      if (error instanceof WorkspaceSendStorageTimeout) {
        withdrawWorkspacePrompt(preparation)
        void attemptWorkspacePromptRollback(preparation, true)
        throw error
      }
      const { failure } = await attemptWorkspacePromptRollback(preparation)
      if (failure !== undefined) {
        throw new ResumeRollbackFailedError(
          describeWorkspacePromptRollbackFailure(resumeOperationMessage(error), failure)
        )
      }
    }
    throw error
  }
}

const resumeInterruptedWorkspaceSession = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string,
  drainRuntimeEvents?: RuntimeEventDrain,
  options?: ResumeInterruptedWorkspaceSessionOptions
): Promise<ResumeInterruptedWorkspaceSessionResult> => {
  const result = (
    continued = false,
    resumeRecovery: ChatSession['resumeRecovery'] = undefined
  ): ResumeInterruptedWorkspaceSessionResult => ({ continued, resumeRecovery })
  clearWorkspaceOperationError(sessionId)
  if (hasPendingWorkspacePromptRollback(sessionId)) {
    const target = workspaceSession(sessionId)
    const rollback = retryPendingWorkspacePromptRollback(sessionId)
    try {
      const { failure } = await (target
        ? waitForRecoveryStorage(target, options?.promptMessageId, 'save-session', rollback)
        : rollback)
      if (failure !== undefined) throw new ResumeRollbackFailedError(failure)
    } catch (error) {
      reportWorkspaceOperationError(sessionId, resumeOperationMessage(error))
      if (options?.rejectOnFailure) throw error
      return result()
    }
  }
  let session = workspaceSession(sessionId)

  if (session?.contentLoaded === false) {
    const source = session
    const sourceBranchId = source.historyPage?.messageBranchId
    const currentRecoverySource = (): ChatSession | undefined => {
      const current = workspaceSession(sessionId)
      const branchId =
        current?.historyPage?.messageBranchId ??
        current?.conversationGraph?.frames.find(
          (frame) => frame.id === current.conversationGraph?.activeFrameId
        )?.activeBranchId
      return current?.projectId === source.projectId &&
        current.createdAt === source.createdAt &&
        (source.resumeRecovery?.promptMessageId === undefined ||
          current.resumeRecovery?.promptMessageId === source.resumeRecovery.promptMessageId) &&
        (sourceBranchId === undefined || branchId === sourceBranchId)
        ? current
        : undefined
    }
    // Indexed pages omit the graph. Load its authority before capturing the recovery identity,
    // so attachment cannot turn an absent frame/branch into a false user selection change.
    // Remember invalidation even if a shared in-flight history read later restores an old snapshot.
    let invalidated = false
    const unsubscribe = useSessionStore.subscribe(() => {
      if (!currentRecoverySource()) invalidated = true
    })
    try {
      await ensureSessionContentLoaded(
        { projectId: source.projectId, sessionId },
        {
          loadOne: async (request) => {
            // Recovery needs a fresh authority read even when a cached revision matches.
            const authority = await loadPersistedSession(request, window.api.sessions, {
              bypassCache: true
            })
            return !invalidated &&
              currentRecoverySource() &&
              authority?.createdAt === source.createdAt
              ? authority
              : undefined
          }
        }
      )
    } catch (error) {
      if (!invalidated && currentRecoverySource()) {
        reportWorkspaceOperationError(sessionId, resumeOperationMessage(error))
        if (options?.rejectOnFailure) throw error
      }
      return result()
    } finally {
      unsubscribe()
    }
    session = invalidated ? undefined : currentRecoverySource()
  }

  if (!session || session.contentLoaded === false) return result()
  if (session.delegationPolicyAuthorityPending) {
    try {
      await confirmPendingDelegationPolicyAuthority(session)
    } catch (error) {
      reportWorkspaceOperationError(sessionId, getResumeFailureMessage(error))
      if (options?.rejectOnFailure) throw error
      return result()
    }
  }

  const runtimeAlreadyAttached =
    runtime.state.sessionIds.includes(sessionId) && !options?.agentTarget
  const originalPromptMessageId =
    session.resumeRecovery?.promptMessageId ??
    recoverableConversationPrompt(session, options?.promptMessageId)?.id
  if (options?.promptMessageId && originalPromptMessageId !== options.promptMessageId)
    throw new Error('Recovery no longer matches the active conversation turn.')
  if (runtime.state.promptInFlightSessionIds.includes(sessionId)) return result()
  const originalFrameId = session.conversationGraph?.activeFrameId
  const originalBranchId = session.conversationGraph?.frames.find(
    (frame) => frame.id === originalFrameId
  )?.activeBranchId
  const currentRecoverySession = (): ChatSession | undefined => {
    const current = workspaceSession(sessionId)
    const currentFrameId = current?.conversationGraph?.activeFrameId
    const currentBranchId = current?.conversationGraph?.frames.find(
      (frame) => frame.id === currentFrameId
    )?.activeBranchId
    const currentBranch = current?.conversationGraph?.branches.find(
      (branch) => branch.id === currentBranchId
    )
    // Truncating the interrupted prompt can settle its explicitly forked path while attachment is
    // pending. The newly empty provider still needs its binding and replay state recorded.
    const removedPromptSettled =
      originalPromptMessageId !== undefined &&
      current?.status === 'idle' &&
      !current.activeRun &&
      current.error === undefined &&
      (current.resumeRecovery === undefined ||
        current.resumeRecovery.promptMessageId === originalPromptMessageId) &&
      currentBranch !== undefined &&
      currentBranch.parentBranchId === originalBranchId &&
      currentBranch.supersededMessageId === originalPromptMessageId &&
      !current.messages.some((message) => message.id === originalPromptMessageId)
    if (
      !current ||
      current.projectId !== session.projectId ||
      current.createdAt !== session.createdAt ||
      currentFrameId !== originalFrameId ||
      (currentBranchId !== originalBranchId && !removedPromptSettled) ||
      (originalPromptMessageId !== undefined &&
        !recoverableConversationPrompt(current, originalPromptMessageId) &&
        !removedPromptSettled)
    )
      return undefined
    // A truncated prompt can retain its old recovery marker in the local projection. It no longer
    // owns a continuation, but the attachment-only path must retain the empty provider context.
    return removedPromptSettled ? { ...current, resumeRecovery: undefined } : current
  }

  // Commit pending preferences before attachment/preparation returns an authoritative snapshot.
  // Otherwise that snapshot can restore an older auto-review setting before continuation.
  try {
    await waitForRecoveryStorage(
      session,
      originalPromptMessageId,
      'flush-before-send',
      (options?.flushPersistence ?? flushSessionPersistence)(`session:${sessionId}`)
    )
    if (!currentRecoverySession()) return result()
  } catch (error) {
    reportWorkspaceOperationError(sessionId, resumeOperationMessage(error), {
      operation: 'resume',
      rawError: error,
      providerTarget: options?.agentTarget ?? session.agentConfiguration
    })
    if (options?.rejectOnFailure) throw error
    return result()
  }

  if (runtimeAlreadyAttached) {
    try {
      await drainRuntimeEvents?.(sessionId)
      const current = currentRecoverySession()
      if (!current) return result()
      if (current.resumeRecovery?.cause === 'notebook-authority-lost') {
        return result(false, current.resumeRecovery)
      }
      const promptMessageId =
        current.resumeRecovery?.promptMessageId ??
        recoverableConversationPrompt(current, originalPromptMessageId)?.id
      if (
        promptMessageId &&
        (await continueInterruptedWorkspaceTurn(
          runtime,
          sessionId,
          promptMessageId,
          current.pendingHistoryReplay !== undefined,
          options
        ))
      )
        return result(true)

      useSessionStore.getState().markResumed(sessionId)
      return result(options?.promptMessageId === undefined)
    } catch (error) {
      reportWorkspaceOperationError(sessionId, resumeOperationMessage(error), {
        operation: 'resume',
        rawError: error,
        providerTarget: options?.agentTarget ?? session.agentConfiguration
      })
      if (options?.rejectOnFailure) throw error
    }
    return result()
  }

  const resumeCwd = session.cwd || runtime.state.cwd

  if (!resumeCwd) {
    reportWorkspaceOperationError(sessionId, RESUME_WORKSPACE_MISSING_MESSAGE)
    if (options?.rejectOnFailure) throw new Error(RESUME_WORKSPACE_MISSING_MESSAGE)
    return result()
  }

  try {
    const resumeResult = await runtime.resumeSession(
      sessionId,
      resumeCwd,
      session.projectId,
      session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
      session.agentFrameworkId,
      session.agentBackendId,
      session.specialistId,
      session.providerSessionId,
      session.providerContinuityToken,
      session.specialistBindingPending,
      options?.agentTarget,
      session.memoryEnabled !== false
    )
    // Ownership transfer is complete in the coordinator, but accepted events from the previous
    // runtime generation can still be queued in the renderer. Drain them before starting the
    // continuation so a stale terminal event cannot settle the recovered turn.
    await drainRuntimeEvents?.(sessionId)
    // Attachment commits restart recovery in Main. Its projection can arrive after a metadata
    // save acknowledgement omitted the marker, so choose the prompt only after that lane drains.
    const current = currentRecoverySession()
    if (!current) return result()
    const notebookAuthorityRecovery = current.resumeRecovery?.cause === 'notebook-authority-lost'
    const promptMessageId =
      current.resumeRecovery?.promptMessageId ??
      recoverableConversationPrompt(current, originalPromptMessageId)?.id
    const providerUpdate = resumeResult
      ? {
          agentFrameworkId: resumeResult.frameworkId,
          agentBackendId: resumeResult.backendId,
          providerSessionId: resumeResult.providerSessionId,
          providerContinuityToken: resumeResult.providerContinuityToken,
          wslSetup: resumeResult.wslSetup
        }
      : undefined
    if (notebookAuthorityRecovery) {
      const recovery = current.resumeRecovery
      useSessionStore.getState().markResumed(sessionId, providerUpdate)
      return result(false, recovery)
    }
    if (
      promptMessageId &&
      (await continueInterruptedWorkspaceTurn(
        runtime,
        sessionId,
        promptMessageId,
        Boolean(resumeResult?.contextReset || current.pendingHistoryReplay),
        options,
        providerUpdate
      ))
    )
      return result(true)

    useSessionStore.getState().markResumed(
      sessionId,
      providerUpdate
        ? {
            ...providerUpdate,
            pendingHistoryReplay: resumeResult?.contextReset ? { kind: 'all' } : undefined
          }
        : undefined
    )
    return result(options?.promptMessageId === undefined)
  } catch (error) {
    reportWorkspaceOperationError(sessionId, resumeOperationMessage(error), {
      operation: 'resume',
      rawError: error,
      providerTarget: options?.agentTarget ?? session.agentConfiguration
    })
    if (options?.rejectOnFailure) throw error
    return result()
  }
}

// After an auto-recovery, ignore further overflow events for this session for a short window so a retry
// that immediately overflows again falls through to a visible error instead of looping. Prevention (the
// per-session inline-image budget) makes a second overflow unlikely, so this is a backstop, not the norm.

const CONTEXT_OVERFLOW_RECOVERY_COOLDOWN_MS = 15_000

const compactWorkspaceSession = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string
): Promise<boolean> => {
  if (
    runtime.compactSession === undefined ||
    runtime.state.nativeContextCompactionSessionIds?.includes(sessionId) !== true
  ) {
    return false
  }

  clearWorkspaceOperationError(sessionId)
  const session = workspaceSession(sessionId)
  if (
    !session ||
    session.status !== 'idle' ||
    session.compacting ||
    session.activeRun ||
    runtime.state.promptInFlightSessionIds.includes(sessionId)
  ) {
    return false
  }

  // Acquire the renderer gate synchronously so a second click or fast submit cannot append transcript
  // state before the main-process compaction event/snapshot completes its IPC round trip.
  useSessionStore.getState().beginCompaction(sessionId)

  try {
    const snapshot = await runtime.compactSession(sessionId)
    if (snapshot) return true

    // IPC helpers convert transport failures to an undefined snapshot. Record a session-scoped
    // failure before releasing the local gate so a late main-process event cannot be the only path
    // to a visible error.
    reportWorkspaceOperationError(sessionId, i18next.t('Context compaction failed'))
    return false
  } catch (error) {
    reportWorkspaceOperationError(
      sessionId,
      getErrorMessage(error).trim() || i18next.t('Context compaction failed')
    )
    return false
  } finally {
    // Terminal events normally settle this first. This is also the transport-failure safety net when
    // no compaction event reaches the renderer.
    useSessionStore.getState().finishCompaction(sessionId)
  }
}

// One live recovery may own a Session's compaction projection. Entries never leave renderer memory.
const contextOverflowRecoveryAttempts = new Map<string, object>()

// Called from failure handlers, so it must never throw: the compaction gate is released first and a
// failed authority read is reported instead of escaping as an unhandled rejection.
const restoreMainOverflowOutcome = async (sessionId: string): Promise<void> => {
  const source = workspaceSession(sessionId)
  if (!source?.projectId) return
  useSessionStore.getState().finishCompaction(sessionId)
  try {
    const authority = await loadPersistedSession({ projectId: source.projectId, sessionId })
    if (authority)
      useSessionStore.getState().applyDurableSessionProjection({
        source,
        session: authority,
        mode: 'runtime-transcript-authority'
      })
  } catch (error) {
    reportHandledRendererFailure(
      'Session refresh after context overflow recovery failed',
      error,
      'session-load'
    )
  }
}

const recoverContextOverflowWorkspaceSession = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string,
  supportsImageInput?: boolean,
  cancelledSessionIds?: Set<string>,
  historyReplayDescriptor?: HistoryReplayDescriptor,
  agentTarget?: AcpSessionAgentTarget,
  supportsImageRelay?: boolean,
  options?: { skipNativeCompaction?: boolean }
): Promise<boolean> => {
  clearWorkspaceOperationError(sessionId)
  let session = workspaceSession(sessionId)
  if (!session) return false
  const resumeCwd = session.cwd || runtime.state.cwd
  if (!resumeCwd) return false
  const interruptedTurn = findUnansweredUserTurn(session.messages)
  if (!interruptedTurn) return false

  if (contextOverflowRecoveryAttempts.has(sessionId)) return false
  const attempt = {}
  contextOverflowRecoveryAttempts.set(sessionId, attempt)
  // Main's terminal commit must release the overflowing run before a control command can start.
  // Do not locally clear an active run to make recovery appear admissible.
  if (session.activeRun && session.projectId) {
    try {
      const authority = await loadPersistedSession({ projectId: session.projectId, sessionId })
      if (authority)
        useSessionStore.getState().applyDurableSessionProjection({
          source: session,
          session: authority,
          mode: 'runtime-transcript-authority'
        })
    } catch (error) {
      reportHandledRendererFailure(
        'Session authority read before context overflow recovery failed',
        error,
        'session-load'
      )
      contextOverflowRecoveryAttempts.delete(sessionId)
      return false
    }
    session = workspaceSession(sessionId)
  }
  if (!session || session.activeRun) {
    contextOverflowRecoveryAttempts.delete(sessionId)
    return false
  }
  useSessionStore.getState().beginCompaction(sessionId)
  const frameId = session.conversationGraph?.activeFrameId
  const branchId = session.conversationGraph?.frames.find(
    (frame) => frame.id === frameId
  )?.activeBranchId
  let current = true
  const ownsCompaction = (): boolean => {
    const live = workspaceSession(sessionId)
    return (
      current &&
      contextOverflowRecoveryAttempts.get(sessionId) === attempt &&
      live?.compacting === true &&
      !live.activeRun &&
      live.createdAt === session.createdAt &&
      live.projectId === session.projectId &&
      live.conversationGraph?.activeFrameId === frameId &&
      live.conversationGraph?.frames.find((frame) => frame.id === frameId)?.activeBranchId ===
        branchId &&
      findUnansweredUserTurn(live.messages)?.id === interruptedTurn.id
    )
  }
  // Latch invalidation so switching away and back cannot revive a stale async continuation.
  const unsubscribe = useSessionStore.subscribe(() => {
    current = ownsCompaction()
  })
  const isCurrent = (): boolean => ownsCompaction() && !cancelledSessionIds?.has(sessionId)
  const finishCancelledRecovery = (): boolean => {
    if (!ownsCompaction() || cancelledSessionIds?.delete(sessionId) !== true) return false
    useSessionStore.getState().finishCompaction(sessionId)
    return true
  }

  try {
    const supportsNativeCompaction =
      options?.skipNativeCompaction !== true &&
      runtime.state.nativeContextCompactionSessionIds?.includes(sessionId) === true &&
      runtime.compactSession !== undefined
    let nativeCompacted = false
    let postRecoveryState: WorkspaceMessageRuntime['state'] | undefined
    if (supportsNativeCompaction) {
      try {
        const compactedState = await runtime.compactSession?.(sessionId, 'overflow-recovery')
        postRecoveryState = compactedState ? { ...runtime.state, ...compactedState } : undefined
        nativeCompacted = Boolean(compactedState)
      } catch {
        // A current failed native control turn can still use replacement and history replay.
      }
      if (finishCancelledRecovery() || !isCurrent()) return false
    }
    if (!nativeCompacted) {
      let replacement
      try {
        replacement = await runtime.resetSessionContext(
          sessionId,
          resumeCwd,
          session.projectId,
          session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
          session.memoryEnabled !== false
        )
      } catch {
        if (!finishCancelledRecovery() && isCurrent()) {
          await restoreMainOverflowOutcome(sessionId)
        }
        return false
      }
      if (finishCancelledRecovery() || !isCurrent()) return false
      replaceWorkspaceProviderIdentity(sessionId, replacement)
      const remainingPromptInFlightSessionIds = runtime.state.promptInFlightSessionIds.filter(
        (id) => id !== sessionId
      )
      postRecoveryState = {
        ...runtime.state,
        promptInFlight: remainingPromptInFlightSessionIds.length > 0,
        promptInFlightSessionIds: remainingPromptInFlightSessionIds
      }
    }
    if (finishCancelledRecovery() || !isCurrent()) return false
    const retryRuntime = { ...runtime, state: postRecoveryState ?? runtime.state }
    // A premature adapter response cannot release runtime ownership of a control turn.
    if (retryRuntime.state.promptInFlightSessionIds.includes(sessionId)) return false

    // Rearm the same unanswered Message. Admission failures must never fork or truncate its Branch.
    const retried = await sendWorkspaceMessage(
      retryRuntime,
      {
        sessionId,
        messageId: interruptedTurn.id,
        requireExistingSession: true,
        preserveSelection: true,
        text: interruptedTurn.content,
        annotations: interruptedTurn.annotations,
        attachments: (interruptedTurn.uploads ?? []).map((upload) =>
          toRuntimeUploadedAttachment(upload, session.projectId)
        ),
        parts: interruptedTurn.parts,
        pdfContext: interruptedTurn.pdfContext,
        cwd: resumeCwd,
        projectId: session.projectId,
        permissionProfile: session.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
        // Native compaction retained its own framework-authored summary. Only a replacement session needs
        // Open-Science to replay the prior transcript into its first prompt.
        forceHistoryReplay: !nativeCompacted,
        allowCompactionRecovery: true,
        supportsImageInput,
        supportsImageRelay,
        agentFrameworkId: agentTarget?.frameworkId,
        agentBackendId: agentTarget
          ? `${agentTarget.frameworkId}:${agentTarget.providerId}`
          : session.agentBackendId,
        agentModel: agentTarget?.model ?? session.agentModel,
        agentConfiguration: agentTarget
          ? {
              providerId: agentTarget.providerId,
              ...(agentTarget.model ? { model: agentTarget.model } : {}),
              reasoningEffort: agentTarget.reasoningEffort
            }
          : session.agentConfiguration,
        historyReplayDescriptor
      },
      { isCurrent }
    )
    if (finishCancelledRecovery()) return false
    if (cancelledSessionIds?.has(sessionId)) {
      cancelledSessionIds.delete(sessionId)
      if (workspaceSession(sessionId)?.compacting)
        useSessionStore.getState().finishCompaction(sessionId)
      return false
    }
    if (!retried && isCurrent()) {
      await restoreMainOverflowOutcome(sessionId)
    }
    return Boolean(retried)
  } catch (error) {
    if (finishCancelledRecovery()) return false
    if (cancelledSessionIds?.has(sessionId)) {
      cancelledSessionIds.delete(sessionId)
      if (workspaceSession(sessionId)?.compacting)
        useSessionStore.getState().finishCompaction(sessionId)
      return false
    }
    reportHandledRendererFailure('Context overflow recovery failed', error, 'session-load')
    if (isCurrent()) {
      await restoreMainOverflowOutcome(sessionId)
    }
    return false
  } finally {
    unsubscribe()
    if (contextOverflowRecoveryAttempts.get(sessionId) === attempt) {
      contextOverflowRecoveryAttempts.delete(sessionId)
    }
  }
}

const recoverCodexWorkspaceSession = async (
  runtime: WorkspaceMessageRuntime,
  sessionId: string,
  action: 'restore-transport' | 'continue-with-current-setup',
  agentTarget: AcpSessionAgentTarget | undefined,
  resume: () => Promise<void>,
  onPreparationStateChange?: (sessionId: string, inFlight: boolean) => void
): Promise<void> => {
  const source = workspaceSession(sessionId)
  const recovery = useWorkspaceOperationErrors.getState().codexResumeRecoveries[sessionId]
  if (!source || !recovery || agentTarget?.frameworkId !== 'codex') return
  const release = acquireWorkspacePromptPreparation(sessionId, onPreparationStateChange)
  if (!release) return
  const stillCurrent = (): boolean => {
    const current = workspaceSession(sessionId)
    return (
      current?.createdAt === source.createdAt &&
      current.projectId === source.projectId &&
      current.providerSessionId === source.providerSessionId &&
      useWorkspaceOperationErrors.getState().codexResumeRecoveries[sessionId] === recovery
    )
  }
  try {
    if (action === 'restore-transport') {
      if (!recovery.recoverableTransport || !isCodexSubscriptionProviderId(agentTarget.providerId))
        return
      await window.api.settings.restoreCodexSubscriptionTransport({
        transport: recovery.recoverableTransport,
        currentProvider: recovery.currentProvider
      })
      if (!stillCurrent()) return
    } else {
      if (recovery.recoverableTransport) return
      if (source.contentLoaded === false)
        await ensureSessionContentLoaded({ projectId: source.projectId, sessionId })
      if (!stillCurrent()) return
      const cwd = source.cwd || runtime.state.cwd
      if (!cwd) throw new Error(RESUME_WORKSPACE_MISSING_MESSAGE)
      const reset = await runtime.resetSessionContext(
        sessionId,
        cwd,
        source.projectId,
        source.permissionProfile ?? DEFAULT_PERMISSION_PROFILE,
        source.memoryEnabled !== false,
        agentTarget,
        source.specialistId,
        { persistAttachment: true }
      )
      if (!stillCurrent()) return
      const store = useSessionStore.getState()
      store.markResumed(sessionId, {
        agentFrameworkId: reset.frameworkId,
        agentBackendId: reset.backendId,
        providerSessionId: reset.providerSessionId,
        providerContinuityToken: reset.providerContinuityToken,
        wslSetup: reset.wslSetup,
        pendingHistoryReplay: { kind: 'all' }
      })
      if (!store.openContextResetRuntimeSegment(sessionId))
        throw new Error('The conversation could not open its new context.')
      clearWorkspaceOperationError(sessionId)
      await flushSessionPersistence(`session:${sessionId}`)
      return
    }
  } finally {
    release()
  }

  // The ordinary resume path waits for a pending generation reconnect before reattaching.
  await resume()
}

const cancelWorkspaceRun = async (
  runtime: WorkspaceCancellationRuntime,
  sessionId: string,
  cancelledSessionIds?: Set<string>
): Promise<void> => {
  clearWorkspaceOperationError(sessionId)
  if (cancelPreparingWorkspacePrompt(sessionId)) return
  // A run that only exists because a failed rollback kept its preparation was never admitted, so
  // there is nothing for the provider to cancel; releasing the exact preparation is the stop.
  if (!isWorkspaceSendRetryInFlight(sessionId) && hasPendingWorkspacePromptRollback(sessionId)) {
    const retained = await retryPendingWorkspacePromptRollback(sessionId)
    if (retained.failure !== undefined) {
      throw new Error(retained.failure)
    }
    if (retained.rolledBack) return
  }
  const session = workspaceSession(sessionId)
  // Pending Sessions have no ACP identity yet. Settle their local run immediately; every startup
  // await revalidates activeRun before it may create, bind, or prompt a runtime Session.
  if (session?.isPending) {
    useSessionStore.getState().finishRun(sessionId, undefined, session.activeRun?.promptMessageId)
    return
  }

  const wasCompacting = session?.compacting === true
  if (wasCompacting) cancelledSessionIds?.add(sessionId)
  let snapshot
  try {
    snapshot = await runtime.cancel(sessionId)
  } catch (error) {
    cancelledSessionIds?.delete(sessionId)
    throw error
  }

  if (!snapshot) {
    cancelledSessionIds?.delete(sessionId)
    throw new Error('Agent cancellation failed')
  }
}
const processContextOverflowRecovery = (
  runtime: WorkspaceMessageRuntime,
  events: AcpRuntimeEvent[],
  handledEventIds: Set<string>,
  recoveryCooldownSessionIds: Set<string>,
  activeRecoverySessionIds: Set<string>,
  recover: (
    runtime: WorkspaceMessageRuntime,
    sessionId: string,
    options?: { skipNativeCompaction?: boolean }
  ) => Promise<boolean> = (recoveryRuntime, sessionId, options) =>
    recoverContextOverflowWorkspaceSession(
      recoveryRuntime,
      sessionId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options
    )
): void => {
  for (const event of events) {
    if (handledEventIds.has(event.id)) continue
    if (event.kind !== 'error' || !event.sessionId) continue

    // Accept the runtime's recovery marker or its classified overflow reason.
    const isOverflow =
      event.recoverable === 'context-overflow' || event.failure?.reason === 'input/context-overflow'
    const isSessionLost = event.recoverable === 'session-lost'

    if (!isOverflow && !isSessionLost) continue

    handledEventIds.add(event.id)

    const { sessionId } = event

    if (!runtime.state.sessionIds.includes(sessionId)) continue
    if (recoveryCooldownSessionIds.has(sessionId)) continue

    recoveryCooldownSessionIds.add(sessionId)
    activeRecoverySessionIds.add(sessionId)
    void (async () => {
      let recoverySession = workspaceSession(sessionId)
      try {
        const pending = isSessionLost
          ? recover(runtime, sessionId, { skipNativeCompaction: true })
          : recover(runtime, sessionId)
        recoverySession = workspaceSession(sessionId)
        await pending
      } catch (error) {
        // The recovery owner handles expected failures. Contain unexpected setup/recovery errors
        // without allowing this scheduler fallback to alter a newer Session projection.
        reportHandledRendererFailure('Context overflow recovery failed', error, 'session-load')
        if (workspaceSession(sessionId) === recoverySession) {
          await restoreMainOverflowOutcome(sessionId)
        }
      } finally {
        activeRecoverySessionIds.delete(sessionId)
        setTimeout(
          () => recoveryCooldownSessionIds.delete(sessionId),
          CONTEXT_OVERFLOW_RECOVERY_COOLDOWN_MS
        )
      }
    })()
  }

  // Forget ids that fell out of the bounded runtime event window so the set cannot grow unbounded.
  const visibleIds = new Set(events.map((event) => event.id))

  for (const id of handledEventIds) {
    if (!visibleIds.has(id)) handledEventIds.delete(id)
  }
}

// Own retry dedup, cooldown, cancellation and admitted Agent targets across React renders.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- the object is the seam.
const createWorkspaceRuntimeSessionLifecycleOwner = () => {
  const handledOverflowEventIds = new Set<string>()
  const overflowRecoveryCooldownSessionIds = new Set<string>()
  const activeOverflowRecoverySessionIds = new Set<string>()
  const cancelledOverflowRecoverySessionIds = new Set<string>()
  const resumeOperations = new Map<
    string,
    {
      requestedPromptMessageId?: string
      operation: Promise<ResumeInterruptedWorkspaceSessionResult>
    }
  >()
  const memoryReconfigurationTails = new Map<string, Promise<void>>()
  const admittedAgentTargetBySessionId = new Map<string, AcpSessionAgentTarget>()
  const pruneAdmittedAgentTargets = (): void => {
    const liveSessionIds = new Set(useSessionStore.getState().sessions.map((session) => session.id))
    for (const sessionId of admittedAgentTargetBySessionId.keys()) {
      if (!liveSessionIds.has(sessionId)) admittedAgentTargetBySessionId.delete(sessionId)
    }
  }

  return {
    recordPromptAdmission(
      input: Pick<SendWorkspaceMessageIntent, 'sessionId'> & {
        agentTarget?: AcpSessionAgentTarget
      }
    ): void {
      if (!input.sessionId) return
      pruneAdmittedAgentTargets()
      if (input.agentTarget) {
        admittedAgentTargetBySessionId.set(input.sessionId, input.agentTarget)
      }
    },
    processRuntimeEvents(
      runtime: WorkspaceMessageRuntime,
      events: AcpRuntimeEvent[],
      options: {
        supportsImageRelay?: boolean
        getAgentTarget: (sessionId: string) => AcpSessionAgentTarget | undefined
        getSupportsImageInput: (sessionId: string) => boolean | undefined
        getHistoryReplayDescriptor: (sessionId: string) => HistoryReplayDescriptor
      }
    ): void {
      pruneAdmittedAgentTargets()
      processContextOverflowRecovery(
        runtime,
        events,
        handledOverflowEventIds,
        overflowRecoveryCooldownSessionIds,
        activeOverflowRecoverySessionIds,
        (recoveryRuntime, sessionId, recoveryOptions) => {
          cancelledOverflowRecoverySessionIds.delete(sessionId)
          return recoverContextOverflowWorkspaceSession(
            recoveryRuntime,
            sessionId,
            options.getSupportsImageInput(sessionId),
            cancelledOverflowRecoverySessionIds,
            options.getHistoryReplayDescriptor(sessionId),
            admittedAgentTargetBySessionId.get(sessionId) ?? options.getAgentTarget(sessionId),
            options.supportsImageRelay,
            recoveryOptions
          )
        }
      )
    },
    compact(runtime: WorkspaceMessageRuntime, sessionId: string): Promise<boolean> {
      return compactWorkspaceSession(runtime, sessionId)
    },
    async ensureReady(
      runtime: WorkspaceMessageRuntime,
      sessionId: string,
      agentTarget?: AcpSessionAgentTarget
    ): Promise<void> {
      await ensureWorkspaceSessionReady(runtime, sessionId, agentTarget)
    },
    reconfigureMemory(
      runtime: WorkspaceMessageRuntime,
      sessionId: string,
      enabled: boolean,
      onPreparationStateChange?: (sessionId: string, inFlight: boolean) => void,
      persistSession?: (sessionId: string) => Promise<void>,
      onSessionSizeLimit?: (sessionId: string) => void
    ): Promise<void> {
      const run = (): Promise<void> =>
        reconfigureWorkspaceMemory(
          runtime,
          sessionId,
          enabled,
          persistSession,
          onPreparationStateChange,
          onSessionSizeLimit
        )
      const previous = memoryReconfigurationTails.get(sessionId)
      const operation = previous ? previous.catch(() => undefined).then(run) : run()
      memoryReconfigurationTails.set(sessionId, operation)
      const clear = (): void => {
        if (memoryReconfigurationTails.get(sessionId) === operation) {
          memoryReconfigurationTails.delete(sessionId)
        }
      }
      void operation.then(clear, clear)
      return operation
    },
    resume(
      runtime: WorkspaceMessageRuntime,
      sessionId: string,
      drainRuntimeEvents: RuntimeEventDrain,
      options: ResumeInterruptedWorkspaceSessionOptions
    ): Promise<ResumeInterruptedWorkspaceSessionResult> {
      const existing = resumeOperations.get(sessionId)
      if (existing) {
        if (
          options.promptMessageId !== undefined &&
          options.promptMessageId !== existing.requestedPromptMessageId
        )
          return Promise.resolve({ continued: false, resumeRecovery: undefined })
        return existing.operation
      }
      const operation = resumeInterruptedWorkspaceSession(
        runtime,
        sessionId,
        drainRuntimeEvents,
        options
      )
      resumeOperations.set(sessionId, {
        requestedPromptMessageId: options.promptMessageId,
        operation
      })
      const clear = (): void => {
        if (resumeOperations.get(sessionId)?.operation === operation)
          resumeOperations.delete(sessionId)
      }
      void operation.then(clear, clear)
      return operation
    },
    cancel(runtime: WorkspaceCancellationRuntime, sessionId: string): Promise<void> {
      admittedAgentTargetBySessionId.delete(sessionId)
      return cancelWorkspaceRun(
        runtime,
        sessionId,
        activeOverflowRecoverySessionIds.has(sessionId)
          ? cancelledOverflowRecoverySessionIds
          : undefined
      )
    }
  }
}

export {
  cancelWorkspaceRun,
  compactWorkspaceSession,
  createWorkspaceRuntimeSessionLifecycleOwner,
  ensureWorkspaceSessionReady,
  processContextOverflowRecovery,
  recoverContextOverflowWorkspaceSession,
  resumeInterruptedWorkspaceSession
}

export { recoverCodexWorkspaceSession }
