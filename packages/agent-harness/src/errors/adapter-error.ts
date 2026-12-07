export type AdapterErrorPhase =
  | 'response'
  | 'stream'
  | 'event-json'
  | 'provider'
  | 'choice'
  | 'usage'
  | 'tool-delta'
  | 'missing-done'
  | 'missing-finish'
  | 'tool-arguments'

const standardReasons = [
  'authentication_error',
  'permission_denied',
  'request_timeout',
  'content_filtered',
  'insufficient_quota',
  'rate_limit_exceeded',
  'model_not_found',
  'endpoint_not_found',
  'context_length_exceeded',
  'invalid_request_error',
  'server_error',
  'provider_error'
] as const

export type ProviderErrorReason = (typeof standardReasons)[number]
export type SummarizeProviderError = (message: string) => string | undefined

type ProviderErrorEvidence = Readonly<{
  providerExcerpt?: string
  reason?: ProviderErrorReason
  requestId?: string
}>

export type UpstreamErrorDiagnostics = ProviderErrorEvidence &
  Readonly<{ phase?: AdapterErrorPhase }>

type ProviderFailure =
  | Readonly<{ kind: 'http'; response: Response; signal: AbortSignal }>
  | Readonly<{ kind: 'event'; error: unknown }>

type ClassifyProviderError = (
  failure: ProviderFailure,
  summarize?: SummarizeProviderError
) => ProviderErrorEvidence | Promise<ProviderErrorEvidence>

export type ProviderErrorOptions = {
  /** Return an allowlisted excerpt of provider wording for diagnostics. */
  summarizeProviderError?: SummarizeProviderError
  /** Supply host policy for HTTP failures and parsed provider events. */
  classifyProviderError?: ClassifyProviderError
}

const requestIdHeaders = ['request-id', 'x-request-id', 'openai-request-id']
const timeoutCodes = [
  'request_timeout',
  'request_timed_out',
  'gateway_timeout',
  'model_timeout',
  'timeout_error',
  'und_err_headers_timeout',
  'und_err_body_timeout'
]
const maxErrorBodyBytes = 16_384
const errorBodyTimeoutMs = 2_000

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export function responseErrorDiagnostics(response: Response): ProviderErrorEvidence {
  for (const name of requestIdHeaders) {
    const requestId = response.headers.get(name)
    if (requestId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) return { requestId }
  }
  return {}
}

export function isProviderResponseTimeout(error: unknown): boolean {
  const outer = object(error)
  return [outer, object(outer?.cause)].some(
    (value) =>
      value?.name === 'TimeoutError' ||
      (typeof value?.code === 'string' && timeoutCodes.includes(value.code.toLowerCase()))
  )
}

function standardReason(code: unknown): ProviderErrorReason | undefined {
  if (typeof code === 'string' && timeoutCodes.includes(code.toLowerCase()))
    return 'request_timeout'
  switch (code) {
    case 'invalid_api_key':
      return 'authentication_error'
    case 'billing_hard_limit_reached':
      return 'insufficient_quota'
    case 'content_filter':
    case 'content_policy_violation':
      return 'content_filtered'
    case 'internal_server_error':
    case 'overloaded_error':
    case 'api_error':
      return 'server_error'
    default:
      return standardReasons.find((reason) => reason === code)
  }
}

function standardFailureReason(
  codes: readonly (ProviderErrorReason | undefined)[],
  status?: number
): ProviderErrorReason {
  const filtered = codes.includes('content_filtered')
  switch (status) {
    case 401:
      return 'authentication_error'
    case 403:
      return filtered ? 'content_filtered' : 'permission_denied'
    case 408:
    case 504:
    case 524:
      return 'request_timeout'
    case 413:
      return 'context_length_exceeded'
    case 429:
      return codes.includes('insufficient_quota') ? 'insufficient_quota' : 'rate_limit_exceeded'
  }
  if (status !== undefined && status >= 500 && status <= 599) return 'server_error'
  if (filtered) return 'content_filtered'
  return (
    codes.find((reason) => reason !== undefined) ??
    (status === 422 ? 'invalid_request_error' : 'provider_error')
  )
}

function classifyStandardError(
  value: unknown,
  status?: number,
  summarize?: SummarizeProviderError
): ProviderErrorEvidence {
  const root = object(value)
  const error = object(root?.error) ?? root
  const excerpt = summarize?.(typeof error?.message === 'string' ? error.message : '')
  return {
    reason: standardFailureReason(
      [standardReason(error?.code), standardReason(error?.type)],
      status
    ),
    ...(excerpt && excerpt.length <= 300 ? { providerExcerpt: excerpt } : {})
  }
}

async function readCompleteErrorBody(
  response: Response,
  signal: AbortSignal
): Promise<string | undefined> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const stop = AbortSignal.any([signal, AbortSignal.timeout(errorBodyTimeoutMs)])
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  stop.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let bytes = 0
  let body = ''
  try {
    while (!stop.aborted) {
      const chunk = await reader.read()
      if (stop.aborted) return undefined
      if (chunk.done) return body + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > maxErrorBodyBytes) return undefined
      body += decoder.decode(chunk.value, { stream: true })
    }
  } catch {
    // The HTTP status and validated headers remain available after a read failure.
  } finally {
    stop.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
  return undefined
}

function parseStandardErrorBody(body: string, contentType: string | null): unknown {
  if (contentType?.toLowerCase().includes('html') || body.startsWith('<')) return undefined
  if (contentType?.toLowerCase().includes('json') || body.startsWith('{') || body.startsWith('[')) {
    try {
      return JSON.parse(body) as unknown
    } catch {
      return undefined
    }
  }
  return { message: body }
}

/** Standalone adapters recognize precise status and machine codes with bounded diagnostics. */
export const classifyStandardProviderError: ClassifyProviderError = async (failure, summarize) => {
  if (failure.kind === 'event') return classifyStandardError(failure.error, undefined, summarize)
  const { response, signal } = failure
  signal.throwIfAborted()
  const body = await readCompleteErrorBody(response, signal)
  signal.throwIfAborted()
  const value =
    body === undefined
      ? undefined
      : parseStandardErrorBody(body.trim(), response.headers.get('content-type'))
  return {
    ...responseErrorDiagnostics(response),
    ...classifyStandardError(value, response.status, value === undefined ? undefined : summarize)
  }
}
