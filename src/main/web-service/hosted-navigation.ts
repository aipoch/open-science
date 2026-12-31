import type { CDPSession, Page } from 'playwright-core'
type Method = 'GET' | 'POST' | 'unknown'
const methodOf = (value: string): Method =>
  value === 'GET' || value === 'POST' ? value : 'unknown'

// Downloads and aborted requests have loaders too. Only the main frame's
// committed loader can supply a method to history, hash changes or reload.
export class HostedNavigation {
  private readonly methods = new Map<string, Method>()
  private revision = 0
  constructor(private cdp: CDPSession) {}
  async start(): Promise<void> {
    const {
      frameTree: { frame }
    } = await this.cdp.send('Page.getFrameTree')
    this.cdp.on('Network.requestWillBeSent', ({ type, frameId, loaderId, request }) => {
      if (type !== 'Document' || frameId !== frame.id || !loaderId) return
      this.methods.set(loaderId, methodOf(request.method))
      if (this.methods.size > 128) this.methods.delete(this.methods.keys().next().value!)
    })
    await this.cdp.send('Network.enable')
  }
  async adopt(page: Page): Promise<void> {
    // Popups can finish before CDP attaches. Avoid guessing for ambiguous
    // requests, downloads and documents written into about:blank.
    const {
      frameTree: { frame }
    } = await this.cdp.send('Page.getFrameTree')
    if (!frame.loaderId || frame.unreachableUrl || this.methods.has(frame.loaderId)) return
    const requests = (await page.requests()).filter(
      (r) =>
        r.isNavigationRequest() &&
        r.frame() === page.mainFrame() &&
        r.url() === frame.url.split('#')[0] &&
        !r.failure()
    )
    if (requests.length === 1) this.methods.set(frame.loaderId, methodOf(requests[0].method()))
  }
  async canReload(): Promise<boolean> {
    const {
      frameTree: { frame }
    } = await this.cdp.send('Page.getFrameTree')
    return !frame.unreachableUrl && this.methods.get(frame.loaderId) === 'GET'
  }
  async snapshot(): Promise<
    | {
        snapshot: { currentIndex: number; entries: { id: number; url: string; title: string }[] }
        failed: boolean
        method?: Method
      }
    | undefined
  > {
    const revision = ++this.revision
    const [snapshot, tree] = await Promise.all([
      this.cdp.send('Page.getNavigationHistory'),
      this.cdp.send('Page.getFrameTree')
    ])
    if (!snapshot || revision !== this.revision) return
    const { loaderId, unreachableUrl } = tree.frameTree.frame
    return {
      snapshot,
      failed: Boolean(unreachableUrl),
      method: unreachableUrl ? undefined : this.methods.get(loaderId)
    }
  }
}
