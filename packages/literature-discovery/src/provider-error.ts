import type { LiteratureFailure } from './failure.js'

export class LiteratureProviderError extends Error {
  constructor(readonly status: number) {
    super(`Literature provider request failed with HTTP ${status}.`)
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

// A successful response may still lack a unique usable record. It has no HTTP error status.
export class LiteratureRecordError extends Error {
  constructor(readonly reason: 'not-found' | 'invalid-response' | 'no-title') {
    super(`Literature record lookup failed: ${reason}.`)
  }
}

export function isTemporaryLookupFailure({ reason }: LiteratureLookupFailure): boolean {
  return ['network', 'timeout', 'rate-limit', 'service-unavailable'].includes(reason)
}

// A temporary failure at any attempted source makes another lookup worthwhile.
export function preferredLookupFailure<T extends LiteratureLookupFailure>(
  failures: readonly T[]
): T | undefined {
  return failures.find(isTemporaryLookupFailure) ?? failures[0]
}

function lookupReason(error: unknown): LiteratureLookupFailure['reason'] {
  if (error instanceof LiteratureRecordError) return error.reason
  if (error instanceof LiteratureProviderError) {
    const { status } = error
    if (status === 429) return 'rate-limit'
    if (status === 401 || status === 403) return 'authentication'
    if (status === 404) return 'not-found'
    if (status === 408 || status === 504) return 'timeout'
    if (status >= 500) return 'service-unavailable'
  }
  const name = error instanceof Error ? error.name : ''
  const code = (error as NodeJS.ErrnoException)?.code ?? ''
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /^(ETIMEDOUT|ESOCKETTIMEDOUT)$/.test(code)
  )
    return 'timeout'
  if (
    /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH)$/.test(code) ||
    (error instanceof TypeError && error.message === 'fetch failed')
  )
    return 'network'
  if (
    error instanceof LiteratureMetadataResponseError ||
    error instanceof SyntaxError ||
    name === 'ZodError'
  )
    return 'invalid-response'
  return 'unknown'
}

export function literatureLookupFailure(
  error: unknown,
  source: LiteratureLookupFailure['source']
): LiteratureLookupFailure {
  return { source, reason: lookupReason(error) }
}

// Carry the selected source to the batch boundary without modifying the original exception.
export class MetadataEnrichmentError extends Error {
  constructor(
    readonly failure: LiteratureLookupFailure,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : 'Metadata lookup failed.', { cause })
  }
}

// Batch checkpoints retain their existing, coarser vocabulary.
export function batchLookupFailure(
  {
    source,
    reason
  }: { source: LiteratureFailure['source']; reason: LiteratureLookupFailure['reason'] },
  phase: LiteratureFailure['phase'] = 'search'
): LiteratureFailure {
  const code = batchFailureCode(reason)
  return { code, phase, source, retryable: code !== 'authentication' && code !== 'no-result' }
}

function batchFailureCode(reason: LiteratureLookupFailure['reason']): LiteratureFailure['code'] {
  switch (reason) {
    case 'not-found':
    case 'no-title':
      return 'no-result'
    case 'service-unavailable':
      return 'network'
    case 'invalid-response':
      return 'unknown'
    default:
      return reason
  }
}

export function literatureFailure(
  error: unknown,
  phase: LiteratureFailure['phase'],
  source: LiteratureFailure['source'] = 'provider'
): LiteratureFailure {
  if (error instanceof MetadataEnrichmentError) return batchLookupFailure(error.failure, phase)
  const message = error instanceof Error ? error.message : ''
  const reason = lookupReason(error)
  if (reason === 'unknown') {
    if (/^(Reference unavailable|Literature Item is unavailable\.)$/.test(message))
      return { code: 'unavailable', phase, source: 'catalog', retryable: false }
    if (
      /^(Reference changed|Reference changed\. Search again and review the metadata\.|The reference changed during download\. Search again\.|Search again to refresh this older metadata review\.)$/.test(
        message
      )
    )
      return { code: 'conflict', phase, source: 'catalog', retryable: true }
  }
  return batchLookupFailure({ source, reason }, phase)
}
