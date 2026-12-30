import type { BrowserContext, Cookie, Request } from 'playwright-core'
import { createHash } from 'node:crypto'
import { access, constants, realpath, stat, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { delimiter, isAbsolute, join } from 'node:path'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { addressLimit, browserAddress } from '../../shared/browser-navigation'
import { compactBrowserId } from '../../shared/source-preview'

const log = createLogger('web-service:hosted-profiles')

export const applicationProfile = (principal: string, app: string): string =>
  'application:' + app + ':' + principal

// Also recognize the former shared application profile during remote revocation.
const profileOwner = (profile: string): string =>
  profile.replace(/^application:(?:[a-f0-9]{64}:)?/, '')

const profilePath = (root: string, principal: string): string => {
  const id = createHash('sha256').update(principal).digest('hex')
  return process.platform === 'win32' && principal.startsWith('application:')
    ? join(root, 'bp', compactBrowserId(id))
    : join(root, 'browser-profiles', id)
}

type BrowserCandidate = { name: string; channel?: string; path?: string }

function* browserCandidates(): Generator<BrowserCandidate> {
  // Use the pinned driver's registry, as Film does, including shell-only installs.
  const { registry } = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
    .registry as {
    registry: { findExecutable(name: string): { executablePath(): string | undefined } }
  }
  for (const name of ['chrome', 'msedge', 'chromium-headless-shell', 'chromium']) {
    yield {
      name,
      channel: name === 'chromium-headless-shell' ? undefined : name,
      path: registry.findExecutable(name).executablePath()
    }
  }
  const paths = new Set<string>()
  const add = (path: string): void => {
    if (!paths.has(path)) paths.add(path)
  }
  if (process.platform === 'linux') {
    add('/usr/bin/chromium')
    add('/usr/bin/chromium-browser')
    add('/snap/bin/chromium')
  } else if (process.platform === 'darwin') {
    add('/Applications/Chromium.app/Contents/MacOS/Chromium')
  }
  const names =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue
    for (const name of names) add(join(directory, name))
  }
  for (const path of paths) yield { name: `system:${path}`, path }
}

function isTopLevelNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false
  try {
    return !request.frame().parentFrame()
  } catch {
    // The first request of a popup precedes its Page and sometimes even its Frame.
    return true
  }
}

async function guardNavigation(profile: BrowserContext): Promise<void> {
  await profile.route(
    (url) => !browserAddress(url.href),
    (route) =>
      isTopLevelNavigation(route.request()) ? route.abort('blockedbyclient') : route.continue()
  )
  // Chromium handles non-network documents (e.g. about:blank) without a route.
  // Initial blank popup creation is not a navigation. Preserve downloads as well.
  await profile.addInitScript((limit) => {
    if (window !== top) return
    const { navigation } = window as Window & { navigation?: EventTarget }
    navigation?.addEventListener('navigate', (event) => {
      const { destination, downloadRequest } = event as Event & {
        destination: { url: string }
        downloadRequest: string | null
      }
      if (!event.cancelable || downloadRequest != null) return
      const url = new URL(destination.url)
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username ||
        url.password ||
        url.href.length > limit
      )
        event.preventDefault()
    })
  }, addressLimit)
}

async function launch(root: string, principal: string): Promise<BrowserContext> {
  let lastFailure: { candidate: string; error: unknown } | undefined
  const attempted = new Set<string>()
  for (const { name, channel, path } of browserCandidates()) {
    if (!path || !isAbsolute(path)) continue
    let executablePath: string
    try {
      // Chromium on macOS resolves its ICU data relative to the launch path.
      executablePath = await realpath(path)
      if (!(await stat(executablePath)).isFile()) continue
      await access(executablePath, constants.X_OK)
    } catch {
      // A candidate that is absent or not executable is not a launch failure.
      // Keep probing so the final error can distinguish no installation from a
      // browser that was found but could not start.
      continue
    }
    if (attempted.has(executablePath)) continue
    attempted.add(executablePath)
    let profile: BrowserContext | undefined
    try {
      const { chromium } = await import('playwright-core')
      profile = await chromium.launchPersistentContext(profilePath(root, principal), {
        channel,
        executablePath,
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
      const isEdge = channel === 'msedge' || /(?:msedge|microsoft[- ]edge)/i.test(executablePath)
      const keepAlive =
        isEdge && !principal.startsWith('application:')
          ? (startup.find((page) => page.url() === 'about:blank') ?? (await profile.newPage()))
          : undefined
      // Do not restore pages left behind by an unclean process exit.
      for (const page of startup) if (page !== keepAlive) await page.close()
      if (principal.startsWith('application:')) {
        // The first popup request precedes Playwright's popup event, so it
        // has no trusted opener yet. Page routes take precedence once bound.
        await profile.route(
          (url) => Boolean(browserAddress(url.href)),
          (route) => {
            const request = route.request()
            const url = new URL(request.url())
            if (url.protocol !== 'https:' || !url.hostname.endsWith('.invalid')) {
              if (request.method() !== 'GET' && isTopLevelNavigation(request))
                return route.abort('aborted')
              return route.continue()
            }
            if (!request.isNavigationRequest() || request.method() !== 'GET') return route.abort()
            return route.fulfill({
              contentType: 'text/html',
              headers: { 'cache-control': 'no-store', 'content-security-policy': 'sandbox' },
              body: '<!doctype html>'
            })
          }
        )
      }
      await guardNavigation(profile)
      return profile
    } catch (error) {
      lastFailure = { candidate: name, error }
      await profile?.close().catch(() => {})
    }
  }
  if (lastFailure) {
    log.warn('No supported browser could be started', {
      candidate: lastFailure.candidate,
      ...diagnosticErrorFields(lastFailure.error)
    })
  } else log.warn('No supported browser installation was detected')
  throw new Error('Browser unavailable')
}

export class HostedProfiles {
  private readonly profiles = new Map<string, Promise<BrowserContext>>()
  private closed = false
  constructor(private root: string) {}
  // A paused site can outlive the idle Chromium process. Keep only session
  // cookies in memory, per online principal. Chromium owns persistent cookies.
  private readonly sessionCookies = new Map<string, Cookie[]>()
  private readonly idle = new Map<string, NodeJS.Timeout>()
  private readonly closing = new Map<string, Promise<void>>()
  // Keep remote directories revocable after their idle Chromium process has exited.
  private readonly remoteApplications = new Set<string>()
  async exists(key: string): Promise<boolean> {
    if (this.profiles.has(key)) return true
    try {
      return (await stat(profilePath(this.root, key))).isDirectory()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  async applicationCaches(principal: string, apps: string[]): Promise<Set<string>> {
    const keys = new Set<string>()
    for (const key of this.profiles.keys()) {
      if (!this.idle.has(key) && key.startsWith('application:') && profileOwner(key) === principal)
        keys.add(key)
    }
    for (const app of new Set(apps)) {
      const key = applicationProfile(principal, app)
      if (await this.exists(key)) keys.add(key)
    }
    return keys
  }
  context(principal: string): Promise<BrowserContext> {
    if (this.closed) throw Error('Browser closed')
    if (principal.startsWith('application:') && profileOwner(principal).startsWith('remote:'))
      this.remoteApplications.add(principal)
    clearTimeout(this.idle.get(principal))
    this.idle.delete(principal)
    let profile = this.profiles.get(principal)
    if (!profile) {
      profile = Promise.resolve(this.closing.get(principal)).then(async () => {
        const current = (): boolean => !this.closed && this.profiles.get(principal) === profile
        if (!current()) throw Error('Browser closed')
        const ctx = await launch(this.root, principal)
        if (!current()) {
          await ctx.close()
          throw Error('Browser closed')
        }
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
          if (!current()) {
            await ctx.close()
            throw Error('Browser closed')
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

  revoke(principalId?: string): void {
    const keys = new Set([
      ...this.remoteApplications,
      ...this.sessionCookies.keys(),
      ...this.idle.keys(),
      ...this.closing.keys(),
      ...this.profiles.keys()
    ])
    if (principalId) {
      keys.add('remote:' + principalId)
      keys.add('application:remote:' + principalId)
    }
    for (const principal of keys) {
      const owner = profileOwner(principal)
      if (!owner.startsWith('remote:') || (principalId && owner !== 'remote:' + principalId))
        continue
      clearTimeout(this.idle.get(principal))
      this.idle.delete(principal)
      this.sessionCookies.delete(principal)
      this.remoteApplications.delete(principal)
      const profile = this.profiles.get(principal)
      this.profiles.delete(principal)
      const closing = Promise.allSettled([
        this.closing.get(principal),
        profile?.then((ctx) => ctx.close())
      ])
        .then(() =>
          rm(profilePath(this.root, principal), { recursive: true, force: true, maxRetries: 3 })
        )
        .catch((error) =>
          log.warn('Could not remove revoked browser profile', diagnosticErrorFields(error))
        )
        .finally(() => {
          if (this.closing.get(principal) === closing) this.closing.delete(principal)
        })
      this.closing.set(principal, closing)
    }
  }
  scheduleClose(principal: string): void {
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
          .finally(() => {
            if (this.closing.get(principal) === closing) this.closing.delete(principal)
          })
        this.closing.set(principal, closing)
      }, 1000)
    )
  }
  async close(): Promise<void> {
    this.closed = true
    this.revoke()
    this.sessionCookies.clear()
    for (const timer of this.idle.values()) clearTimeout(timer)
    await Promise.allSettled(this.closing.values())
    const profiles = [...this.profiles.values()]
    await Promise.allSettled(profiles.map(async (p) => (await p).close()))
  }
}
