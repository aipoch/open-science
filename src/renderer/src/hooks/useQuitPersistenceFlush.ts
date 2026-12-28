import { useCallback, useEffect, useState } from 'react'
import { previewLeaveGuards } from '../stores/preview-leave-guard'
import { useSettingsStore } from '../stores/settings-store'

import type {
  SessionPersistenceFlushAbortedEvent,
  SessionPersistenceFlushRequest,
  SessionPersistenceFlushResponse
} from '../../../shared/session-persistence-flush'
import { isSessionRevisionConflictError } from '../../../shared/session-persistence'
import {
  resumeAutoReviewsAfterQuitAbort,
  suppressAutoReviewsForQuit
} from '../lib/acp/workspace-events'
import {
  drainWorkspaceRuntimeEventsForPersistence,
  drainWorkspaceRuntimeEventsForQuit
} from '../lib/acp/useWorkspaceAgentRuntime'
import { flushPreviewPersistence } from '../lib/preview-persistence/preview-persistence'
import { flushSessionPersistence } from '../lib/session-persistence/session-persistence'
import { flushComposerDrafts } from '../pages/workspace/composer-draft-storage'
import { pendingWorkspaceQueueCount } from '../pages/workspace/workspace-message-queue-owner'

const flushDrafts = (): void => {
  if (flushComposerDrafts().failed) throw new Error('Draft storage is unavailable.')
}

const flushConversationWrites = async (offlineTerminalFailure?: boolean): Promise<void> => {
  await flushSessionPersistence()
  // Main owns terminal commits. A drained renderer queue cannot confirm a failed Main write.
  // Only a terminal recovery reopen uses the failures already observed by Session persistence.
  const failed =
    offlineTerminalFailure ??
    (await window.api.sessions.listRuntimeTerminalFailures?.())?.some(
      ({ terminalCommitFailure }) => terminalCommitFailure === 'storage'
    )
  if (failed) throw new Error('A terminal conversation write has not been saved.')
}

type QuitPersistenceFlushDeps = {
  suppressAutoReviews: () => void
  drainRuntimeEvents: () => Promise<void>
  flushPersistence: () => Promise<void>
  flushPreviewPersistence: () => Promise<void>
  acknowledge: (response: SessionPersistenceFlushResponse) => void
}

type QuitPersistenceFlushProjection = Readonly<{
  notice: SessionPersistenceFlushAbortedEvent | undefined
  dismissNotice: () => void
  retryPersistence: () => Promise<void>
}>

export const completeQuitPersistenceFlush = async (
  request: SessionPersistenceFlushRequest,
  deps: QuitPersistenceFlushDeps
): Promise<void> => {
  let failure: unknown
  let status: SessionPersistenceFlushResponse['status'] = 'completed'
  try {
    deps.suppressAutoReviews()
    await deps.drainRuntimeEvents()
    await deps.flushPersistence()
    await deps.flushPreviewPersistence()
    await useSettingsStore.getState().flushProjectFilesFilter()
    flushDrafts()
    if (pendingWorkspaceQueueCount() > 0) throw new Error('Queued messages have not been sent.')
    // Tab persistence does not save edited file content. Reuse Main's existing retry/force-quit gate.
    if (previewLeaveGuards.hasUnsavedChanges()) throw new Error('Preview has unsaved changes.')
  } catch (error) {
    failure = error
    status = isSessionRevisionConflictError(error) ? 'conflict' : 'failed'
  } finally {
    deps.acknowledge({ requestId: request.requestId, status })
  }
  if (failure !== undefined) throw failure
}

export const useQuitPersistenceFlush = (
  hasTerminalWriteFailure = false
): QuitPersistenceFlushProjection => {
  const [notice, setNotice] = useState<SessionPersistenceFlushAbortedEvent>()
  const dismissNotice = useCallback(() => setNotice(undefined), [])
  const retryPersistence = useCallback(async (): Promise<void> => {
    await drainWorkspaceRuntimeEventsForPersistence()
    await flushConversationWrites()
    await flushPreviewPersistence()
    flushDrafts()
    setNotice(undefined)
  }, [])

  useEffect(() => {
    const onFlushAborted = window.api.sessions?.onFlushAborted
    const onFlushRequest = window.api.sessions?.onFlushRequest
    const sendFlushResponse =
      window.api.sessions?.sendFlushResponse ?? window.api.storage?.ackDataRootHandoffFlush
    if (!onFlushRequest || !sendFlushResponse) return

    const removeFlushAborted = onFlushAborted?.((event) => {
      resumeAutoReviewsAfterQuitAbort()
      if (event) setNotice(event)
    })
    const removeFlushRequest = onFlushRequest((request) => {
      void (async () => {
        if (request.targetLifecycleClientId) {
          const lifecycleClientId = await window.api.lifecycle.getClientId()
          if (lifecycleClientId !== request.targetLifecycleClientId) return
        }
        await completeQuitPersistenceFlush(request, {
          suppressAutoReviews: suppressAutoReviewsForQuit,
          drainRuntimeEvents: request.recoveryReopen
            ? drainWorkspaceRuntimeEventsForQuit
            : drainWorkspaceRuntimeEventsForPersistence,
          flushPersistence: () =>
            flushConversationWrites(request.recoveryReopen ? hasTerminalWriteFailure : undefined),
          flushPreviewPersistence,
          acknowledge: sendFlushResponse
        })
      })().catch(() => undefined)
    })
    return () => {
      removeFlushAborted?.()
      removeFlushRequest()
    }
  }, [hasTerminalWriteFailure])

  return { notice, dismissNotice, retryPersistence }
}

export type { QuitPersistenceFlushProjection }
