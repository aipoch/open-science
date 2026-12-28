import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PreviewFileItem, PreviewSourceItem } from '@/stores/preview-workbench-contract'
import { browserAddress } from '../../../../../shared/browser-navigation'
import { type BrowserPlace, onlinePlace, filePlace } from './browser-places'
import { recordApplicationPage, recordVisit } from './browser-library'
import type { Context, Engine } from './use-browser-branches'

export function useBrowserVisits({
  active,
  activeTab,
  current,
  applicationId,
  origin,
  file,
  item,
  online
}: {
  active: Engine
  activeTab: boolean
  current: Context
  applicationId?: string
  origin: string
  file: boolean
  item: PreviewFileItem | PreviewSourceItem
  online?: string
}): { place?: BrowserPlace; failed: boolean; retry: () => void } {
  const entry = current.history?.entries[current.history.index]
  const [failedEntry, setFailedEntry] = useState<typeof entry>()
  const place = useMemo(() => {
    if (online) {
      const safe = onlinePlace(online, entry?.title || online, item.projectId, entry?.method)
      if (safe) return { ...safe, sessionId: item.sessionId }
    }
    if (file && applicationId && item.type === 'file') return filePlace(item, applicationId)
    return
  }, [online, entry, item, file, applicationId])

  const last = useRef<string | undefined>(undefined)
  const visit = useCallback(() => {
    // A paused guest still has its old history. Only a fresh commit can
    // register it again after maintenance removed the application's data.
    if (current.paused || !entry) {
      last.current = undefined
      return
    }
    if (!activeTab) return
    const chapter =
      active === 'file' && !place && entry.url.startsWith(origin + '/') ? applicationId : undefined
    const key = chapter ? entry.url : (place?.key ?? browserAddress(entry.url)?.origin)
    if (!key || key === last.current) return
    const saved = chapter
      ? recordApplicationPage(
          chapter,
          new URL(entry.url).pathname.slice(1),
          entry.title || item.title,
          item.projectId
        )
      : recordVisit(place, entry.url)
    last.current = saved ? key : undefined
    queueMicrotask(() => setFailedEntry(saved ? undefined : entry))
  }, [
    active,
    activeTab,
    current.paused,
    entry,
    place,
    applicationId,
    origin,
    item.title,
    item.projectId
  ])
  useEffect(visit, [visit])
  return { place, failed: !!entry && !current.paused && failedEntry === entry, retry: visit }
}
