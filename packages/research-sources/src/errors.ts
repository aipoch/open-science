// Only messages produced by a source adapter are safe to surface. Transport errors can contain
// credential-bearing URLs, authorization headers, or untrusted response bodies.
export type ResearchSource = 'pubmed'
export type ResearchSourceErrorCode =
  | 'invalid_request'
  | 'missing_credentials'
  | 'unauthorized'
  | 'upstream_denied'
  | 'not_found'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'upstream_error'
  | 'invalid_response'
  | 'response_too_large'
  | 'timeout'
  | 'network'

// A host can load both the CommonJS and ESM builds in the same process.
const sourceErrorBrand = Symbol.for('@aipoch/research-sources/ResearchSourceError')

export function isResearchSourceError(value: unknown): value is ResearchSourceError {
  return value instanceof Error && Reflect.get(value, sourceErrorBrand) === true
}

export class ResearchSourceError extends Error {
  readonly [sourceErrorBrand] = true
  override readonly name = 'ResearchSourceError'
  constructor(
    readonly source: ResearchSource,
    readonly code: ResearchSourceErrorCode,
    safeDiagnostic?: string,
    readonly status?: number
  ) {
    super(safeDiagnostic ?? `${source}: ${code}${status === undefined ? '' : ` (HTTP ${status})`}`)
  }
}

function classifyStatus(status: number): ResearchSourceErrorCode {
  switch (status) {
    case 401:
      return 'unauthorized'
    case 403:
      return 'upstream_denied'
    case 404:
      return 'not_found'
    case 408:
    case 504:
      return 'timeout'
    case 429:
      return 'rate_limited'
    default:
      return status >= 500 ? 'upstream_unavailable' : 'upstream_error'
  }
}

/** Normalize one transport operation. The injected transport owns retries and deadlines. */
export async function withSourceErrors<T>(
  source: ResearchSource,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted()
  try {
    const result = await operation()
    signal?.throwIfAborted()
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (isResearchSourceError(error)) throw error
    const name = error instanceof Error ? error.name : undefined
    if (name === 'AbortError') throw error
    if (
      typeof error === 'object' &&
      error &&
      'status' in error &&
      typeof error.status === 'number'
    ) {
      throw new ResearchSourceError(source, classifyStatus(error.status), undefined, error.status)
    }
    const transportCode =
      typeof error === 'object' && error && 'code' in error ? error.code : undefined
    const code =
      name === 'TimeoutError' || transportCode === 'timeout'
        ? 'timeout'
        : transportCode === 'response_too_large'
          ? 'response_too_large'
          : error instanceof SyntaxError
            ? 'invalid_response'
            : 'network'
    throw new ResearchSourceError(source, code)
  }
}
