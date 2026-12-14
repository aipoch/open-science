import { abortableDelay } from './abortable-delay'
import { RETRYABLE_HTTP_STATUS, httpRetryDelay } from './request-policy'

export { abortableDelay } from './abortable-delay'
export {
  RETRYABLE_HTTP_STATUS,
  boundedExponentialBackoff,
  httpRetryDelay,
  withTimeoutSignal
} from './request-policy'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_TOTAL_TIMEOUT_MS = 120_000
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024
const DEFAULT_RETRIES = 2
const DEFAULT_BACKOFF_MS = 400
const DEFAULT_USER_AGENT = 'research-sources/0.1.0'

/** Configuration is resolved by the caller; the core does not own credential storage. */
export type HttpCredentials = Readonly<Record<string, string | undefined>>

export type HttpContext = {
  // For providers that own streaming/retry policy. The provider must pass its call signal.
  // Host-owned diagnostic policy. Without it, providers suppress untrusted error text.
  redactDiagnosticText?: (value: string) => string
  rawFetch?: typeof fetch
  signal?: AbortSignal
  fetchJson(url: string): Promise<unknown>
  // Disable automatic retries for APIs whose polling interval exceeds the call budget.
  fetchText(url: string, accept?: string, options?: { retry?: false }): Promise<string>
  // GET JSON plus the response headers — for APIs that report totals/pagination in headers rather than
  // the body (e.g. PRIDE Archive's `total_records`), which fetchJson alone would drop.
  // Opt into reading selected HTTP error bodies and inspect status before treating them as success.
  // Unlisted statuses still throw; response size limits, deadlines, and cancellation still apply.
  fetchJsonWithHeaders(
    url: string,
    options?: { allowHttpStatuses?: readonly number[] }
  ): Promise<{ body: unknown; headers: Headers; status: number }>
  // POST a JSON body and parse the JSON response. Set retry:false for submissions where a
  // lost response leaves the provider job outcome unknown and replaying could create a duplicate.
  // Opt into undefined for HTTP 204; other statuses still require valid JSON, including HTTP 200.
  postJson(
    url: string,
    body: unknown,
    options?: { retry?: false; allowNoContent?: true; includeContentLength?: true }
  ): Promise<unknown>
  // Submit multipart data once and parse JSON; never retry a potentially created job.
  postForm(url: string, body: FormData): Promise<unknown>
  // Submit multipart data once and return the raw response; useful for APIs whose JSON is
  // technically non-standard (for example, Enrichr may emit bare Infinity values).
  postFormText?: (url: string, body: FormData) => Promise<string>
  // Submit URL-encoded form data once and return the raw response.
  postUrlEncodedText?: (url: string, body: URLSearchParams) => Promise<string>
  credentials: HttpCredentials
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.delete('email')
    parsed.searchParams.delete('api_key')
    return parsed.toString()
  } catch {
    return url
  }
}

export class ResearchHttpError extends Error {
  override readonly name = 'ConnectorHttpError'
  readonly status: number

  constructor(status: number, url: string, suffix = '') {
    super(`HTTP ${status} for ${redactUrl(url)}.${suffix}`)
    this.status = status
  }
}

class ResearchHttpTimeoutError extends Error {
  override readonly name = 'ConnectorRequestTimeoutError'
  readonly code = 'timeout'

  constructor(target: string, timeoutMs: number, attempts?: number) {
    super(
      `${
        attempts === undefined
          ? `Connector call exceeded the ${timeoutMs}ms total deadline for ${target}`
          : `Connector request timed out after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} of ${timeoutMs}ms for ${redactUrl(target)}`
      }. This is the Connector's own deadline; increasing an outer execution timeout will not extend it. Do not retry solely with a longer timeout.`
    )
  }
}

class ResearchHttpResponseTooLargeError extends Error {
  override readonly name = 'ConnectorResponseTooLargeError'
  readonly code = 'response_too_large'

  constructor(url: string, maxResponseBytes: number) {
    super(`Connector response exceeded the ${maxResponseBytes}-byte limit for ${redactUrl(url)}`)
  }
}

export type ResearchHttpOptions = {
  redactDiagnosticText?: (value: string) => string
  fetchImpl?: typeof fetch
  userAgent?: string
  timeoutMs?: number
  totalTimeoutMs?: number
  maxResponseBytes?: number
  retries?: number
  retryBackoffMs?: number
}

export class ResearchHttpClient {
  private readonly redactDiagnosticText: (value: string) => string
  private readonly fetchImpl: typeof fetch
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly totalTimeoutMs: number
  private readonly maxResponseBytes: number
  private readonly retries: number
  private readonly backoffMs: number
  constructor(opts?: ResearchHttpOptions) {
    this.redactDiagnosticText = (value) => {
      try {
        return opts?.redactDiagnosticText?.(value) ?? '[redacted]'
      } catch {
        return '[redacted]'
      }
    }
    this.fetchImpl = opts?.fetchImpl ?? fetch
    this.userAgent = opts?.userAgent ?? DEFAULT_USER_AGENT
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.totalTimeoutMs = opts?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS
    this.maxResponseBytes = opts?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.retries = opts?.retries ?? DEFAULT_RETRIES
    this.backoffMs = opts?.retryBackoffMs ?? DEFAULT_BACKOFF_MS
  }
  /** Run a provider operation through the bounded HTTP pipeline without a tool descriptor. */
  async withTransport<T>(
    credentials: HttpCredentials,
    operation: (context: HttpContext) => Promise<T>,
    options?: {
      signal?: AbortSignal
      totalTimeoutMs?: number
      maxResponseBytes?: number
      target?: string
    }
  ): Promise<T> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const totalTimeoutMs = options?.totalTimeoutMs ?? this.totalTimeoutMs
    const deadline = Date.now() + totalTimeoutMs
    const controller = new AbortController()
    const callSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const totalTimer = setTimeout(
      () =>
        controller.abort(
          new ResearchHttpTimeoutError(options?.target ?? 'HTTP operation', totalTimeoutMs)
        ),
      totalTimeoutMs
    )
    let onAbort: () => void = () => {}
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(callSignal.reason)
      callSignal.addEventListener('abort', onAbort, { once: true })
    })
    const execute = async (): Promise<T> => {
      const ctx = this.makeContext(
        credentials,
        callSignal,
        deadline,
        options?.maxResponseBytes ?? this.maxResponseBytes
      )
      const result = await operation(ctx)
      callSignal.throwIfAborted()
      return result
    }
    try {
      return await Promise.race([execute(), aborted])
    } finally {
      clearTimeout(totalTimer)
      callSignal.removeEventListener('abort', onAbort)
      // Stop sibling requests if the provider operation fails partway through a batch.
      controller.abort()
    }
  }

  private makeContext(
    credentials: HttpCredentials,
    signal: AbortSignal,
    deadline: number,
    maxResponseBytes: number
  ): HttpContext {
    const doFetch = async (
      url: string,
      accept: string,
      init?: RequestInit,
      retries = this.retries,
      allowHttpStatuses: readonly number[] = []
    ): Promise<{ response: Response; bodyText?: string }> => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        const controller = new AbortController()
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        const armTimeout = (): void => {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            timedOut = true
            controller.abort()
          }, this.timeoutMs)
        }
        const requestSignal = AbortSignal.any([controller.signal, signal])
        let res: Response | undefined
        let bodyText: string | undefined
        let bodyComplete = false
        let caught = false
        let failure: unknown
        try {
          armTimeout()
          res = await this.fetchImpl(url, {
            ...init,
            headers: { accept, 'user-agent': this.userAgent, ...init?.headers },
            signal: requestSignal
          })
          if ((res.ok || allowHttpStatuses.includes(res.status)) && res.body) {
            const reader = res.body.getReader()
            // Native fetch observes abort too; explicitly cancel injected/independent streams.
            const cancelReader = (): void => {
              void reader.cancel(requestSignal.reason).catch(() => {})
            }
            requestSignal.addEventListener('abort', cancelReader, { once: true })
            if (requestSignal.aborted) cancelReader()
            const decoder = new TextDecoder()
            const chunks: string[] = []
            let responseBytes = 0
            try {
              armTimeout()
              for (;;) {
                const chunk = await reader.read()
                requestSignal.throwIfAborted()
                if (chunk.done) {
                  bodyComplete = true
                  break
                }
                if (chunk.value.byteLength === 0) continue
                responseBytes += chunk.value.byteLength
                if (responseBytes > maxResponseBytes) {
                  const error = new ResearchHttpResponseTooLargeError(url, maxResponseBytes)
                  controller.abort(error)
                  throw error
                }
                chunks.push(decoder.decode(chunk.value, { stream: true }))
                armTimeout()
              }
              chunks.push(decoder.decode())
              bodyText = chunks.join('')
            } finally {
              requestSignal.removeEventListener('abort', cancelReader)
              reader.releaseLock()
            }
          }
        } catch (err) {
          caught = true
          failure = err
        } finally {
          if (idleTimer) clearTimeout(idleTimer)
          // Do not drain unbounded error bodies or wait for a broken cancellation hook.
          // A cleanup failure must never replace the HTTP/read error.
          if (res?.body && !bodyComplete) {
            void res.body.cancel().catch(() => {})
            controller.abort()
          }
        }
        signal.throwIfAborted()
        if (caught) {
          if (failure instanceof ResearchHttpResponseTooLargeError) throw failure
          if (timedOut) {
            throw new ResearchHttpTimeoutError(url, this.timeoutMs, attempt + 1)
          }
          // Immediate network failures may be transient, so retry them within the bounded budget.
          if (attempt < retries) {
            await abortableDelay(httpRetryDelay(attempt, null, this.backoffMs), signal)
            continue
          }
          throw failure
        }
        if (!res) throw new Error(`No response for ${redactUrl(url)}`)
        if (res.ok || allowHttpStatuses.includes(res.status)) {
          signal?.throwIfAborted()
          return { response: res, ...(bodyText !== undefined ? { bodyText } : {}) }
        }
        // Retry only transient upstream statuses; never shorten the server's requested wait.
        const retryable = RETRYABLE_HTTP_STATUS.has(res.status)
        const retryAfter = res.headers?.get?.('retry-after') ?? null
        const delay = retryable ? httpRetryDelay(attempt, retryAfter, this.backoffMs) : 0
        const insufficientBudget = delay >= deadline - Date.now()
        if (attempt < retries && retryable && !(retryAfter && insufficientBudget)) {
          await abortableDelay(delay, signal)
          continue
        }
        const retryHint =
          retryable && retryAfter
            ? ` Retry after ${Math.ceil(delay / 1_000)}s.${insufficientBudget ? ' The remaining call budget cannot accommodate this wait.' : ''}`
            : ''
        throw new ResearchHttpError(res.status, url, retryHint)
      }
    }
    const postFormText = async (url: string, body: FormData): Promise<string> => {
      // Native fetch supplies the multipart boundary. Do not resubmit a job after a lost reply.
      const { response, bodyText } = await doFetch(
        url,
        'application/json',
        { method: 'POST', body },
        0
      )
      return bodyText === undefined ? response.text() : bodyText
    }
    const postUrlEncodedText = async (url: string, body: URLSearchParams): Promise<string> => {
      const { response, bodyText } = await doFetch(
        url,
        'application/json',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body
        },
        0
      )
      return bodyText === undefined ? response.text() : bodyText
    }
    return {
      rawFetch: (input, init) => {
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined)
        )
        if (!headers.has('user-agent')) headers.set('user-agent', this.userAgent)
        return this.fetchImpl(input, { ...init, headers: Object.fromEntries(headers) })
      },
      redactDiagnosticText: this.redactDiagnosticText,
      ...(signal ? { signal } : {}),
      credentials,
      fetchJson: async (url) => {
        const { response, bodyText } = await doFetch(url, 'application/json')
        return bodyText === undefined ? response.json() : JSON.parse(bodyText)
      },
      fetchJsonWithHeaders: async (url, options) => {
        const { response, bodyText } = await doFetch(
          url,
          'application/json',
          undefined,
          this.retries,
          options?.allowHttpStatuses
        )
        return {
          body: bodyText === undefined ? await response.json() : JSON.parse(bodyText),
          headers: response.headers,
          status: response.status
        }
      },
      fetchText: async (url, accept = 'text/plain, application/xml, */*', options) => {
        const { response, bodyText } = await doFetch(
          url,
          accept,
          undefined,
          options?.retry === false ? 0 : this.retries
        )
        return bodyText === undefined ? response.text() : bodyText
      },
      postFormText,
      postUrlEncodedText,
      postForm: async (url, body) => {
        const { response, bodyText } = await doFetch(
          url,
          'application/json',
          { method: 'POST', body },
          0
        )
        return bodyText === undefined ? response.json() : JSON.parse(bodyText)
      },
      postJson: async (url, body, options) => {
        const json = JSON.stringify(body)
        const { response, bodyText } = await doFetch(
          url,
          'application/json',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(options?.includeContentLength
                ? { 'content-length': String(Buffer.byteLength(json ?? '')) }
                : {})
            },
            body: json
          },
          options?.retry === false ? 0 : this.retries
        )
        if (options?.allowNoContent && response.status === 204) return undefined
        return bodyText === undefined ? response.json() : JSON.parse(bodyText)
      }
    }
  }
}
