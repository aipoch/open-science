import {
  observeSendAttemptWait,
  type SendAttemptIdentity
} from '../../../../shared/send-attempt-diagnostics'
import { startWorkspaceStoragePhase, workspaceMessageSendAttempt } from './workspace-send-attempt'
import { confirmWorkspaceSendRollback, type WorkspaceSendCheck } from './workspace-operation-error'
import { i18next } from '../../i18n'
import { ApplicationCommandError } from '../../../../shared/application-command-contract'
import type { PersistedChatSession } from '../../../../shared/session-persistence'
import { reportSessionRecovery } from '../../renderer-diagnostics'
import { useDesktopRuntimeRecoveryStore } from '../../stores/desktop-runtime-recovery-store'
import { discardPreparedSessionConversationIntents } from '../../stores/session-conversation-intents'
import { toPersistedSession, useSessionStore } from '../../stores/session-store'
import {
  confirmStoppedPreparation,
  loadPersistedSession,
  saveSessionInOrder
} from '../session-persistence/session-persistence'
import {
  hasNewPromptAdmission,
  type SessionPromptPreparation
} from '../session-persistence/session-write-recovery'

export type WorkspacePromptPreparation = SessionPromptPreparation & {
  sendAttempt?: SendAttemptIdentity
  alreadyAdmitted?: true
}

type WorkspacePromptReceipt = Pick<
  WorkspacePromptPreparation,
  'id' | 'sessionId' | 'promptMessageId' | 'authority' | 'sendAttempt'
>

const expiredPromptReceipts = new Map<string, WorkspacePromptReceipt>()

export const ownsWorkspacePromptPreparation = (
  preparation: WorkspacePromptPreparation
): boolean => {
  const session = useSessionStore.getState().sessions.find(({ id }) => id === preparation.sessionId)
  const marker = session?.promptPreparation
  // Main consumes this durable witness at admission. Later run failures belong to Main's
  // outcome, not to preparation compensation; a same-millisecond rearm gets a different ID.
  return (
    marker?.id === preparation.id &&
    marker.sessionId === preparation.sessionId &&
    marker.projectId === session?.projectId &&
    marker.projectId === preparation.authority.projectId &&
    marker.promptMessageId === preparation.promptMessageId &&
    session?.activeRun?.promptMessageId === preparation.promptMessageId
  )
}

export const prepareWorkspacePrompt = async (
  session: PersistedChatSession,
  promptMessageId: string,
  mode: 'new' | 'resume' | 'rearm',
  onPreparing?: (check: WorkspaceSendCheck) => void,
  options?: { id: string; signal: AbortSignal }
): Promise<WorkspacePromptPreparation> => {
  // Main holds one witness per Session. A new preparation built over a retained one could never
  // release it, so its exact rollback is replayed first and the fresh live snapshot is used.
  const retained = await retryPendingWorkspacePromptRollback(session.id)
  if (retained.failure !== undefined) throw new Error(retained.failure)
  const liveSource = retained.rolledBack
    ? useSessionStore.getState().sessions.find(({ id }) => id === session.id)
    : undefined
  if (liveSource) session = toPersistedSession(liveSource)
  options?.signal.throwIfAborted()
  const id = options?.id ?? `prompt-preparation-${crypto.randomUUID()}`
  const previousAdmissionIds = new Set(
    session.runtimeSessionAdmissions?.map(({ executionId }) => executionId)
  )
  onPreparing?.({
    projectId: session.projectId,
    sessionId: session.id,
    promptMessageId,
    id,
    previousAdmissionIds
  })
  const sendAttempt = workspaceMessageSendAttempt(session.id, promptMessageId)
  let recovered: { error: unknown; id: string } | undefined
  const authority = await saveSessionInOrder(
    session,
    undefined,
    undefined,
    {
      conversationCommands: [
        { kind: 'prepare-prompt', id, timestamp: Date.now(), promptMessageId, mode }
      ]
    },
    (error, options) => {
      const submitted = options?.conversationCommands?.find(
        (command) =>
          command.kind === 'prepare-prompt' && command.promptMessageId === promptMessageId
      )
      recovered = { error, id: submitted?.id ?? id }
    }
  )
  const source = useSessionStore
    .getState()
    .sessions.find((candidate) => candidate.id === session.id)
  if (source && !options?.signal.aborted)
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: authority,
      mode: 'runtime-transcript-authority'
    })
  const preparation: WorkspacePromptPreparation = {
    ...(sendAttempt ? { sendAttempt } : {}),
    id: recovered?.id ?? authority.promptPreparation?.id ?? id,
    sessionId: session.id,
    promptMessageId,
    authority,
    previousAdmissionIds: recovered
      ? previousAdmissionIds
      : new Set(authority.runtimeSessionAdmissions?.map(({ executionId }) => executionId))
  }
  if (recovered) {
    if (hasNewPromptAdmission(authority, promptMessageId, previousAdmissionIds))
      return { ...preparation, alreadyAdmitted: true }
    // Roll back only this preparation. Main rechecks turn admission before undoing it.
    if (
      authority.promptPreparation?.id === preparation.id &&
      authority.promptPreparation.promptMessageId === promptMessageId
    ) {
      const rollback = await attemptWorkspacePromptRollback(preparation)
      if (rollback.rolledBack)
        throw new ApplicationCommandError(
          'payload-prompt-not-sent',
          'The message was not sent. Try again.',
          undefined,
          { cause: recovered.error }
        )
      if (rollback.failure === undefined) return { ...preparation, alreadyAdmitted: true }
    }
    throw recovered.error
  }
  return preparation
}

// A direct conditional rollback can reach Main while the ordered renderer queue is
// waiting for the original reply. Main serializes the decision with the original write.
export const confirmUnacknowledgedPromptStop = async (
  check: WorkspaceSendCheck,
  session: Pick<PersistedChatSession, 'title' | 'cwd' | 'createdAt' | 'updatedAt'>
): Promise<void> => {
  const { title, cwd, createdAt, updatedAt } = session
  const authority = await window.api.sessions.saveSession(
    {
      id: check.sessionId,
      projectId: check.projectId,
      title,
      cwd,
      createdAt,
      updatedAt,
      status: 'idle',
      messages: []
    },
    {
      conversationCommands: [
        {
          kind: 'rollback-prompt',
          id: `prompt-rollback-${crypto.randomUUID()}`,
          timestamp: Date.now(),
          preparationId: check.id,
          cancelUnconfirmed: true
        }
      ]
    }
  )
  if (
    authority.id !== check.sessionId ||
    authority.projectId !== check.projectId ||
    authority.promptPreparation?.id === check.id
  )
    throw new Error('Session storage did not confirm the stopped preparation.')
  discardPreparedSessionConversationIntents(check.sessionId, check.id)
  confirmStoppedPreparation(check.id, authority)
  // The acknowledgement can arrive before the read that Stop interrupted.
  const store = useSessionStore.getState()
  const current = store.sessions.find(({ id }) => id === check.sessionId)
  if (
    current?.contentLoaded === false &&
    current.projectId === check.projectId &&
    (current.revision ?? 0) <= (authority.revision ?? 0)
  )
    store.upsertPersistedSession(authority)
}

// Check the exact write receipt before releasing the preparation. Keep saved messages for retries with the same ID.
export const reconcileExpiredWorkspacePrompt = async (
  preparation: WorkspacePromptReceipt
): Promise<{ rolledBack: boolean; failure?: string }> => {
  const { sessionId } = preparation
  expiredPromptReceipts.set(sessionId, preparation)
  let authority: PersistedChatSession | undefined
  try {
    authority = await observeSendAttemptWait(
      startWorkspaceStoragePhase(
        preparation.sendAttempt,
        preparation.authority,
        'read-rollback-receipt'
      ),
      () =>
        loadPersistedSession({ projectId: preparation.authority.projectId, sessionId }, undefined, {
          bypassCache: true
        })
    )
  } catch (error) {
    // Recheck before the next send so a failed read does not treat a saved message as missing.
    return {
      rolledBack: false,
      failure: describeWorkspacePromptRollbackFailure(undefined, errorText(error))
    }
  }
  if (expiredPromptReceipts.get(sessionId) === preparation) expiredPromptReceipts.delete(sessionId)
  if (
    !authority ||
    authority.promptPreparation?.id !== preparation.id ||
    authority.promptPreparation.promptMessageId !== preparation.promptMessageId
  )
    return { rolledBack: false }
  const saved = (authority.conversationGraph?.messages ?? authority.messages).some(
    ({ id, role }) => id === preparation.promptMessageId && role === 'user'
  )
  return attemptWorkspacePromptRollback(
    {
      ...preparation,
      previousAdmissionIds: new Set(
        preparation.authority.runtimeSessionAdmissions?.map(({ executionId }) => executionId)
      )
    },
    saved
  )
}

export const rollbackWorkspacePrompt = async (
  preparation: WorkspacePromptPreparation,
  preserveSubmittedMessage = false
): Promise<boolean> => {
  discardPreparedSessionConversationIntents(preparation.sessionId, preparation.id)
  const source = useSessionStore
    .getState()
    .sessions.find(
      ({ id, projectId }) =>
        id === preparation.sessionId && projectId === preparation.authority.projectId
    )
  const authority = await observeSendAttemptWait(
    startWorkspaceStoragePhase(preparation.sendAttempt, preparation.authority, 'rollback-prompt'),
    () =>
      saveSessionInOrder(
        source && source.contentLoaded !== false
          ? toPersistedSession(source)
          : preparation.authority,
        undefined,
        undefined,
        {
          ...(preparation.sendAttempt ? { sendAttempt: preparation.sendAttempt } : {}),
          conversationCommands: [
            {
              kind: 'rollback-prompt',
              id: `prompt-rollback-${crypto.randomUUID()}`,
              timestamp: Date.now(),
              preparationId: preparation.id,
              ...(preserveSubmittedMessage ? { preserveSubmittedMessage: true } : {})
            }
          ]
        }
      )
  )
  const admitted = hasNewPromptAdmission(
    authority,
    preparation.promptMessageId,
    preparation.previousAdmissionIds
  )
  if (!admitted && authority.promptPreparation?.id === preparation.id)
    throw new Error('Prompt preparation rollback left its marker in storage.')
  if (source)
    useSessionStore.getState().applyDurableSessionProjection({
      source,
      session: authority,
      mode: 'prompt-rollback-authority'
    })
  if (preserveSubmittedMessage && !admitted) {
    const current = useSessionStore
      .getState()
      .sessions.find(({ id }) => id === preparation.sessionId)
    // A submitted branch prompt is now history, so the next append must not replace its replay
    // placeholder. A newer preparation/run, including a rearm of this Message, owns its own pointer.
    if (!current?.promptPreparation && !current?.activeRun)
      useSessionStore
        .getState()
        .clearPendingContextReplay(preparation.sessionId, preparation.promptMessageId)
  }
  if (!admitted) {
    confirmWorkspaceSendRollback(preparation.id)
    reportSessionRecovery({
      recoveryEvent: 'prompt-rollback-confirmed',
      sessionId: preparation.sessionId,
      epoch: useDesktopRuntimeRecoveryStore.getState().epoch
    })
  }
  return !admitted
}

// Withdraw only this receipt's optimistic intents while its conditional durable rollback settles.
export const withdrawWorkspacePrompt = (preparation: WorkspacePromptPreparation): void => {
  if (!ownsWorkspacePromptPreparation(preparation)) return
  discardPreparedSessionConversationIntents(preparation.sessionId, preparation.id)
  const createdPrompt = !preparation.authority.messages.some(
    ({ id }) => id === preparation.promptMessageId
  )
  useSessionStore.setState((state) => ({
    sessions: state.sessions.map((source) => {
      if (source.id !== preparation.sessionId || !ownsWorkspacePromptPreparation(preparation))
        return source
      const graph = source.conversationGraph
      const prompt = graph?.messages.find(({ id }) => id === preparation.promptMessageId)
      return {
        ...source,
        status: preparation.authority.status,
        error: preparation.authority.error,
        failure: preparation.authority.failure,
        activeRun: undefined,
        activeRunRuntimeSegmentId: undefined,
        agentStatus: undefined,
        agentPromptInFlight: undefined,
        awaitingFirstAgentOutput: undefined,
        messages: createdPrompt
          ? source.messages.filter(({ id }) => id !== preparation.promptMessageId)
          : source.messages,
        ...(graph && createdPrompt
          ? {
              conversationGraph: {
                ...graph,
                messages: graph.messages.filter(({ id }) => id !== preparation.promptMessageId),
                branches: graph.branches.map((branch) =>
                  branch.headMessageId === preparation.promptMessageId
                    ? { ...branch, headMessageId: prompt?.parentMessageId }
                    : branch
                )
              }
            }
          : {})
      }
    })
  }))
}

// A failed rollback leaves Main's marker in place even if the optimistic row was already withdrawn.
// Retaining the exact preparation lets the next user action replay only its conditional rollback;
// nothing outside the preparation is touched. Main allows one marker per Session.
const failedPromptRollbacks = new Map<
  string,
  { preparation: WorkspacePromptPreparation; preserveSubmittedMessage: boolean; failure: string }
>()
const pendingPromptRollbacks = new Map<
  string,
  {
    preparation: WorkspacePromptPreparation
    result: Promise<{ rolledBack: boolean; failure?: string }>
  }
>()

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export const resetWorkspacePromptRollbacksForTests = (): void => {
  expiredPromptReceipts.clear()
  failedPromptRollbacks.clear()
  pendingPromptRollbacks.clear()
}

export const hasPendingWorkspacePromptRollback = (sessionId: string): boolean =>
  expiredPromptReceipts.has(sessionId) ||
  failedPromptRollbacks.has(sessionId) ||
  pendingPromptRollbacks.has(sessionId)

export const describeWorkspacePromptRollbackFailure = (
  original: string | undefined,
  rollbackFailure: string
): string => {
  console.warn('Workspace prompt rollback failed', rollbackFailure)
  return original ?? i18next.t('Session storage is not ready.')
}

// Rolls back one preparation. A failed write is retained for retry and returned instead of thrown,
// so the caller's original failure can still be reported alongside it.
export const attemptWorkspacePromptRollback = (
  preparation: WorkspacePromptPreparation,
  preserveSubmittedMessage = false
): Promise<{ rolledBack: boolean; failure?: string }> => {
  const pending = pendingPromptRollbacks.get(preparation.sessionId)
  if (pending) return pending.result
  const result = (async (): Promise<{ rolledBack: boolean; failure?: string }> => {
    try {
      const rolledBack = await rollbackWorkspacePrompt(preparation, preserveSubmittedMessage)
      if (failedPromptRollbacks.get(preparation.sessionId)?.preparation.id === preparation.id) {
        failedPromptRollbacks.delete(preparation.sessionId)
      }
      return { rolledBack }
    } catch (error) {
      const failure = errorText(error)
      const retained = failedPromptRollbacks.get(preparation.sessionId)
      if (!retained || retained.preparation.id === preparation.id) {
        failedPromptRollbacks.set(preparation.sessionId, {
          preparation,
          preserveSubmittedMessage,
          failure
        })
      }
      return { rolledBack: false, failure }
    }
  })()
  const entry = { preparation, result }
  pendingPromptRollbacks.set(preparation.sessionId, entry)
  void result.then(() => {
    if (pendingPromptRollbacks.get(preparation.sessionId) === entry)
      pendingPromptRollbacks.delete(preparation.sessionId)
  })
  return result
}

export const rollbackRecoveredWorkspacePrompt = async (
  preparation: SessionPromptPreparation
): Promise<void> => {
  const { failure } = await attemptWorkspacePromptRollback(preparation)
  if (failure !== undefined) describeWorkspacePromptRollbackFailure(undefined, failure)
}

// Replays a retained rollback before any new preparation. `rolledBack` is true only when a retained
// preparation was actually undone; `failure` is a user-visible message when the Session still
// cannot be released. A Session that no longer exists drops its stale record.
export const retryPendingWorkspacePromptRollback = async (
  sessionId: string
): Promise<{ rolledBack: boolean; failure?: string }> => {
  const pending = pendingPromptRollbacks.get(sessionId)
  if (pending) {
    const result = await pending.result
    return result.failure === undefined
      ? result
      : {
          rolledBack: false,
          failure: describeWorkspacePromptRollbackFailure(undefined, result.failure)
        }
  }
  const expired = expiredPromptReceipts.get(sessionId)
  if (expired) return reconcileExpiredWorkspacePrompt(expired)
  const failed = failedPromptRollbacks.get(sessionId)
  if (!failed) return { rolledBack: false }
  if (!useSessionStore.getState().sessions.some(({ id }) => id === sessionId)) {
    failedPromptRollbacks.delete(sessionId)
    return { rolledBack: false }
  }
  const result = await attemptWorkspacePromptRollback(
    failed.preparation,
    failed.preserveSubmittedMessage
  )
  return result.failure === undefined
    ? { rolledBack: result.rolledBack }
    : {
        rolledBack: false,
        failure: describeWorkspacePromptRollbackFailure(undefined, result.failure)
      }
}
