import { AsyncLocalStorage } from 'node:async_hooks'

export type ConnectorRequestAudit = { addresses: string[]; omitted: number }
const requests = new AsyncLocalStorage<ConnectorRequestAudit>()
const MAX_CONNECTOR_ADDRESSES = 16

function safeConnectorAddress(input: unknown): string | undefined {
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

export function addConnectorAddress(audit: ConnectorRequestAudit, raw: unknown): void {
  const address = safeConnectorAddress(raw)
  if (!address) return
  if (audit.addresses.length < MAX_CONNECTOR_ADDRESSES) audit.addresses.push(address)
  else audit.omitted = Math.min(audit.omitted + 1, Number.MAX_SAFE_INTEGER)
}

export function captureConnectorRequests<T>(
  audit: ConnectorRequestAudit,
  call: () => Promise<T>
): Promise<T> {
  return requests.run(audit, call)
}

export function auditConnectorFetch(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    const audit = requests.getStore()
    if (audit) {
      const raw = typeof input === 'string' ? input : 'url' in input ? input.url : input.href
      addConnectorAddress(audit, raw)
    }
    return fetchImpl(input, init)
  }
}
