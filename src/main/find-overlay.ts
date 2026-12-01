import {
  WINDOW_FIND_APPEARANCE_CHANNEL,
  WINDOW_FIND_HIDE_CHANNEL,
  WINDOW_FIND_SHOW_CHANNEL,
  type WindowFindAppearance
} from '../shared/window-controls'
import {
  registerFindOverlayRepositioner,
  resolveFindOverlayOwner,
  unregisterFindOverlayOwner,
  unregisterFindOverlayRepositioner,
  type FindOverlayOwner
} from './find-overlay-registry'

// Preferred geometry for the find overlay, in CSS pixels. 420px ~ 26rem at the app's 16px base.
const OVERLAY_WIDTH = 420
const OVERLAY_HEIGHT = 40
const OVERLAY_MARGIN = 8
const OVERLAY_MIN_WIDTH = 240
const OVERLAY_BORDER_RADIUS = 10

// Computes the overlay's bounds within the main window's content area: pinned to the top-right with a
// small margin (below any top chrome inset such as the Windows custom titlebar), shrinking (down to a
// floor) on narrow windows and never sliding off the left edge.
export const computeOverlayBounds = (
  contentWidth: number,
  topInset = 0
): { x: number; y: number; width: number; height: number } => {
  const width = Math.max(
    OVERLAY_MIN_WIDTH,
    Math.min(OVERLAY_WIDTH, contentWidth - OVERLAY_MARGIN * 2)
  )
  const x = Math.max(0, contentWidth - width - OVERLAY_MARGIN)
  const y = Math.max(0, topInset) + OVERLAY_MARGIN
  return { x, y, width, height: OVERLAY_HEIGHT }
}

// The overlay view the manager drives. Kept structural so the manager is unit-testable without
// importing electron: the real caller passes a `new WebContentsView(...)`. Method syntax (rather than
// arrow properties) makes these bivariant, so a real Electron BrowserWindow / WebContentsView satisfies
// the shape without manual casts.
type OverlayWebContents = {
  loadFile(path: string): Promise<void>
  send(channel: string, payload?: unknown): void
  focus(): void
  close(): void
  isDestroyed(): boolean
}
type OverlayView = {
  webContents: OverlayWebContents
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void
  setBackgroundColor(color: string): void
  setBorderRadius?(radius: number): void
  setVisible(visible: boolean): void
}

type OverlayRepositionEvent = 'resize' | 'enter-full-screen' | 'leave-full-screen'

// The main window the overlay searches and attaches to. Structural for the same testability reason.
type OverlayMainWindow = {
  contentView: { addChildView(view: OverlayView): void; removeChildView(view: OverlayView): void }
  isDestroyed(): boolean
  getContentBounds(): { width: number; height: number }
  on(event: OverlayRepositionEvent, listener: () => void): void
  removeListener?(event: OverlayRepositionEvent, listener: () => void): void
  off?(event: OverlayRepositionEvent, listener: () => void): void
  webContents: {
    focus(): void
    send(channel: string, payload?: unknown): void
    stopFindInPage(action: 'clearSelection'): void
  }
}

export type FindOverlayDeps = {
  mainWindow: OverlayMainWindow
  createView: (opts: {
    webPreferences: { preload: string; sandbox: boolean; contextIsolation: boolean }
  }) => OverlayView
  preloadPath: string
  overlayHtmlPath: string
  // Optional top chrome inset (in DIPs) so the overlay clears hidden-titlebar window controls
  // (for example the Windows titleBarOverlay) when not in fullscreen.
  getTopInset?: () => number
  // Records that this overlay's webContents is owned by this main window, so the find-IPC handler can
  // route search requests to the right window and the close channel can invoke closeOverlay. Optional
  // only for tests.
  registerOwner?: (overlay: object, owner: FindOverlayOwner) => void
}

export type FindOverlayManager = {
  open: () => void
  close: () => void
  destroy: () => void
  isOpen: () => boolean
  reposition: () => void
  updateAppearance: (appearance: WindowFindAppearance) => void
}

const ZERO_BOUNDS = { x: 0, y: 0, width: 0, height: 0 }
const FALLBACK_APPEARANCE: WindowFindAppearance = { theme: 'light', followsSystem: true }
const LIGHT_BACKGROUND = '#ffffff'
const DARK_BACKGROUND = '#26251f'

// Owns the find overlay WebContentsView for one main window. The view is created lazily on first open
// and stays attached for the life of the window: open/close toggle its visibility and bounds while
// keeping its webContents — and remembered query — alive across cycles. The overlay is a separate
// webContents from the main window's, so its own query text is never part of the main window's search.
export const createFindOverlayManager = (deps: FindOverlayDeps): FindOverlayManager => {
  let view: OverlayView | null = null
  let loadPromise: Promise<void> | null = null
  let opened = false
  let cachedAppearance = FALLBACK_APPEARANCE

  const disposeView = (): void => {
    const disposedView = view
    view = null
    loadPromise = null
    if (!disposedView) return
    unregisterFindOverlayOwner(disposedView.webContents)
    if (!deps.mainWindow.isDestroyed()) deps.mainWindow.contentView.removeChildView(disposedView)
    if (!disposedView.webContents.isDestroyed()) disposedView.webContents.close()
  }

  const backgroundFor = (appearance: WindowFindAppearance): string =>
    appearance.theme === 'dark' ? DARK_BACKGROUND : LIGHT_BACKGROUND

  const position = (): void => {
    if (!view) return
    const { width } = deps.mainWindow.getContentBounds()
    const topInset = deps.getTopInset?.() ?? 0
    view.setBounds(computeOverlayBounds(width, topInset))
    view.setVisible(true)
  }

  const onReposition = (): void => {
    if (opened && !loadPromise) position()
  }
  const repositionEvents: OverlayRepositionEvent[] = deps.getTopInset
    ? ['resize', 'enter-full-screen', 'leave-full-screen']
    : ['resize']
  for (const event of repositionEvents) deps.mainWindow.on(event, onReposition)
  // The BrowserWindow's webContents getter throws by the time its closed listener runs.
  const mainWebContents = deps.mainWindow.webContents
  registerFindOverlayRepositioner(mainWebContents, onReposition)

  const close = (): void => {
    if (!opened) return
    opened = false
    // macOS can still draw a zero-sized WebContentsView at the window origin.
    view?.setVisible(false)
    view?.setBounds(ZERO_BOUNDS)
    const clearSearch = view && resolveFindOverlayOwner(view.webContents)?.clearSearch
    if (clearSearch) clearSearch()
    else deps.mainWindow.webContents.stopFindInPage('clearSelection')
    deps.mainWindow.webContents.send(WINDOW_FIND_HIDE_CHANNEL)
    const focusSource = view && resolveFindOverlayOwner(view.webContents)?.focusSource
    if (!focusSource || !focusSource()) deps.mainWindow.webContents.focus()
  }

  const appearancesEqual = (left: WindowFindAppearance, right: WindowFindAppearance): boolean =>
    left.theme === right.theme &&
    left.followsSystem === right.followsSystem &&
    JSON.stringify(left.localization) === JSON.stringify(right.localization)

  const showLoadedView = (): void => {
    if (!opened || !view || loadPromise) return
    // Keep the shortcut path synchronous once the static overlay page is loaded so keystrokes
    // immediately following Cmd/Ctrl+F land in the query field.
    view.webContents.focus()
    view.webContents.send(WINDOW_FIND_SHOW_CHANNEL, cachedAppearance)
  }

  return {
    isOpen: () => opened,

    open: () => {
      if (!view) {
        view = deps.createView({
          webPreferences: { preload: deps.preloadPath, sandbox: true, contextIsolation: true }
        })
        const pendingView = view
        pendingView.setVisible(false)
        pendingView.setBounds(ZERO_BOUNDS)
        pendingView.setBackgroundColor(backgroundFor(cachedAppearance))
        pendingView.setBorderRadius?.(OVERLAY_BORDER_RADIUS)
        const firstLoad = view.webContents.loadFile(deps.overlayHtmlPath)
        loadPromise = firstLoad
        void firstLoad.then(
          () => {
            if (loadPromise !== firstLoad) return
            loadPromise = null
            if (opened) position()
            showLoadedView()
          },
          () => {
            if (loadPromise !== firstLoad) return
            loadPromise = null
            close()
            disposeView()
          }
        )
        deps.mainWindow.contentView.addChildView(view)
        // Register the owner with the close handle so the find-IPC close channel can hide this overlay.
        deps.registerOwner?.(view.webContents, { mainWindow: deps.mainWindow, closeOverlay: close })
      }
      opened = true
      if (!loadPromise) {
        position()
        showLoadedView()
      }
    },

    close,

    reposition: onReposition,

    updateAppearance: (appearance) => {
      if (appearancesEqual(appearance, cachedAppearance)) return
      cachedAppearance = appearance
      view?.setBackgroundColor(backgroundFor(appearance))
      if (opened && view && !loadPromise) {
        view.webContents.send(WINDOW_FIND_APPEARANCE_CHANNEL, appearance)
      }
    },

    destroy: () => {
      unregisterFindOverlayRepositioner(mainWebContents)
      for (const event of repositionEvents) {
        if (deps.mainWindow.removeListener) {
          deps.mainWindow.removeListener(event, onReposition)
        } else {
          deps.mainWindow.off?.(event, onReposition)
        }
      }
      disposeView()
      opened = false
    }
  }
}
