import { applicationData, parseDataRequest, siteBytes } from '../browser-data'
import type { BrowserDataRequest, BrowserDataResult } from '../../shared/browser-data'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { BrowserContext, CDPSession, Cookie, FileChooser, Page } from 'playwright-core'
import { WebSocket } from 'ws'
import {
  browserCommand as command,
  type BrowserCommand as Command
} from '../../shared/browser-command'
import { browserAddress } from '../../shared/browser-navigation'
import type { ManagedPreviewResource } from '../../shared/preview-resources'
import { applicationOrigin, compactBrowserId } from '../../shared/source-preview'
import {
  observeApplication,
  applicationMessage,
  serveBrowserApplication
} from '../managed-preview-policy'

async function clearSiteStorage(
  cdp: CDPSession,
  origin: string,
  scope: 'page' | 'settings'
): Promise<void> {
  const storageTypes =
    scope === 'page'
      ? 'local_storage,indexeddb'
      : 'local_storage,indexeddb,file_systems,service_workers,cache_storage'
  await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes })
  const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', {
    storageId: { securityOrigin: origin, isLocalStorage: true }
  })
  const { databaseNames } = await cdp.send('IndexedDB.requestDatabaseNames', {
    securityOrigin: origin
  })
  if (entries.length || databaseNames.length) throw Error('Site storage remains')
}

type FetchPreview = (request: Request, remote?: boolean) => Promise<Response>
type DocumentLease = ManagedPreviewResource & { application: { id: string; path: string } }
type Attach = Extract<Command, { type: 'attach' }>
type Link = { socket: WebSocket; current: () => boolean }
type Tab = {
  profile: string
  principal: string
  client: string
  key: string
  resource?: DocumentLease
  link?: Link
  ready: Promise<void>
  page?: Page
  cdp?: CDPSession
  chooser?: FileChooser
  timer?: NodeJS.Timeout
  method?: string
  casting?: boolean
  visible: boolean
  revision: number
  origin?: string
  stopped: boolean
  child?: boolean
  background?: boolean
}
const hostedOrigin = (id: string): string =>
  'https://' +
  (process.platform === 'win32' ? compactBrowserId(id) : id.slice(0, 32) + '.' + id.slice(32)) +
  '.invalid'
const profilePath = (root: string, principal: string): string => {
  const id = createHash('sha256').update(principal).digest('hex')
  return process.platform === 'win32' && principal.startsWith('application:')
    ? join(root, 'bp', compactBrowserId(id))
    : join(root, 'browser-profiles', id)
}
async function launch(root: string, principal: string): Promise<BrowserContext> {
  const { chromium } = await import('playwright-core')
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      const profile = await chromium.launchPersistentContext(profilePath(root, principal), {
        channel,
        headless: true,
        chromiumSandbox: true,
        acceptDownloads: true,
        serviceWorkers: principal.startsWith('application:') ? 'block' : 'allow',
        permissions: [],
        timeout: 15000,
        ignoreHTTPSErrors: false,
        args: ['--disable-extensions', '--disable-background-networking', '--no-first-run']
      })
      // Edge clears session cookies when its last page closes. Keep one blank
      // page until idle shutdown captures the cookies and closes the profile.
      const startup = profile.pages()
      const keepAlive =
        channel === 'msedge' && !principal.startsWith('application:')
          ? (startup.find((page) => page.url() === 'about:blank') ?? (await profile.newPage()))
          : undefined
      // Do not restore pages left behind by an unclean process exit.
      for (const page of startup) if (page !== keepAlive) await page.close()
      return profile
    } catch {
      /* Try the next already installed engine. Never install a browser on demand. */
    }
  }
  throw new Error('Browser unavailable')
}
const connected = (link?: Link): link is Link =>
  Boolean(link && link.socket.readyState === WebSocket.OPEN && link.current())
const emit = (tab: Tab, payload: unknown): void => {
  if (!tab.stopped && connected(tab.link)) tab.link.socket.send(JSON.stringify(payload))
}
const fail = (tab: Tab, reason = 'navigation'): void => emit(tab, { type: 'error', reason })

// The media tap lives in an isolated Chromium world. It can only send one
// fixed-size signed PCM block. It has no access to the host or its clipboard.
// captureStream respects the browser's origin and protected-media policies.
async function captureMedia(cdp: CDPSession, tab: Tab): Promise<void> {
  const worldName = 'open-science-media'
  await cdp.send('Runtime.enable')
  await cdp.send('Runtime.addBinding', { name: 'sendAudioBlock', executionContextName: worldName })
  // Middle and modified links create orphan targets in headless Chromium
  // (no opener and no popup event). Route these before the default action.
  await cdp.send('Runtime.addBinding', {
    name: 'openModifiedLink',
    executionContextName: worldName
  })
  cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
    if (name === 'openModifiedLink') {
      const url = browserAddress(payload.slice(1))?.href
      if (url && tab.origin && url.startsWith(tab.origin + '/')) return
      if (url && tab.visible) emit(tab, { type: 'new-tab', url, background: payload[0] === 'b' })
      return
    }
    if (
      name !== 'sendAudioBlock' ||
      payload.length !== 2732 ||
      !tab.visible ||
      !connected(tab.link) ||
      tab.link.socket.bufferedAmount > 524288
    )
      return
    emit(tab, { type: 'audio', data: payload })
  })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    worldName,
    source: `
    (() => {
      function modified(e) {
        if (!e.isTrusted || e.defaultPrevented || (e.button!==1 && !(e.button===0 && (e.metaKey || e.ctrlKey)))) return
        const anchor=e.composedPath().find(el=>el instanceof HTMLAnchorElement)
        if(!anchor || anchor.hasAttribute('download') || !['https:','http:'].includes(anchor.protocol) || anchor.username || anchor.password) return
        if(${Boolean(tab.resource)} && anchor.origin===location.origin)return
        e.preventDefault()
        openModifiedLink((e.shiftKey?'f':'b') + anchor.href)
      }
      window.addEventListener('click',modified)
      window.addEventListener('auxclick',modified)
      let context
      const active = new WeakMap()
      document.addEventListener('playing', event => {
        const media = event.target
        if (!(media instanceof HTMLMediaElement) || active.has(media)) return
        let stream
        try { stream = media.captureStream() } catch { return }
        if (!stream.getAudioTracks().length) return
        context ??= new AudioContext({sampleRate:24000})
        context.resume().catch(()=>{})
        const source = context.createMediaStreamSource(stream)
        const tap = context.createScriptProcessor(1024, 1, 1)
        source.connect(tap)
        tap.connect(context.destination)
        const stop = () => {
          active.delete(media)
          source.disconnect()
          tap.disconnect()
          for (const track of stream.getTracks()) track.stop()
          media.removeEventListener('pause',stop)
          media.removeEventListener('emptied',stop)
        }
        active.set(media, tap)
        media.addEventListener('pause',stop)
        media.addEventListener('emptied',stop)
        tap.onaudioprocess = e => {
          if (media.paused || media.muted || !media.volume) return
          const pcm = new Int16Array(1024)
          const samples = e.inputBuffer.getChannelData(0)
          for(let i=0;i<pcm.length;i++)
            pcm[i]=Math.max(-1,Math.min(1,samples[i]*media.volume))*32767
          sendAudioBlock(btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))))
        }
      },true)
    })()
  `
  })
}

// Sessions are owned by the authenticated principal. A random per-window client and
// per-tab id allow reconnect, never cross-window control or general CDP access.
export class HostedBrowsers {
  private readonly profiles = new Map<string, Promise<BrowserContext>>()
  private readonly tabs = new Map<string, Tab>()
  private readonly leases = new Map<string, Map<string, DocumentLease>>()
  // A paused site can outlive the idle Chromium process. Keep only session
  // cookies in memory, per online principal. Chromium owns persistent cookies.
  private readonly sessionCookies = new Map<string, Cookie[]>()
  private readonly idle = new Map<string, NodeJS.Timeout>()
  private readonly closing = new Map<string, Promise<void>>()
  private closed = false
  private readonly maintaining = new Set<string>()
  private readonly maintenanceQueue = new Map<string, Promise<void>>()
  constructor(
    private root: string,
    private preview?: FetchPreview
  ) {}
  retain(client: string, resource: ManagedPreviewResource): void {
    if (!resource?.application || !resource.id) return
    const owned = this.leases.get(client) ?? new Map<string, DocumentLease>()
    owned.set(resource.id, { ...resource, application: resource.application })
    this.leases.set(client, owned)
  }
  release(client: string, id?: string): void {
    if (id) this.leases.get(client)?.delete(id)
    else this.leases.delete(client)
    for (const tab of this.tabs.values())
      if (tab.client === client && (!id || tab.resource?.id === id)) this.dispose(tab)
  }
  revoke(principalId?: string): void {
    for (const principal of this.sessionCookies.keys())
      if (principal !== 'local' && (!principalId || principal === 'remote:' + principalId))
        this.sessionCookies.delete(principal)
    for (const tab of this.tabs.values())
      if (tab.principal !== 'local' && (!principalId || tab.principal === 'remote:' + principalId))
        this.dispose(tab)
  }
  private dispose(tab: Tab): void {
    if (tab.stopped) return
    tab.stopped = true
    clearTimeout(tab.timer)
    this.tabs.delete(tab.key)
    tab.link?.socket.close()
    void tab.page?.close().catch(() => {})
    this.scheduleClose(tab.profile)
  }
  private scheduleClose(principal: string): void {
    if (
      !this.maintaining.has(principal) &&
      ![...this.tabs.values()].some((t) => t.profile === principal)
    ) {
      clearTimeout(this.idle.get(principal))
      if (this.closed) return
      // A layout remount can acquire the same profile before Chromium has released
      // its exclusive lock. Coalesce the remount, then serialize close and launch.
      this.idle.set(
        principal,
        setTimeout(() => {
          this.idle.delete(principal)
          const profile = this.profiles.get(principal)
          if (!profile) return
          this.profiles.delete(principal)
          const closing = profile
            .then(async (ctx) => {
              const session = this.sessionCookies.get(principal)
              try {
                if (session) session.push(...(await ctx.cookies()).filter((c) => c.expires === -1))
              } finally {
                await ctx.close()
              }
            })
            .catch(() => {})
            .finally(() => this.closing.delete(principal))
          this.closing.set(principal, closing)
        }, 1000)
      )
    }
  }
  async close(): Promise<void> {
    this.closed = true
    this.sessionCookies.clear()
    for (const timer of this.idle.values()) clearTimeout(timer)
    await Promise.allSettled(this.closing.values())
    const profiles = [...this.profiles.values()]
    for (const tab of this.tabs.values()) this.dispose(tab)
    this.leases.clear()
    await Promise.allSettled(profiles.map(async (p) => (await p).close()))
  }
  connect(
    socket: WebSocket,
    principal: string,
    client: string,
    current: () => boolean,
    authorized: () => boolean
  ): void {
    const link = { socket, current }
    let tab: Tab | undefined
    let management = false
    let pending = 0
    let queue = Promise.resolve()
    const reject = (): void => socket.close(1008, 'Invalid browser request')
    const opening = setTimeout(reject, 10000)
    socket.on('close', () => {
      clearTimeout(opening)
      if (tab && tab.link === link && !tab.stopped) {
        const stale = tab
        stale.link = undefined
        stale.timer = setTimeout(() => this.dispose(stale), 15000)
      }
    })
    socket.on('message', (data, binary) => {
      if (binary || !connected(link) || this.closed || pending >= 256) return reject()
      let input: Command
      try {
        if (management) return reject()
        const value = JSON.parse(data.toString())
        if (!tab && value?.type === 'data') {
          const request = parseDataRequest(value)
          management = true
          clearTimeout(opening)
          void this.manage(principal, request, () => connected(link))
            .then(
              (result) => {
                if (connected(link)) socket.send(JSON.stringify(result))
              },
              () => {
                if (connected(link)) socket.send(JSON.stringify({ tabs: [], error: 'failed' }))
              }
            )
            .finally(() => socket.close())
          return
        }
        input = command.parse(value)
      } catch {
        return reject()
      }
      if (input.type === 'attach') {
        if (tab || [input.child, input.url, input.resourceId].filter(Boolean).length !== 1)
          return reject()
        clearTimeout(opening)
        const key = JSON.stringify([principal, client, input.id])
        const resource = input.resourceId
          ? this.leases.get(client)?.get(input.resourceId)
          : undefined
        if (input.resourceId && !resource) return reject()
        tab = this.tabs.get(key)
        if (tab) {
          if (tab.resource !== resource || tab.child !== input.child || connected(tab.link))
            return reject()
          clearTimeout(tab.timer)
          tab.link = link
          const existing = tab
          queue = tab.ready
            .then(async () => {
              await existing.page?.setViewportSize({ width: input.width, height: input.height })
              await this.history(existing)
              if (existing.visible) await this.cast(existing, false)
              if (input.visible ?? true) await this.cast(existing, true)
            })
            .catch(() => fail(existing))
          return
        }
        if (input.child) {
          // A short-lived popup can close after new-tab but before this socket attaches.
          socket.send(JSON.stringify({ type: 'child-closed' }))
          return socket.close()
        }
        if (
          this.tabs.size >= 32 ||
          [...this.tabs.values()].filter((t) => t.principal === principal).length >= 12
        )
          return reject()
        const created: Tab = {
          key,
          client,
          principal,
          profile: resource ? 'application:' + principal : principal,
          resource,
          link,
          visible: input.visible ?? true,
          revision: 0,
          stopped: false,
          ready: Promise.resolve()
        }
        tab = created
        this.tabs.set(key, created)
        created.ready = this.open(created, input).catch(() => {
          fail(created, 'unavailable')
          this.dispose(created)
        })
        queue = created.ready
        return
      }
      if (!tab || tab.link !== link) return reject()
      const target = tab
      if (input.type === 'close') {
        this.dispose(target)
        return
      }
      pending++
      queue = queue
        .then(async () => {
          // Drain inputs accepted before a transport loss in order. Reattachment
          // waits for this queue, while explicit close and revocation still cancel it.
          if (!target.stopped && authorized()) await this.input(target, input)
        })
        .catch(() => fail(target))
        .finally(() => {
          pending--
        })
      target.ready = queue
    })
  }
  private async history(tab: Tab): Promise<void> {
    const revision = ++tab.revision
    // Chromium commits an error page on network failure. Its load event must
    // not turn that failure into a successful document on the client.
    const [snapshot, tree] = await Promise.all([
      tab.cdp?.send('Page.getNavigationHistory'),
      tab.cdp?.send('Page.getFrameTree')
    ])
    if (!snapshot || revision !== tab.revision) return
    const skip =
      snapshot.entries[0]?.url === 'about:blank' && !(tab.child && snapshot.entries.length === 1)
        ? 1
        : 0
    const index = snapshot.currentIndex - skip
    if (index < 0) return
    const entries = snapshot.entries.slice(skip).map(({ id, url, title }, position) => ({
      ...(position === index && !tree?.frameTree.frame.unreachableUrl
        ? { method: tab.method }
        : {}),
      id: String(id),
      url:
        tab.origin && url.startsWith(tab.origin + '/')
          ? applicationOrigin(tab.resource!.application.id, process.platform) +
            url.slice(tab.origin.length)
          : url,
      title
    }))
    emit(tab, {
      type: 'history',
      entries,
      index,
      failed: Boolean(tree?.frameTree.frame.unreachableUrl)
    })
  }
  private async cast(tab: Tab, visible: boolean): Promise<void> {
    tab.visible = visible
    if (!tab.cdp || Boolean(tab.casting) === visible) return
    tab.casting = visible
    if (!visible) {
      await tab.cdp.send('Page.stopScreencast')
      return
    }
    await tab.page?.bringToFront()
    if (!tab.visible || tab.stopped) return
    await tab.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 86, everyNthFrame: 1 })
    await this.frame(tab)
  }
  private async frame(tab: Tab): Promise<void> {
    if (!tab.cdp || !tab.visible || tab.stopped) return
    const shot = await tab.cdp
      .send('Page.captureScreenshot', { format: 'jpeg', quality: 86 })
      .catch(() => undefined)
    if (shot && connected(tab.link) && tab.visible)
      tab.link.socket.send(Buffer.from(shot.data, 'base64'))
  }
  // Inventory refreshes, other windows and destructive operations share a
  // Chromium profile. Never publish a transient busy response as fresh usage.
  private manage(
    principal: string,
    input: BrowserDataRequest,
    current: () => boolean
  ): Promise<BrowserDataResult> {
    const prior = this.maintenanceQueue.get(principal) ?? Promise.resolve()
    const result = prior.then(() => {
      if (!current() || this.closed) throw Error()
      return this.performMaintenance(principal, input, current)
    })
    const done = result
      .then(
        () => {},
        () => {}
      )
      .finally(() => {
        if (this.maintenanceQueue.get(principal) === done) this.maintenanceQueue.delete(principal)
      })
    this.maintenanceQueue.set(principal, done)
    return result
  }
  private async performMaintenance(
    principal: string,
    input: BrowserDataRequest,
    current: () => boolean
  ): Promise<BrowserDataResult> {
    if (input.action === 'downloads') throw Error()
    const profile = 'app' in input ? 'application:' + principal : principal
    if (this.maintaining.has(profile)) return { tabs: [], error: 'busy' }
    this.maintaining.add(profile)
    try {
      const context = await this.context(profile)
      if (!current()) throw Error()
      const page = await context.newPage()
      try {
        const cdp = await context.newCDPSession(page)
        if (input.action === 'cache') {
          await cdp.send('Network.clearBrowserCache')
          const apps = 'application:' + principal
          if (this.maintaining.has(apps)) throw Error()
          this.maintaining.add(apps)
          try {
            const app = await this.context(apps)
            const probe = await app.newPage()
            try {
              await (await app.newCDPSession(probe)).send('Network.clearBrowserCache')
            } finally {
              await probe.close()
            }
          } finally {
            this.maintaining.delete(apps)
            this.scheduleClose(apps)
          }
          return { tabs: [] }
        }
        const origin = 'app' in input ? hostedOrigin(input.app) : input.site
        const owners = context
          .pages()
          .filter(
            (p) => p !== page && p.frames().some((f) => browserAddress(f.url())?.origin === origin)
          )
        if (owners.length && input.action !== 'inspect') {
          await Promise.all(
            owners.map((p) =>
              p.isClosed()
                ? undefined
                : p.waitForEvent('close', { timeout: 3000 }).catch(() => undefined)
            )
          )
          if (owners.some((p) => !p.isClosed())) return { tabs: [], error: 'busy' }
        }
        const tabs = await Promise.all(
          owners.filter((p) => !p.isClosed()).map((p) => p.title().catch(() => ''))
        )
        if (!current()) throw Error()
        const openProbe = async (): Promise<void> => {
          await cdp.send('Network.setBypassServiceWorker', { bypass: true })
          const url = origin + '/' + randomUUID()
          await page.route('**/*', (r) =>
            r.request().url() === url
              ? r.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
              : r.abort()
          )
          await page.goto(url)
          if (!current() || page.url() !== url) throw Error()
        }
        if ('site' in input) {
          const domain = new URL(origin).hostname
          const cookies = async (): ReturnType<BrowserContext['cookies']> =>
            (await context.cookies()).filter((c) => c.domain.replace(/^\./, '') === domain)
          if (input.action === 'cookies') {
            for (const cookie of await cookies())
              await context.clearCookies({
                domain: cookie.domain,
                name: cookie.name,
                path: cookie.path
              })
          }
          if (input.action === 'clear') {
            await openProbe()
            await clearSiteStorage(cdp, origin, 'settings')
          }
          const count = (await cookies()).length
          const { usage } = await cdp.send('Storage.getUsageAndQuota', { origin })
          if ((input.action === 'clear' && usage) || (input.action === 'cookies' && count))
            throw Error()
          if (input.action === 'clear') {
            return { tabs, cookies: count, bytes: 0 }
          }
          const bytes = await siteBytes(usage, async () => {
            const owner = owners.find(
              (p) => !p.isClosed() && browserAddress(p.url())?.origin === origin
            )
            if (!owner) throw Error('Unavailable')
            const session = await context.newCDPSession(owner)
            try {
              const { entries } = await session.send('DOMStorage.getDOMStorageItems', {
                storageId: { securityOrigin: origin, isLocalStorage: true }
              })
              return entries
            } finally {
              await session.detach()
            }
          })
          return { tabs, cookies: count, bytes }
        }
        await openProbe()
        if (input.action === 'clear')
          await cdp.send('Storage.clearDataForOrigin', {
            origin,
            storageTypes: 'file_systems,service_workers,cache_storage'
          })
        const result = await applicationData(input, (code) => page.evaluate(code))
        return { ...result, tabs }
      } finally {
        await page.close()
      }
    } finally {
      this.maintaining.delete(profile)
      this.scheduleClose(profile)
    }
  }
  private context(principal: string): Promise<BrowserContext> {
    clearTimeout(this.idle.get(principal))
    this.idle.delete(principal)
    let profile = this.profiles.get(principal)
    if (!profile) {
      profile = Promise.resolve(this.closing.get(principal)).then(async () => {
        const ctx = await launch(this.root, principal)
        if (!principal.startsWith('application:')) {
          const session = this.sessionCookies.get(principal)
          if (session?.length) {
            try {
              await ctx.addCookies(session)
            } catch (error) {
              await ctx.close()
              throw error
            }
          }
          this.sessionCookies.set(principal, [])
        }
        return ctx
      })
      void profile.catch(() => {
        if (this.profiles.get(principal) === profile) this.profiles.delete(principal)
      })
      this.profiles.set(principal, profile)
    }
    return profile
  }
  private async open(tab: Tab, input: Attach): Promise<void> {
    const context = await this.context(tab.profile)
    if (tab.stopped) return
    await this.bindPage(tab, input, await context.newPage())
  }
  // Adopt Chromium's actual popup, including about:blank writes and pending
  // POSTs. Only the existing principal/client pair can claim it, once.
  private async bindPage(tab: Tab, input: Attach, page: Page): Promise<void> {
    const context = page.context()
    if (tab.stopped) {
      await page.close()
      return
    }
    tab.page = page
    page.once('close', () => {
      if (!tab.stopped) {
        emit(tab, { type: 'child-closed' })
        this.dispose(tab)
      }
    })
    page.on('popup', (child) => {
      if (
        tab.stopped ||
        !connected(tab.link) ||
        this.tabs.size >= 32 ||
        [...this.tabs.values()].filter((t) => t.principal === tab.principal).length >= 12
      ) {
        void child.close().catch(() => {})
        return
      }
      const id = randomUUID()
      const key = JSON.stringify([tab.principal, tab.client, id])
      const pageTab: Tab = {
        key,
        principal: tab.principal,
        profile: tab.profile,
        client: tab.client,
        child: true,
        ready: Promise.resolve(),
        revision: 0,
        visible: false,
        stopped: false
      }
      this.tabs.set(key, pageTab)
      pageTab.timer = setTimeout(() => this.dispose(pageTab), 15000)
      pageTab.ready = this.bindPage(pageTab, { ...input, id, child: true }, child)
        .then(() => {
          if (pageTab.stopped || child.isClosed() || tab.stopped) return
          emit(tab, {
            type: 'new-tab',
            child: id,
            url: browserAddress(child.url())?.href ?? '',
            background: !!tab.background
          })
        })
        .catch(() => this.dispose(pageTab))
    })
    await page.setViewportSize({ width: input.width, height: input.height })
    const cdp = (tab.cdp = await context.newCDPSession(page))
    await cdp.send('Page.enable')
    await captureMedia(cdp, tab)
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      if (tab.visible && connected(tab.link) && tab.link.socket.bufferedAmount < 2097152)
        tab.link.socket.send(Buffer.from(data, 'base64'))
    })
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        emit(tab, { type: 'loading' })
    })
    page.on('requestfailed', (request) => {
      if (
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame() &&
        request.failure()?.errorText.includes('ERR_ABORTED')
      )
        void this.history(tab).catch(() => {})
    })
    page.on('response', (response) => {
      const request = response.request()
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        tab.method = request.method()
    })
    page.on('crash', () => fail(tab, 'unavailable'))
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) void this.history(tab).catch(() => {})
    })
    page.on(
      'load',
      () =>
        void this.history(tab)
          .then(() => this.frame(tab))
          .catch(() => {})
    )
    page.on('filechooser', (chooser) => {
      tab.chooser = chooser
      emit(tab, { type: 'choose', multiple: chooser.isMultiple() })
    })
    page.on('download', (download) => {
      const id = randomUUID()
      const receiver = tab.link
      const attached = (): boolean => !tab.stopped && tab.link === receiver && connected(receiver)
      void (async () => {
        const stream = await download.createReadStream()
        if (!attached()) throw new Error()
        emit(tab, { type: 'download', id, name: download.suggestedFilename() })
        for await (const chunk of stream) {
          if (!attached()) throw new Error()
          while (connected(tab.link) && tab.link.socket.bufferedAmount > 2097152)
            await new Promise((resolve) => setTimeout(resolve, 25))
          if (!attached()) throw new Error()
          emit(tab, { type: 'chunk', id, data: Buffer.from(chunk).toString('base64') })
        }
        if (await download.failure()) throw new Error()
        if (attached()) emit(tab, { type: 'complete', id })
      })()
        .catch(() => {
          if (attached()) emit(tab, { type: 'download-failed', id })
        })
        .finally(() => download.delete().catch(() => {}))
    })
    if (tab.child) {
      // Chromium can commit the initial popup response before the popup
      // event. Keep unknown requests non-replayable, including blank writes.
      if (!tab.method) {
        const requests = await page.requests()
        tab.method ??= requests
          .findLast(
            (r) =>
              r.isNavigationRequest() &&
              r.url() === page.url().split('#')[0] &&
              r.frame() === page.mainFrame()
          )
          ?.method()
      }
      return
    }
    const document = tab.resource
    let url = input.url
    if (document) {
      const id = document.application.id
      const origin = (tab.origin = hostedOrigin(id))
      url = origin + (input.chapter ?? new URL(document.url).pathname)
      const prefix = randomUUID()
      page.on('console', (message) => {
        if (!page.url().startsWith(origin + '/')) return
        const value = applicationMessage(prefix, message.text())
        if (value) emit(tab, value)
      })
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        worldName: 'open-science-media',
        source: observeApplication(prefix, Boolean(document.application.introduction))
      })
      // Historical Film players create a detached Audio. Attach it before
      // playback so the isolated media tap receives its playing event too.
      await page.addInitScript((origin) => {
        if (location.origin !== origin || window !== top) return
        const play = HTMLMediaElement.prototype.play
        HTMLMediaElement.prototype.play = function () {
          if (
            this instanceof HTMLAudioElement &&
            !this.isConnected &&
            window.document.body &&
            window.document.querySelector('meta[name="open-science-research-video"][content="1"]')
          ) {
            this.hidden = true
            window.document.body.append(this)
          }
          return play.call(this)
        }
      }, origin)
      await page.route('**/*', async (route) => {
        const request = route.request()
        const target = request.url()
        if (target.startsWith(origin + '/')) {
          if (
            !this.preview ||
            this.leases.get(tab.client)?.get(document.id) !== document ||
            tab.stopped
          )
            return route.abort()
          try {
            const result = await serveBrowserApplication(
              new Request(target, { method: request.method(), headers: request.headers() }),
              { origin, resourceId: document.id, applicationId: id },
              (request) => this.preview!(request, tab.principal !== 'local')
            )
            if (result.status === 404)
              emit(tab, { type: 'missing-resource', path: new URL(target).pathname.slice(1, 4097) })
            return await route.fulfill({
              status: result.status,
              headers: Object.fromEntries(result.headers),
              body: Buffer.from(await result.arrayBuffer())
            })
          } catch {
            return route.abort()
          }
        }
        if (
          request.isNavigationRequest() &&
          request.frame() === page.mainFrame() &&
          request.method() === 'GET' &&
          browserAddress(target)
        ) {
          emit(tab, { type: 'open-web', url: target })
          return route.abort('aborted')
        }
        await route.continue()
      })
    }
    void page
      .goto(url!, { waitUntil: 'commit', timeout: 20000 })
      .then(async () => {
        if (!tab.stopped && tab.visible) await this.cast(tab, true)
      })
      .catch((error) => {
        if (!String(error).includes('Download is starting')) fail(tab)
      })
  }
  private async input(tab: Tab, input: Command): Promise<void> {
    const { page, cdp } = tab
    if (!page || !cdp) return
    const navigationError = (error: unknown): void => {
      if (!/ERR_ABORTED|Download is starting/.test(String(error))) fail(tab)
    }
    switch (input.type) {
      case 'image-chunk': {
        if (
          tab.resource?.application.introduction &&
          tab.origin &&
          page.url().startsWith(tab.origin + '/')
        )
          await page.evaluate(({ origin, chunk }) => window.postMessage(chunk, origin), {
            origin: tab.origin,
            chunk: input
          })
        break
      }
      case 'pointer': {
        const { event, x, y, button, buttons, modifiers, deltaX, deltaY, clickCount } = input
        if (event === 'mousePressed')
          tab.background = button === 'middle' || (!!(modifiers & 6) && !(modifiers & 8))
        if (event === 'mousePressed' && button === 'right') {
          const href = await page.evaluate(
            ({ x, y }) => {
              const target = document.elementFromPoint(x, y)
              if (
                !target ||
                target.closest(
                  'input, textarea, select, button, iframe, [data-preview-context-menu-passthrough]'
                ) ||
                (target instanceof HTMLElement && target.isContentEditable)
              )
                return null
              return target.closest('a')?.href ?? ''
            },
            { x, y }
          )
          if (typeof href === 'string' && browserAddress(href))
            emit(tab, {
              type: 'link-menu',
              url:
                tab.origin && href.startsWith(tab.origin + '/')
                  ? href.slice(tab.origin.length)
                  : href,
              x,
              y
            })
          else if (href === '') emit(tab, { type: 'page-menu', x, y })
        }
        await cdp.send('Input.dispatchMouseEvent', {
          type: event,
          x,
          y,
          button,
          buttons,
          modifiers,
          deltaX,
          deltaY,
          clickCount
        })
        break
      }
      case 'key':
        if (input.down) await page.keyboard.down(input.key)
        else await page.keyboard.up(input.key)
        break
      case 'text':
        await page.keyboard.insertText(input.text)
        break
      case 'resize':
        await page.setViewportSize({ width: input.width, height: input.height })
        break
      case 'visible':
        if (tab.visible && !input.value) {
          await page
            .evaluate(() => {
              document
                .querySelectorAll<HTMLMediaElement>('audio,video')
                .forEach((media) => media.pause())
            })
            .catch(() => undefined)
        }
        if (tab.visible !== input.value) await this.cast(tab, input.value)
        break
      case 'chapter':
        if (tab.origin)
          void page.goto(tab.origin + input.path, { waitUntil: 'commit' }).catch(navigationError)
        break
      case 'navigate':
        void page.goto(input.url, { waitUntil: 'commit' }).catch(navigationError)
        break
      case 'reload':
        void page.reload({ waitUntil: 'commit' }).catch(navigationError)
        break
      case 'stop':
        await cdp.send('Page.stopLoading')
        break
      case 'traverse': {
        const { currentIndex, entries } = await cdp.send('Page.getNavigationHistory')
        const entry = entries[currentIndex + input.offset]
        if (entry && entry.url !== 'about:blank')
          await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id })
        break
      }
      case 'find':
        emit(tab, {
          type: 'found',
          found: await page.evaluate(
            ({ text, backwards }) =>
              (
                window as unknown as Window & {
                  find: (
                    text: string,
                    matchCase: boolean,
                    backwards: boolean,
                    wrap: boolean
                  ) => boolean
                }
              ).find(text, false, backwards, true),
            input
          )
        })
        break
      case 'clear-site': {
        const origin = input.origin
        const busy = page
          .context()
          .pages()
          .some(
            (other) =>
              other !== page &&
              other.frames().some((frame) => browserAddress(frame.url())?.origin === origin)
          )
        if (
          busy ||
          tab.resource ||
          tab.method !== 'GET' ||
          browserAddress(page.url())?.origin !== origin
        ) {
          emit(tab, { type: 'clear-failed' })
          return
        }
        try {
          await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
          try {
            if (browserAddress(page.url())?.origin !== origin) throw Error()
            await clearSiteStorage(cdp, origin, 'page')
          } finally {
            await cdp.send('Page.setWebLifecycleState', { state: 'active' })
          }
          if (browserAddress(page.url())?.origin === origin && tab.method === 'GET')
            await page.reload({ waitUntil: 'commit' })
        } catch {
          emit(tab, { type: 'clear-failed' })
        }
        return
      }
      case 'copy':
        emit(tab, {
          type: 'selection',
          text: await page.evaluate(() => String(window.getSelection()).slice(0, 1048576))
        })
        break
      case 'upload': {
        if (!tab.chooser) return
        const chooser = tab.chooser
        tab.chooser = undefined
        await chooser.setFiles(
          input.files.map((f) => ({
            name: f.name,
            mimeType: f.mime,
            buffer: Buffer.from(f.data, 'base64')
          }))
        )
        break
      }
    }
  }
}
