import type { LiteratureFailure } from './failure.js'

export class LiteratureProviderError extends Error {
  constructor(
    readonly status: number,
    readonly lookupReason?: 'invalid-response' | 'no-title'
  ) {
    super(`Literature provider request failed with HTTP ${status}.`)
  }
}

export function literatureFailure(
  error: unknown,
  phase: LiteratureFailure['phase'],
  source: LiteratureFailure['source'] = 'provider'
): LiteratureFailure {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : ''
  const status = error instanceof LiteratureProviderError ? error.status : undefined
  const code: LiteratureFailure['code'] =
    status === 429
      ? 'rate-limit'
      : status === 401 || status === 403
        ? 'authentication'
        : status === 404
          ? 'no-result'
          : status !== undefined && status >= 500
            ? 'network'
            : name === 'TimeoutError' ||
                name === 'AbortError' ||
                /^(ETIMEDOUT|ESOCKETTIMEDOUT)$/.test((error as NodeJS.ErrnoException)?.code ?? '')
              ? 'timeout'
              : /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH)$/.test(
                    (error as NodeJS.ErrnoException)?.code ?? ''
                  ) ||
                  (error instanceof TypeError && message === 'fetch failed')
                ? 'network'
                : /^(Reference unavailable|Literature Item is unavailable\.)$/.test(message)
                  ? 'unavailable'
                  : /^(Reference changed|Reference changed\. Search again and review the metadata\.|The reference changed during download\. Search again\.|Search again to refresh this older metadata review\.)$/.test(
                        message
                      )
                    ? 'conflict'
                    : 'unknown'
  return {
    code,
    phase,
    source: ['unavailable', 'conflict'].includes(code) ? 'catalog' : source,
    retryable: !['unavailable', 'authentication', 'no-result'].includes(code)
  }
}

// Lookup diagnostics contain only controlled categories and the provider actually attempted.
export type LiteratureLookupFailure = Readonly<{
  source: 'crossref' | 'datacite' | 'pubmed' | 'europe-pmc' | 'arxiv' | 'provider'
  reason:
    | 'not-found'
    | 'rate-limit'
    | 'timeout'
    | 'network'
    | 'service-unavailable'
    | 'authentication'
    | 'invalid-response'
    | 'no-title'
    | 'unknown'
}>

export class LiteratureMetadataResponseError extends Error {}

export function literatureLookupFailure(
  error: unknown,
  source: LiteratureLookupFailure['source']
): LiteratureLookupFailure {
  const failure = literatureFailure(error, 'search')
  let reason: LiteratureLookupFailure['reason'] = 'unknown'
  if (error instanceof LiteratureProviderError && error.lookupReason) reason = error.lookupReason
  else if (error instanceof LiteratureProviderError && [408, 504].includes(error.status))
    reason = 'timeout'
  else if (error instanceof LiteratureProviderError && error.status >= 500)
    reason = 'service-unavailable'
  else if (
    error instanceof LiteratureMetadataResponseError ||
    error instanceof SyntaxError ||
    (error instanceof Error && error.name === 'ZodError')
  )
    reason = 'invalid-response'
  else if (failure.code === 'no-result') reason = 'not-found'
  else if (
    failure.code === 'rate-limit' ||
    failure.code === 'timeout' ||
    failure.code === 'network' ||
    failure.code === 'authentication'
  )
    reason = failure.code
  return { source, reason }
}
