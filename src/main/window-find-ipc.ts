import { getActiveSourceContents } from './source-preview-webview'
import { BrowserWindow, ipcMain, type IpcMainEvent, type WebContents } from 'electron'

import { resolveFindOverlayOwner } from './find-overlay-registry'
import {
  WINDOW_FIND_CLEAR_CHANNEL,
  WINDOW_FIND_CLOSE_CHANNEL,
  WINDOW_FIND_QUERY_CHANNEL,
  WINDOW_FIND_QUERY_READY_CHANNEL,
  WINDOW_FIND_REFRESH_CHANNEL,
  WINDOW_FIND_REFRESH_DONE_CHANNEL,
  WINDOW_FIND_REQUEST_CHANNEL,
  WINDOW_FIND_RESULT_CHANNEL,
  type WindowFindQuery,
  type WindowFindQueryReady,
  type WindowFindRefreshPhase,
  type WindowFindRequest,
  type WindowFindResult
} from '../shared/window-controls'

const QUERY_READY_TIMEOUT_MS = 150

// The main renderer or its focused source guest gets searched and emits found-in-page. It needs no
// send(): results are delivered to the OVERLAY that issued the request, not echoed to the main window.
type FindTargetWebContents = {
  isDestroyed?: () => boolean
  focus?: () => void
  send?: (channel: string, payload?: unknown) => void
  findInPage: (
    text: string,
    options: { findNext: boolean; forward: boolean; matchCase: boolean }
  ) => number
  stopFindInPage: (action: 'clearSelection') => void
  on: (
    event: 'found-in-page',
    listener: (event: unknown, result: WindowFindResult & { requestId: number }) => void
  ) => void
  once: (event: 'destroyed', listener: () => void) => void
  removeListener: {
    (event: 'found-in-page', listener: (event: unknown, result: WindowFindResult) => void): void
    (event: 'destroyed', listener: () => void): void
  }
}
type FindWindow = { webContents: FindTargetWebContents }

// The OVERLAY webContents issues requests and receives results. It is a separate WebContents (a
// WebContentsView) so its own query text is never part of the main window's search.
type OverlayWebContents = { send: (channel: string, payload: WindowFindResult) => void }

type WindowFindIpcDeps = {
  // Maps the overlay that issued a request to the MAIN window whose content should be searched.
  // Defaults to BrowserWindow.fromWebContents, which resolves the owning BrowserWindow of a child
  // WebContentsView to its parent.
  resolveMainWindow?: (sender: WebContents) => FindWindow | null
  resolveSearchTarget?: (window: FindWindow) => FindTargetWebContents
}

const isWindowFindRequest = (value: unknown): value is WindowFindRequest => {
  if (!value || typeof value !== 'object') return false
  const request = value as Partial<WindowFindRequest>
  return (
    typeof request.text === 'string' &&
    typeof request.findNext === 'boolean' &&
    typeof request.forward === 'boolean'
  )
}

const isWindowFindQueryReady = (value: unknown): value is WindowFindQueryReady => {
  if (!value || typeof value !== 'object') return false
  const ready = value as Partial<WindowFindQueryReady>
  return (
    typeof ready.queryId === 'number' &&
    (ready.reexpanded === undefined || typeof ready.reexpanded === 'boolean')
  )
}

const isWindowFindRefreshPhase = (value: unknown): value is WindowFindRefreshPhase =>
  value === 'reset' || value === 'scan'

// Registers native page-find for the overlay->main-window flow. The overlay owns the query UI; main
// searches its own webContents and forwards each result back to the overlay that asked. The active
// request is tracked per searched webContents so an asynchronous result from an earlier query cannot
// overwrite the overlay's current count.
const registerWindowFindIpcHandlers = (deps: WindowFindIpcDeps = {}): (() => void) => {
  // Prefer the overlay->main registry (recorded when the overlay view was created); fall back to
  // fromWebContents for any non-overlay sender.
  const resolveMainWindow =
    deps.resolveMainWindow ??
    ((sender) =>
      (resolveFindOverlayOwner(sender)?.mainWindow as FindWindow | null) ??
      BrowserWindow.fromWebContents(sender))
  const resolveTarget = (sender: WebContents): FindTargetWebContents | undefined => {
    const owner = resolveMainWindow(sender)
    return (
      (owner &&
        (deps.resolveSearchTarget?.(owner) ??
          getActiveSourceContents(owner.webContents) ??
          owner.webContents)) ||
      undefined
    )
  }
  const searchedTargets = new WeakMap<OverlayWebContents, FindTargetWebContents>()
  const activeRequests = new WeakMap<
    FindTargetWebContents,
    {
      nativeRequestId: number
      rendererRequestId: number
      replyTo: OverlayWebContents
      isRefresh?: boolean
    }
  >()
  const lastMainSearches = new WeakMap<
    FindTargetWebContents,
    {
      overlay: OverlayWebContents
      event: IpcMainEvent
      request: WindowFindRequest
      queryId?: number
      text: string
      rendererRequestId: number
      forward: boolean
    }
  >()
  const listening = new Map<FindTargetWebContents, () => void>()
  const activeMainWindowQueries = new WeakSet<OverlayWebContents>()
  const pendingQueries = new Map<
    OverlayWebContents,
    {
      queryId: number
      text: string
      request: WindowFindRequest
      event: IpcMainEvent
      webContents: FindTargetWebContents
      mainWebContents: FindTargetWebContents
      timer: ReturnType<typeof setTimeout> | undefined
      timedOut: boolean
    }
  >()
  let nextQueryId = 0

  const clearPendingQuery = (overlay: OverlayWebContents): boolean => {
    const pending = pendingQueries.get(overlay)
    if (!pending) return false
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pendingQueries.delete(overlay)
    return true
  }

  const hasAwaitingPendingQuery = (overlay: OverlayWebContents): boolean => {
    const pending = pendingQueries.get(overlay)
    return Boolean(pending && !pending.timedOut)
  }

  const installResultListener = (webContents: FindTargetWebContents): void => {
    if (listening.has(webContents)) return
    const onResult = (_event: unknown, result: WindowFindResult): void => {
      const activeRequest = activeRequests.get(webContents)
      if (!activeRequest || activeRequest.nativeRequestId !== result.requestId) return
      const update: WindowFindResult = {
        requestId: activeRequest.rendererRequestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate
      }
      activeRequest.replyTo.send(WINDOW_FIND_RESULT_CHANNEL, update)
      if (
        activeRequest.isRefresh &&
        result.finalUpdate &&
        typeof webContents.send === 'function' &&
        !webContents.isDestroyed?.()
      ) {
        activeRequest.isRefresh = false
        webContents.send(WINDOW_FIND_REFRESH_DONE_CHANNEL, 'scan' satisfies WindowFindRefreshPhase)
      }
    }
    const cleanup = (): void => {
      activeRequests.delete(webContents)
      lastMainSearches.delete(webContents)
      for (const [overlay, pending] of pendingQueries.entries()) {
        if (pending.webContents === webContents || pending.mainWebContents === webContents) {
          clearPendingQuery(overlay)
        }
      }
      listening.delete(webContents)
      webContents.removeListener('found-in-page', onResult)
      webContents.removeListener('destroyed', cleanup)
    }
    listening.set(webContents, cleanup)
    webContents.on('found-in-page', onResult)
    webContents.once('destroyed', cleanup)
  }

  const executeFindInPage = (
    event: IpcMainEvent,
    webContents: FindTargetWebContents,
    request: WindowFindRequest,
    queryId?: number
  ): void => {
    if (webContents.isDestroyed?.()) return
    const previous = searchedTargets.get(event.sender)
    if (previous && previous !== webContents) {
      activeRequests.delete(previous)
      if (listening.has(previous)) previous.stopFindInPage('clearSelection')
    }
    searchedTargets.set(event.sender, webContents)
    const owner = resolveFindOverlayOwner(event.sender)
    if (owner) {
      owner.clearSearch = () => onClear(event)
      owner.focusSource = () => {
        if (webContents.isDestroyed?.()) return false
        if (resolveTarget(event.sender) !== webContents) return false
        webContents.focus?.()
        return true
      }
    }
    installResultListener(webContents)
    const mainWebContents = resolveMainWindow(event.sender)?.webContents
    if (webContents === mainWebContents) {
      lastMainSearches.set(webContents, {
        overlay: event.sender,
        event,
        request,
        queryId,
        text: request.text,
        rendererRequestId: request.requestId,
        forward: request.forward
      })
    }
    activeRequests.set(webContents, {
      nativeRequestId: webContents.findInPage(request.text, {
        findNext: request.findNext,
        forward: request.forward,
        matchCase: false
      }),
      rendererRequestId: request.requestId,
      replyTo: event.sender
    })
  }

  const onRequest = (event: IpcMainEvent, request: unknown): void => {
    if (!isWindowFindRequest(request) || request.text.length === 0) return
    const mainWindow = resolveMainWindow(event.sender)
    if (!mainWindow) return
    const webContents =
      deps.resolveSearchTarget?.(mainWindow) ??
      getActiveSourceContents(mainWindow.webContents as WebContents) ??
      mainWindow.webContents
    if (!webContents) return

    clearPendingQuery(event.sender)
    const mainWebContents = mainWindow.webContents
    const shouldPrepareMainWindow =
      webContents === mainWebContents &&
      typeof mainWebContents.send === 'function' &&
      !mainWebContents.isDestroyed?.()

    if (shouldPrepareMainWindow) {
      const queryId = ++nextQueryId
      activeMainWindowQueries.add(event.sender)
      const pending = {
        queryId,
        text: request.text,
        request,
        event,
        webContents,
        mainWebContents,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
        timedOut: false
      }
      pending.timer = setTimeout(() => {
        const current = pendingQueries.get(event.sender)
        if (!current || current.queryId !== queryId) return
        // Keep the entry alive with timedOut=true so a late query-ready acknowledgement after a
        // slow renderer expansion still reconciles and restarts findInPage against the final DOM.
        current.timer = undefined
        current.timedOut = true
        executeFindInPage(event, webContents, request, queryId)
      }, QUERY_READY_TIMEOUT_MS)
      pendingQueries.set(event.sender, pending)
      const payload: WindowFindQuery = { queryId, text: request.text }
      mainWebContents.send?.(WINDOW_FIND_QUERY_CHANNEL, payload)
      return
    }

    executeFindInPage(event, webContents, request)
  }

  const onQueryReady = (event: IpcMainEvent, payload: unknown): void => {
    if (!isWindowFindQueryReady(payload)) return
    for (const [overlay, pending] of pendingQueries.entries()) {
      if (pending.queryId !== payload.queryId || pending.mainWebContents !== event.sender) continue
      const wasTimedOut = pending.timedOut
      clearPendingQuery(overlay)
      if (pending.webContents.isDestroyed?.()) return
      if (wasTimedOut || payload.reexpanded) {
        // Re-expanding collapsed sections (or committing expansion after timeout) remounts DOM;
        // clear activeRequests before resetting Chromium's find cursor so no synchronous 0/0
        // update leaks to the overlay, then scan with findNext: true.
        activeRequests.delete(pending.webContents)
        pending.webContents.stopFindInPage('clearSelection')
        executeFindInPage(
          pending.event,
          pending.webContents,
          { ...pending.request, findNext: true },
          pending.queryId
        )
      } else {
        executeFindInPage(pending.event, pending.webContents, pending.request, pending.queryId)
      }
      return
    }

    // A late-joining scroller mounted after the active query was already acknowledged can still
    // expand new matching sections; restart findInPage when it signals reexpanded: true.
    const mainWebContents = event.sender as unknown as FindTargetWebContents
    const lastSearch = lastMainSearches.get(mainWebContents)
    if (
      !lastSearch ||
      lastSearch.queryId !== payload.queryId ||
      !payload.reexpanded ||
      pendingQueries.has(lastSearch.overlay) ||
      searchedTargets.get(lastSearch.overlay) !== mainWebContents ||
      mainWebContents.isDestroyed?.()
    ) {
      return
    }
    activeRequests.delete(mainWebContents)
    mainWebContents.stopFindInPage('clearSelection')
    executeFindInPage(
      lastSearch.event,
      mainWebContents,
      { ...lastSearch.request, findNext: true },
      lastSearch.queryId
    )
  }

  const onRefresh = (event: IpcMainEvent, phase: unknown): void => {
    if (!isWindowFindRefreshPhase(phase)) return
    const webContents = event.sender as unknown as FindTargetWebContents
    const lastSearch = lastMainSearches.get(webContents)
    if (!lastSearch || hasAwaitingPendingQuery(lastSearch.overlay) || webContents.isDestroyed?.()) {
      return
    }
    activeRequests.delete(webContents)
    if (phase === 'reset') {
      webContents.stopFindInPage('clearSelection')
      if (typeof webContents.send === 'function' && !webContents.isDestroyed?.()) {
        webContents.send(WINDOW_FIND_REFRESH_DONE_CHANNEL, 'reset' satisfies WindowFindRefreshPhase)
      }
      return
    }
    // In 'scan' phase, do not call stopFindInPage('clearSelection'): the renderer has placed a
    // collapsed DOM selection caret at a visible match inside the viewport so findInPage starts
    // there without scrolling back to the first match in the document.
    installResultListener(webContents)
    activeRequests.set(webContents, {
      nativeRequestId: webContents.findInPage(lastSearch.text, {
        findNext: true,
        forward: lastSearch.forward,
        matchCase: false
      }),
      rendererRequestId: lastSearch.rendererRequestId,
      replyTo: lastSearch.overlay,
      isRefresh: true
    })
  }

  const onClear = (event: IpcMainEvent): void => {
    const hadPending = clearPendingQuery(event.sender)
    const hadActive = activeMainWindowQueries.delete(event.sender)
    const mainWebContents = resolveMainWindow(event.sender)?.webContents
    if (mainWebContents) lastMainSearches.delete(mainWebContents)
    if (
      (hadPending || hadActive) &&
      mainWebContents &&
      typeof mainWebContents.send === 'function' &&
      !mainWebContents.isDestroyed?.()
    ) {
      const payload: WindowFindQuery = { queryId: 0, text: '' }
      mainWebContents.send(WINDOW_FIND_QUERY_CHANNEL, payload)
    }
    const webContents = searchedTargets.get(event.sender) ?? resolveTarget(event.sender)
    if (!webContents) return
    activeRequests.delete(webContents)
    lastMainSearches.delete(webContents)
    if (!webContents.isDestroyed?.()) webContents.stopFindInPage('clearSelection')
    searchedTargets.delete(event.sender)
    const owner = resolveFindOverlayOwner(event.sender)
    if (owner) owner.clearSearch = undefined
  }

  // The overlay asked to close (X button or its own Escape). Invoke the owner's close handle, which
  // hides the overlay view, clears the main selection, and refocuses the main window.
  const onClose = (event: IpcMainEvent): void => {
    onClear(event)
    resolveFindOverlayOwner(event.sender)?.closeOverlay()
  }

  const cleanup = (): void => {
    ipcMain.removeListener(WINDOW_FIND_REQUEST_CHANNEL, onRequest)
    ipcMain.removeListener(WINDOW_FIND_CLEAR_CHANNEL, onClear)
    ipcMain.removeListener(WINDOW_FIND_CLOSE_CHANNEL, onClose)
    ipcMain.removeListener(WINDOW_FIND_QUERY_READY_CHANNEL, onQueryReady)
    ipcMain.removeListener(WINDOW_FIND_REFRESH_CHANNEL, onRefresh)
    for (const pending of pendingQueries.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
    }
    pendingQueries.clear()
    for (const stopListening of listening.values()) stopListening()
  }
  try {
    ipcMain.on(WINDOW_FIND_REQUEST_CHANNEL, onRequest)
    ipcMain.on(WINDOW_FIND_CLEAR_CHANNEL, onClear)
    ipcMain.on(WINDOW_FIND_CLOSE_CHANNEL, onClose)
    ipcMain.on(WINDOW_FIND_QUERY_READY_CHANNEL, onQueryReady)
    ipcMain.on(WINDOW_FIND_REFRESH_CHANNEL, onRefresh)
    return cleanup
  } catch (error) {
    cleanup()
    throw error
  }
}

export { registerWindowFindIpcHandlers }
export type { WindowFindIpcDeps }
