import type { MessageQueueItem } from './composer-contract'
import { docToArtifactRefs, docToMessageParts } from './composer/composer-doc'
import {
  isQueueLiveTurn,
  queueErrorMessage,
  queueItemContextError,
  queueItemIsBusy,
  queuePermissionIsPending,
  queueSessionIsSendable,
  queueAuthenticationRequired,
  queuedAdmissionFailure,
  queuedItemHasPayload
} from './workspace-message-queue-admission'
import { MESSAGE_QUEUE_ANNOUNCEMENTS } from './workspace-message-queue-announcement'
import {
  WorkspaceMessageQueueOwner,
  type MessageQueueDispatch,
  type WorkspaceMessageQueueControllerOptions
} from './workspace-message-queue-owner'

type MessageQueueOptionsRef = { current: WorkspaceMessageQueueControllerOptions }

const dispatchQueuedSession = (
  owner: WorkspaceMessageQueueOwner,
  optionsRef: MessageQueueOptionsRef,
  sessionId: string
): void => {
  const current = owner.resolveOptions(optionsRef.current)
  const existingDispatch = owner.dispatches.get(sessionId)
  const session = current.getSession(sessionId)
  if (!session) {
    if (existingDispatch && !existingDispatch.settled) return
    owner.dispatches.delete(sessionId)
    owner.discardSession(sessionId, current.composer.discardSnapshot)
    return
  }
  if (existingDispatch) {
    if (!existingDispatch.settled) return
    if (session.status === 'error') {
      owner.dispatches.delete(sessionId)
    } else {
      if (!queueSessionIsSendable(current, session)) {
        owner.dispatches.delete(sessionId)
      }
      return
    }
  }
  let item: MessageQueueItem | undefined
  // Only skip terminal automatic heads; reserve at most one send per drain.
  for (
    let remainingHeads = owner.itemsFor(sessionId).length;
    remainingHeads > 0;
    remainingHeads--
  ) {
    const head = owner.itemsFor(sessionId)[0]
    if (!head || head.phase === 'sending' || head.phase === 'error') return
    const contextError =
      queueItemContextError(session, head) ??
      (queueAuthenticationRequired(session, head.agentConfiguration)
        ? { kind: 'send' as const, detail: 'Authentication required' }
        : undefined)
    if (!contextError) {
      item = head
      break
    }
    if (head.kind === 'application') {
      const remaining = owner.itemsFor(sessionId).filter((candidate) => candidate.id !== head.id)
      if (remaining.length === 0) owner.queues.delete(sessionId)
      else owner.queues.set(sessionId, remaining)
      owner.emit()
      head.application?.resolve(undefined)
      continue
    }
    owner.replaceItem(sessionId, head.id, {
      phase: 'error',
      error: contextError,
      deferredUntilIdle: false
    })
    return
  }
  if (!item) return
  if (!current.isSpecialistReady(sessionId)) return
  if (!queueSessionIsSendable(current, session, item.agentConfiguration)) return

  owner.replaceItem(sessionId, item.id, {
    phase: 'sending',
    messageAppended: false,
    error: undefined,
    deferredUntilIdle: false
  })
  let resolveCompletion!: () => void
  const activeDispatch: MessageQueueDispatch = {
    itemId: item.id,
    settled: false,
    completion: new Promise((resolve) => {
      resolveCompletion = resolve
    })
  }
  owner.dispatches.set(sessionId, activeDispatch)
  void (async (): Promise<void> => {
    try {
      const sessionBeforeSend = current.getSession(sessionId)
      const sessionBeforeAdmission = sessionBeforeSend
        ? {
            status: sessionBeforeSend.status,
            error: sessionBeforeSend.error,
            updatedAt: sessionBeforeSend.updatedAt
          }
        : undefined
      if (item.revisionMessageId && !current.runtime.resendEditedMessage) {
        throw new Error('Queued message revision is unavailable.')
      }
      const result = item.revisionMessageId
        ? await current.runtime.resendEditedMessage!(sessionId, item.revisionMessageId, {
            onMessageAppended: () => {
              if (owner.dispatches.get(sessionId) !== activeDispatch) return
              owner.replaceItem(sessionId, item.id, { messageAppended: true })
            },
            text: item.text,
            ...(item.agentFrameworkId ? { expectedFrameworkId: item.agentFrameworkId } : {}),
            agentConfiguration: item.agentConfiguration,
            annotations: item.snapshot?.annotations,
            referencedArtifacts: item.snapshot ? docToArtifactRefs(item.snapshot.doc) : undefined,
            parts: item.snapshot ? docToMessageParts(item.snapshot.doc) : undefined,
            forcedSkillIds: item.forcedSkillIds
          })
        : await current.runtime.sendMessage({
            sessionId,
            ...(item.snapshot ? { composerSnapshot: item.snapshot } : {}),
            ...(item.kind === 'user' && item.notebookSubmission
              ? { notebookSubmission: item.notebookSubmission }
              : {}),
            onMessageAppended: () => {
              if (owner.dispatches.get(sessionId) !== activeDispatch) return
              owner.replaceItem(sessionId, item.id, { messageAppended: true })
            },
            text: item.text,
            attachments: item.snapshot?.attachments,
            annotations: item.snapshot?.annotations,
            referencedArtifacts: item.snapshot ? docToArtifactRefs(item.snapshot.doc) : undefined,
            parts: item.snapshot ? docToMessageParts(item.snapshot.doc) : undefined,
            pdfContext: item.snapshot?.pdfContext,
            pdfReadingPosition: item.snapshot?.pdfReadingPosition,
            pdfReadingPositionSource: item.snapshot?.pdfReadingPositionSource,
            pdfProseReadingSelections: item.snapshot?.pdfProseReadingSelections,
            pendingPdfContextAttachmentIds: item.snapshot?.pendingPdfContextAttachmentIds,
            pendingPdfContextVersions: item.snapshot?.pendingPdfContextVersions,
            cwd: item.cwd,
            projectId: item.projectId,
            permissionProfile: item.permissionProfile,
            ...(item.agentFrameworkId ? { expectedFrameworkId: item.agentFrameworkId } : {}),
            agentConfiguration: item.agentConfiguration,
            forcedSkillIds: item.forcedSkillIds,
            specialistId: item.specialistId,
            messageId: item.application?.messageId,
            attribution: item.application?.attribution,
            requireExistingSession: item.kind === 'application' ? true : undefined
          })
      if (!result) {
        const latest = owner.resolveOptions(optionsRef.current)
        const latestSession = latest.getSession(sessionId)
        if (
          latestSession &&
          !queueSessionIsSendable(latest, latestSession, item.agentConfiguration)
        ) {
          if (owner.dispatches.get(sessionId) === activeDispatch) {
            owner.dispatches.delete(sessionId)
          }
          owner.replaceItem(sessionId, item.id, {
            phase: 'queued',
            error: undefined,
            deferredUntilIdle: true
          })
          owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.deferredUntilIdle)
          return
        }
        throw new Error(queuedAdmissionFailure(sessionBeforeAdmission, latestSession))
      }
      const latest = owner.itemsFor(sessionId)
      const remaining = latest.filter((candidate) => candidate.id !== item.id)
      if (remaining.length === 0) {
        owner.queues.delete(sessionId)
        if (owner.dispatches.get(sessionId) === activeDispatch) {
          owner.dispatches.delete(sessionId)
        }
      } else {
        owner.queues.set(sessionId, remaining)
      }
      owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.sent)
      item.application?.resolve(typeof result === 'object' ? result : undefined)
    } catch (error) {
      if (owner.dispatches.get(sessionId) === activeDispatch) {
        owner.dispatches.delete(sessionId)
      }
      if (item.kind === 'application') {
        const remaining = owner.itemsFor(sessionId).filter((candidate) => candidate.id !== item.id)
        if (remaining.length === 0) owner.queues.delete(sessionId)
        else owner.queues.set(sessionId, remaining)
        owner.emit()
        item.application?.resolve(undefined)
      } else {
        owner.replaceItem(sessionId, item.id, {
          phase: 'error',
          error: { kind: 'send', detail: queueErrorMessage(error) },
          deferredUntilIdle: false
        })
      }
    } finally {
      activeDispatch.settled = true
      resolveCompletion()
      if (!owner.resolveOptions(optionsRef.current).getSession(sessionId)) {
        if (owner.dispatches.get(sessionId) === activeDispatch) {
          owner.dispatches.delete(sessionId)
        }
        owner.discardSession(
          sessionId,
          owner.resolveOptions(optionsRef.current).composer.discardSnapshot
        )
      }
    }
  })()
}

const drainQueuedSessions = (
  owner: WorkspaceMessageQueueOwner,
  optionsRef: MessageQueueOptionsRef
): void => {
  for (const sessionId of owner.queues.keys()) dispatchQueuedSession(owner, optionsRef, sessionId)
}

const sendQueuedItemNow = async (
  owner: WorkspaceMessageQueueOwner,
  optionsRef: MessageQueueOptionsRef,
  itemId: string
): Promise<void> => {
  const sessionId = optionsRef.current.activeSession?.id
  if (!sessionId) return
  const items = owner.itemsFor(sessionId)
  const item = items.find((candidate) => candidate.id === itemId)
  if (!item?.snapshot || queueItemIsBusy(item) || item.error?.kind === 'delivery-unconfirmed')
    return
  const hasPayload = queuedItemHasPayload(item)
  owner.queues.set(sessionId, [
    { ...item, phase: 'sending', error: undefined, deferredUntilIdle: false },
    ...items.filter((candidate) => candidate.id !== itemId)
  ])
  owner.emit()
  try {
    const displacedDispatch = owner.dispatches.get(sessionId)
    if (displacedDispatch && displacedDispatch.itemId !== itemId) {
      await displacedDispatch.completion
    }
    let current = owner.resolveOptions(optionsRef.current)
    let liveSession = current.getSession(sessionId)
    const canContinue = (): boolean => {
      if (!liveSession) {
        owner.discardSession(sessionId, current.composer.discardSnapshot)
        return false
      }
      if (queueAuthenticationRequired(liveSession, item.agentConfiguration)) {
        owner.replaceItem(sessionId, itemId, {
          phase: 'error',
          error: { kind: 'send', detail: 'Authentication required' },
          deferredUntilIdle: false
        })
        return false
      }
      const contextError = queueItemContextError(liveSession, item)
      if (contextError) {
        owner.replaceItem(sessionId, itemId, {
          phase: 'error',
          error: contextError,
          deferredUntilIdle: false
        })
        return false
      }
      if (
        current.isPersistenceBlocked(sessionId) ||
        !current.isSpecialistReady(sessionId) ||
        queuePermissionIsPending(current, liveSession) ||
        liveSession.archivedAt !== undefined ||
        !(current.isProjectActive?.(liveSession.projectId) ?? true) ||
        liveSession.conversationGraphSyncBlocked ||
        liveSession.compacting ||
        liveSession.specialistBindingPending === true ||
        current.isBarrierInFlight(sessionId)
      ) {
        owner.replaceItem(sessionId, itemId, {
          phase: 'queued',
          error: undefined,
          deferredUntilIdle: true
        })
        owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.deferredUntilIdle)
        return false
      }
      return true
    }
    if (!canContinue()) return
    if (liveSession?.fixLoopActive) {
      await current.abortFixLoop({
        projectId: liveSession.projectId,
        appSessionId: sessionId
      })
      current = owner.resolveOptions(optionsRef.current)
      liveSession = current.getSession(sessionId)
      if (!canContinue()) return
    }
    const liveTurn = isQueueLiveTurn(liveSession)
    const referencedArtifacts = docToArtifactRefs(item.snapshot.doc)
    if (
      liveTurn &&
      hasPayload &&
      !item.revisionMessageId &&
      current.runtime.steerFollowUp &&
      !item.snapshot.annotations?.length &&
      !item.snapshot.pdfContext &&
      !item.snapshot.pendingPdfContextAttachmentIds?.length &&
      !item.snapshot.pendingPdfContextVersions?.length
    ) {
      owner.replaceItem(sessionId, itemId, {
        phase: 'sending',
        error: undefined,
        deferredUntilIdle: false
      })
      owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.steering)
      let deliveryUnconfirmed: boolean
      try {
        const steered = await current.runtime.steerFollowUp({
          sessionId,
          ...(item.agentFrameworkId ? { expectedFrameworkId: item.agentFrameworkId } : {}),
          agentConfiguration: item.agentConfiguration,
          text: item.text,
          ...(item.snapshot.attachments.length > 0
            ? { attachments: item.snapshot.attachments }
            : {}),
          ...(referencedArtifacts.length > 0 ? { referencedArtifacts } : {}),
          ...(item.forcedSkillIds.length > 0 ? { forcedSkillIds: item.forcedSkillIds } : {}),
          ...(docToMessageParts(item.snapshot.doc).length > 0
            ? { parts: docToMessageParts(item.snapshot.doc) }
            : {})
        })
        if (steered.injected === true && steered.messageId?.trim()) {
          const latest = owner.itemsFor(sessionId)
          const remaining = latest.filter((candidate) => candidate.id !== item.id)
          if (remaining.length === 0) owner.queues.delete(sessionId)
          else owner.queues.set(sessionId, remaining)
          if (owner.dispatches.get(sessionId) === displacedDispatch) {
            owner.dispatches.delete(sessionId)
          }
          owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.sent)
          return
        }
        deliveryUnconfirmed =
          steered.injected !== false ||
          ![
            'not-advertised',
            'no-live-turn',
            'empty-text',
            'attachments',
            'prompt-required',
            'dispatch-failed'
          ].includes(steered.reason)
      } catch {
        deliveryUnconfirmed = true
      }
      if (deliveryUnconfirmed) {
        if (owner.dispatches.get(sessionId) === displacedDispatch)
          owner.dispatches.delete(sessionId)
        owner.replaceItem(
          sessionId,
          item.id,
          {
            phase: 'error',
            error: { kind: 'delivery-unconfirmed' },
            deferredUntilIdle: false
          },
          MESSAGE_QUEUE_ANNOUNCEMENTS.deliveryUnconfirmed
        )
        return
      }
    }
    if (liveTurn && hasPayload) {
      const latest = owner.resolveOptions(optionsRef.current)
      const latestSession = latest.getSession(sessionId)
      const latestLiveTurn = isQueueLiveTurn(latestSession)
      if (
        !latestSession ||
        !latestLiveTurn ||
        queueSessionIsSendable(latest, latestSession, item.agentConfiguration)
      ) {
        owner.replaceItem(sessionId, itemId, {
          phase: 'queued',
          error: undefined,
          deferredUntilIdle: false
        })
        if (owner.dispatches.get(sessionId) === displacedDispatch) {
          owner.dispatches.delete(sessionId)
        }
        drainQueuedSessions(owner, optionsRef)
        return
      }
      owner.replaceItem(sessionId, itemId, {
        phase: 'queued',
        error: undefined,
        deferredUntilIdle: true
      })
      if (owner.dispatches.get(sessionId) === displacedDispatch) {
        owner.dispatches.delete(sessionId)
      }
      owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.deferredUntilIdle)
      return
    }
    if (liveTurn) {
      owner.replaceItem(sessionId, itemId, {
        phase: 'queued',
        error: undefined,
        deferredUntilIdle: true
      })
      owner.emit(MESSAGE_QUEUE_ANNOUNCEMENTS.deferredUntilIdle)
      return
    }
    if (owner.dispatches.get(sessionId) === displacedDispatch) {
      owner.dispatches.delete(sessionId)
    }
    owner.replaceItem(sessionId, itemId, {
      phase: 'queued',
      error: undefined,
      deferredUntilIdle: false
    })
    drainQueuedSessions(owner, optionsRef)
  } catch (error) {
    owner.replaceItem(sessionId, itemId, {
      phase: 'error',
      error: { kind: 'cancel', detail: queueErrorMessage(error) },
      deferredUntilIdle: false
    })
  }
}

export { drainQueuedSessions, sendQueuedItemNow }
