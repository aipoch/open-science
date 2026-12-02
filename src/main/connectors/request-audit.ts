import { AsyncLocalStorage } from 'node:async_hooks'

const requests = new AsyncLocalStorage<string[]>()
export const MAX_CONNECTOR_ADDRESSES = 16

export function safeConnectorAddress(input: unknown): string | undefined {
  if (typeof input !== 'string') return
  try {
    const url = new URL(input)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin.length > 320) return
    // Paths can carry credentials and research identifiers. Keep only known static routes.
    if (
      url.hostname === 'eutils.ncbi.nlm.nih.gov' &&
      /^\/entrez\/eutils\/(?:esearch|esummary|elink|efetch|einfo|epost|egquery|espell|ecitmatch)\.fcgi$/.test(
        url.pathname
      )
    )
      return url.origin + url.pathname
    return url.origin
  } catch {
    return
  }
}

export function captureConnectorRequests<T>(
  addresses: string[],
  call: () => Promise<T>
): Promise<T> {
  return requests.run(addresses, call)
}

export function auditConnectorFetch(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    const addresses = requests.getStore()
    if (addresses && addresses.length < MAX_CONNECTOR_ADDRESSES) {
      const raw = typeof input === 'string' ? input : 'url' in input ? input.url : input.href
      const address = safeConnectorAddress(raw)
      if (address) addresses.push(address)
    }
    return fetchImpl(input, init)
  }
}
