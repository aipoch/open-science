import { create } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type {
  PreviewFileItem,
  PreviewItem,
  PreviewSourceItem
} from '@/stores/preview-workbench-contract'
import type { BrowserTab } from '../../../../../shared/browser-navigation'
import { browserAddress, replayableAddress } from '../../../../../shared/browser-navigation'

export type BrowserPlace = {
  key: string
  file?: PreviewFileItem
  applicationId?: string
  pagePath?: string
  sessionId?: string
  title: string
  url?: string
  projectId?: string
  time: number
}
export type BrowserLibrary = {
  history: BrowserPlace[]
  bookmarks: BrowserPlace[]
  closed: BrowserPlace[]
  applications: BrowserPlace[]
  sites: BrowserPlace[]
  restore: boolean
  zoom: number
  linkTarget: 'tab' | 'external'
  download: 'ask' | 'save'
}
const key = 'open-science-browser-library-v1'
function decodeLibrary(raw: string | null): BrowserLibrary {
  const initial: BrowserLibrary = {
    history: [],
    bookmarks: [],
    closed: [],
    applications: [],
    sites: [],
    restore: true,
    zoom: 100,
    linkTarget: 'tab',
    download:
      typeof document !== 'undefined' && document.documentElement.dataset.browserClient
        ? 'save'
        : 'ask'
  }
  try {
    const data = JSON.parse(raw ?? 'null')
    if (data) {
      for (const group of ['history', 'bookmarks', 'closed', 'applications', 'sites'] as const)
        if (Array.isArray(data[group]))
          initial[group] = data[group].filter(
            (p: BrowserPlace) =>
              p &&
              typeof p.key === 'string' &&
              typeof p.title === 'string' &&
              (!p.url || onlinePlace(p.url, p.title, p.projectId, 'GET')?.url === p.url)
          )
      initial.restore = data.restore !== false
      if (Number.isInteger(data.zoom) && data.zoom >= 50 && data.zoom <= 200)
        initial.zoom = data.zoom
      if (data.linkTarget === 'external') initial.linkTarget = 'external'
      if (data.download === 'save' || data.download === 'ask') initial.download = data.download
    }
  } catch {
    /* Private or unavailable storage. */
  }
  return initial
}
const library = createStore<BrowserLibrary>(() => decodeLibrary(null))
let snapshot: string | null | undefined
let listening = 0
function refreshLibrary(): BrowserLibrary {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(key)
  } catch {
    /* Private storage. */
  }
  if (snapshot !== raw) {
    snapshot = raw
    library.setState(decodeLibrary(raw), true)
  }
  return library.getState()
}
export function readBrowserLibrary(): BrowserLibrary {
  return listening ? library.getState() : refreshLibrary()
}
export const useDownloadSyncFailed = create<boolean>(() => false)
let downloadMode: BrowserLibrary['download'] | undefined
function syncDownloads(mode: BrowserLibrary['download']): void {
  if (
    document.documentElement.dataset.browserClient ||
    !window.api?.sourcePreview?.data ||
    mode === downloadMode
  )
    return
  downloadMode = mode
  void window.api.sourcePreview
    .data({ type: 'data', action: 'downloads', mode })
    .then((result) => {
      if (result.error) throw Error()
      if (downloadMode === mode) useDownloadSyncFailed.setState(false)
    })
    .catch(() => {
      if (downloadMode === mode) {
        downloadMode = undefined
        useDownloadSyncFailed.setState(true)
      }
    })
}
function onStorage(event: StorageEvent): void {
  if (event.key === key || event.key === null) syncDownloads(refreshLibrary().download)
}
export function subscribeBrowserLibrary(listener: (state: BrowserLibrary) => void): () => void {
  if (listening++ === 0) {
    window.addEventListener('storage', onStorage)
    syncDownloads(refreshLibrary().download)
  }
  const stop = library.subscribe(listener)
  return () => {
    stop()
    if (--listening === 0) {
      window.removeEventListener('storage', onStorage)
      downloadMode = undefined
    }
  }
}
export function updateBrowserLibrary(update: (state: BrowserLibrary) => BrowserLibrary): boolean {
  try {
    const updated = update(refreshLibrary())
    const raw = JSON.stringify(updated)
    localStorage.setItem(key, raw)
    if (!updated.restore)
      for (let n = localStorage.length - 1; n >= 0; n--) {
        const name = localStorage.key(n)
        if (name?.startsWith(key + ':tabs:')) localStorage.removeItem(name)
      }
    snapshot = raw
    library.setState(updated, true)
    if (listening) syncDownloads(updated.download)
    return true
  } catch {
    return false
  }
}
export function browserLocation(text: string): string | undefined {
  const value = text.trim()
  if (!value || /[\s\\]/.test(value)) return
  const location =
    browserAddress(value) ??
    (!value.includes('://') &&
    /^(?:localhost|\[[\da-f:]+\]|[^/:]+\.[^/:]+)(?::\d+)?(?:[/?#]|$)/i.test(value)
      ? browserAddress('https://' + value)
      : undefined)
  return location?.href
}
export function onlinePlace(
  url: string,
  title: string,
  projectId: string | undefined,
  method?: 'GET' | 'POST' | 'unknown'
): BrowserPlace | undefined {
  const href = replayableAddress({ kind: 'web', url, method: method ?? 'unknown' })
  if (href)
    return {
      key: JSON.stringify([projectId, href]),
      url: href,
      title: title.slice(0, 512),
      projectId,
      time: Date.now()
    }
  return
}

type Item = PreviewItem & { browser?: BrowserTab }
export function browserFileIdentity(item: PreviewFileItem): (string | undefined)[] {
  const { projectId, source = 'artifact', managedFileId, artifactId, path, sessionId } = item
  return source === 'packageAttachment'
    ? [projectId, source, sessionId, path]
    : [projectId, source, managedFileId ?? artifactId ?? path]
}
export function filePlace(item: PreviewFileItem, applicationId?: string): BrowserPlace | undefined {
  if (item.format !== 'html' || !item.path || !item.projectId || item.source === 'caseAttachment')
    return
  const {
    id,
    projectId,
    sessionId,
    source,
    path,
    title,
    name,
    managedFileId,
    artifactId,
    selectedVersionId,
    versionNumber,
    isPackageNote,
    mimeType,
    browserRootId,
    browserFiles,
    researchFilmDuration
  } = item
  const file: PreviewFileItem = {
    id,
    projectId,
    sessionId,
    type: 'file',
    format: 'html',
    title,
    name,
    path,
    source,
    managedFileId,
    artifactId,
    selectedVersionId,
    versionNumber,
    isPackageNote,
    mimeType,
    browserRootId,
    browserFiles,
    researchFilmDuration
  }
  return {
    key: JSON.stringify([...browserFileIdentity(item), selectedVersionId]),
    file,
    applicationId,
    title,
    projectId,
    sessionId,
    time: Date.now()
  }
}
function current(item: Item): BrowserPlace | undefined {
  const entry = item.browser?.current
  if (entry?.document.kind === 'web') {
    const place = onlinePlace(
      entry.document.url,
      entry.title || entry.document.url,
      item.projectId,
      entry.document.method
    )
    if (place) return { ...place, sessionId: item.sessionId }
  }
  if (item.type === 'file') return filePlace(item)
  return
}
// The site data index only needs origins. Clearing history must not leave a
// second copy of page paths, titles or searches in the site list.
export function recordVisit(place: BrowserPlace | undefined, url = place?.url): boolean {
  const origin = url && browserAddress(url)?.origin
  const site = origin
    ? { url: origin + '/', title: new URL(origin).host, key: origin, time: Date.now() }
    : undefined
  const sites = (all: BrowserPlace[]): BrowserPlace[] =>
    site ? [site, ...all.filter((p) => p.key !== site.key)] : all
  if (!place) return Boolean(site) && updateBrowserLibrary((s) => ({ ...s, sites: sites(s.sites) }))
  const local = place.applicationId && place.file?.source === 'local' && !place.file.browserRootId
  const sameFile = (p: BrowserPlace): boolean =>
    p.key === place.key || Boolean(local && p.applicationId === place.applicationId)
  return updateBrowserLibrary((s) => ({
    ...s,
    ...(place.applicationId
      ? { applications: [place, ...s.applications.filter((p) => !sameFile(p))] }
      : {}),
    sites: sites(s.sites),
    bookmarks: s.bookmarks.map((p) => (sameFile(p) ? { ...place, time: p.time } : p)),
    history: [{ ...place, time: Date.now() }, ...s.history.filter((p) => !sameFile(p))].slice(
      0,
      500
    )
  }))
}
// Index additional chapters and read-only introductions for data management.
// Never treat an internal path or an expired attachment handle as a reopen URL.
export function recordApplicationPage(
  applicationId: string,
  pagePath: string,
  title: string,
  projectId?: string
): boolean {
  const place = {
    key: JSON.stringify([applicationId, pagePath]),
    pagePath,
    title,
    applicationId,
    projectId,
    time: Date.now()
  }
  return updateBrowserLibrary((state) => ({
    ...state,
    applications: [place, ...state.applications.filter((p) => p.key !== place.key)]
  }))
}
export function rememberClosed(item: Item): void {
  const place = current(item)
  if (place)
    updateBrowserLibrary((s) => ({
      ...s,
      closed: [place, ...s.closed.filter((p) => p.key !== place.key)].slice(0, 50)
    }))
}
export function openPlace(
  place: BrowserPlace,
  projectId?: string
): PreviewSourceItem | PreviewFileItem | undefined {
  if (!place || (place.projectId && place.projectId !== projectId)) return
  if (place.file?.type === 'file' && place.file.projectId === projectId)
    return filePlace(place.file)?.file
  if (place.url && onlinePlace(place.url, place.title, projectId, 'GET'))
    return {
      id: 'browser:' + crypto.randomUUID(),
      type: 'source',
      projectId,
      sessionId: place.sessionId ?? '',
      title: place.title,
      url: place.url
    }
  return
}
// Server preview state can be shared with other clients. Store addresses only
// on the accessing device, and never persist a capability or child window ID.
const sessionKey = (project: string): string => key + ':tabs:' + project
export function saveBrowserSession(project: string, items: Item[], active?: string): void {
  try {
    let activeId: string | undefined
    const pages = items
      .flatMap((item) => {
        if (item.type !== 'source' || item.projectId !== project) return []
        const place =
          current(item) ??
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
      .slice(-30)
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
        const items: PreviewSourceItem[] = data.pages.slice(-30).flatMap((p: PreviewSourceItem) => {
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
