import { EventEmitter } from 'node:events'
import {
  registerFindOverlayOwner,
  repositionFindOverlay,
  resolveFindOverlayOwner
} from './find-overlay-registry'

import { describe, expect, it, vi, type Mock } from 'vitest'

import {
  computeOverlayBounds,
  createFindOverlayManager,
  type FindOverlayManager
} from './find-overlay'
import {
  WINDOW_FIND_APPEARANCE_CHANNEL,
  WINDOW_FIND_HIDE_CHANNEL,
  WINDOW_FIND_SHOW_CHANNEL
} from '../shared/window-controls'

describe('computeOverlayBounds', () => {
  it('anchors the bar to the top-right of the content area with a margin', () => {
    expect(computeOverlayBounds(1000)).toEqual({ x: 572, y: 8, width: 420, height: 40 })
  })

  it('offsets the bar below a top chrome inset such as the Windows titlebar', () => {
    expect(computeOverlayBounds(1000, 36)).toEqual({ x: 572, y: 44, width: 420, height: 40 })
    expect(computeOverlayBounds(1000, -10)).toEqual({ x: 572, y: 8, width: 420, height: 40 })
  })

  it('shrinks the width when the window is narrower than the preferred bar', () => {
    // 300 wide: width clamps to contentWidth - 2*margin = 284, x stays at the left margin.
    expect(computeOverlayBounds(300)).toEqual({ x: 8, y: 8, width: 284, height: 40 })
  })

  it('keeps a minimum width and never slides off the left edge on very narrow windows', () => {
    expect(computeOverlayBounds(200)).toEqual({ x: 0, y: 8, width: 240, height: 40 })
  })
})

const PRELOAD_PATH = '/p/index.js'
const HTML_PATH = '/r/find-overlay/index.html'

type FindOverlayTestFakes = {
  view: {
    webContents: { loadFile: Mock; send: Mock; focus: Mock; close: Mock; isDestroyed: Mock }
    setBounds: Mock
    setBackgroundColor: Mock
    setBorderRadius: Mock
    setVisible: Mock
  }
  mainWindow: {
    contentView: { addChildView: Mock; removeChildView: Mock }
    isDestroyed: () => boolean
    getContentBounds: () => { width: number; height: number }
    on: Mock
    removeListener: Mock
    webContents: { focus: Mock; send: Mock; stopFindInPage: Mock }
  }
  createView: Mock
  registerOwner: Mock
  manager: FindOverlayManager
}

const createFakes = (opts?: { getTopInset?: () => number }): FindOverlayTestFakes => {
  const view = {
    webContents: {
      loadFile: vi.fn(() => Promise.resolve()),
      send: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
      isDestroyed: vi.fn(() => false)
    },
    setBounds: vi.fn(),
    setBackgroundColor: vi.fn(),
    setBorderRadius: vi.fn(),
    setVisible: vi.fn()
  }
  const mainWindow = {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 800 }),
    on: vi.fn(),
    removeListener: vi.fn(),
    webContents: { focus: vi.fn(), send: vi.fn(), stopFindInPage: vi.fn() }
  }
  const createView = vi.fn(() => view)
  const registerOwner = vi.fn()
  const manager = createFindOverlayManager({
    mainWindow,
    createView,
    preloadPath: PRELOAD_PATH,
    overlayHtmlPath: HTML_PATH,
    getTopInset: opts?.getTopInset,
    registerOwner
  })
  return { view, mainWindow, createView, registerOwner, manager }
}

describe('find overlay manager', () => {
  it('waits for the overlay page to load, then focuses and shows without waiting for appearance', async () => {
    const { view, manager } = createFakes()
    let finishLoad: (() => void) | undefined
    view.webContents.loadFile.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishLoad = resolve
      })
    )

    manager.open()

    expect(view.setVisible).toHaveBeenCalledWith(false)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    expect(view.setBounds).not.toHaveBeenCalledWith({ x: 572, y: 8, width: 420, height: 40 })
    expect(view.webContents.focus).not.toHaveBeenCalled()
    expect(view.webContents.send).not.toHaveBeenCalled()

    finishLoad?.()
    await Promise.resolve()

    expect(view.webContents.focus).toHaveBeenCalledTimes(1)
    expect(view.setVisible).toHaveBeenLastCalledWith(true)
    expect(view.webContents.send).toHaveBeenCalledWith(WINDOW_FIND_SHOW_CHANNEL, {
      theme: 'light',
      followsSystem: true
    })
  })

  it('open() creates, loads, attaches, positions, focuses the overlay and signals show', async () => {
    const { view, mainWindow, createView, registerOwner, manager } = createFakes()

    manager.open()
    await vi.waitFor(() => expect(view.webContents.send).toHaveBeenCalledTimes(1))

    expect(createView).toHaveBeenCalledWith({
      webPreferences: { preload: PRELOAD_PATH, sandbox: true, contextIsolation: true }
    })
    expect(view.webContents.loadFile).toHaveBeenCalledWith(HTML_PATH)
    expect(mainWindow.contentView.addChildView).toHaveBeenCalledWith(view)
    expect(view.setBackgroundColor).toHaveBeenCalledWith('#ffffff')
    expect(view.setBorderRadius).toHaveBeenCalledWith(10)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 572, y: 8, width: 420, height: 40 })
    expect(view.setVisible).toHaveBeenLastCalledWith(true)
    expect(view.webContents.focus).toHaveBeenCalledTimes(1)
    expect(view.webContents.send).toHaveBeenCalledWith(WINDOW_FIND_SHOW_CHANNEL, {
      theme: 'light',
      followsSystem: true
    })
    expect(registerOwner).toHaveBeenCalledWith(view.webContents, {
      mainWindow,
      closeOverlay: expect.any(Function)
    })
  })

  it('registers a closeOverlay that hides the bar (invoked by the find-IPC close channel)', () => {
    const { view, mainWindow, registerOwner, manager } = createFakes()
    manager.open()

    const owner = registerOwner.mock.calls[0]?.[1] as { closeOverlay: () => void }
    expect(owner.closeOverlay).toBeTypeOf('function')
    view.setBounds.mockClear()
    mainWindow.webContents.stopFindInPage.mockClear()

    // Simulate the overlay's X button -> main -> owner.closeOverlay().
    owner.closeOverlay()

    expect(view.setVisible).toHaveBeenLastCalledWith(false)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    expect(mainWindow.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(mainWindow.webContents.send).toHaveBeenCalledWith(WINDOW_FIND_HIDE_CHANNEL)
    expect(manager.isOpen()).toBe(false)
  })

  it('reuses the view and synchronously focuses/shows it with the cached appearance', async () => {
    const { view, mainWindow, createView, manager } = createFakes()

    manager.open()
    await vi.waitFor(() => expect(view.webContents.send).toHaveBeenCalledTimes(1))
    manager.close()
    manager.updateAppearance({ theme: 'dark', followsSystem: false })
    view.webContents.send.mockClear()
    view.webContents.focus.mockClear()

    manager.open()

    expect(createView).toHaveBeenCalledTimes(1)
    expect(mainWindow.contentView.addChildView).toHaveBeenCalledTimes(1)
    expect(mainWindow.contentView.removeChildView).not.toHaveBeenCalled()
    expect(view.webContents.close).not.toHaveBeenCalled()
    expect(view.webContents.focus).toHaveBeenCalledTimes(1)
    expect(view.webContents.send).toHaveBeenCalledTimes(1)
    expect(view.setVisible).toHaveBeenLastCalledWith(true)
    expect(view.webContents.send).toHaveBeenCalledWith(WINDOW_FIND_SHOW_CHANNEL, {
      theme: 'dark',
      followsSystem: false
    })
    expect(view.setBackgroundColor).toHaveBeenLastCalledWith('#26251f')
  })

  it('updates an open overlay appearance without refocusing or signaling show', async () => {
    const { view, manager } = createFakes()
    manager.open()
    await vi.waitFor(() => expect(view.webContents.send).toHaveBeenCalledTimes(1))
    view.webContents.send.mockClear()
    view.webContents.focus.mockClear()

    manager.updateAppearance({ theme: 'dark', followsSystem: false })

    expect(view.webContents.focus).not.toHaveBeenCalled()
    expect(view.webContents.send).toHaveBeenCalledTimes(1)
    expect(view.webContents.send).toHaveBeenCalledWith(WINDOW_FIND_APPEARANCE_CHANNEL, {
      theme: 'dark',
      followsSystem: false
    })
    expect(view.setBackgroundColor).toHaveBeenLastCalledWith('#26251f')
  })

  it('caches appearance updates while hidden without sending to the overlay', () => {
    const { view, manager } = createFakes()

    manager.updateAppearance({ theme: 'dark', followsSystem: false })

    expect(view.webContents.send).not.toHaveBeenCalled()
    manager.open()
    expect(view.setBackgroundColor).toHaveBeenCalledWith('#26251f')
  })

  it('disposes a view whose page fails to load and creates a fresh view on retry', async () => {
    const { view, createView, manager } = createFakes()
    let failLoad: ((reason: Error) => void) | undefined
    view.webContents.loadFile.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failLoad = reject
      })
    )

    manager.open()
    failLoad?.(new Error('load failed'))
    await vi.waitFor(() => expect(manager.isOpen()).toBe(false))

    expect(view.webContents.close).toHaveBeenCalledTimes(1)
    manager.open()

    expect(createView).toHaveBeenCalledTimes(2)
  })

  it('close() hides the overlay, clears the main selection, and returns focus to the main window', () => {
    const { view, mainWindow, manager } = createFakes()
    manager.open()
    view.setBounds.mockClear()
    mainWindow.webContents.stopFindInPage.mockClear()

    manager.close()

    expect(view.setVisible).toHaveBeenLastCalledWith(false)
    expect(view.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 })
    expect(mainWindow.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(mainWindow.webContents.focus).toHaveBeenCalledTimes(1)
    expect(manager.isOpen()).toBe(false)
  })

  it('returns focus to the source guest that opened find, falling back to the main renderer', () => {
    const { view, mainWindow, registerOwner, manager } = createFakes()
    manager.open()
    const focusSource = vi.fn(() => true)
    const owner = registerOwner.mock.calls[0]?.[1] as {
      focusSource?: () => boolean
    }
    owner.focusSource = focusSource
    registerFindOverlayOwner(view.webContents, owner as never)
    view.webContents.focus.mockClear()
    mainWindow.webContents.focus.mockClear()

    manager.close()

    expect(focusSource).toHaveBeenCalledOnce()
    expect(mainWindow.webContents.focus).not.toHaveBeenCalled()
  })

  it('falls back to the main renderer when the source guest has closed', () => {
    const { view, mainWindow, registerOwner, manager } = createFakes()
    manager.open()
    const owner = registerOwner.mock.calls[0]?.[1] as { focusSource?: () => boolean }
    owner.focusSource = () => false
    registerFindOverlayOwner(view.webContents, owner as never)
    mainWindow.webContents.focus.mockClear()

    manager.close()

    expect(mainWindow.webContents.focus).toHaveBeenCalledOnce()
  })

  it('close() is a no-op when the overlay is already hidden', () => {
    const { mainWindow, manager } = createFakes()

    manager.close()

    expect(mainWindow.webContents.stopFindInPage).not.toHaveBeenCalled()
    expect(mainWindow.webContents.focus).not.toHaveBeenCalled()
  })

  it('repositions on resize only after the page is loaded and while open', async () => {
    const { view, mainWindow, manager } = createFakes()
    const resizeListener = mainWindow.on.mock.calls.find(([event]) => event === 'resize')?.[1] as
      (() => void) | undefined
    expect(resizeListener).toBeTruthy()

    mainWindow.getContentBounds = () => ({ width: 1400, height: 900 })

    // Hidden: a resize must not touch the overlay.
    resizeListener!()

    manager.open()
    await Promise.resolve()
    view.setBounds.mockClear()
    resizeListener!()

    expect(view.setBounds).toHaveBeenCalledWith(computeOverlayBounds(1400))
  })

  it('removes its resize listener when the main window is destroyed', () => {
    const mainWindow = Object.assign(new EventEmitter(), {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 800 }),
      webContents: { focus: vi.fn(), send: vi.fn(), stopFindInPage: vi.fn() }
    })
    const manager = createFindOverlayManager({
      mainWindow,
      createView: vi.fn(),
      preloadPath: PRELOAD_PATH,
      overlayHtmlPath: HTML_PATH
    })

    expect(mainWindow.listenerCount('resize')).toBe(1)
    expect(() => manager.destroy()).not.toThrow()
    expect(mainWindow.listenerCount('resize')).toBe(0)
  })

  it('offsets the overlay below getTopInset and repositions on fullscreen transitions', async () => {
    let fullScreen = false
    const mainWindow = Object.assign(new EventEmitter(), {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 800 }),
      webContents: { focus: vi.fn(), send: vi.fn(), stopFindInPage: vi.fn() }
    })
    const view = {
      webContents: {
        loadFile: vi.fn(() => Promise.resolve()),
        send: vi.fn(),
        focus: vi.fn(),
        close: vi.fn(),
        isDestroyed: vi.fn(() => false)
      },
      setBounds: vi.fn(),
      setBackgroundColor: vi.fn(),
      setBorderRadius: vi.fn(),
      setVisible: vi.fn()
    }
    const manager = createFindOverlayManager({
      mainWindow,
      createView: () => view,
      preloadPath: PRELOAD_PATH,
      overlayHtmlPath: HTML_PATH,
      getTopInset: () => (fullScreen ? 0 : 36)
    })

    manager.open()
    await Promise.resolve()
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 44, width: 420, height: 40 })

    fullScreen = true
    mainWindow.emit('enter-full-screen')
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 8, width: 420, height: 40 })

    fullScreen = false
    mainWindow.emit('leave-full-screen')
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 44, width: 420, height: 40 })

    manager.destroy()
    expect(mainWindow.listenerCount('resize')).toBe(0)
    expect(mainWindow.listenerCount('enter-full-screen')).toBe(0)
    expect(mainWindow.listenerCount('leave-full-screen')).toBe(0)
  })

  it('repositions an open overlay when interface zoom changes and unregisters on destroy', async () => {
    let zoomFactor = 1
    const webContents = {
      focus: vi.fn(),
      send: vi.fn(),
      stopFindInPage: vi.fn(),
      getZoomFactor: () => zoomFactor,
      setZoomFactor: (next: number) => {
        zoomFactor = next
      }
    }
    const mainWindow = Object.assign(new EventEmitter(), {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 800 }),
      webContents
    })
    const view = {
      webContents: {
        loadFile: vi.fn(() => Promise.resolve()),
        send: vi.fn(),
        focus: vi.fn(),
        close: vi.fn(),
        isDestroyed: vi.fn(() => false)
      },
      setBounds: vi.fn(),
      setBackgroundColor: vi.fn(),
      setBorderRadius: vi.fn(),
      setVisible: vi.fn()
    }
    const manager = createFindOverlayManager({
      mainWindow,
      createView: () => view,
      preloadPath: PRELOAD_PATH,
      overlayHtmlPath: HTML_PATH,
      getTopInset: () => Math.round(36 * zoomFactor)
    })

    // Hidden: reposition triggers must not touch the overlay.
    zoomFactor = 1.1
    repositionFindOverlay(webContents)
    expect(view.setBounds).not.toHaveBeenCalled()

    // Reset to 100% and open.
    zoomFactor = 1
    manager.open()
    await Promise.resolve()
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 44, width: 420, height: 40 })

    // Increasing zoom while open immediately updates y below the scaled titlebar.
    zoomFactor = 1.1
    repositionFindOverlay(webContents)
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 48, width: 420, height: 40 })

    // Direct manager.reposition() also recomputes bounds.
    zoomFactor = 1.25
    manager.reposition()
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 572, y: 53, width: 420, height: 40 })

    manager.destroy()
    view.setBounds.mockClear()
    repositionFindOverlay(webContents)
    expect(view.setBounds).not.toHaveBeenCalled()
  })
})

describe('find overlay resource ownership', () => {
  const setup = (
    fail: boolean
  ): {
    manager: FindOverlayManager
    attached: Set<object>
    views: FindOverlayTestFakes['view'][]
    removeChildView: Mock
    mainWindow: FindOverlayTestFakes['mainWindow']
  } => {
    const attached = new Set<object>()
    const views: FindOverlayTestFakes['view'][] = []
    const { mainWindow } = createFakes()
    const removeChildView = vi.fn((view: object) => attached.delete(view))
    mainWindow.contentView = {
      addChildView: vi.fn((view: object) => attached.add(view)),
      removeChildView
    }
    const manager = createFindOverlayManager({
      mainWindow,
      createView: () => {
        const view = {
          webContents: {
            loadFile: vi.fn(() =>
              fail ? Promise.reject(new Error('load failed')) : Promise.resolve()
            ),
            send: vi.fn(),
            focus: vi.fn(),
            close: vi.fn(),
            isDestroyed: vi.fn(() => false)
          },
          setBounds: vi.fn(),
          setBackgroundColor: vi.fn(),
          setBorderRadius: vi.fn(),
          setVisible: vi.fn()
        }
        views.push(view)
        return view
      },
      preloadPath: PRELOAD_PATH,
      overlayHtmlPath: HTML_PATH,
      registerOwner: registerFindOverlayOwner
    })
    return { manager, attached, views, removeChildView, mainWindow }
  }

  it('releases failed views before repeated retries', async () => {
    const { manager, attached, views, removeChildView } = setup(true)
    for (let attempt = 0; attempt < 2; attempt++) {
      manager.open()
      await Promise.resolve()
    }
    expect(views).toHaveLength(2)
    expect.soft(attached.size).toBe(0)
    expect.soft(removeChildView).toHaveBeenCalledTimes(2)
    for (const view of views) {
      expect.soft(view.webContents.close).toHaveBeenCalledTimes(1)
      expect.soft(resolveFindOverlayOwner(view.webContents)).toBeUndefined()
    }
  })

  it('releases a loaded view and its owner on terminal destruction', async () => {
    const { manager, attached, views, removeChildView } = setup(false)
    manager.open()
    await Promise.resolve()
    manager.destroy()
    manager.destroy()
    expect.soft(attached.size).toBe(0)
    expect.soft(removeChildView).toHaveBeenCalledTimes(1)
    expect.soft(views[0].webContents.close).toHaveBeenCalledTimes(1)
    expect.soft(resolveFindOverlayOwner(views[0].webContents)).toBeUndefined()
  })
})

describe('find overlay terminal races', () => {
  it('closes a loading view and ignores its late load completion', async () => {
    const { manager, view } = createFakes()
    let finishLoad!: () => void
    view.webContents.loadFile.mockReturnValue(
      new Promise<void>((resolve) => {
        finishLoad = resolve
      })
    )
    manager.open()
    manager.destroy()
    finishLoad()
    await Promise.resolve()
    expect(view.webContents.close).toHaveBeenCalledTimes(1)
    expect(view.webContents.focus).not.toHaveBeenCalled()
    expect(view.webContents.send).not.toHaveBeenCalled()
    expect(manager.isOpen()).toBe(false)
  })

  it('cleans up after the parent window and its native properties are destroyed', async () => {
    const { manager, mainWindow, view } = createFakes()
    manager.open()
    await Promise.resolve()
    mainWindow.isDestroyed = () => true
    const destroyed = {
      get: () => {
        throw new TypeError('Object has been destroyed')
      }
    }
    Object.defineProperties(mainWindow, {
      contentView: destroyed,
      webContents: destroyed
    })
    manager.destroy()
    expect(view.webContents.close).toHaveBeenCalledTimes(1)
  })

  it('does not close webContents that Electron already destroyed', async () => {
    const { manager, view, mainWindow } = createFakes()
    manager.open()
    await Promise.resolve()
    view.webContents.isDestroyed.mockReturnValue(true)
    manager.destroy()
    expect(view.webContents.close).not.toHaveBeenCalled()
    expect(mainWindow.contentView.removeChildView).toHaveBeenCalledTimes(1)
  })
})
