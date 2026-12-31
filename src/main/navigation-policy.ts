import { OFFICE_PREVIEW_RUNTIME_SCHEME } from './office-preview/office-preview-runtime-protocol'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const ALLOWED_PREVIEW_PROTOCOLS = new Set([
  'open-science-preview:',
  `${OFFICE_PREVIEW_RUNTIME_SCHEME}:`
])

type NavigationFrame = {
  readonly frameTreeNodeId: number
  readonly name: string
  readonly url: string
  readonly parent: NavigationFrame | null
}

type FrameNavigationGuard = (
  url: string,
  isMainFrame: boolean,
  currentUrl?: string,
  frame?: NavigationFrame | null
) => boolean

const getProtocol = (url: string): string | undefined => {
  try {
    return new URL(url).protocol
  } catch {
    return undefined
  }
}

const isAllowedExternalUrl = (url: string): boolean => {
  const protocol = getProtocol(url)
  return protocol !== undefined && ALLOWED_EXTERNAL_PROTOCOLS.has(protocol)
}

const isAllowedMainFrameNavigation = (url: string, currentUrl: string): boolean => {
  try {
    const target = new URL(url)
    const current = new URL(currentUrl)

    // file: has an opaque origin, so compare the exact app entry path instead of its origin.
    if (current.protocol === 'file:') {
      return (
        target.protocol === 'file:' &&
        target.hostname === current.hostname &&
        target.pathname === current.pathname
      )
    }

    return target.origin === current.origin
  } catch {
    return false
  }
}

const isAllowedSourceDescendantNavigation = (url: string): boolean => {
  try {
    const target = new URL(url)
    if (target.protocol === 'https:' || target.protocol === 'http:')
      return !target.username && !target.password
    if (target.protocol === 'about:') {
      return target.pathname === 'blank' || target.pathname === 'srcdoc'
    }
    return (
      target.protocol === 'blob:' && ['http:', 'https:'].includes(new URL(target.origin).protocol)
    )
  } catch {
    return false
  }
}

const createFrameNavigationGuard =
  (): FrameNavigationGuard =>
  (url, isMainFrame, currentUrl = '') => {
    if (isMainFrame) return isAllowedMainFrameNavigation(url, currentUrl)
    const protocol = getProtocol(url)
    return protocol !== undefined && ALLOWED_PREVIEW_PROTOCOLS.has(protocol)
  }

// Decides whether a window-open request (target="_blank" / window.open) may be handed to the OS. It
// gates on the protocol allowlist alone, deliberately NOT on the initiating referrer: app links use
// rel="noreferrer" and the packaged app runs on a file:// origin (which Chromium strips from
// cross-origin referrers), so the referrer is reliably empty for legitimate main-frame links.
// Source webview guests have a separate handler that denies all new windows.
const isAllowedExternalNavigation = (url: string): boolean => isAllowedExternalUrl(url)

export {
  createFrameNavigationGuard,
  isAllowedExternalNavigation,
  isAllowedExternalUrl,
  isAllowedSourceDescendantNavigation
}
export type { FrameNavigationGuard }
