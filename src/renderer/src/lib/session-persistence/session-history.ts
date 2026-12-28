import { isSessionHistoryVisible } from './session-history-visibility'
import {
  SESSION_HISTORY_CURSOR_STALE,
  SessionHistoryCursorStaleError,
  type LoadSessionHistoryPageRequest,
  type SessionHistoryPage
} from '../../../../shared/session-history'
import { parseApplicationCommandError } from '../../../../shared/application-command-contract'
import { isDesktopRuntimeConnectionError } from '../../../../shared/desktop-runtime-recovery'
import type {
  LoadSessionRequest,
  PersistedChatSession
} from '../../../../shared/session-persistence'
import { reportSessionRecovery } from '../../renderer-diagnostics'
import { hydrateSession, useSessionStore, type ChatSession } from '../../stores/session-store'
import { useDesktopRuntimeRecoveryStore } from '../../stores/desktop-runtime-recovery-store'

// Only reviewed messages reach the UI. Native and Web errors may contain filesystem paths.
export const sessionReadErrorMessage = (error: unknown): string => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  switch (code) {
    case 'session-file-missing':
      return 'The conversation file could not be found.'
    case 'session-file-corrupt':
      return 'Conversation data is damaged.'
    case 'session-file-unsupported-version':
      return 'This version of Open-Science cannot read this conversation format.'
    case 'session-file-too-large':
      return 'The conversation file exceeds the storage read limit.'
    case 'session-file-unreadable':
      return 'The conversation file could not be read.'
    case 'response-too-large':
      return 'The requested conversation history exceeds the transfer limit.'
    case 'desktop-runtime-disconnected':
    case 'desktop-runtime-not-submitted':
    case 'payload-caller-released':
      return 'The local service disconnected. Reconnect and try again.'
    case 'payload-expired':
      return 'The conversation transfer expired. Reload the conversation and try again.'
    case SESSION_HISTORY_CURSOR_STALE:
      return 'The conversation changed while loading. Try again to load the latest history.'
    default:
      return 'Could not load this conversation. Please try again.'
  }
}

type HistoryApi = {
  loadHistoryPage?: (
    request: LoadSessionHistoryPageRequest
  ) => Promise<SessionHistoryPage | undefined>
  loadOne: (request: LoadSessionRequest) => Promise<PersistedChatSession | undefined>
}

const pendingPages = new Map<string, Promise<void>>()
const pendingAuthorities = new Map<string, Promise<ChatSession | undefined>>()
const keyFor = (request: LoadSessionRequest): string =>
  JSON.stringify([request.projectId, request.sessionId])
const findSession = (request: LoadSessionRequest): ChatSession | undefined =>
  useSessionStore
    .getState()
    .sessions.find(
      (session) => session.id === request.sessionId && session.projectId === request.projectId
    )

const readActiveSession = async <T>(source: ChatSession, read: () => Promise<T>): Promise<T> => {
  const runtime = useDesktopRuntimeRecoveryStore
  const initial = runtime.getState()
  const stillSelected = (): boolean => {
    const current = findSession({ projectId: source.projectId, sessionId: source.id })
    return (
      current?.contentLoaded === false &&
      current.historyPage === source.historyPage &&
      (useSessionStore.getState().selectedSessionId === source.id ||
        isSessionHistoryVisible(source.id))
    )
  }
  try {
    return await read()
  } catch (error) {
    if (!stillSelected()) throw error
    const code = parseApplicationCommandError(error)?.code
    const retryRead = async (): Promise<T> => {
      const epoch = runtime.getState().epoch
      const result = await read()
      if (result !== undefined && stillSelected()) {
        reportSessionRecovery({
          recoveryEvent: 'history-read-recovered',
          sessionId: source.id,
          epoch
        })
      }
      return result
    }
    if (code === 'payload-expired') return retryRead()
    if (code !== 'payload-caller-released' && !isDesktopRuntimeConnectionError(error)) throw error
    const current = runtime.getState()
    if (
      code === 'payload-caller-released' &&
      current.epoch === initial.epoch &&
      (current.phase === 'connected' || current.phase === 'reconciling')
    )
      throw error
    // Read during reconciliation because the barrier itself depends on session reads.
    const ready = await new Promise<boolean>((resolve) => {
      const finish = (canRead: boolean): void => {
        clearTimeout(timer)
        unsubscribe()
        unsubscribeSelection()
        resolve(canRead)
      }
      const check = (): void => {
        const state = runtime.getState()
        if (
          !stillSelected() ||
          state.closing ||
          state.phase === 'unavailable' ||
          state.reason === 'recovery-timeout'
        )
          finish(false)
        else if (
          state.epoch !== initial.epoch &&
          (state.phase === 'connected' || state.phase === 'reconciling')
        )
          finish(true)
      }
      const timer = setTimeout(() => finish(false), 12_000)
      const unsubscribe = runtime.subscribe(check)
      const unsubscribeSelection = useSessionStore.subscribe(check)
      check()
    })
    if (!ready || !stillSelected()) throw error
    return retryRead()
  }
}

const mergeRows = <T extends { id: string; createdAt: number }>(
  earlier: readonly T[],
  current: readonly T[]
): T[] =>
  [...new Map([...earlier, ...current].map((row) => [row.id, row])).values()].sort(
    (left, right) => left.createdAt - right.createdAt
  )

const needsRuntimeAuthority = (session: ChatSession | PersistedChatSession): boolean =>
  !session.packageOrigin &&
  Boolean(
    session.activeRun || session.status === 'running' || session.status.startsWith('waiting-')
  )

// Indexed pages remain display-only even after their last page. Only an explicit complete response
// contains the authority (including inactive branches) and can clear the store's contentLoaded guard.
const installHistoryPage = (
  page: SessionHistoryPage,
  source: ChatSession,
  append: boolean
): void => {
  const acceptsPage = (current: ChatSession): boolean => {
    const pending =
      current.id === source.id &&
      current.projectId === source.projectId &&
      current.contentLoaded === false &&
      current.historyPage === source.historyPage &&
      page.sessionId === current.id &&
      page.projectId === current.projectId &&
      page.session.id === current.id &&
      page.session.projectId === current.projectId
    // A metadata receipt may advance the revision while this read is pending. Surface the stale
    // response through the existing retry UI instead of leaving a first-page skeleton forever.
    if (pending && page.revision < (current.revision ?? 0))
      throw new SessionHistoryCursorStaleError()
    return pending
  }
  if (page.complete === true) {
    const current = findSession({ projectId: source.projectId, sessionId: source.id })
    // Use the authority hydrator so the saver acknowledges this read instead of echoing a write.
    if (current && acceptsPage(current))
      useSessionStore.getState().upsertPersistedSession(page.session)
    return
  }
  useSessionStore.setState((state) => ({
    sessions: state.sessions.map((current) => {
      if (!acceptsPage(current)) return current
      const display = hydrateSession(page.session)
      const groups = append
        ? [
            ...new Map(
              [...(display.activityGroups ?? []), ...(current.activityGroups ?? [])].map(
                (group) => [group.id, group]
              )
            ).values()
          ].map((group) => ({
            ...group,
            activityIds: [
              ...new Set([
                ...(display.activityGroups?.find(({ id }) => id === group.id)?.activityIds ?? []),
                ...(current.activityGroups?.find(({ id }) => id === group.id)?.activityIds ?? [])
              ])
            ]
          }))
        : display.activityGroups
      return {
        ...display,
        conversationGraph: undefined,
        number: current.number ?? display.number,
        title: current.title,
        pinned: current.pinned,
        ...(current.unsavedTitle ? { title: current.title, unsavedTitle: true as const } : {}),
        contentLoaded: false,
        messages: append ? mergeRows(display.messages, current.messages) : display.messages,
        activities: append
          ? mergeRows(display.activities ?? [], current.activities ?? [])
          : display.activities,
        activityGroups: groups,
        artifacts: append
          ? [
              ...new Map(
                [...(display.artifacts ?? []), ...(current.artifacts ?? [])].map((artifact) => [
                  artifact.id,
                  artifact
                ])
              ).values()
            ]
          : display.artifacts,
        activeMessageCount: current.activeMessageCount,
        artifactCount: current.artifactCount,
        historyPage: {
          revision: page.revision,
          messageBranchId: page.messageBranchId,
          beforeCursor: page.beforeCursor,
          hasMore: page.hasMore,
          totalItems: page.totalItems
        }
      }
    })
  }))
}

export const ensureSessionContentLoaded = (
  request: LoadSessionRequest,
  api: Pick<HistoryApi, 'loadOne'> = window.api.sessions
): Promise<ChatSession | undefined> => {
  const source = findSession(request)
  if (!source || source.contentLoaded !== false) return Promise.resolve(source)
  const key = keyFor(request)
  const pending = pendingAuthorities.get(key)
  if (pending) return pending
  const load = readActiveSession(source, () => api.loadOne(request))
    .then((authority) => {
      if (
        !authority ||
        authority.id !== request.sessionId ||
        authority.projectId !== request.projectId
      )
        throw new Error('Session content could not be loaded.')
      const current = findSession(request)
      if (current && (authority.revision ?? 0) < (current.revision ?? 0))
        throw new SessionHistoryCursorStaleError()
      if (current?.contentLoaded === false)
        useSessionStore.getState().upsertPersistedSession(authority)
      return findSession(request)
    })
    .finally(() => pendingAuthorities.delete(key))
  pendingAuthorities.set(key, load)
  return load
}

export const SESSION_OPEN_PAGE_SIZE = 8

export const loadSessionHistoryPage = (
  request: LoadSessionRequest,
  earlier = false,
  api: HistoryApi = window.api.sessions,
  limit = earlier ? undefined : SESSION_OPEN_PAGE_SIZE
): Promise<void> => {
  const source = findSession(request)
  if (
    !source ||
    source.contentLoaded !== false ||
    (!earlier && source.historyPage) ||
    (earlier && !source.historyPage?.hasMore)
  )
    return Promise.resolve()
  if (!api.loadHistoryPage) return ensureSessionContentLoaded(request, api).then(() => undefined)
  if (needsRuntimeAuthority(source))
    return ensureSessionContentLoaded(request, api).then(() => undefined)
  const key = keyFor(request)
  const pending = pendingPages.get(key)
  if (pending) return pending
  const beforeCursor = earlier ? source.historyPage?.beforeCursor : undefined
  const load = (async (): Promise<void> => {
    const pageRequest = { projectId: source.projectId, sessionId: source.id }
    let page: SessionHistoryPage | undefined
    let append = earlier
    try {
      page = await readActiveSession(source, () =>
        api.loadHistoryPage!({
          ...pageRequest,
          ...(limit === undefined ? {} : { limit }),
          ...(beforeCursor ? { beforeCursor } : {})
        })
      )
    } catch (error) {
      const stale =
        error &&
        typeof error === 'object' &&
        (('code' in error && error.code === SESSION_HISTORY_CURSOR_STALE) ||
          ('message' in error &&
            typeof error.message === 'string' &&
            error.message.includes(SESSION_HISTORY_CURSOR_STALE)))
      if (!beforeCursor || !stale) throw error
      page = await api.loadHistoryPage!({ ...pageRequest, limit: SESSION_OPEN_PAGE_SIZE })
      append = false
    }
    if (!page) throw new Error('Session content could not be loaded.')
    if (!page.complete && needsRuntimeAuthority(page.session)) {
      await ensureSessionContentLoaded(request, api)
      return
    }
    if (append && page.revision !== source.historyPage?.revision)
      throw new SessionHistoryCursorStaleError()
    installHistoryPage(page, source, append)
  })().finally(() => pendingPages.delete(key))
  pendingPages.set(key, load)
  return load
}
