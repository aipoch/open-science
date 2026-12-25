import { drainWorkspaceRuntimeEventsForPersistence } from '@/lib/acp/useWorkspaceAgentRuntime'
import { flushSessionPersistence } from '@/lib/session-persistence/session-persistence'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSessionStore } from '@/stores/session-store'
import { isRemoteWebSurface } from './session-package-capabilities'
import { i18next as i18n } from '@/i18n'

export const sessionForkAvailable = (): boolean =>
  Boolean(window.api?.sessions?.fork) && !isRemoteWebSurface()

let forking = false
export const forkSession = async (session: { id: string; projectId: string }): Promise<void> => {
  let ownsAttempt = false
  const previousId = usePackageOperationStore.getState().operation?.id
  const navigationRevision = useNavigationStore.getState().explicitNavigationRevision
  try {
    if (!sessionForkAvailable())
      throw new Error(
        i18n.t('Open this Session in the desktop app or the local Web interface to fork it.')
      )
    if (forking || packageOperationActive(usePackageOperationStore.getState().operation)) {
      usePackageOperationStore.getState().setOpen(true)
      throw new Error(i18n.t('Wait for the current transfer to finish before forking a Session.'))
    }
    forking = true
    ownsAttempt = true
    usePackageOperationStore.getState().setImportError(undefined)
    await drainWorkspaceRuntimeEventsForPersistence(session.id)
    await flushSessionPersistence(`session:${session.id}`)
    const result = await window.api.sessions.fork({
      projectId: session.projectId,
      sessionId: session.id
    })
    // The RPC response can arrive before the Session-created event reaches this renderer.
    // Navigation only accepts known Sessions, so publish the durable child locally first.
    if (
      result &&
      !useSessionStore.getState().sessions.some((item) => item.id === result.sessionId)
    ) {
      const child = await window.api.sessions.loadOne(result)
      if (child) useSessionStore.getState().upsertPersistedSession(child)
    }
    if (result && useNavigationStore.getState().explicitNavigationRevision === navigationRevision) {
      const opened = useNavigationStore
        .getState()
        .openSession(result.projectId, result.sessionId, 'user')
      if (opened && !usePackageOperationStore.getState().operation?.cleanupPending)
        usePackageOperationStore.getState().setOpen(false)
    }
  } catch (caught) {
    const observed = usePackageOperationStore.getState().operation
    const snapshot = await window.api?.sessions
      ?.packageOperation?.({ action: 'snapshot' })
      .catch(() => null)
    const store = usePackageOperationStore.getState()
    const current = store.operation !== observed ? store.operation : (snapshot ?? store.operation)
    if (current?.id !== previousId && current?.kind === 'fork') {
      store.receive(current)
      store.setOpen(true)
    } else {
      usePackageOperationStore.setState({ errorKind: 'fork' })
      store.setImportError(caught instanceof Error ? caught.message : String(caught))
    }
  } finally {
    if (ownsAttempt) forking = false
  }
}
