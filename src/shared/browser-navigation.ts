export type BrowserDocument =
  | { kind: 'file'; key: string; version?: string; label: string }
  | { kind: 'web'; url: string; method: 'GET' | 'POST' | 'unknown' }
  | { kind: 'temporary'; label: string }

// The engine owns its session history. The workbench only needs the visible
// document for tab matching, titles and safe restart.
export type BrowserTab = {
  tabId: string
  generation: number
  entry: BrowserDocument
  current?: { document: BrowserDocument; title?: string }
}

let nextGeneration = 0
export const createBrowserTab = (tabId: string, entry: BrowserDocument): BrowserTab => ({
  tabId,
  entry,
  generation: ++nextGeneration
})

export const addressLimit = 8192
export function browserAddress(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (
      url.href.length <= addressLimit &&
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
    )
      return url
  } catch {
    /* Input stays editable on an invalid address. */
  }
  return undefined
}

// Only known GET documents may be proposed for restart. Never guess the HTTP method
// from an address, or carry a credential-bearing URL into suggestions or bookmarks.
export function replayableAddress(doc: BrowserDocument): string | undefined {
  if (doc.kind !== 'web' || doc.method !== 'GET') return
  const url = browserAddress(doc.url)
  if (!url) return
  try {
    const path = decodeURIComponent(url.pathname)
    if (
      /\/(?:preview|oauth2?|auth|login|logout|callback|signin|sso|download|reset-password)(?:[/.\-_]|$)/i.test(
        path
      )
    )
      return
    if (
      /(?:token|secret|signature|password|credential|session|ticket|bearer|api[_-]?key|(?:^|[?&#/;])(?:code|key|sig|state|auth|jwt)=)/i.test(
        decodeURIComponent(url.search + url.hash)
      )
    )
      return
  } catch {
    return
  }
  return url.href
}
