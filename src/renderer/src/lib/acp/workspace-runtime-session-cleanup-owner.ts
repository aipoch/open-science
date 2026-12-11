import { create } from 'zustand'
import { parseApplicationCommandError } from '../../../../shared/application-command-contract'
import {
  DesktopRuntimeWriteNotSubmittedError,
  isDesktopRuntimeConnectionError,
  type DesktopRuntimeRecoveryState
} from '../../../../shared/desktop-runtime-recovery'
import type {
  DeleteSessionRequest,
  SessionDeletionResult
} from '../../../../shared/session-persistence'
import { useDesktopRuntimeRecoveryStore } from '../../stores/desktop-runtime-recovery-store'
import { useSessionStore } from '../../stores/session-store'
import { deleteSession } from '../session-persistence/session-persistence'

type WorkspaceSessionCleanup = DeleteSessionRequest & {
  result: SessionDeletionResult
  error?: string
  retrying: boolean
  retryAfterReconnect?: true
}

// A cancelled create may return after its placeholder was deleted or retried. Keep recovery
// under its real identity, independently of the send attempt and of any newer conversation.
const useWorkspaceSessionCleanups = create<{
  cleanups: Record<string, WorkspaceSessionCleanup>
}>(() => ({ cleanups: {} }))
const activeCleanups = new Map<string, Promise<SessionDeletionResult>>()
const cleanupKey = ({ projectId, sessionId }: DeleteSessionRequest): string =>
  JSON.stringify([projectId, sessionId])

const isWritable = (state: DesktopRuntimeRecoveryState): boolean =>
  state.phase === 'connected' && !state.closing

const connectionRestored = (
  state: DesktopRuntimeRecoveryState,
  previous: DesktopRuntimeRecoveryState
): boolean => isWritable(state) && (!isWritable(previous) || state.epoch !== previous.epoch)

const releaseUnsentSession = ({ projectId, sessionId }: DeleteSessionRequest): void => {
  const store = useSessionStore.getState()
  if (store.sessions.some((session) => session.projectId === projectId && session.id === sessionId))
    store.deleteSession(sessionId)
  useSessionStore.setState((state) => {
    if (
      !state.sessions.some(
        (session) =>
          session.projectId === projectId && session.pendingBindingSessionId === sessionId
      )
    )
      return state
    return {
      sessions: state.sessions.map((session) =>
        session.projectId === projectId && session.pendingBindingSessionId === sessionId
          ? { ...session, pendingBindingSessionId: undefined }
          : session
      )
    }
  })
}

const cleanupUnsentWorkspaceSession = (
  { projectId, sessionId }: DeleteSessionRequest,
  detachRuntime?: () => Promise<unknown>,
  recoverUnconfirmedSeed = false
): Promise<SessionDeletionResult> => {
  const request = { projectId, sessionId }
  const key = cleanupKey(request)
  const active = activeCleanups.get(key)
  if (active) return active
  const retryOnConnectionFailure =
    recoverUnconfirmedSeed ||
    useWorkspaceSessionCleanups.getState().cleanups[key]?.retryAfterReconnect === true
  const runtime = useDesktopRuntimeRecoveryStore.getState()
  useWorkspaceSessionCleanups.setState(({ cleanups }) =>
    cleanups[key]
      ? { cleanups: { ...cleanups, [key]: { ...cleanups[key], retrying: true } } }
      : { cleanups }
  )
  const operation = Promise.resolve().then(async () => {
    let result: SessionDeletionResult
    let detail: string | undefined
    let retryAfterReconnect = false
    try {
      // Reuse Main's terminal deletion owner for runtime, JSON and file relations.
      if (retryOnConnectionFailure && !isWritable(runtime))
        throw new DesktopRuntimeWriteNotSubmittedError()
      result = await deleteSession(request)
    } catch (error) {
      const commandError = parseApplicationCommandError(error)
      retryAfterReconnect =
        retryOnConnectionFailure &&
        (!isWritable(useDesktopRuntimeRecoveryStore.getState()) ||
          isDesktopRuntimeConnectionError(commandError ?? error) ||
          commandError?.code === 'payload-write-unconfirmed')
      detail = error instanceof Error ? error.message : String(error)
      let runtimeDetached = false
      if (detachRuntime && !retryAfterReconnect) {
        try {
          await detachRuntime()
          runtimeDetached = true
        } catch {
          // Retain the real identity even if the fallback detach also fails.
        }
      }
      result = runtimeDetached
        ? { status: 'failed', reason: 'persistence', runtimeDetached: true }
        : { status: 'failed', reason: 'runtime', runtimeDetached: false }
    }
    if (result.status === 'deleted') releaseUnsentSession(request)
    const incomplete = result.status === 'failed' || result.cleanupPending
    useWorkspaceSessionCleanups.setState(({ cleanups }) => {
      const next = { ...cleanups }
      if (incomplete)
        next[key] = {
          ...request,
          result,
          error: detail,
          retrying: false,
          ...(retryAfterReconnect ? { retryAfterReconnect: true } : {})
        }
      else delete next[key]
      return { cleanups: next }
    })
    if (incomplete)
      console.warn('Unsent Session cleanup incomplete', { ...request, result, error: detail })
    return result
  })
  const settled = operation.finally(() => {
    activeCleanups.delete(key)
    // Reconnection may have completed while the previous deletion request was settling.
    if (
      useWorkspaceSessionCleanups.getState().cleanups[key]?.retryAfterReconnect &&
      connectionRestored(useDesktopRuntimeRecoveryStore.getState(), runtime)
    )
      void retryWorkspaceSessionCleanup(request)
  })
  activeCleanups.set(key, settled)
  return settled
}

const retryWorkspaceSessionCleanup = async (request: DeleteSessionRequest): Promise<void> => {
  if (useWorkspaceSessionCleanups.getState().cleanups[cleanupKey(request)])
    await cleanupUnsentWorkspaceSession(request)
}

useDesktopRuntimeRecoveryStore.subscribe((state, previous) => {
  if (!connectionRestored(state, previous)) return
  for (const cleanup of Object.values(useWorkspaceSessionCleanups.getState().cleanups))
    if (cleanup.retryAfterReconnect) void retryWorkspaceSessionCleanup(cleanup)
})

export { cleanupUnsentWorkspaceSession, retryWorkspaceSessionCleanup, useWorkspaceSessionCleanups }
export type { WorkspaceSessionCleanup }
