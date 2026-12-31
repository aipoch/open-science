export type BrowserDocument =
  | { kind: 'file'; key: string; version?: string; label: string }
  | { kind: 'web'; url: string; method: 'GET' | 'POST' | 'unknown' }
  | { kind: 'temporary'; label: string }

// The engine owns its session history. The workbench only needs the visible
// document for tab matching, titles and safe restart.
export type BrowserTab = {
  generation: number
  entry: BrowserDocument
  current?: { document: BrowserDocument; title?: string }
}

let nextGeneration = 0
export const createBrowserTab = (entry: BrowserDocument): BrowserTab => ({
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
    // Match parameter names, including encoded callbacks and fragment routes.
    // A paper's query text or section name may itself mention a session or token.
    const query = decodeURIComponent(url.search + url.hash)
    const decoded = query.replace(/(?:%[\da-f]{2})+/gi, (value) => decodeURIComponent(value))
    for (const part of decoded.split(/[?&#/;]/)) {
      const separator = part.indexOf('=')
      if (separator < 0) continue
      const name = part.slice(0, separator).trim()
      if (
        /token|secret|signature|password|credential|session|ticket|bearer|api[_-]?key|^(code|key|sig|state|auth|jwt)$/i.test(
          name
        )
      )
        return
    }
    if (/\bbearer[+\s]+[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(decoded)) return
  } catch {
    return
  }
  return url.href
}
