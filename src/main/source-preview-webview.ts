import {
  session as electronSession,
  webFrameMain,
  app,
  WebContentsView,
  webContents,
  type BrowserWindow,
  type Cookie,
  type WebContents,
  type WebPreferences
} from 'electron'
import { z } from 'zod'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  applicationMessage,
  observeApplication,
  serveBrowserApplication
} from './managed-preview-policy'
import { browserAddress } from '../shared/browser-navigation'
import type { ManagedPreviewResource } from '../shared/preview-resources'
import { isAllowedSourceDescendantNavigation } from './navigation-policy'
import {
  applicationOrigin,
  applicationPartition,
  BROWSER_DATA_CHANNEL,
  BROWSER_EVENT_CHANNEL,
  parseHttpsSourceUrl,
  SOURCE_PREVIEW_PARTITION,
  SOURCE_PREVIEW_CONTEXT_MENU_CHANNEL,
  SOURCE_PREVIEW_NAVIGATION_BLOCKED_CHANNEL
} from '../shared/source-preview'

import type { BrowserDataResult } from '../shared/browser-data'
import { applicationData, parseDataRequest, siteBytes } from './browser-data'

import { basename, join, parse } from 'node:path'
import { existsSync } from 'node:fs'
let automaticDownloads = false
const downloading = new Set<string>()
const probes = new Map<Electron.Session, string>()
const probeResponse = (): Response =>
  new Response('<!doctype html><meta charset=utf-8>', {
    headers: {
      'Content-Type': 'text/html',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'"
    }
  })
const activeSources = new WeakMap<object, WebContents>()
const navigationResponse = new WeakMap<WebContents, { url: string; method: string }>()
const navigationMethod = (method: string | undefined): 'GET' | 'POST' | 'unknown' =>
  method === 'GET' || method === 'POST' ? method : 'unknown'
const registeredSourceGuests = new WeakSet<WebContents>()
const configuredSessions = new WeakSet<Electron.Session>()
let sourcePreviewSession: Electron.Session | undefined

// Created only after app readiness. Never copy or clear the host profile on first use.
export const getSourcePreviewSession = (): Electron.Session => {
  sourcePreviewSession ??= electronSession.fromPartition(SOURCE_PREVIEW_PARTITION)
  return sourcePreviewSession
}

const cookieDomain = (domain: string): string => {
  const hostname = domain.replace(/^\./, '').toLowerCase()
  const url = parseHttpsSourceUrl(`https://${hostname}`)
  if (
    !hostname ||
    hostname.includes('*') ||
    !url ||
    url.host !== hostname ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Expected a Cookie domain, not a URL or wildcard')
  return hostname
}

// Match the stored Cookie domain exactly (ignoring its leading dot), not unrelated subdomains.
export const getSourcePreviewCookies = async (domain: string): Promise<Cookie[]> => {
  const hostname = cookieDomain(domain)
  const cookies = await getSourcePreviewSession().cookies.get({ domain: hostname })
  return cookies.filter((cookie) => cookie.domain?.replace(/^\./, '').toLowerCase() === hostname)
}

export const removeSourcePreviewCookies = async (domain: string): Promise<void> => {
  const cookies = await getSourcePreviewCookies(domain)
  const sourceSession = getSourcePreviewSession()
  for (const cookie of cookies) {
    const url = new URL(
      `${cookie.secure ? 'https' : 'http'}://${cookie.domain!.replace(/^\./, '')}`
    )
    url.pathname = cookie.path || '/'
    await sourceSession.cookies.remove(url.href, cookie.name)
  }
}

// Cookies are domain scoped, so use the separate Cookie API rather than clear them by origin.
// CacheStorage belongs to this origin; Chromium's HTTP cache has no exact-domain guarantee.
export const clearSourcePreviewOriginStorage = async (origin: string): Promise<void> => {
  const url = parseHttpsSourceUrl(origin)
  if (!url || url.origin !== origin) throw new Error('Expected an HTTPS origin')
  await getSourcePreviewSession().clearStorageData({
    origin,
    storages: ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage']
  })
}

export const getActiveSourceContents = (owner: object): WebContents | undefined => {
  const contents = activeSources.get(owner)
  return contents && !contents.isDestroyed() ? contents : undefined
}

export const isRegisteredSourcePreviewGuest = (
  webContents: WebContents | null,
  session: Electron.Session
): boolean =>
  webContents !== null &&
  registeredSourceGuests.has(webContents) &&
  !webContents.isDestroyed() &&
  webContents.session === session

export const isAllowedSourcePreviewStorageAccess = (
  webContents: WebContents | null,
  session: Electron.Session,
  details: { isMainFrame: boolean; requestingUrl?: string },
  permission = 'storage-access',
  requestingOrigin?: string
): boolean =>
  permission === 'storage-access' &&
  !details.isMainFrame &&
  parseHttpsSourceUrl(details.requestingUrl ?? requestingOrigin ?? '') !== undefined &&
  isRegisteredSourcePreviewGuest(webContents, session)

const configureSourcePreviewSession = (sourceSession: Electron.Session): void => {
  if (configuredSessions.has(sourceSession)) return
  configuredSessions.add(sourceSession)
  sourceSession.webRequest?.onResponseStarted?.((details) => {
    const guest = details.webContents
    const profile = profileBySession.get(sourceSession)
    if (
      profile &&
      guest?.hostWebContents &&
      details.statusCode === 404 &&
      details.url.startsWith(profile.origin + '/') &&
      isRegisteredSourcePreviewGuest(guest, sourceSession)
    ) {
      guest.hostWebContents.send(BROWSER_EVENT_CHANNEL, {
        type: 'missing-resource',
        guestId: guest.id,
        path: new URL(details.url).pathname.slice(1, 4097)
      })
    }
    if (
      guest &&
      details.resourceType === 'mainFrame' &&
      browserAddress(details.url) &&
      details.statusCode >= 200 &&
      details.statusCode < 400
    )
      navigationResponse.set(guest, { url: details.url, method: navigationMethod(details.method) })
  })
  // Install session policies once, regardless of the number of host windows or source tabs.
  // Let Chromium perform the original request, filename selection and save dialog.
  // A cancellation is not an error. Only report an interrupted transfer to its owner.
  sourceSession.on('will-download', (_event, item, guest) => {
    if (!guest || !isRegisteredSourcePreviewGuest(guest, sourceSession)) return
    if (automaticDownloads) {
      const filename = basename(item.getFilename()).replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
      if (
        filename &&
        !filename.startsWith('.') &&
        !/\.(app|exe|cmd|com|bat|js|ps1|sh|command|msi|dmg|pkg|lnk|url|scr)$/i.test(filename)
      ) {
        const { name, ext } = parse(filename)
        for (let index = 0; index < 1000; index++) {
          const path = join(
            app.getPath('downloads'),
            index ? name + ' (' + index + ')' + ext : filename
          )
          const key = path.normalize('NFC').toLowerCase()
          if (!downloading.has(key) && !existsSync(path)) {
            item.setSavePath(path)
            downloading.add(key)
            item.once('done', () => {
              downloading.delete(key)
            })
            break
          }
        }
      }
    }
    item.once?.('done', (_event, state) => {
      if (!guest.isDestroyed() && guest.hostWebContents && !guest.hostWebContents.isDestroyed())
        guest.hostWebContents.send(BROWSER_EVENT_CHANNEL, {
          type: state === 'interrupted' ? 'download-failed' : 'download-ended',
          guestId: guest.id
        })
    })
  })
  sourceSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(isAllowedSourcePreviewStorageAccess(webContents, sourceSession, details, permission))
  })
  sourceSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
    isAllowedSourcePreviewStorageAccess(
      webContents,
      sourceSession,
      details,
      permission,
      requestingOrigin
    )
  )
}

type BrowserLease = {
  introduction?: true
  owner: WebContents
  clientId: string
  resourceId: string
  path: string
  launch: string
  fetchPreview: (request: Request) => Promise<Response>
}
type ApplicationProfile = {
  origin: string
  session: Electron.Session
  leases: Map<string, BrowserLease>
}
const guestLeases = new WeakMap<WebContents, BrowserLease>()
const guestHeader = 'x-open-science-guest'
const profiles = new Map<string, ApplicationProfile>()
const profileBySession = new WeakMap<Electron.Session, ApplicationProfile>()

// Only the application command relay can admit capabilities. The guest never sees
// the backend address, bearer token, local path or ephemeral capability.
export function retainBrowserApplication(
  clientId: string,
  owner: WebContents,
  resource: ManagedPreviewResource,
  fetchPreview: BrowserLease['fetchPreview']
): void {
  const applicationId = resource.application?.id
  if (!applicationId || !/^[a-f0-9]{64}$/.test(applicationId)) return
  const partition = applicationPartition(applicationId, process.platform)
  let profile = profiles.get(partition)
  if (!profile) {
    const session = electronSession.fromPartition(partition)
    const origin = applicationOrigin(applicationId, process.platform)
    const leases = new Map<string, BrowserLease>()
    profile = { origin, session, leases }
    profiles.set(partition, profile)
    profileBySession.set(session, profile)
    configureSourcePreviewSession(session)
    session.protocol.handle('open-science-preview', async (request) => {
      if (probes.get(session) === request.url) return probeResponse()
      const binding = leases.get(request.headers.get(guestHeader) ?? '')
      if (!binding || binding.owner.isDestroyed()) return new Response(null, { status: 404 })
      return serveBrowserApplication(
        request,
        { origin, applicationId, resourceId: binding.resourceId },
        binding.fetchPreview
      )
    })
    // The protocol handler has no WebContents argument. Overwrite any page
    // header locally, only for this scheme. Never forward it to the backend.
    session.webRequest.onBeforeSendHeaders((details, done) => {
      if (!details.url.startsWith(origin + '/')) return done({})
      const headers = details.requestHeaders
      for (const name of Object.keys(headers))
        if (name.toLowerCase() === guestHeader) delete headers[name]
      const lease = details.webContents && guestLeases.get(details.webContents)
      if (lease) headers[guestHeader] = lease.launch
      done({ requestHeaders: headers })
    })
    // Cross-site top-level GETs use the existing online partition. Keep the original
    // running application mounted. Never replay a form submission as a GET.
    session.webRequest.onBeforeRequest((details, done) => {
      const guest = details.webContents
      if (
        guest &&
        details.resourceType === 'mainFrame' &&
        details.url.startsWith(origin + '/') &&
        guest.hostWebContents &&
        !guestLeases.has(guest)
      ) {
        const url = new URL(details.url)
        const lease = leases.get(url.searchParams.get('launch') ?? '')
        if (
          !lease ||
          lease.owner !== guest.hostWebContents ||
          lease.path !== url.pathname ||
          !isRegisteredSourcePreviewGuest(guest, session)
        )
          return done({ cancel: true })
        guestLeases.set(guest, lease)
        // The transient launch selector is not a resource capability and
        // must disappear before the document and history see the URL.
        const chapter = url.searchParams.get('chapter')
        return done({ redirectURL: origin + (chapter?.startsWith('/') ? chapter : lease.path) })
      }
      if (
        details.resourceType === 'mainFrame' &&
        details.method === 'GET' &&
        browserAddress(details.url) &&
        guest &&
        isRegisteredSourcePreviewGuest(guest, session) &&
        guest.hostWebContents &&
        !guest.hostWebContents.isDestroyed()
      ) {
        guest.hostWebContents.send(BROWSER_EVENT_CHANNEL, {
          type: 'open-web',
          guestId: guest.id,
          url: details.url
        })
        done({ cancel: true })
        return
      }
      done({})
    })
  }
  const launch = randomUUID()
  resource.application!.launch = launch
  profile.leases.set(launch, {
    launch,
    clientId,
    resourceId: resource.id,
    introduction: resource.application?.introduction,
    owner,
    path: new URL(resource.url).pathname,
    fetchPreview
  })
}
export function releaseBrowserApplication(clientId: string, resourceId?: string): void {
  for (const [partition, profile] of profiles) {
    for (const [id, lease] of profile.leases) {
      if (lease.clientId === clientId && (!resourceId || resourceId === lease.resourceId))
        profile.leases.delete(id)
    }
    if (!profile.leases.size) {
      profile.session.protocol.unhandle('open-science-preview')
      profile.session.webRequest.onBeforeRequest(null)
      profile.session.webRequest.onBeforeSendHeaders(null)
      profileBySession.delete(profile.session)
      profiles.delete(partition)
    }
  }
}

// Chromium's built-in PDF viewer loads the document in a child frame at a per-stream UUID.
// Only the viewer itself may initiate this navigation. Redirects keep the normal HTTPS policy.
const PDF_VIEWER_BASE = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'
const isPdfViewerStreamNavigation = (
  event: Electron.WebContentsWillFrameNavigateEventParams
): boolean =>
  !event.isMainFrame &&
  event.url.startsWith(PDF_VIEWER_BASE) &&
  z.regexes.uuid4.test(event.url.slice(PDF_VIEWER_BASE.length)) &&
  event.initiator?.url === PDF_VIEWER_BASE + 'index.html' &&
  event.frame?.parent === event.initiator

// The DOM owns guest lifetime. Main owns security and the focused source used by page find.
export const installSourcePreviewWebviews = (window: BrowserWindow): void => {
  const host = window.webContents
  host.ipc?.handle(BROWSER_DATA_CHANNEL, (event, value) => {
    if (event.sender !== host || event.senderFrame !== host.mainFrame)
      throw Error('Unexpected browser data caller')
    const request = parseDataRequest(value)
    const run = maintenance.then(() => manageData(request))
    maintenance = run.then(
      () => {},
      () => {}
    )
    return run
  })
  const session = getSourcePreviewSession()
  configureSourcePreviewSession(session)
  const cleanups = new Map<WebContents, () => void>()
  const willAttach = (
    event: Electron.Event,
    preferences: WebPreferences,
    params: Record<string, string>
  ): void => {
    const profile = profiles.get(params.partition)
    const selector =
      profile && params.src?.startsWith(profile.origin + '/') ? new URL(params.src) : undefined
    const lease = profile?.leases.get(selector?.searchParams.get('launch') ?? '')
    const permitted = profile
      ? lease?.owner === host && selector?.pathname === lease.path
      : params.partition === SOURCE_PREVIEW_PARTITION && browserAddress(params.src ?? '')
    if (
      !permitted ||
      params.preload ||
      params.webpreferences ||
      params.allowpopups ||
      params.nodeintegration ||
      params.nodeintegrationinsubframes ||
      params.disablewebsecurity ||
      params.plugins ||
      params.blinkfeatures ||
      params.disableblinkfeatures ||
      preferences.enableBlinkFeatures ||
      preferences.disableBlinkFeatures ||
      preferences.preload
    ) {
      event.preventDefault()
      return
    }
    Object.assign(preferences, {
      session: profile?.session ?? session,
      disablePopups: false,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false
    })
    delete preferences.preload
  }
  const didAttach = (_event: Electron.Event, guest: WebContents): void => {
    const profile = profileBySession.get(guest.session)
    if (
      guest.session !== session &&
      ![...(profile?.leases.values() ?? [])].some((lease) => lease.owner === host)
    ) {
      guest.close({ waitForBeforeUnload: false })
      return
    }
    registeredSourceGuests.add(guest)
    const alive = (): boolean => cleanups.has(guest) && !guest.isDestroyed() && !host.isDestroyed()

    let navigationId = 0
    const blocked = (url: string): void => {
      if (alive())
        host.send(SOURCE_PREVIEW_NAVIGATION_BLOCKED_CHANNEL, {
          guestId: guest.id,
          url,
          navigationId
        })
    }
    // Count the same events as the webview renderer, including programmatic loads and reloads.
    const startNavigation = (
      event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>
    ): void => {
      if (event.isMainFrame && !event.isSameDocument) navigationId += 1
    }
    const permittedUrl = (url: string, main = true): boolean =>
      Boolean(
        browserAddress(url) ||
        (profile &&
          (url.startsWith(profile.origin + '/') ||
            url.startsWith('blob:' + profile.origin + '/'))) ||
        (!main && isAllowedSourceDescendantNavigation(url))
      )
    // Ordinary tab dispositions can be routed before the request starts.
    // Named targets, script-created windows and POSTs need Chromium's real
    // WindowProxy, request body, opener and browsing-context group.
    const children = new Set<BrowserWindow>()
    const registerChildren = (parent: WebContents): void => {
      parent.setWindowOpenHandler((details) => {
        if (!alive() || !details || children.size >= 12) return { action: 'deny' }
        const { url, frameName, postBody, disposition } = details
        if (
          url !== 'about:blank' &&
          !permittedUrl(url) &&
          !url.startsWith('blob:https://') &&
          !url.startsWith('blob:http://')
        )
          return { action: 'deny' }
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
              allowRunningInsecureContent: false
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
      registeredSourceGuests.add(wc)
      const lease = guestLeases.get(guest)
      if (lease) guestLeases.set(wc, lease)
      registerChildren(wc)
      wc.on('will-navigate', (event, url) => {
        if (url !== 'about:blank' && !permittedUrl(url)) event.preventDefault()
      })
      wc.on('will-frame-navigate', navigate)
      wc.on('will-redirect', redirect)
      child.once('closed', () => {
        registeredSourceGuests.delete(wc)
        wc.removeListener('will-frame-navigate', navigate)
        wc.removeListener('will-redirect', redirect)
        children.delete(child)
        if (alive()) guest.focus()
      })
    }
    registerChildren(guest)
    let method = 'unknown'
    const committed = (_event: Electron.Event, url: string): void => {
      const response = navigationResponse.get(guest)
      navigationResponse.delete(guest)
      method =
        response && response.url.split('#')[0] === url.split('#')[0]
          ? navigationMethod(response.method)
          : 'unknown'
      sendHistory()
    }
    const sendHistory = (): void => {
      if (!alive() || !guest.navigationHistory) return
      const history = guest.navigationHistory
      host.send(BROWSER_EVENT_CHANNEL, {
        guestId: guest.id,
        type: 'history',
        index: history.getActiveIndex(),
        entries: history.getAllEntries().map(({ url, title }, index) => ({
          url,
          title,
          ...(index === history.getActiveIndex() ? { method } : {})
        }))
      })
    }
    const inPage = (_event: Electron.Event, _url: string, main: boolean): void => {
      if (main) sendHistory()
    }
    const prefix = randomUUID()
    const observe = (): void => {
      if (!profile || !alive() || !guest.getURL().startsWith(profile.origin + '/')) return
      const introduction = !!guestLeases.get(guest)?.introduction
      void guest
        .executeJavaScriptInIsolatedWorld(1207, [
          { code: observeApplication(prefix, introduction) }
        ])
        .catch(() => {})
    }
    const message = (
      event: Electron.Event<Electron.WebContentsConsoleMessageEventParams>
    ): void => {
      if (!profile || !alive() || event.frame !== guest.mainFrame) return
      const value = applicationMessage(prefix, event.message)
      if (value) host.send(BROWSER_EVENT_CHANNEL, { ...value, guestId: guest.id })
    }
    const navigate = (
      event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>
    ): void => {
      if (isPdfViewerStreamNavigation(event)) return
      if (!permittedUrl(event.url, event.isMainFrame)) {
        event.preventDefault()
        if (event.isMainFrame) blocked(event.url)
      }
    }
    const redirect = (
      event: Electron.Event,
      url: string,
      _inPlace: boolean,
      isMainFrame: boolean
    ): void => {
      if (!permittedUrl(url, isMainFrame)) {
        event.preventDefault()
        if (isMainFrame) blocked(url)
      }
    }
    const focus = (): void => {
      if (alive()) activeSources.set(host, guest)
    }
    const input = (event: Electron.Event, value: Electron.Input): void => {
      if (!alive() || value.isComposing || value.key === 'Process') return
      if (value.type === 'keyDown' && !value.control && !value.shift) {
        if (value.key === 'Escape')
          host.send(BROWSER_EVENT_CHANNEL, { type: 'exit-fullscreen', guestId: guest.id })
        const previous =
          (value.meta && value.key === '[') || (value.alt && value.key === 'ArrowLeft')
        const next = (value.meta && value.key === ']') || (value.alt && value.key === 'ArrowRight')
        if (previous || next) {
          event.preventDefault()
          host.send(BROWSER_EVENT_CHANNEL, {
            guestId: guest.id,
            type: 'traverse',
            offset: previous ? -1 : 1
          })
          return
        }
      }
      host.emit('before-input-event', event, value)
    }
    const contextSnapshotKey = `__openScienceSourceContextMenu_${guest.id}_${Math.random().toString(36).slice(2)}`
    const rememberContextTarget = (
      _event: Electron.Event,
      _url: string,
      _status: number,
      _statusText: string,
      _mainFrame: boolean,
      processId: number,
      routingId: number
    ): void => {
      const frame = webFrameMain.fromId(processId, routingId)
      if (!frame || !permittedUrl(frame.url)) return
      // Ordinary DOM bookkeeping only: no preload, IPC, or privileged API is exposed to the site.
      // OOPIF :hover can be empty even for a real right-click; capture the actual event target.
      void frame
        .executeJavaScript(
          `(() => {
        const key = ${JSON.stringify(contextSnapshotKey)};
        if (Object.prototype.hasOwnProperty.call(window, key)) return;
        let passthrough = false;
        Object.defineProperty(window, key, {
          configurable: false,
          enumerable: false,
          get() {
            const value = passthrough;
            passthrough = false;
            return value;
          },
          set() {}
        });
        window.addEventListener('contextmenu', (event) => {
          if (!event.isTrusted) return;
          passthrough = event.composedPath().some(target =>
            target instanceof Element && target.closest('[data-preview-context-menu-passthrough]')
          );
        }, true);
      })()`
        )
        .catch(() => {
          /* The document may have navigated or detached. */
        })
    }
    let menuGeneration = 0
    const contextMenu = async (
      _event: Electron.Event,
      params: Electron.ContextMenuParams
    ): Promise<void> => {
      const generation = ++menuGeneration
      const frame = params.frame
      if (
        !alive() ||
        params.isEditable ||
        params.formControlType !== 'none' ||
        !frame ||
        frame.isDestroyed()
      )
        return
      const frameUrl = frame.url
      if (!permittedUrl(frameUrl)) return
      try {
        // Consume the clicked frame's snapshot, never a later frame with the same URL.
        const passthrough = await frame.executeJavaScript(`(() => {
          return window[${JSON.stringify(contextSnapshotKey)}];
        })()`)
        if (
          passthrough !== false ||
          generation !== menuGeneration ||
          !alive() ||
          frame.isDestroyed() ||
          frame.detached ||
          frame.url !== frameUrl
        )
          return
        const zoom = host.getZoomFactor()
        const link =
          profile && params.linkURL.startsWith(profile.origin + '/')
            ? params.linkURL.slice(profile.origin.length)
            : browserAddress(params.linkURL)?.href
        if (link) {
          host.send(BROWSER_EVENT_CHANNEL, {
            guestId: guest.id,
            type: 'link-menu',
            url: link,
            x: params.x / zoom,
            y: params.y / zoom
          })
          return
        }
        host.send(SOURCE_PREVIEW_CONTEXT_MENU_CHANNEL, {
          guestId: guest.id,
          x: params.x / zoom,
          y: params.y / zoom
        })
      } catch {
        // A destroyed/navigated frame cannot open an application menu.
      }
    }
    const cleanup = (): void => {
      guest.removeListener('did-create-window', registerWindow)
      for (const child of children) if (!child.isDestroyed()) child.destroy()
      registeredSourceGuests.delete(guest)
      cleanups.delete(guest)
      if (activeSources.get(host) === guest) activeSources.delete(host)
      guest.removeListener('did-start-navigation', startNavigation)
      if (profile) {
        guest.removeListener('dom-ready', observe)
        guest.removeListener('console-message', message)
      }
      guest.removeListener('did-navigate', committed)
      guest.removeListener('did-navigate-in-page', inPage)
      guest.removeListener('page-title-updated', sendHistory)
      guest.removeListener('will-frame-navigate', navigate)
      guest.removeListener('will-redirect', redirect)
      guest.removeListener('focus', focus)
      guest.removeListener('before-input-event', input)
      guest.removeListener('context-menu', contextMenu)
      guest.removeListener('did-frame-navigate', rememberContextTarget)
      guest.removeListener('destroyed', cleanup)
    }
    cleanups.set(guest, cleanup)
    guest.on('did-start-navigation', startNavigation)
    if (profile) {
      guest.on('dom-ready', observe)
      guest.on('console-message', message)
    }
    guest.on('did-navigate', committed)
    guest.on('did-navigate-in-page', inPage)
    guest.on('page-title-updated', sendHistory)
    guest.on('will-frame-navigate', navigate)
    guest.on('will-redirect', redirect)
    guest.on('focus', focus)
    guest.on('before-input-event', input)
    guest.on('context-menu', contextMenu)
    guest.on('did-frame-navigate', rememberContextTarget)
    guest.once('destroyed', cleanup)
  }
  const hostFocus = (): void => {
    activeSources.delete(host)
  }
  host.on('will-attach-webview', willAttach)
  host.on('did-attach-webview', didAttach)
  host.on('focus', hostFocus)
  window.on('closed', () => {
    for (const cleanup of cleanups.values()) cleanup()
    activeSources.delete(host)
    host.removeListener('will-attach-webview', willAttach)
    host.removeListener('did-attach-webview', didAttach)
    host.removeListener('focus', hostFocus)
  })
}

let maintenance = Promise.resolve()
async function manageData(
  request: ReturnType<typeof parseDataRequest>
): Promise<BrowserDataResult> {
  if (request.action === 'downloads') {
    automaticDownloads = request.mode === 'save'
    return { tabs: [] }
  }
  const online = getSourcePreviewSession()
  const appSession = (app: string): Electron.Session =>
    electronSession.fromPartition(applicationPartition(app, process.platform))
  if (request.action === 'cache') {
    for (const session of new Set([
      online,
      ...request.apps.map(appSession),
      ...[...profiles.values()].map((p) => p.session)
    ])) {
      await session.clearCache()
      await session.getCacheSize()
    }
    return { tabs: [] }
  }
  const session = 'app' in request ? appSession(request.app) : online
  const guests = webContents
    .getAllWebContents()
    .filter(
      (w) =>
        !w.isDestroyed() &&
        w.session === session &&
        ('app' in request ||
          w.mainFrame.framesInSubtree.some(
            (frame) => browserAddress(frame.url)?.origin === request.site
          ))
    )
  if (guests.length && request.action !== 'inspect') {
    // Renderer unmount and the settings IPC can arrive in either order.
    const signal = AbortSignal.timeout(3000)
    await Promise.all(
      guests.map((guest) => once(guest, 'destroyed', { signal }).catch(() => undefined))
    )
    if (guests.some((guest) => !guest.isDestroyed())) return { tabs: [], error: 'busy' }
  }
  const tabs = guests
    .filter((w) => !w.isDestroyed())
    .map((w) => {
      const url = w.getURL()
      let path = ''
      try {
        path = new URL(url).pathname
      } catch {
        path = url
      }
      return w.getTitle() || path
    })
  if ('site' in request) {
    const domain = new URL(request.site).hostname
    if (request.action === 'cookies') await removeSourcePreviewCookies(domain)
    if (request.action === 'clear') {
      if (request.site.startsWith('https:')) await clearSourcePreviewOriginStorage(request.site)
      else
        await session.clearStorageData({
          origin: request.site,
          storages: ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage']
        })
    }
    const cookies = (await getSourcePreviewCookies(domain)).length
    if (request.action === 'cookies' && cookies) throw Error('Cookies remain')
    const view = new WebContentsView({
      webPreferences: { session, sandbox: true, nodeIntegration: false, contextIsolation: true }
    })
    let debuggerAttached = false
    try {
      debuggerAttached = !view.webContents.debugger.isAttached()
      if (debuggerAttached) view.webContents.debugger.attach()
      const usage = await view.webContents.debugger
        .sendCommand('Storage.getUsageAndQuota', { origin: request.site })
        .catch(() => null)
      if (request.action === 'clear') {
        if (!usage || usage.usage) throw Error('Storage could not be verified')
        // Quota does not include localStorage. Read it on an inert document
        // in the same partition, without contacting or executing the site.
        const probe = view.webContents
        await probe.loadURL('data:text/html,<!doctype html>', {
          baseURLForDataURL: request.site + '/'
        })
        if (
          !(await probe.executeJavaScript(
            'origin === ' + JSON.stringify(request.site) + ' && localStorage.length === 0'
          ))
        )
          throw Error('Local storage could not be verified')
        return { tabs, cookies, bytes: 0 }
      }
      const bytes = await siteBytes(usage?.usage, async () => {
        const guest = guests.find(
          (w) => !w.isDestroyed() && browserAddress(w.getURL())?.origin === request.site
        )
        if (!guest || guest.debugger.isAttached()) throw Error('Unavailable')
        guest.debugger.attach()
        try {
          const { entries } = await guest.debugger.sendCommand('DOMStorage.getDOMStorageItems', {
            storageId: { securityOrigin: request.site, isLocalStorage: true }
          })
          return entries
        } finally {
          if (!guest.isDestroyed()) guest.debugger.detach()
        }
      })
      return { tabs, cookies, bytes }
    } finally {
      if (
        debuggerAttached &&
        !view.webContents.isDestroyed() &&
        view.webContents.debugger.isAttached()
      )
        view.webContents.debugger.detach()
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }
  }
  const url = applicationOrigin(request.app, process.platform) + '/' + randomUUID()
  const scheme = 'open-science-preview'
  const temporary = !profiles.has(applicationPartition(request.app, process.platform))
  const view = new WebContentsView({
    webPreferences: { session, sandbox: true, nodeIntegration: false, contextIsolation: true }
  })
  probes.set(session, url)
  if (temporary)
    session.protocol.handle(scheme, (r) =>
      r.url === url ? probeResponse() : new Response(null, { status: 404 })
    )
  try {
    await view.webContents.loadURL(url)
    if (view.webContents.getURL() !== url) throw Error('Wrong application')
    if (request.action === 'clear')
      await session.clearStorageData({ storages: ['filesystem', 'serviceworkers', 'cachestorage'] })
    const result = await applicationData(request, (code) =>
      view.webContents.executeJavaScript(code)
    )
    return { ...result, tabs }
  } finally {
    probes.delete(session)
    if (temporary) session.protocol.unhandle(scheme)
    if (!view.webContents.isDestroyed()) view.webContents.close()
  }
}
