const SOURCE_PREVIEW_PARTITION = 'persist:open-science-source-preview-v1'
const SOURCE_PREVIEW_NAVIGATION_BLOCKED_CHANNEL = 'source-preview:navigation-blocked'
const SOURCE_PREVIEW_CONTEXT_MENU_CHANNEL = 'source-preview:context-menu'

type SourcePreviewNavigationBlocked = { guestId: number; url: string; navigationId: number }
type SourcePreviewContextMenuRequest = { guestId: number; x: number; y: number }

type SourcePreviewLoadBase = {
  navigationId: number
  sourceUrl: string
  currentUrl: string
}

type SourcePreviewLoadState =
  | (SourcePreviewLoadBase & { phase: 'loading' })
  | (SourcePreviewLoadBase & { phase: 'loaded' })
  | (SourcePreviewLoadBase & {
      phase: 'failed'
      failure: 'blocked' | 'certificate' | 'network' | 'process-gone' | 'navigation-blocked'
      errorCode?: number
      errorDescription?: string
    })

const parseHttpsSourceUrl = (value: string): URL | undefined => {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return undefined

    return url
  } catch {
    return undefined
  }
}

export {
  SOURCE_PREVIEW_PARTITION,
  SOURCE_PREVIEW_CONTEXT_MENU_CHANNEL,
  SOURCE_PREVIEW_NAVIGATION_BLOCKED_CHANNEL,
  parseHttpsSourceUrl
}
export type {
  SourcePreviewLoadState,
  SourcePreviewContextMenuRequest,
  SourcePreviewNavigationBlocked
}

export type SourceLinkMetadata = { title?: string; description?: string; imageUrl?: string }

export const BROWSER_DATA_CHANNEL = 'source-preview:data'
export const BROWSER_EVENT_CHANNEL = 'source-preview:browser'
export type FrameImageMessage = {
  type: 'package-image-request' | 'package-image-release'
  id: string
  requestId: number
}
export type BrowserGuestEvent = { guestId: number } & (
  | {
      type: 'history'
      index: number
      entries: { url: string; title: string; method?: 'GET' | 'POST' | 'unknown' }[]
    }
  | FrameImageMessage
  | { type: 'exit-fullscreen' }
  | { type: 'missing-resource'; path: string }
  | { type: 'film-ready'; duration?: number }
  | { type: 'file-drag' }
  | { type: 'branch' }
  | { type: 'chapter'; path: string; background: boolean }
  | { type: 'attachment'; destination: string }
  | { type: 'open-web'; url: string }
  | { type: 'link-menu'; url: string; x: number; y: number }
  | { type: 'new-tab'; url: string; background: boolean; child?: string }
  | { type: 'child-closed' }
  | { type: 'download-failed' }
  | { type: 'download-ended' }
  | { type: 'traverse'; offset: -1 | 1 }
)
export const applicationOrigin = (id: string): string => 'open-science-preview://app-' + id
export const applicationPartition = (id: string): string => 'persist:open-science-app-' + id
