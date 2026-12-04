import type { ConnectorCredentials, ToolContext, ToolDescriptor } from './types'
import { abortableDelay } from './abortable-delay'
import { CONNECTOR_RETRYABLE_STATUS, connectorRetryDelay } from './request-policy'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_TOTAL_TIMEOUT_MS = 120_000
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

// Transient-failure retry policy shared by every connector call. Public bio APIs (PubChem PUG-REST,
// GTEx, NCBI) routinely return 429/5xx or a brief connection failure under load; a couple of
// backed-off retries turn those blips into successes instead of surfacing them to the notebook.
const DEFAULT_RETRIES = 2
const DEFAULT_BACKOFF_MS = 400

// Some public APIs (e.g. AlphaFold EBI) reject requests without a User-Agent; send a stable one.
const DEFAULT_USER_AGENT = 'connector-core/0.1.0'

// Strips credential query params (NCBI email/api_key) from a URL before it can land in an error
// message or log. Falls back to the raw string if it doesn't parse as a URL.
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

export class ConnectorHttpError extends Error {
  override readonly name = 'ConnectorHttpError'
  readonly status: number

  constructor(status: number, url: string, suffix = '') {
    super(`HTTP ${status} for ${redactUrl(url)}.${suffix}`)
    this.status = status
  }
}

class ConnectorRequestTimeoutError extends Error {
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

class ConnectorResponseTooLargeError extends Error {
  override readonly name = 'ConnectorResponseTooLargeError'
  readonly code = 'response_too_large'

  constructor(url: string, maxResponseBytes: number) {
    super(`Connector response exceeded the ${maxResponseBytes}-byte limit for ${redactUrl(url)}`)
  }
}

// Generic executor shared by every connector: declarative { url, parse } or a run() escape hatch.
export class ParserEngine {
  private readonly redactDiagnosticText: (value: string) => string
  private readonly fetchImpl: typeof fetch
  private readonly userAgent: string
  private readonly timeoutMs: number
  private readonly totalTimeoutMs: number
  private readonly maxResponseBytes: number
  private readonly retries: number
  private readonly backoffMs: number

  constructor(opts?: {
    redactDiagnosticText?: (value: string) => string
    fetchImpl?: typeof fetch
    userAgent?: string
    timeoutMs?: number
    totalTimeoutMs?: number
    maxResponseBytes?: number
    retries?: number
    retryBackoffMs?: number
  }) {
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

  async call(
    descriptor: ToolDescriptor,
    args: Record<string, unknown>,
    credentials: ConnectorCredentials,
    signal?: AbortSignal
  ): Promise<unknown> {
    signal?.throwIfAborted()
    for (const key of descriptor.required ?? []) {
      if (args[key] == null) throw new Error(`missing required arg: ${key}`)
    }
    return this.withTransport(
      descriptor.credentialKeys
        ? Object.fromEntries(descriptor.credentialKeys.map((key) => [key, credentials[key]]))
        : credentials,
      async (ctx) => {
        if (descriptor.run) return descriptor.run(ctx, args)
        if (!descriptor.url || !descriptor.parse) {
          throw new Error(`descriptor ${descriptor.id} needs either run() or url()+parse()`)
        }
        const url = descriptor.url(args)
        const raw =
          descriptor.format === 'text' ? await ctx.fetchText(url) : await ctx.fetchJson(url)
        return descriptor.parse(raw, args)
      },
      {
        signal,
        totalTimeoutMs: descriptor.totalTimeoutMs,
        maxResponseBytes: descriptor.maxResponseBytes,
        target: `${descriptor.connector}/${descriptor.id}`
      }
    )
  }

  /** Run a provider operation through the bounded HTTP pipeline without a tool descriptor. */
  async withTransport<T>(
    credentials: ConnectorCredentials,
    operation: (context: ToolContext) => Promise<T>,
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
          new ConnectorRequestTimeoutError(options?.target ?? 'HTTP operation', totalTimeoutMs)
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
    credentials: ConnectorCredentials,
    signal: AbortSignal,
    deadline: number,
    maxResponseBytes: number
  ): ToolContext {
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
                  const error = new ConnectorResponseTooLargeError(url, maxResponseBytes)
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
          if (failure instanceof ConnectorResponseTooLargeError) throw failure
          if (timedOut) {
            throw new ConnectorRequestTimeoutError(url, this.timeoutMs, attempt + 1)
          }
          // Immediate network failures may be transient, so retry them within the bounded budget.
          if (attempt < retries) {
            await abortableDelay(connectorRetryDelay(attempt, null, this.backoffMs), signal)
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
        const retryable = CONNECTOR_RETRYABLE_STATUS.has(res.status)
        const retryAfter = res.headers?.get?.('retry-after') ?? null
        const delay = retryable ? connectorRetryDelay(attempt, retryAfter, this.backoffMs) : 0
        const insufficientBudget = delay >= deadline - Date.now()
        if (attempt < retries && retryable && !(retryAfter && insufficientBudget)) {
          await abortableDelay(delay, signal)
          continue
        }
        const retryHint =
          retryable && retryAfter
            ? ` Retry after ${Math.ceil(delay / 1_000)}s.${insufficientBudget ? ' The remaining call budget cannot accommodate this wait.' : ''}`
            : ''
        throw new ConnectorHttpError(res.status, url, retryHint)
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
        const { response, bodyText } = await doFetch(
          url,
          'application/json',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          },
          options?.retry === false ? 0 : this.retries
        )
        if (options?.allowNoContent && response.status === 204) return undefined
        return bodyText === undefined ? response.json() : JSON.parse(bodyText)
      }
    }
  }
}
