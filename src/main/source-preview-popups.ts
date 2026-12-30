import type { BrowserWindow, WebContents } from 'electron'
import { z } from 'zod'
import { browserAddress } from '../shared/browser-navigation'
import { BROWSER_EVENT_CHANNEL } from '../shared/source-preview'
import { isAllowedSourceDescendantNavigation } from './navigation-policy'

// Chromium's built-in PDF viewer loads the document in a child frame at a per-stream UUID.
// Only the viewer itself may initiate this navigation. Redirects keep the normal HTTPS policy.
const PDF_VIEWER_BASE = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'
export const isPdfViewerStreamNavigation = (
  event: Electron.WebContentsWillFrameNavigateEventParams
): boolean =>
  !event.isMainFrame &&
  event.url.startsWith(PDF_VIEWER_BASE) &&
  z.regexes.uuid4.test(event.url.slice(PDF_VIEWER_BASE.length)) &&
  event.initiator?.url === PDF_VIEWER_BASE + 'index.html' &&
  event.frame?.parent === event.initiator

export function bindPreviewPopups(
  guest: WebContents,
  host: WebContents,
  alive: () => boolean,
  register: (child: WebContents) => () => void,
  origin?: string
): () => void {
  const allowed = (url: string, main = true): boolean => {
    if (url === 'about:blank') return true
    const target = url.startsWith('blob:') ? url.slice(5) : url
    if (origin)
      return (
        target.startsWith(origin + '/') ||
        (!main && isAllowedSourceDescendantNavigation(url) && !browserAddress(target))
      )
    return Boolean(browserAddress(target) || (!main && isAllowedSourceDescendantNavigation(url)))
  }
  // Ordinary tab dispositions can be routed before the request starts.
  // Named targets, script-created windows and POSTs need Chromium's real
  // WindowProxy, request body, opener and browsing-context group.
  const children = new Set<BrowserWindow>()
  const registerChildren = (parent: WebContents): void => {
    parent.setWindowOpenHandler((details) => {
      if (!alive() || !details || children.size >= 12) return { action: 'deny' }
      const { url, frameName, postBody, disposition } = details
      if (
        parent === guest &&
        browserAddress(url) &&
        !postBody &&
        (!frameName || frameName === '_blank') &&
        (disposition === 'foreground-tab' ||
          disposition === 'background-tab' ||
          disposition === 'new-window')
      ) {
        host.send(BROWSER_EVENT_CHANNEL, {
          guestId: guest.id,
          type: 'new-tab',
          url,
          background: disposition === 'background-tab'
        })
        return { action: 'deny' }
      }
      if (!allowed(url)) return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          alwaysOnTop: false,
          fullscreen: false,
          frame: true,
          webPreferences: {
            session: guest.session,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            webSecurity: true,
            webviewTag: false,
            allowRunningInsecureContent: false,
            navigateOnDragDrop: false
          }
        }
      }
    })
    parent.on('did-create-window', registerWindow)
  }
  const registerWindow = (child: BrowserWindow): void => {
    if (!alive()) {
      child.destroy()
      return
    }
    children.add(child)
    const wc = child.webContents
    const unregister = register(wc)
    registerChildren(wc)
    const navigate = (
      event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>
    ): void => {
      if (!isPdfViewerStreamNavigation(event) && !allowed(event.url, event.isMainFrame))
        event.preventDefault()
    }
    const redirect = (
      event: Electron.Event,
      url: string,
      _inPlace: boolean,
      main: boolean
    ): void => {
      if (!allowed(url, main)) event.preventDefault()
    }
    wc.on('will-navigate', (event, url) => {
      if (!allowed(url)) event.preventDefault()
    })
    wc.on('will-frame-navigate', navigate)
    wc.on('will-redirect', redirect)
    child.once('closed', () => {
      wc.removeListener('did-create-window', registerWindow)
      unregister()
      wc.removeListener('will-frame-navigate', navigate)
      wc.removeListener('will-redirect', redirect)
      children.delete(child)
      if (alive()) guest.focus()
    })
  }
  registerChildren(guest)
  return () => {
    guest.removeListener('did-create-window', registerWindow)
    for (const child of children) if (!child.isDestroyed()) child.destroy()
  }
}
