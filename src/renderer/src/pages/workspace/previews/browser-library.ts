import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { browserAddress } from '../../../../../shared/browser-navigation'
import { type BrowserPlace, type BrowserItem, currentPlace, onlinePlace } from './browser-places'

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
export const libraryKey = 'open-science-browser-library-v1'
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
    raw = localStorage.getItem(libraryKey)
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
  if (event.key === libraryKey || event.key === null) syncDownloads(refreshLibrary().download)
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
export function useBrowserLibrary<T>(select: (state: BrowserLibrary) => T): T {
  return useSyncExternalStore(subscribeBrowserLibrary, () => select(readBrowserLibrary()))
}
export function updateBrowserLibrary(update: (state: BrowserLibrary) => BrowserLibrary): boolean {
  try {
    const previous = refreshLibrary()
    const updated = update(previous)
    if (previous.restore && !updated.restore)
      for (let n = localStorage.length - 1; n >= 0; n--) {
        const name = localStorage.key(n)
        if (name?.startsWith(libraryKey + ':tabs:')) localStorage.removeItem(name)
      }
    if (updated === previous) return true
    const raw = JSON.stringify(updated)
    localStorage.setItem(libraryKey, raw)
    snapshot = raw
    library.setState(updated, true)
    if (listening) syncDownloads(updated.download)
    return true
  } catch {
    return false
  }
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
  if (!place)
    return (
      !!site &&
      updateBrowserLibrary((s) =>
        s.sites[0]?.key === site.key ? s : { ...s, sites: sites(s.sites) }
      )
    )
  const local = place.applicationId && place.file?.source === 'local'
  const sameFile = (p: BrowserPlace): boolean =>
    p.key === place.key || Boolean(local && p.applicationId === place.applicationId)
  return updateBrowserLibrary((s) => ({
    ...s,
    ...(place.applicationId
      ? { applications: [place, ...s.applications.filter((p) => !sameFile(p))] }
      : {}),
    sites: sites(s.sites),
    bookmarks: s.bookmarks.some(sameFile)
      ? s.bookmarks.map((p) => (sameFile(p) ? { ...place, time: p.time } : p))
      : s.bookmarks,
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
    title: title.slice(0, 512),
    applicationId,
    projectId,
    time: Date.now()
  }
  return updateBrowserLibrary((state) => {
    const first = state.applications[0]
    if (first?.key === place.key && first.title === place.title && first.projectId === projectId)
      return state
    return {
      ...state,
      applications: [place, ...state.applications.filter((p) => p.key !== place.key)]
    }
  })
}
export function rememberClosed(item: BrowserItem): void {
  const place = currentPlace(item)
  if (place)
    updateBrowserLibrary((s) => ({
      ...s,
      closed: [place, ...s.closed.filter((p) => p.key !== place.key)].slice(0, 50)
    }))
}

export function removeBrowserPlace(
  group: 'history' | 'closed' | 'bookmarks',
  key: string
): boolean {
  return updateBrowserLibrary((state) => ({
    ...state,
    [group]: state[group].filter((p) => p.key !== key)
  }))
}

export function browserSuggestions(
  bookmarks: BrowserPlace[],
  history: BrowserPlace[],
  projectId: string | undefined,
  query: string
): BrowserPlace[] {
  const matches: BrowserPlace[] = []

  const seen = new Set<string>()

  for (const group of [bookmarks, history]) {
    for (const place of group) {
      if (!place.url || (place.projectId && place.projectId !== projectId) || seen.has(place.key))
        continue
      seen.add(place.key)
      if ((place.title + ' ' + place.url).toLowerCase().includes(query)) matches.push(place)
      if (matches.length === 6) break
    }
    if (matches.length === 6) break
  }
  return matches
}
