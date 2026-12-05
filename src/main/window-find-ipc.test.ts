import { configureTestElectronHost } from '../../test/runtime-host'
import { EventEmitter } from 'node:events'
import { ipcMain } from 'electron'
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest'

import { createElectronSurfaceAdapter } from './ipc-surfaces/adapter'
import type { NamedElectronSurfaceAdapter } from './runtime-electron-wiring'
import { disposeIpcHandlerRegistry } from './ipc-handler-registry'

import { registerFindOverlayOwner, resolveFindOverlayOwner } from './find-overlay-registry'
import {
  WINDOW_FIND_CLEAR_CHANNEL,
  WINDOW_FIND_CLOSE_CHANNEL,
  WINDOW_FIND_QUERY_CHANNEL,
  WINDOW_FIND_QUERY_READY_CHANNEL,
  WINDOW_FIND_REFRESH_CHANNEL,
  WINDOW_FIND_REFRESH_DONE_CHANNEL,
  WINDOW_FIND_REQUEST_CHANNEL,
  WINDOW_FIND_RESULT_CHANNEL,
  type WindowFindResult
} from '../shared/window-controls'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return { ipcMain: new EventEmitter(), BrowserWindow: {} }
})

const { registerWindowFindIpcHandlers } = await import('./window-find-ipc')

type FoundInPageResult = WindowFindResult & { requestId: number }
type FindInPageOptions = { findNext: boolean; forward: boolean; matchCase: boolean }

// The MAIN window: the webContents that actually gets searched and emits found-in-page.
type TargetWindow = {
  webContents: EventEmitter & {
    findInPage: Mock<(text: string, options: FindInPageOptions) => number>
    stopFindInPage: Mock<(action: 'clearSelection') => void>
    focus: Mock<() => void>
  }
  emitFoundInPage: (result: FoundInPageResult) => void
}

// The OVERLAY window: a separate webContents that issues requests and receives results. Its own
// content is never searched, so its query cannot become a false match.
type OverlaySender = {
  send: Mock<(channel: string, result: WindowFindResult) => void>
}

const createTargetWindow = (): TargetWindow => {
  const webContents = Object.assign(new EventEmitter(), {
    findInPage: vi.fn<(text: string, options: FindInPageOptions) => number>(() => 17),
    stopFindInPage: vi.fn<(action: 'clearSelection') => void>(),
    focus: vi.fn()
  })
  return {
    webContents,
    emitFoundInPage: (result) => {
      webContents.emit('found-in-page', {}, result)
    }
  }
}

const createOverlay = (): OverlaySender => ({
  send: vi.fn<(channel: string, result: WindowFindResult) => void>()
})

describe('window find IPC', () => {
  afterEach(() => {
    ipcMain.removeAllListeners()
    disposeIpcHandlerRegistry()
    vi.restoreAllMocks()
  })

  it('searches the resolved MAIN window and returns the match count to the overlay sender', () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )
    target.emitFoundInPage({ requestId: 17, activeMatchOrdinal: 1, matches: 4, finalUpdate: true })

    // The search runs against the MAIN window's webContents, never the overlay's.
    expect(target.webContents.findInPage).toHaveBeenCalledWith('protein', {
      findNext: true,
      forward: true,
      matchCase: false
    })
    // The result is delivered to the overlay that asked, not echoed back to the main window.
    expect(overlay.send).toHaveBeenCalledWith(WINDOW_FIND_RESULT_CHANNEL, {
      requestId: 1,
      activeMatchOrdinal: 1,
      matches: 4,
      finalUpdate: true
    })
  })

  it('clears the previous native source target and ignores its late search result', () => {
    const host = createTargetWindow()
    const source = createTargetWindow()
    const overlay = createOverlay()
    let active = source.webContents
    registerWindowFindIpcHandlers({
      resolveMainWindow: () => host,
      resolveSearchTarget: () => active
    })
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )
    expect(source.webContents.findInPage).toHaveBeenCalledOnce()
    active = host.webContents
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 2, text: 'new', findNext: true, forward: true }
    )
    expect(source.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    source.emitFoundInPage({ requestId: 17, activeMatchOrdinal: 1, matches: 2, finalUpdate: true })
    expect(overlay.send).not.toHaveBeenCalled()
    ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay })
    expect(host.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
  })

  it('does not return an asynchronous result from a superseded query to the overlay', () => {
    const target = createTargetWindow()
    target.webContents.findInPage.mockReturnValueOnce(17).mockReturnValueOnce(18)
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 2, text: 'variant', findNext: true, forward: true }
    )
    target.emitFoundInPage({ requestId: 17, activeMatchOrdinal: 1, matches: 4, finalUpdate: true })
    target.emitFoundInPage({ requestId: 18, activeMatchOrdinal: 1, matches: 2, finalUpdate: true })

    expect(overlay.send).toHaveBeenCalledTimes(1)
    expect(overlay.send).toHaveBeenCalledWith(WINDOW_FIND_RESULT_CHANNEL, {
      requestId: 2,
      activeMatchOrdinal: 1,
      matches: 2,
      finalUpdate: true
    })
  })

  it('clears the search selection on the MAIN window when the overlay closes', () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay }, undefined)

    expect(target.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
  })

  it('hides the overlay by invoking the registered owner close handler', () => {
    // The overlay's X button / Esc send WINDOW_FIND_CLOSE_CHANNEL; main looks up the owner registered
    // for that overlay (which knows how to hide it) and invokes its closeOverlay.
    const target = createTargetWindow()
    const overlay = createOverlay()
    const closeOverlay = vi.fn()
    registerFindOverlayOwner(overlay, { mainWindow: target, closeOverlay })
    registerWindowFindIpcHandlers()

    ipcMain.emit(WINDOW_FIND_CLOSE_CHANNEL, { sender: overlay }, undefined)

    expect(closeOverlay).toHaveBeenCalledTimes(1)
  })

  it('records the searched source guest so closing find restores its focus', () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    const closeOverlay = vi.fn()
    registerFindOverlayOwner(overlay, { mainWindow: target, closeOverlay })
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )
    const owner = resolveFindOverlayOwner(overlay)
    expect(owner?.focusSource?.()).toBe(true)
    ipcMain.emit(WINDOW_FIND_CLOSE_CHANNEL, { sender: overlay }, undefined)

    expect(target.webContents.focus).toHaveBeenCalledOnce()
    expect(closeOverlay).toHaveBeenCalledOnce()
  })

  it('does not restore focus to a source after the search target changes', () => {
    const host = createTargetWindow()
    const source = createTargetWindow()
    const overlay = createOverlay()
    let active = source.webContents
    registerFindOverlayOwner(overlay, { mainWindow: host, closeOverlay: vi.fn() })
    registerWindowFindIpcHandlers({
      resolveMainWindow: () => host,
      resolveSearchTarget: () => active
    })
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )
    active = host.webContents
    expect(resolveFindOverlayOwner(overlay)?.focusSource?.()).toBe(false)
    expect(source.webContents.focus).not.toHaveBeenCalled()
  })

  it('ignores a request when no main window can be resolved for the overlay', () => {
    const target = createTargetWindow()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => null })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: createOverlay() },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )

    expect(target.webContents.findInPage).not.toHaveBeenCalled()
  })

  it('defers findInPage until the main renderer acknowledges query expansion', () => {
    const target = createTargetWindow()
    const mainSend = vi.fn()
    Object.assign(target.webContents, { send: mainSend })
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'protein', findNext: true, forward: true }
    )

    expect(mainSend).toHaveBeenCalledWith(WINDOW_FIND_QUERY_CHANNEL, {
      queryId: 1,
      text: 'protein'
    })
    expect(target.webContents.findInPage).not.toHaveBeenCalled()

    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: false }
    )

    expect(target.webContents.findInPage).toHaveBeenCalledWith('protein', {
      findNext: true,
      forward: true,
      matchCase: false
    })

    // Repeated navigation with the same query text still asks the renderer if anything was collapsed,
    // and preserves findNext: false when nothing needed re-expansion.
    mainSend.mockClear()
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 2, text: 'protein', findNext: false, forward: true }
    )
    expect(mainSend).toHaveBeenCalledWith(WINDOW_FIND_QUERY_CHANNEL, {
      queryId: 2,
      text: 'protein'
    })
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 2, reexpanded: false }
    )
    expect(target.webContents.findInPage).toHaveBeenLastCalledWith('protein', {
      findNext: false,
      forward: true,
      matchCase: false
    })

    // When the renderer reports that a manually collapsed block was re-expanded, Chromium's find
    // cursor is reset and restarted with findNext: true so newly mounted nodes are matched, and
    // any synchronous 0/0 update emitted by stopFindInPage for the prior requestId is ignored.
    target.webContents.findInPage.mockReturnValueOnce(19)
    target.webContents.stopFindInPage.mockImplementationOnce(() => {
      target.emitFoundInPage({
        requestId: 17,
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true
      })
    })
    overlay.send.mockClear()
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 3, text: 'protein', findNext: false, forward: true }
    )
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 3, reexpanded: true }
    )
    expect(target.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(overlay.send).not.toHaveBeenCalled()
    expect(target.webContents.findInPage).toHaveBeenLastCalledWith('protein', {
      findNext: true,
      forward: true,
      matchCase: false
    })
  })

  it('ignores stale query-ready acks when a newer query supersedes an older one', () => {
    const target = createTargetWindow()
    const mainSend = vi.fn()
    Object.assign(target.webContents, { send: mainSend })
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 1, text: 'pro', findNext: true, forward: true }
    )
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 2, text: 'protein', findNext: true, forward: true }
    )

    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: false }
    )
    expect(target.webContents.findInPage).not.toHaveBeenCalled()

    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 2, reexpanded: false }
    )
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)
    expect(target.webContents.findInPage).toHaveBeenCalledWith('protein', {
      findNext: true,
      forward: true,
      matchCase: false
    })
  })

  it('falls back to executing findInPage after timeout and reconciles on a late query-ready ack', () => {
    vi.useFakeTimers()
    try {
      const target = createTargetWindow()
      const mainSend = vi.fn()
      Object.assign(target.webContents, { send: mainSend })
      target.webContents.findInPage.mockReturnValueOnce(17).mockReturnValueOnce(21)
      const overlay = createOverlay()
      registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

      ipcMain.emit(
        WINDOW_FIND_REQUEST_CHANNEL,
        { sender: overlay },
        { requestId: 1, text: 'protein', findNext: true, forward: true }
      )
      expect(target.webContents.findInPage).not.toHaveBeenCalled()

      vi.advanceTimersByTime(150)
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)

      // Late acknowledgement arrives after the renderer finishes expanding hidden DOM nodes.
      // Any synchronous 0/0 update emitted while clearing the pre-expansion selection is ignored,
      // and findInPage restarts with findNext: true on the newly committed DOM.
      target.webContents.stopFindInPage.mockImplementationOnce(() => {
        target.emitFoundInPage({
          requestId: 17,
          activeMatchOrdinal: 0,
          matches: 0,
          finalUpdate: true
        })
      })
      overlay.send.mockClear()
      ipcMain.emit(
        WINDOW_FIND_QUERY_READY_CHANNEL,
        { sender: target.webContents },
        { queryId: 1, reexpanded: false }
      )
      expect(target.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
      expect(overlay.send).not.toHaveBeenCalled()
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)
      expect(target.webContents.findInPage).toHaveBeenLastCalledWith('protein', {
        findNext: true,
        forward: true,
        matchCase: false
      })

      target.emitFoundInPage({
        requestId: 21,
        activeMatchOrdinal: 1,
        matches: 3,
        finalUpdate: true
      })
      expect(overlay.send).toHaveBeenCalledWith(WINDOW_FIND_RESULT_CHANNEL, {
        requestId: 1,
        activeMatchOrdinal: 1,
        matches: 3,
        finalUpdate: true
      })

      // Duplicate late acknowledgement for an already-reconciled query is ignored.
      ipcMain.emit(
        WINDOW_FIND_QUERY_READY_CHANNEL,
        { sender: target.webContents },
        { queryId: 1, reexpanded: false }
      )
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a late query-ready ack after timeout if clear or a newer request supersedes it', () => {
    vi.useFakeTimers()
    try {
      const target = createTargetWindow()
      const mainSend = vi.fn()
      Object.assign(target.webContents, { send: mainSend })
      const overlay = createOverlay()
      registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

      ipcMain.emit(
        WINDOW_FIND_REQUEST_CHANNEL,
        { sender: overlay },
        { requestId: 1, text: 'protein', findNext: true, forward: true }
      )
      vi.advanceTimersByTime(150)
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)

      ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay }, undefined)
      ipcMain.emit(
        WINDOW_FIND_QUERY_READY_CHANNEL,
        { sender: target.webContents },
        { queryId: 1, reexpanded: false }
      )
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)

      ipcMain.emit(
        WINDOW_FIND_REQUEST_CHANNEL,
        { sender: overlay },
        { requestId: 2, text: 'alpha', findNext: true, forward: true }
      )
      vi.advanceTimersByTime(150)
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)

      ipcMain.emit(
        WINDOW_FIND_REQUEST_CHANNEL,
        { sender: overlay },
        { requestId: 3, text: 'beta', findNext: true, forward: true }
      )
      ipcMain.emit(
        WINDOW_FIND_QUERY_READY_CHANNEL,
        { sender: target.webContents },
        { queryId: 2, reexpanded: false }
      )
      expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restarts findInPage when a late-joining participant rescans an already-acknowledged query', () => {
    const target = createTargetWindow()
    const mainSend = vi.fn()
    Object.assign(target.webContents, { send: mainSend })
    target.webContents.findInPage.mockReturnValueOnce(11).mockReturnValueOnce(22)
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 5, text: 'needle', findNext: true, forward: true }
    )
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: false }
    )
    target.emitFoundInPage({
      requestId: 11,
      activeMatchOrdinal: 1,
      matches: 1,
      finalUpdate: true
    })
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)

    // Non-reexpanded duplicate ack is ignored.
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: false }
    )
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)

    // Late-joiner rescan triggers stopFindInPage('clearSelection') and a fresh findNext: true scan.
    target.webContents.stopFindInPage.mockImplementationOnce(() => {
      target.emitFoundInPage({
        requestId: 11,
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true
      })
    })
    overlay.send.mockClear()
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: true }
    )
    expect(target.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(overlay.send).not.toHaveBeenCalled()
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)
    expect(target.webContents.findInPage).toHaveBeenLastCalledWith('needle', {
      findNext: true,
      forward: true,
      matchCase: false
    })

    target.emitFoundInPage({
      requestId: 22,
      activeMatchOrdinal: 1,
      matches: 2,
      finalUpdate: true
    })
    expect(overlay.send).toHaveBeenCalledWith(WINDOW_FIND_RESULT_CHANNEL, {
      requestId: 5,
      activeMatchOrdinal: 1,
      matches: 2,
      finalUpdate: true
    })

    // Clearing find prevents any stale query-ready rescan from restarting findInPage.
    ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay }, undefined)
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: true }
    )
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(2)
  })

  it('cancels pending queries and resets query state on clear', () => {
    vi.useFakeTimers()
    try {
      const target = createTargetWindow()
      const mainSend = vi.fn()
      Object.assign(target.webContents, { send: mainSend })
      const overlay = createOverlay()
      registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

      ipcMain.emit(
        WINDOW_FIND_REQUEST_CHANNEL,
        { sender: overlay },
        { requestId: 1, text: 'protein', findNext: true, forward: true }
      )
      ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay }, undefined)

      expect(mainSend).toHaveBeenLastCalledWith(WINDOW_FIND_QUERY_CHANNEL, {
        queryId: 0,
        text: ''
      })
      vi.advanceTimersByTime(200)
      expect(target.webContents.findInPage).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes active main-window find highlights on demand and signals completion', () => {
    const target = createTargetWindow()
    const mainSend = vi.fn()
    Object.assign(target.webContents, { send: mainSend })
    target.webContents.findInPage.mockReturnValueOnce(17).mockReturnValueOnce(21)
    const overlay = createOverlay()
    registerWindowFindIpcHandlers({ resolveMainWindow: () => target })

    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 5, text: 'read', findNext: true, forward: true }
    )
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 1, reexpanded: false }
    )
    target.emitFoundInPage({ requestId: 17, activeMatchOrdinal: 1, matches: 2, finalUpdate: true })

    mainSend.mockClear()
    overlay.send.mockClear()

    // Phase 1 ('reset'): clears prior selection and signals renderer to place its viewport caret.
    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'reset')
    expect(target.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(target.webContents.findInPage).toHaveBeenCalledTimes(1)
    expect(mainSend).toHaveBeenCalledWith(WINDOW_FIND_REFRESH_DONE_CHANNEL, 'reset')

    // Phase 2 ('scan'): runs findInPage without clearing the renderer's collapsed caret, forwards
    // updated counts, and emits 'scan' completion on finalUpdate.
    target.webContents.stopFindInPage.mockClear()
    mainSend.mockClear()
    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'scan')
    expect(target.webContents.stopFindInPage).not.toHaveBeenCalled()
    expect(target.webContents.findInPage).toHaveBeenLastCalledWith('read', {
      findNext: true,
      forward: true,
      matchCase: false
    })

    target.emitFoundInPage({ requestId: 21, activeMatchOrdinal: 3, matches: 5, finalUpdate: true })
    expect(overlay.send).toHaveBeenCalledWith(WINDOW_FIND_RESULT_CHANNEL, {
      requestId: 5,
      activeMatchOrdinal: 3,
      matches: 5,
      finalUpdate: true
    })
    expect(mainSend).toHaveBeenCalledWith(WINDOW_FIND_REFRESH_DONE_CHANNEL, 'scan')

    // Subsequent navigation with forward: false stores the backward direction so a subsequent
    // refresh preserves forward: false.
    target.webContents.findInPage.mockReturnValueOnce(22).mockReturnValueOnce(23)
    ipcMain.emit(
      WINDOW_FIND_REQUEST_CHANNEL,
      { sender: overlay },
      { requestId: 6, text: 'read', findNext: false, forward: false }
    )
    ipcMain.emit(
      WINDOW_FIND_QUERY_READY_CHANNEL,
      { sender: target.webContents },
      { queryId: 2, reexpanded: false }
    )
    target.emitFoundInPage({ requestId: 22, activeMatchOrdinal: 4, matches: 5, finalUpdate: true })

    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'reset')
    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'scan')
    expect(target.webContents.findInPage).toHaveBeenLastCalledWith('read', {
      findNext: true,
      forward: false,
      matchCase: false
    })

    // After clear, refresh is a no-op.
    target.webContents.findInPage.mockClear()
    ipcMain.emit(WINDOW_FIND_CLEAR_CHANNEL, { sender: overlay }, undefined)
    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'reset')
    ipcMain.emit(WINDOW_FIND_REFRESH_CHANNEL, { sender: target.webContents }, 'scan')
    expect(target.webContents.findInPage).not.toHaveBeenCalled()
  })
})

// Exercise the production installation contract; EventEmitter retains duplicate listeners,
// unlike the single-handler map used by the earlier request-only tests.
describe('window find installation lifecycle', () => {
  afterEach(() => {
    ipcMain.removeAllListeners()
    disposeIpcHandlerRegistry()
    vi.restoreAllMocks()
  })

  const install = (target: TargetWindow): ReturnType<NamedElectronSurfaceAdapter['install']> =>
    createElectronSurfaceAdapter('desktop-utilities', () =>
      registerWindowFindIpcHandlers({ resolveMainWindow: () => target })
    ).install()
  const request = { requestId: 1, text: 'protein', findNext: true, forward: true }
  const result = { requestId: 17, activeMatchOrdinal: 1, matches: 4, finalUpdate: true }
  const channels = [
    WINDOW_FIND_REQUEST_CHANNEL,
    WINDOW_FIND_CLEAR_CHANNEL,
    WINDOW_FIND_CLOSE_CHANNEL,
    WINDOW_FIND_QUERY_READY_CHANNEL,
    WINDOW_FIND_REFRESH_CHANNEL
  ]

  it('stops dispatching requests after the surface is uninstalled', async () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    const external = vi.fn()
    ipcMain.on(WINDOW_FIND_REQUEST_CHANNEL, external)
    const installation = await install(target)
    await installation.uninstall()
    await installation.uninstall()
    ipcMain.emit(WINDOW_FIND_REQUEST_CHANNEL, { sender: overlay }, request)
    expect(target.webContents.findInPage).not.toHaveBeenCalled()
    expect(external).toHaveBeenCalledOnce()
    expect(ipcMain.listeners(WINDOW_FIND_REQUEST_CHANNEL)).toEqual([external])
    expect(ipcMain.listenerCount(WINDOW_FIND_CLEAR_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_CLOSE_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_QUERY_READY_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_REFRESH_CHANNEL)).toBe(0)
  })

  it('does not publish late native results after uninstall', async () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    const installation = await install(target)
    ipcMain.emit(WINDOW_FIND_REQUEST_CHANNEL, { sender: overlay }, request)
    expect(target.webContents.findInPage).toHaveBeenCalledOnce()
    await installation.uninstall()
    target.emitFoundInPage(result)
    expect(overlay.send).not.toHaveBeenCalled()
    expect(target.webContents.listenerCount('found-in-page')).toBe(0)
  })

  it('handles each request and result only once after reinstall', async () => {
    const target = createTargetWindow()
    const overlay = createOverlay()
    const first = await install(target)
    ipcMain.emit(WINDOW_FIND_REQUEST_CHANNEL, { sender: overlay }, request)
    await first.uninstall()
    const second = await install(target)
    target.webContents.findInPage.mockClear()
    ipcMain.emit(WINDOW_FIND_REQUEST_CHANNEL, { sender: overlay }, request)
    expect(target.webContents.findInPage).toHaveBeenCalledOnce()
    target.emitFoundInPage(result)
    expect(overlay.send).toHaveBeenCalledOnce()
    await second.uninstall()
  })

  it('rolls back event listeners when registration fails partway through', () => {
    const external = vi.fn()
    ipcMain.on(WINDOW_FIND_REQUEST_CHANNEL, external)
    const on = ipcMain.on.bind(ipcMain)
    vi.spyOn(ipcMain, 'on').mockImplementation((channel, listener) => {
      if (channel === WINDOW_FIND_CLOSE_CHANNEL) throw new Error('listener installation failed')
      return on(channel, listener)
    })
    expect(() => install(createTargetWindow())).toThrow('listener installation failed')
    expect(ipcMain.listeners(WINDOW_FIND_REQUEST_CHANNEL)).toEqual([external])
    expect(ipcMain.listenerCount(WINDOW_FIND_CLEAR_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_CLOSE_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_QUERY_READY_CHANNEL)).toBe(0)
    expect(ipcMain.listenerCount(WINDOW_FIND_REFRESH_CHANNEL)).toBe(0)
  })

  it('releases searched window subscriptions on destruction without touching other listeners', async () => {
    const target = createTargetWindow()
    const external = vi.fn()
    target.webContents.on('found-in-page', external)
    const installation = await install(target)
    const overlay = createOverlay()
    ipcMain.emit(WINDOW_FIND_REQUEST_CHANNEL, { sender: overlay }, request)
    target.webContents.emit('destroyed')
    target.emitFoundInPage(result)
    expect(overlay.send).not.toHaveBeenCalled()
    expect(target.webContents.listeners('found-in-page')).toEqual([external])
    expect(target.webContents.listenerCount('destroyed')).toBe(0)
    await installation.uninstall()
    for (const channel of channels) expect(ipcMain.listenerCount(channel)).toBe(0)
  })
})

await configureTestElectronHost(await import('electron'))
