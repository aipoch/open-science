import { randomUUID } from 'node:crypto'
import type { BrowserContext, CDPSession } from 'playwright-core'
import { applicationData, siteBytes } from '../browser-data'
import type { BrowserDataRequest, BrowserDataResult } from '../../shared/browser-data'
import { browserAddress } from '../../shared/browser-navigation'
import { compactBrowserId } from '../../shared/source-preview'
import type { HostedProfiles } from './hosted-profiles'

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

// Inventory refreshes, other windows and destructive operations share a
// Chromium profile. Never publish a transient busy response as fresh usage.
export class HostedMaintenance {
  private readonly maintaining = new Set<string>()
  private readonly maintenanceQueue = new Map<string, Promise<void>>()
  constructor(
    private profiles: HostedProfiles,
    private release: (profile: string) => void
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
      if (!current()) throw Error()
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
      const context = await this.profiles.context(profile)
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
            const app = await this.profiles.context(apps)
            const probe = await app.newPage()
            try {
              await (await app.newCDPSession(probe)).send('Network.clearBrowserCache')
            } finally {
              await probe.close()
            }
          } finally {
            this.maintaining.delete(apps)
            this.release(apps)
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
          const domain = new URL(origin).hostname.toLowerCase()
          const cookies = async (): ReturnType<BrowserContext['cookies']> =>
            (await context.cookies()).filter(
              (c) => c.domain.replace(/^\./, '').toLowerCase() === domain
            )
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
      this.release(profile)
    }
  }
}
