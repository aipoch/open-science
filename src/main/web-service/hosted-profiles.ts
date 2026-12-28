import type { BrowserContext, Cookie } from 'playwright-core'
import { createHash } from 'node:crypto'
import { access, constants, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, isAbsolute, join } from 'node:path'
import { compactBrowserId } from '../../shared/source-preview'

const profilePath = (root: string, principal: string): string => {
  const id = createHash('sha256').update(principal).digest('hex')
  return process.platform === 'win32' && principal.startsWith('application:')
    ? join(root, 'bp', compactBrowserId(id))
    : join(root, 'browser-profiles', id)
}

// Only the host operator can pin a binary. A broken pin must not silently
// switch profiles to another installation. Discovery never installs anything.
function* browserCandidates(): Generator<{ channel?: string; path?: string }> {
  const configured = process.env.OPEN_SCIENCE_BROWSER_EXECUTABLE
  if (configured !== undefined) {
    yield { path: configured }
    return
  }
  // Use the pinned driver's registry, as Film does, including shell-only installs.
  const { registry } = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
    .registry as {
    registry: { findExecutable(name: string): { executablePath(): string | undefined } }
  }
  for (const name of ['chrome', 'msedge', 'chromium-headless-shell', 'chromium']) {
    yield {
      channel: name === 'chromium-headless-shell' ? undefined : name,
      path: registry.findExecutable(name).executablePath()
    }
  }
}

async function launch(root: string, principal: string): Promise<BrowserContext> {
  for (const { channel, path } of browserCandidates()) {
    if (!path || !isAbsolute(path)) continue
    let profile: BrowserContext | undefined
    try {
      // Chromium on macOS resolves its ICU data relative to the launch path.
      const executablePath = await realpath(path)
      if (!(await stat(executablePath)).isFile()) continue
      await access(executablePath, constants.X_OK)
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
      const isEdge =
        channel === 'msedge' || /^(msedge(\.exe)?|Microsoft Edge)$/i.test(basename(executablePath))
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
          (url) => url.protocol === 'https:' && url.hostname.endsWith('.invalid'),
          (route) => {
            const request = route.request()
            if (!request.isNavigationRequest() || request.method() !== 'GET') return route.abort()
            return route.fulfill({
              contentType: 'text/html',
              headers: { 'cache-control': 'no-store', 'content-security-policy': 'sandbox' },
              body: '<!doctype html>'
            })
          }
        )
      }
      return profile
    } catch {
      await profile?.close().catch(() => {})
    }
  }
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
  context(principal: string): Promise<BrowserContext> {
    if (this.closed) throw Error('Browser closed')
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

  revoke(principalId?: string): void {
    for (const principal of this.sessionCookies.keys())
      if (principal !== 'local' && (!principalId || principal === 'remote:' + principalId))
        this.sessionCookies.delete(principal)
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
          .finally(() => this.closing.delete(principal))
        this.closing.set(principal, closing)
      }, 1000)
    )
  }
  async close(): Promise<void> {
    this.closed = true
    this.sessionCookies.clear()
    for (const timer of this.idle.values()) clearTimeout(timer)
    await Promise.allSettled(this.closing.values())
    const profiles = [...this.profiles.values()]
    await Promise.allSettled(profiles.map(async (p) => (await p).close()))
  }
}
