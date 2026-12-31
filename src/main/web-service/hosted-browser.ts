import { captureMedia } from './hosted-media'
import { HostedApplicationResponses } from './hosted-application-responses'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { BrowserEvent } from '../../shared/browser-event'
import { applicationProfile, HostedProfiles } from './hosted-profiles'
import { HostedMaintenance, clearSiteStorage, hostedOrigin } from './hosted-maintenance'
import { HostedNavigation } from './hosted-navigation'
import { dataRequest } from '../../shared/browser-data'
import { randomUUID } from 'node:crypto'
import type { CDPSession, FileChooser, Page } from 'playwright-core'
import { WebSocket } from 'ws'
import {
  browserCommand as command,
  type BrowserCommand as Command
} from '../../shared/browser-command'
import { browserAddress } from '../../shared/browser-navigation'
import type { ManagedPreviewResource } from '../../shared/preview-resources'
import { applicationOrigin } from '../../shared/source-preview'
import {
  observeApplication,
  applicationMessage,
  serveBrowserApplication
} from '../managed-preview-policy'

const log = createLogger('web-service:hosted-browser')
const chromiumErrorPage = 'chrome-error://chromewebdata/'
export const browserReconnectMs = 15000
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
  navigation?: HostedNavigation
  casting?: boolean
  startingCast?: Promise<void>
  capture?: symbol
  visible: boolean
  origin?: string
  stopped: boolean
  pendingPopup?: string
  child?: boolean
  background?: boolean
}
const connected = (link?: Link): link is Link =>
  Boolean(link && link.socket.readyState === WebSocket.OPEN && link.current())
const emit = (tab: Tab, payload: BrowserEvent): void => {
  if (tab.stopped || !connected(tab.link)) return
  if (tab.link.socket.bufferedAmount > 8 * 1024 * 1024) {
    tab.link.socket.close(1013, 'Browser client is behind')
    return
  }
  tab.link.socket.send(JSON.stringify(payload))
}
const fail = (tab: Tab, reason: 'navigation' | 'unavailable' = 'navigation'): void =>
  emit(tab, { type: 'error', reason })

// Sessions are owned by the authenticated principal. A random per-window client and
// per-tab id allow reconnect, never cross-window control or general CDP access.
export class HostedBrowsers {
  private readonly responses = new HostedApplicationResponses()
  private readonly profiles: HostedProfiles
  private readonly maintenance: HostedMaintenance
  private readonly tabs = new Map<string, Tab>()
  private readonly leases = new Map<string, Map<string, DocumentLease>>()
  private readonly clients = new Map<string, string>()
  private closed = false
  constructor(
    root: string,
    private preview?: FetchPreview
  ) {
    this.profiles = new HostedProfiles(root)
    this.maintenance = new HostedMaintenance(
      this.profiles,
      (profile) => this.scheduleClose(profile),
      (page) =>
        [...this.tabs.values()].some((tab) => tab.page === page && !tab.link && tab.timer)
          ? browserReconnectMs + 1000
          : 0
    )
  }
  retain(client: string, resource: ManagedPreviewResource, principal = 'local'): void {
    if (!resource?.application || !resource.id) return
    this.clients.set(client, principal)
    const owned = this.leases.get(client) ?? new Map<string, DocumentLease>()
    owned.set(resource.id, { ...resource, application: resource.application })
    this.leases.set(client, owned)
  }
  release(client: string, id?: string): void {
    if (id) this.leases.get(client)?.delete(id)
    else this.leases.delete(client)
    if (!id) this.clients.delete(client)
    for (const tab of this.tabs.values())
      if (tab.client === client && (!id || tab.resource?.id === id)) this.dispose(tab)
  }
  revoke(principalId?: string): void {
    this.profiles.revoke(principalId)
    const revokedClients = new Set<string>()
    for (const tab of this.tabs.values())
      if (
        tab.principal !== 'local' &&
        (!principalId || tab.principal === 'remote:' + principalId)
      ) {
        revokedClients.add(tab.client)
        this.dispose(tab)
      }
    for (const [client, principal] of this.clients)
      if (principal !== 'local' && (!principalId || principal === 'remote:' + principalId))
        revokedClients.add(client)
    for (const client of revokedClients) {
      this.leases.delete(client)
      this.clients.delete(client)
    }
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
      !this.maintenance.busy(principal) &&
      ![...this.tabs.values()].some((t) => t.profile === principal)
    ) {
      this.profiles.scheduleClose(principal)
    }
  }
  async close(): Promise<void> {
    this.closed = true
    for (const tab of this.tabs.values()) this.dispose(tab)
    this.clients.clear()
    this.leases.clear()
    await this.profiles.close()
  }
  connect(
    socket: WebSocket,
    principal: string,
    client: string,
    current: () => boolean,
    authorized: () => boolean
  ): void {
    const link = { socket, current }
    this.clients.set(client, principal)
    let tab: Tab | undefined
    let management = false
    let motion: { command: Command } | undefined
    let pending = 0
    let queue = Promise.resolve()
    const reject = (): void => socket.close(1008, 'Invalid browser request')
    const opening = setTimeout(reject, 10000)
    socket.on('close', () => {
      clearTimeout(opening)
      if (tab && tab.link === link && !tab.stopped) {
        const stale = tab
        stale.link = undefined
        stale.timer = setTimeout(() => this.dispose(stale), browserReconnectMs)
      }
    })
    socket.on('message', (data, binary) => {
      if (binary || !connected(link) || this.closed) return reject()
      let input: Command
      try {
        if (management) return reject()
        const value = JSON.parse(data.toString())
        if (!tab && value?.type === 'data') {
          const request = dataRequest.parse(value)
          management = true
          clearTimeout(opening)
          void this.maintenance
            .manage(principal, request, () => !this.closed && connected(link))
            .then(
              (result) => {
                if (connected(link)) socket.send(JSON.stringify(result))
              },
              (error) => {
                log.warn('Browser maintenance failed', diagnosticErrorFields(error))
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
          if (
            tab.child !== input.child ||
            (!tab.child && tab.resource !== resource) ||
            connected(tab.link)
          )
            return reject()
          clearTimeout(tab.timer)
          tab.link = link
          const existing = tab
          queue = tab.ready
            .then(async () => {
              if (existing.stopped || existing.link !== link) return
              await existing.page?.setViewportSize({ width: input.width, height: input.height })
              // Only replay the inert GET once, after the child can receive errors.
              const pendingPopup = existing.pendingPopup
              existing.pendingPopup = undefined
              if (pendingPopup && existing.page?.url() === pendingPopup)
                await existing.page.reload({ waitUntil: 'commit' })
              await this.history(existing)
              if (existing.visible) await this.cast(existing, false)
              if (input.visible ?? true) await this.cast(existing, true)
            })
            .catch(() => {
              if (!existing.stopped && existing.link === link) fail(existing, 'unavailable')
            })
          existing.ready = queue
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
          profile: resource ? applicationProfile(principal, resource.application.id) : principal,
          resource,
          link,
          visible: input.visible ?? true,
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
      // Coalesce adjacent motion only. Button and keyboard events are ordering barriers.
      const moving = input.type === 'pointer' && input.event === 'mouseMoved'
      if (moving && motion) {
        motion.command = input
        return
      }
      if (pending >= 256) return socket.close(1013, 'Browser input is busy')
      const queued = { command: input }
      motion = moving ? queued : undefined
      pending++
      queue = queue
        .then(async () => {
          // Drain inputs accepted before a transport loss in order. Reattachment
          // waits for this queue, while explicit close and revocation still cancel it.
          if (motion === queued) motion = undefined
          if (!target.stopped && authorized()) await this.input(target, queued.command)
        })
        .catch((error) => {
          if (target.stopped || target.link !== link) return
          if (['navigate', 'reload', 'chapter', 'traverse'].includes(input.type)) fail(target)
          else if (target.page?.isClosed?.()) fail(target, 'unavailable')
          else {
            log.debug('Browser command interrupted', {
              command: input.type,
              ...diagnosticErrorFields(error)
            })
            if (input.type === 'find') emit(target, { type: 'found', found: false })
            if (input.type === 'visible') socket.close(1013, 'Retry browser display')
          }
        })
        .finally(() => {
          pending--
        })
      target.ready = queue
    })
  }
  private async history(tab: Tab): Promise<void> {
    const state = await tab.navigation?.snapshot()
    if (!state) return
    const { snapshot, method, failed } = state
    // Chromium commits an internal error document but keeps the failed HTTP(S)
    // request in history. Keep that entry for Retry without exposing an internal URL.
    if (
      tab.page?.url() === chromiumErrorPage &&
      (!failed || !browserAddress(snapshot.entries[snapshot.currentIndex]?.url ?? ''))
    ) {
      fail(tab)
      this.dispose(tab)
      return
    }
    const skip =
      snapshot.entries[0]?.url === 'about:blank' && !(tab.child && snapshot.entries.length === 1)
        ? 1
        : 0
    const index = snapshot.currentIndex - skip
    if (index < 0 || snapshot.currentIndex >= snapshot.entries.length) return
    const entries = snapshot.entries.slice(skip).map(({ id, url, title }, position) => ({
      ...(position === index && method ? { method } : {}),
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
      failed
    })
  }
  private async cast(tab: Tab, visible: boolean): Promise<void> {
    tab.visible = visible
    if (!visible) tab.capture = undefined
    if (tab.startingCast) await tab.startingCast
    if (!tab.cdp || tab.stopped || tab.visible !== visible || Boolean(tab.casting) === visible)
      return
    if (!visible) {
      await tab.cdp.send('Page.stopScreencast')
      tab.casting = false
      return
    }
    const cdp = tab.cdp
    const start = async (): Promise<void> => {
      await tab.page?.bringToFront()
      if (!tab.visible || tab.stopped) return
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 86, everyNthFrame: 1 })
      tab.casting = true
      // A compositor snapshot can stall during navigation. It must never
      // own the input queue or prevent the next socket from attaching.
      void this.frame(tab)
    }
    tab.startingCast = start().finally(() => {
      tab.startingCast = undefined
    })
    await tab.startingCast
  }
  private async frame(tab: Tab): Promise<void> {
    if (!tab.cdp || !tab.visible || tab.stopped) return
    if (!tab.child && tab.page?.url() === 'about:blank') return
    // Each load and each new cast needs its own frame even if an earlier
    // compositor request is still pending. Only send the latest result.
    const capture = Symbol()
    tab.capture = capture
    const link = tab.link
    try {
      const shot = await tab.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 86 })
      if (
        shot &&
        tab.capture === capture &&
        link === tab.link &&
        connected(link) &&
        tab.visible &&
        !tab.stopped &&
        link.socket.bufferedAmount < 2097152
      )
        link.socket.send(Buffer.from(shot.data, 'base64'))
    } catch (error) {
      if (!tab.stopped) log.debug('Browser snapshot interrupted', diagnosticErrorFields(error))
    }
  }
  private async open(tab: Tab, input: Attach): Promise<void> {
    const context = await this.profiles.context(tab.profile)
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
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      // A previous compositor may never answer, or answer after the new load.
      tab.capture = undefined
      // A redirect or browser-managed document may skip request routing. Never
      // publish it to the client if Chromium could not cancel the navigation.
      const url = frame.url()
      if (
        url !== chromiumErrorPage &&
        !browserAddress(url) &&
        !(tab.child && url === 'about:blank')
      ) {
        fail(tab)
        this.dispose(tab)
        return
      }
      void this.history(tab).catch(() => {})
    })
    page.on('popup', (child) => {
      if (
        tab.stopped ||
        (child.url() !== 'about:blank' && !browserAddress(child.url())) ||
        !connected(tab.link) ||
        this.tabs.size >= 32 ||
        [...this.tabs.values()].filter((t) => t.principal === tab.principal).length >= 12
      ) {
        void child.close().catch(() => {})
        return
      }
      const local = tab.origin && child.url().startsWith(tab.origin + '/')
      if (tab.origin && !local && child.url() !== 'about:blank') {
        // The application profile held this GET without contacting the site.
        // Open it once as a regular web tab so the site can use its own forms.
        void child.close().catch(() => {})
        emit(tab, { type: 'new-tab', url: child.url(), background: !!tab.background })
        return
      }
      const id = randomUUID()
      const key = JSON.stringify([tab.principal, tab.client, id])
      const pageTab: Tab = {
        resource: local || child.url() === 'about:blank' ? tab.resource : undefined,
        pendingPopup: local ? child.url() : undefined,
        key,
        principal: tab.principal,
        profile: tab.profile,
        client: tab.client,
        child: true,
        ready: Promise.resolve(),
        visible: false,
        stopped: false
      }
      this.tabs.set(key, pageTab)
      pageTab.timer = setTimeout(() => this.dispose(pageTab), browserReconnectMs)
      pageTab.ready = this.bindPage(pageTab, { ...input, id, child: true }, child)
        .then(() => {
          if (pageTab.stopped || child.isClosed() || tab.stopped) return
          emit(tab, {
            type: 'new-tab',
            child: id,
            url: local ? '' : (browserAddress(child.url())?.href ?? ''),
            background: !!tab.background
          })
        })
        .catch(() => this.dispose(pageTab))
    })
    await page.setViewportSize({ width: input.width, height: input.height })
    const cdp = (tab.cdp = await context.newCDPSession(page))
    tab.navigation = new HostedNavigation(cdp)
    await tab.navigation.start()
    await cdp.send('Page.enable')
    await captureMedia(
      cdp,
      tab,
      () => connected(tab.link) && tab.link.socket.bufferedAmount <= 524288,
      (event) => emit(tab, event)
    )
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
    page.on('crash', () => fail(tab, 'unavailable'))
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
    let activeDownloads = 0
    page.on('download', (download) => {
      const id = randomUUID()
      const receiver = tab.link
      const attached = (): boolean => !tab.stopped && tab.link === receiver && connected(receiver)
      const cancel = (): void => {
        void download.cancel().catch(() => {})
      }
      if (!receiver || !attached() || activeDownloads >= 4) {
        cancel()
        if (attached()) emit(tab, { type: 'download-failed', id })
        return
      }
      activeDownloads++
      receiver.socket.once('close', cancel)
      void (async () => {
        let size = 0
        const stream = await download.createReadStream()
        if (!attached()) throw new Error('Download disconnected')
        emit(tab, { type: 'download', id, name: download.suggestedFilename() })
        for await (const chunk of stream) {
          size += chunk.length
          if (size > 512 * 1024 ** 2) throw new Error('Download too large')
          if (!attached()) throw new Error('Download disconnected')
          while (connected(tab.link) && tab.link.socket.bufferedAmount > 2097152)
            await new Promise((resolve) => setTimeout(resolve, 25))
          if (!attached()) throw new Error('Download disconnected')
          emit(tab, { type: 'chunk', id, data: Buffer.from(chunk).toString('base64') })
        }
        if (await download.failure()) throw new Error('Download interrupted')
        if (attached()) emit(tab, { type: 'complete', id })
      })()
        .catch((error) => {
          cancel()
          log.debug('Download interrupted', diagnosticErrorFields(error))
          if (attached()) emit(tab, { type: 'download-failed', id })
        })
        .finally(() => {
          activeDownloads--
          receiver.socket.off('close', cancel)
          return download.delete().catch(() => {})
        })
    })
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
              {
                origin,
                resourceId: document.id,
                applicationId: id,
                introduction: Boolean(document.application.introduction)
              },
              (request) => this.preview!(request, tab.principal !== 'local')
            )
            if (result.status === 404)
              emit(tab, { type: 'missing-resource', path: new URL(target).pathname.slice(1, 4097) })
            if (!(await this.responses.fulfill(route, result)))
              emit(tab, { type: 'resource-too-large' })
            return
          } catch {
            return route.abort()
          }
        }
        // Keep the application mounted. Only a validated GET can be opened
        // in the online profile, never a replay of a form submission.
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          if (request.method() === 'GET' && browserAddress(target)) {
            if (tab.child) emit(tab, { type: 'new-tab', url: target, background: false })
            else emit(tab, { type: 'open-web', url: target })
          }
          return route.abort('aborted')
        }
        await route.fallback()
      })
    }
    if (tab.child) {
      if (!tab.pendingPopup) await tab.navigation.adopt(page)
      return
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
          await page.evaluate(
            ({ origin, chunk }) => {
              // Recheck after navigation. '/' targets the sandbox's own opaque origin.
              if (location.href.startsWith(origin + '/')) window.postMessage(chunk, '/')
            },
            { origin: tab.origin, chunk: input }
          )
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
        await this.cast(tab, input.value)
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
        if (
          !(await this.maintenance.waitForRelease(page, origin)) ||
          tab.stopped ||
          !connected(tab.link) ||
          tab.resource ||
          !(await tab.navigation?.canReload()) ||
          browserAddress(page.url())?.origin !== origin
        ) {
          emit(tab, { type: 'clear-failed' })
          return
        }
        try {
          await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
          try {
            if (
              tab.stopped ||
              !connected(tab.link) ||
              browserAddress(page.url())?.origin !== origin ||
              this.maintenance.inUse(page, origin)
            )
              throw Error('Site changed during maintenance')
            await clearSiteStorage(cdp, origin, 'page')
          } finally {
            await cdp.send('Page.setWebLifecycleState', { state: 'active' })
          }
          if (browserAddress(page.url())?.origin === origin && (await tab.navigation?.canReload()))
            await page.reload({ waitUntil: 'commit' })
        } catch (error) {
          log.warn('Could not clear the active site', diagnosticErrorFields(error))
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
