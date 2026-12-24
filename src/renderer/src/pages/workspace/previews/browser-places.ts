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

export type BrowserItem = PreviewItem & { browser?: BrowserTab }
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
export function currentPlace(item: BrowserItem): BrowserPlace | undefined {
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
