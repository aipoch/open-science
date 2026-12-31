import { randomUUID } from 'node:crypto'
import type { BrowserContext, CDPSession, Page } from 'playwright-core'
import { applicationData, siteBytes } from '../browser-data'
import type { BrowserDataRequest, BrowserDataResult } from '../../shared/browser-data'
import { browserAddress } from '../../shared/browser-navigation'
import { compactBrowserId } from '../../shared/source-preview'
import { applicationProfile, type HostedProfiles } from './hosted-profiles'

export const hostedOrigin = (id: string): string =>
  'https://' +
  (process.platform === 'win32' ? compactBrowserId(id) : id.slice(0, 32) + '.' + id.slice(32)) +
  '.invalid'
export async function clearSiteStorage(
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

function siteOwners(page: Page, origin: string): Page[] {
  return page
    .context()
    .pages()
    .filter(
      (other) =>
        other !== page &&
        !other.isClosed() &&
        other.frames().some((frame) => browserAddress(frame.url())?.origin === origin)
    )
}

// Inventory refreshes, other windows and destructive operations share a
// Chromium profile. Never publish a transient busy response as fresh usage.
export class HostedMaintenance {
  private readonly maintaining = new Set<string>()
  private readonly maintenanceQueue = new Map<string, Promise<void>>()
  constructor(
    private profiles: HostedProfiles,
    private release: (profile: string) => void,
    private readonly reconnectTimeout: (owner: Page) => number
  ) {}
  busy(profile: string): boolean {
    return this.maintaining.has(profile)
  }
  manage(
    principal: string,
    input: BrowserDataRequest,
    current: () => boolean
  ): Promise<BrowserDataResult> {
    const prior = this.maintenanceQueue.get(principal) ?? Promise.resolve()
    const result = prior.then(() => {
      if (!current()) throw Error('Browser maintenance was cancelled')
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
  // An unmounted view sends close immediately. An unexpectedly disconnected
  // page may still be reclaimed, so wait for its lease rather than killing it.
  async waitForRelease(page: Page, origin: string, pauseTimeout = 0): Promise<boolean> {
    const owners = siteOwners(page, origin)
    await Promise.all(
      owners.map(async (owner) => {
        const timeout = this.reconnectTimeout(owner) || pauseTimeout
        if (timeout) await owner.waitForEvent('close', { timeout }).catch(() => undefined)
      })
    )
    return !siteOwners(page, origin).length
  }
  inUse(page: Page, origin: string): boolean {
    return siteOwners(page, origin).length > 0
  }
  private async performMaintenance(
    principal: string,
    input: BrowserDataRequest,
    current: () => boolean
  ): Promise<BrowserDataResult> {
    if (input.action === 'downloads') throw Error('Downloads are managed by the Web client')
    const profile = 'app' in input ? applicationProfile(principal, input.app) : principal
    // A history entry from another device must not create an empty Chromium profile.
    if ('app' in input && !(await this.profiles.exists(profile))) return { tabs: [], bytes: 0 }
    if (!current()) throw Error('Browser maintenance was cancelled')
    this.maintaining.add(profile)
    try {
      const context = await this.profiles.context(profile)
      if (!current()) throw Error('Browser maintenance was cancelled')
      const page = await context.newPage()
      try {
        const cdp = await context.newCDPSession(page)
        if (input.action === 'cache') {
          await cdp.send('Network.clearBrowserCache')
          // Open persisted profiles sequentially to bound simultaneous browser launches.
          for (const key of await this.profiles.applicationCaches(principal, input.apps)) {
            if (!current()) throw Error('Browser maintenance was cancelled')
            this.maintaining.add(key)
            try {
              const app = await this.profiles.context(key)
              const probe = await app.newPage()
              try {
                if (!current()) throw Error('Browser maintenance was cancelled')
                await (await app.newCDPSession(probe)).send('Network.clearBrowserCache')
              } finally {
                await probe.close().catch(() => undefined)
              }
            } finally {
              this.maintaining.delete(key)
              this.release(key)
            }
          }
          return { tabs: [] }
        }
        const origin = 'app' in input ? hostedOrigin(input.app) : input.site
        const findOwners = (): Page[] => siteOwners(page, origin)
        const owners = findOwners()
        if (input.action !== 'inspect' && !(await this.waitForRelease(page, origin, 3000)))
          return { tabs: [], error: 'busy' }
        const tabs = await Promise.all(
          owners.filter((p) => !p.isClosed()).map((p) => p.title().catch(() => ''))
        )
        if (!current()) throw Error('Browser maintenance was cancelled')
        const openProbe = async (): Promise<void> => {
          await cdp.send('Network.setBypassServiceWorker', { bypass: true })
          const url = origin + '/' + randomUUID()
          await page.route('**/*', (r) =>
            r.request().url() === url
              ? r.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
              : r.abort()
          )
          await page.goto(url)
          if (!current() || page.url() !== url) throw Error('Maintenance probe navigation changed')
          if (input.action !== 'inspect' && findOwners().length)
            throw Error('Browser data is in use')
        }
        if ('site' in input) {
          const domain = new URL(origin).hostname.toLowerCase()
          const cookies = async (): ReturnType<BrowserContext['cookies']> =>
            (await context.cookies()).filter(
              (c) => c.domain.replace(/^\./, '').toLowerCase() === domain
            )
          if (input.action === 'cookies') {
            if (findOwners().length) return { tabs: [], error: 'busy' }
            const domains = new Set((await cookies()).map((cookie) => cookie.domain))
            for (const exact of domains) await context.clearCookies({ domain: exact })
          }
          if (input.action === 'clear') {
            await openProbe()
            await clearSiteStorage(cdp, origin, 'settings')
          }
          const count = (await cookies()).length
          const { usage } = await cdp.send('Storage.getUsageAndQuota', { origin })
          if ((input.action === 'clear' && usage) || (input.action === 'cookies' && count))
            throw Error('Browser data remains after clearing')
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
              await session.detach().catch(() => undefined)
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
        await page.close().catch(() => undefined)
      }
    } finally {
      this.maintaining.delete(profile)
      this.release(profile)
    }
  }
}
