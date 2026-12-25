import type { PreviewSourceItem } from '@/stores/preview-workbench-contract'
import { currentPlace, onlinePlace, type BrowserItem } from './browser-places'
import { readBrowserLibrary, libraryKey } from './browser-library'

// Server preview state can be shared with other clients. Store addresses only
// on the accessing device, and never persist a capability or child window ID.
const maxPages = 30
const sessionKey = (project: string): string => libraryKey + ':tabs:' + project
export function saveBrowserSession(project: string, items: BrowserItem[], active?: string): void {
  try {
    let activeId: string | undefined
    const candidates = items.flatMap((item) => {
      if (item.type !== 'source' || item.projectId !== project) return []
      const place =
        currentPlace(item) ??
        (item.restored && !item.browser?.current
          ? onlinePlace(item.url, item.title, project, 'GET')
          : undefined)
      if (!place?.url) return []
      const id = /^[a-z0-9_-]+(?::[a-z0-9_-]+)?$/i.test(item.id)
        ? item.id
        : 'browser:' + crypto.randomUUID()
      if (item.id === active) activeId = id
      return [{ id, sessionId: item.sessionId, url: place.url, title: place.title }]
    })
    const pages = candidates.slice(-maxPages)
    if (activeId && !pages.some((p) => p.id === activeId)) {
      const activePage = candidates.find((p) => p.id === activeId)
      if (activePage) pages[0] = activePage
    }
    if (!pages.length || !readBrowserLibrary().restore) localStorage.removeItem(sessionKey(project))
    else localStorage.setItem(sessionKey(project), JSON.stringify({ pages, active: activeId }))
  } catch {
    /* A private browsing session can deny persistence. */
  }
}
export function readBrowserSession(project: string): {
  items: PreviewSourceItem[]
  activeItemId?: string
} {
  try {
    if (readBrowserLibrary().restore) {
      const data = JSON.parse(localStorage.getItem(sessionKey(project)) ?? 'null')
      if (Array.isArray(data?.pages)) {
        const items: PreviewSourceItem[] = data.pages
          .slice(-maxPages)
          .flatMap((p: PreviewSourceItem) => {
            if (
              !p ||
              ![p.url, p.title, p.id, p.sessionId].every((v) => typeof v === 'string') ||
              !onlinePlace(p.url, p.title, project, 'GET')
            )
              return []
            return [
              {
                type: 'source',
                id: p.id,
                url: p.url,
                title: p.title,
                sessionId: p.sessionId,
                projectId: project,
                restored: true
              }
            ]
          })
        return {
          items,
          activeItemId: items.some((i) => i.id === data.active) ? data.active : undefined
        }
      }
    }
  } catch {
    /* A corrupt snapshot should not prevent restoring project files. */
  }
  return { items: [] }
}
