import type { App, BrowserWindow, Input, WebContents } from 'electron'
import { optimizer, type shortcutOptions } from '@electron-toolkit/utils'

import {
  INTERFACE_SCALE_SHORTCUT_CHANNEL,
  INTERFACE_SCALE_SHORTCUT_INTENT_CHANNEL,
  isInterfaceScale,
  resolveInterfaceScaleShortcut,
  type InterfaceScaleShortcut
} from '../shared/interface-scale'
import { repositionFindOverlay } from './find-overlay-registry'
import {
  clearInterfaceScaleShortcutReady,
  isInterfaceScaleShortcutReady,
  markInterfaceScaleShortcutUnavailable,
  markInterfaceScaleShortcutResponsive
} from './interface-scale-shortcut-readiness'

const scaleShortcutForInput = (input: Input): InterfaceScaleShortcut | undefined => {
  const modifierPressed = process.platform === 'darwin' ? input.meta : input.control
  if (input.type !== 'keyDown' || input.alt || !modifierPressed) return undefined

  if (
    (input.code === 'Equal' && (input.key === '=' || input.key === '+')) ||
    input.code === 'NumpadAdd'
  )
    return 'increase'
  if (input.code === 'Minus' && input.key === '-') return 'decrease'
  if ((input.code === 'Digit0' || input.code === 'Numpad0') && input.key === '0') return 'reset'
  return undefined
}

const applyInterfaceScaleShortcut = (
  webContents: Pick<WebContents, 'getZoomFactor' | 'setZoomFactor' | 'send'>,
  shortcut: InterfaceScaleShortcut
): void => {
  const factor = webContents.getZoomFactor()
  const current = isInterfaceScale(factor) ? factor : 1
  const next = resolveInterfaceScaleShortcut(current, shortcut)
  webContents.setZoomFactor(next)
  repositionFindOverlay(webContents)
  webContents.send(INTERFACE_SCALE_SHORTCUT_CHANNEL, next)
}

const dispatchInterfaceScaleShortcut = (
  webContents: WebContents,
  shortcut: InterfaceScaleShortcut
): void => {
  if (!isInterfaceScaleShortcutReady(webContents)) {
    applyInterfaceScaleShortcut(webContents, shortcut)
    return
  }

  webContents.send(INTERFACE_SCALE_SHORTCUT_INTENT_CHANNEL, shortcut)
}

// Main-window shortcuts and the Settings control use the same Electron zoom factor. Other windows
// keep their native zoom menu behavior. `zoom: true` leaves the chords available to this listener.
const installWindowShortcuts = (
  app: App,
  options?: Omit<shortcutOptions, 'zoom'>,
  isMainWindow: (window: BrowserWindow) => boolean = () => true
): void => {
  app.on('browser-window-created', (_event: unknown, window: BrowserWindow) => {
    optimizer.watchWindowShortcuts(window, { ...options, zoom: true })

    window.webContents.on('before-input-event', (event, input) => {
      if (!isMainWindow(window)) return
      if (
        process.platform === 'win32' &&
        input.type === 'keyDown' &&
        input.key === 'F11' &&
        !input.control &&
        !input.meta &&
        !input.alt &&
        !input.shift
      ) {
        event.preventDefault()
        window.setFullScreen(!window.isFullScreen())
        return
      }
      const shortcut = scaleShortcutForInput(input)
      if (!shortcut) return

      event.preventDefault()
      dispatchInterfaceScaleShortcut(window.webContents, shortcut)
    })
    window.webContents.on('did-start-loading', () => {
      clearInterfaceScaleShortcutReady(window.webContents)
    })
    window.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument)
        clearInterfaceScaleShortcutReady(window.webContents)
    })
    window.webContents.on('unresponsive', () => {
      markInterfaceScaleShortcutUnavailable(window.webContents)
    })
    window.webContents.on('responsive', () => {
      markInterfaceScaleShortcutResponsive(window.webContents)
    })
    window.webContents.on('render-process-gone', () => {
      clearInterfaceScaleShortcutReady(window.webContents)
    })
  })
}

export {
  applyInterfaceScaleShortcut,
  dispatchInterfaceScaleShortcut,
  installWindowShortcuts,
  scaleShortcutForInput
}
