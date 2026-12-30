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
type HostedEvent = import('./browser-event').BrowserEvent
export type FrameImageMessage = Extract<
  HostedEvent,
  { type: 'package-asset-request' | 'package-image-request' | 'package-image-release' }
>
export type ApplicationEvent =
  | FrameImageMessage
  | Extract<
      HostedEvent,
      {
        type: 'directory-failed' | 'file-drag' | 'branch' | 'chapter' | 'attachment' | 'film-ready'
      }
    >
export type BrowserGuestEvent = { guestId: number } & (
  | ApplicationEvent
  | Extract<
      HostedEvent,
      {
        type:
          'missing-resource' | 'open-web' | 'page-menu' | 'link-menu' | 'new-tab' | 'child-closed'
      }
    >
  | {
      type: 'history'
      index: number
      entries: Omit<Extract<HostedEvent, { type: 'history' }>['entries'][number], 'id'>[]
    }
  | { type: 'exit-fullscreen' }
  | { type: 'download-failed' | 'download-ended' }
  | { type: 'traverse'; offset: -1 | 1 }
)
// Chromium repeats the origin below the profile in its IndexedDB filenames.
// Keep every bit of the fixed-width id in the case-insensitive Windows directory.
export const compactBrowserId = (hex: string): string => BigInt('0x' + hex).toString(36)

export const applicationOrigin = (id: string, platform: string): string =>
  'open-science-preview://app-' + (platform === 'win32' ? id.slice(0, 32) : id)

export const applicationPartition = (id: string, platform: string): string =>
  platform === 'win32' ? 'persist:p-' + compactBrowserId(id) : 'persist:open-science-app-' + id
