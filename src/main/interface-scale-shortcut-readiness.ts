import type { WebContents } from 'electron'

const readyRenderers = new WeakSet<WebContents>()
const unavailableRenderers = new WeakSet<WebContents>()

const markInterfaceScaleShortcutReady = (webContents: WebContents): void => {
  unavailableRenderers.delete(webContents)
  readyRenderers.add(webContents)
}

const clearInterfaceScaleShortcutReady = (webContents: WebContents): void => {
  readyRenderers.delete(webContents)
  unavailableRenderers.delete(webContents)
}

const markInterfaceScaleShortcutUnavailable = (webContents: WebContents): void => {
  unavailableRenderers.add(webContents)
}

const markInterfaceScaleShortcutResponsive = (webContents: WebContents): void => {
  unavailableRenderers.delete(webContents)
}

const isInterfaceScaleShortcutReady = (webContents: WebContents): boolean =>
  readyRenderers.has(webContents) && !unavailableRenderers.has(webContents)

export {
  clearInterfaceScaleShortcutReady,
  isInterfaceScaleShortcutReady,
  markInterfaceScaleShortcutReady,
  markInterfaceScaleShortcutUnavailable,
  markInterfaceScaleShortcutResponsive
}
