import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  isProviderResponseTimeout,
  normalizeProviderError,
  normalizeUpstreamError,
  providerErrorExcerpt,
  providerRequestIdHeaders,
  type ProviderErrorReason
} from '@aipoch/providers/errors'
import { ApplicationCommandError } from '../../shared/application-command-contract'
import { readProviderErrorCode } from '../../shared/failure/contract'
import {
  PROVIDER_CONNECTION_FAILED_PREFIX,
  PROVIDER_RESPONSE_INTERRUPTED_MESSAGE,
  PROVIDER_RESPONSE_TIMEOUT_MESSAGE,
  upstreamHttpErrorBody
} from '../../shared/failure/messages'
import { netFetchStandard } from '../network-fetch'
import { safeNetworkErrorCode } from './provider-failure-observation'

import {
  DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
  iterateBoundedResponseBody,
  readBoundedResponseText,
  readSseRecords,
  ResponseBodyLimitError,
  fetchProviderRequest
} from '@aipoch/providers/transport'
import {
  ProviderLoopbackHttpHost,
  ProviderLoopbackRequestError,
  writeProviderLoopbackJson as json,
  type ProviderLoopbackHttpRequest
} from './provider-loopback-http-host'

import {
  messagesToResponses,
  chatCompletionsToResponses,
  countMessagesInputTokens,
  responsesToMessages,
  responsesToChatCompletions,
  responsesStreamToChatCompletionsStream,
  responsesStreamToMessagesStream,
  sanitizeXaiResponsesRequest,
  ResponsesStreamError
} from '@aipoch/providers/protocol'

type Wire = 'messages' | 'chat-completions' | 'responses'
type FailurePhase = 'credential' | 'refresh' | 'request' | 'response' | 'stream'
export type XaiOAuthBridgeTarget = Readonly<{ id: string; model: string }>
export type XaiOAuthBridgeConnection = Readonly<{ baseUrl: string; token: string }>
type XaiOAuthProviderBridgeOptions = Readonly<{
  fetchImpl?: typeof fetch
  adaptChatCompletionsRequest?: (request: Record<string, unknown>) => Record<string, unknown>
  token?: string
}>

const log = createLogger('xai-oauth-bridge')
const STREAM_HEARTBEAT_MS = 15_000
const XAI_CREDENTIAL_FAILURE = 'Could not obtain the xAI OAuth credential.'

function withoutMessagesThinking(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body
  // Claude Code replays thinking blocks in its history. xAI needs its own encrypted reasoning items.
  return {
    ...body,
    messages: body.messages.map((message) =>
      Array.isArray(message?.content)
        ? {
            ...message,
            content: message.content.filter(
              (part: { type?: unknown } | null) =>
                part?.type !== 'thinking' && part?.type !== 'redacted_thinking'
            )
          }
        : message
    )
  }
}

async function* withStreamHeartbeat(
  frames: AsyncIterable<string>,
  signal: AbortSignal
): AsyncGenerator<string> {
  const iterator = frames[Symbol.asyncIterator]()
  let wake: (() => void) | undefined
  const onAbort = (): void => wake?.()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const pending: { outcome?: { next: IteratorResult<string> } | { error: unknown } } = {}
      // Keep one read outstanding across idle periods and release each timer before yielding.
      void iterator.next().then(
        (next) => {
          pending.outcome = { next }
          wake?.()
        },
        (error: unknown) => {
          pending.outcome = { error }
          wake?.()
        }
      )
      while (!pending.outcome) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, STREAM_HEARTBEAT_MS).unref()
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        wake = undefined
        signal.throwIfAborted()
        if (!pending.outcome) yield ': keep-alive\n\n'
      }
      signal.throwIfAborted()
      if ('error' in pending.outcome) throw pending.outcome.error
      if (pending.outcome.next.done) return
      yield pending.outcome.next.value
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    await iterator.return?.()
  }
}

function bridgeFailure(
  phase: FailurePhase,
  error: unknown,
  networkCode?: string
): {
  status: number
  message: string
  type?: 'invalid_upstream_response'
  connectionFailure?: boolean
} {
  if (isProviderResponseTimeout(error))
    return { status: 504, message: PROVIDER_RESPONSE_TIMEOUT_MESSAGE }
  if (phase === 'credential' || phase === 'refresh') {
    if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
      const { reason } = normalizeProviderError(undefined, error.status)
      if (reason === 'request_timeout' || reason === 'server_error') {
        return {
          status: error.status,
          message:
            reason === 'request_timeout'
              ? PROVIDER_RESPONSE_TIMEOUT_MESSAGE
              : XAI_CREDENTIAL_FAILURE
        }
      }
    }
    if (
      networkCode ||
      (error instanceof TypeError && /^(?:fetch failed|failed to fetch)$/i.test(error.message))
    ) {
      return { status: 502, message: PROVIDER_CONNECTION_FAILED_PREFIX, connectionFailure: true }
    }
  }
  if (
    phase === 'refresh' ||
    (phase === 'credential' &&
      error instanceof Error &&
      (error.message === 'Sign in to xAI (Grok) OAuth to continue.' ||
        error.message === 'Your xAI sign-in expired. Sign in again.'))
  )
    return { status: 401, message: 'Authentication required' }
  if (phase === 'credential') return { status: 502, message: XAI_CREDENTIAL_FAILURE }
  if (phase === 'request')
    return { status: 502, message: PROVIDER_CONNECTION_FAILED_PREFIX, connectionFailure: true }
  if (networkCode)
    return {
      status: 502,
      message: PROVIDER_RESPONSE_INTERRUPTED_MESSAGE,
      connectionFailure: true
    }
  return {
    status: 502,
    message: 'The model service returned an invalid response.',
    type: 'invalid_upstream_response'
  }
}

// Stable Claude Code aliases. These names do not change when Anthropic ships a new default Sonnet.
const CLAUDE_CODE_STABLE_ALIASES = Object.freeze([
  'default',
  'sonnet',
  'opus',
  'haiku',
  'best',
  'fable',
  'opusplan'
])

// Snapshot of versioned ids current Claude Code may resolve aliases into. GET /v1/models/:id also
// learns any newer id at runtime so a Claude upgrade does not require a matching app release.
const CLAUDE_CODE_COMPAT_MODEL_IDS = Object.freeze([
  'claude-sonnet-5',
  'claude-opus-5',
  'claude-fable-5',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-sonnet-4-5',
  'claude-opus-4-5',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001'
])

const messagesModel = (id: string): Readonly<{ id: string; type: 'model'; display_name: string }> =>
  Object.freeze({ id, type: 'model', display_name: id })

export class XaiOAuthProviderBridge {
  private readonly targets: ReadonlyMap<string, XaiOAuthBridgeTarget>
  private target: XaiOAuthBridgeTarget
  private readonly advertisedIds: Set<string>
  private readonly host: ProviderLoopbackHttpHost<XaiOAuthBridgeConnection>

  constructor(
    targets: readonly XaiOAuthBridgeTarget[],
    initialTargetId: string,
    private readonly wire: Wire,
    private readonly getAccessToken: (forceRefresh?: boolean) => Promise<string>,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly adaptChatCompletionsRequest?: (
      request: Record<string, unknown>
    ) => Record<string, unknown>,
    token?: string
  ) {
    this.targets = new Map(targets.map((target) => [target.id, target]))
    const initial = this.targets.get(initialTargetId)
    if (!initial) throw new Error('The initial xAI OAuth bridge target is not registered.')
    this.target = initial
    this.advertisedIds = new Set(
      this.wire === 'messages'
        ? [...CLAUDE_CODE_STABLE_ALIASES, ...CLAUDE_CODE_COMPAT_MODEL_IDS]
        : []
    )
    for (const target of targets) this.advertisedIds.add(target.model)
    this.host = new ProviderLoopbackHttpHost({
      diagnosticName: `xai-oauth-${this.wire}`,
      credentialMode: 'bearer-or-api-key',
      ...(token ? { token } : {}),
      createConnection: (origin, token) => ({ baseUrl: origin, token }),
      onUnauthorized: (response) => json(response, 401, { error: { message: 'Unauthorized' } }),
      onError: (error, response) =>
        json(response, error instanceof ProviderLoopbackRequestError ? 400 : 502, {
          error: {
            message:
              error instanceof ProviderLoopbackRequestError ? error.message : 'xAI request failed.'
          }
        }),
      handle: (request, response) => this.handle(request, response)
    })
  }

  start(): Promise<XaiOAuthBridgeConnection> {
    return this.host.start()
  }

  close(): Promise<void> {
    return this.host.close()
  }

  setTarget(id: string): boolean {
    const target = this.targets.get(id)
    if (!target) return false
    this.target = target
    return true
  }

  clearErrorReplay(): void {
    void this.target
  }

  private async handle(
    request: ProviderLoopbackHttpRequest,
    response: ServerResponse
  ): Promise<void> {
    const pathname = request.url.pathname
    if (
      request.method === 'GET' &&
      (pathname === '/v1/models' || pathname.startsWith('/v1/models/'))
    ) {
      log.info('loopback models', { wire: this.wire, path: pathname })
      return this.writeModels(response, pathname)
    }
    if (request.method !== 'POST')
      return json(response, 405, { error: { message: 'Method not allowed' } })
    const expected = `/v1/${this.wire === 'chat-completions' ? 'chat/completions' : this.wire}`
    if (this.wire === 'messages' && pathname === '/v1/messages/count_tokens') {
      return json(response, 200, {
        input_tokens: countMessagesInputTokens(await request.readJsonObject())
      })
    }
    if (pathname !== expected) return json(response, 404, { error: { message: 'Not found' } })
    const receivedBody = await request.readJsonObject()
    const body =
      this.wire === 'chat-completions' && this.adaptChatCompletionsRequest
        ? this.adaptChatCompletionsRequest(receivedBody)
        : receivedBody
    const requestModel =
      typeof body.model === 'string' && body.model ? body.model : this.target.model
    this.advertise(requestModel)
    const operationId = randomUUID()
    log.info('loopback request', {
      operationId,
      wire: this.wire,
      path: pathname,
      requestModel,
      upstreamModel: this.target.model
    })
    const wantsStream = body.stream === true
    const includeUsage =
      typeof body.stream_options === 'object' &&
      body.stream_options !== null &&
      'include_usage' in body.stream_options &&
      body.stream_options.include_usage === true
    const upstreamBody =
      this.wire === 'responses'
        ? { ...sanitizeXaiResponsesRequest(body), model: this.target.model }
        : this.wire === 'messages'
          ? {
              ...messagesToResponses(withoutMessagesThinking(body), this.target.model),
              stream: wantsStream
            }
          : { ...chatCompletionsToResponses(body, this.target.model), stream: wantsStream }
    let phase: FailurePhase = 'credential'
    let upstream: Response | undefined
    const requestIds = (): Record<string, string> =>
      upstream ? providerRequestIdHeaders(upstream.headers) : {}
    const forwardRequestIds = (): void => {
      for (const [name, id] of Object.entries(requestIds())) response.setHeader(name, id)
    }
    const send = async (refresh: boolean): Promise<Response> => {
      phase = refresh ? 'refresh' : 'credential'
      const token = await this.accessToken(request.signal, refresh)
      request.signal.throwIfAborted()
      phase = 'request'
      upstream = undefined
      return fetchProviderRequest(this.fetchImpl, 'https://api.x.ai/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(upstreamBody),
        signal: request.signal
      })
    }
    const logFailure = (
      status: number,
      connectionFailure: boolean,
      errorCode?: string,
      reason?: ProviderErrorReason
    ): void =>
      log.warn('loopback request failed', {
        operationId,
        phase,
        status,
        upstreamStatus: upstream?.status,
        requestId: Object.values(requestIds())[0],
        connectionFailure,
        errorCode,
        reason
      })
    try {
      upstream = await send(false)
      if (upstream.status === 401) {
        void upstream.body?.cancel().catch(() => undefined)
        upstream = await send(true)
      }
      forwardRequestIds()
      phase = 'response'
      if (!upstream.ok) {
        const { reason, providerExcerpt } = await normalizeUpstreamError(
          upstream,
          request.signal,
          providerErrorExcerpt
        )
        logFailure(upstream.status, false, undefined, reason)
        return json(
          response,
          upstream.status,
          upstreamHttpErrorBody(upstream.status, reason, providerExcerpt)
        )
      }
      const contentType = upstream.headers.get('content-type')
      const translateSse =
        wantsStream &&
        this.wire !== 'responses' &&
        contentType?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream'
      if (wantsStream && (this.wire === 'responses' || translateSse)) {
        response.writeHead(translateSse ? 200 : upstream.status, {
          'content-type': translateSse ? 'text/event-stream' : (contentType ?? 'text/event-stream'),
          'cache-control': 'no-cache'
        })
        if (!upstream.body && this.wire === 'responses') return void response.end()
        phase = 'stream'
        response.flushHeaders()
        const status = upstream.status
        const source = Readable.from(
          this.wire === 'responses'
            ? iterateBoundedResponseBody(
                upstream,
                DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
                'xAI Responses upstream stream',
                request.signal
              )
            : this.translateStream(upstream, request.signal, requestModel, includeUsage, (reason) =>
                logFailure(status, false, 'response_failed', reason)
              )
        )
        // pipeline destroys the client socket on upstream failure, which also aborts request.signal.
        source.once('error', (error) => {
          if (request.signal.aborted) return
          if (error instanceof ResponsesStreamError) {
            logFailure(status, error.code === 'missing_terminal', error.code)
          } else {
            logFailure(
              status,
              !(error instanceof ResponseBodyLimitError) && !isProviderResponseTimeout(error),
              safeNetworkErrorCode(error)
            )
          }
        })
        await pipeline(source, response)
        return
      }
      const payload = JSON.parse(
        await readBoundedResponseText(
          upstream,
          DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
          'xAI Responses upstream response',
          undefined,
          request.signal
        )
      ) as Record<string, unknown>
      if (this.wire === 'responses') return json(response, upstream.status, payload)
      const translated =
        this.wire === 'messages'
          ? responsesToMessages(payload, requestModel)
          : responsesToChatCompletions(payload, requestModel)
      if (!wantsStream) return json(response, 200, translated)
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (this.wire === 'messages') this.writeMessagesStream(response, translated)
      else this.writeChatStream(response, translated, includeUsage)
    } catch (error) {
      if (request.signal.aborted || response.headersSent) throw error
      if (error instanceof ApplicationCommandError) throw error
      const networkCode = safeNetworkErrorCode(error)
      const {
        status,
        message,
        type = 'upstream_error',
        connectionFailure = false
      } = bridgeFailure(phase, error, networkCode)
      logFailure(status, connectionFailure, networkCode)
      forwardRequestIds()
      if (message === PROVIDER_CONNECTION_FAILED_PREFIX)
        response.setHeader('x-open-science-provider-failure', 'connection')
      return json(response, status, { error: { type, status, message } })
    }
  }

  private async *translateStream(
    upstream: Response,
    signal: AbortSignal,
    model: string,
    includeUsage: boolean,
    reportFailure: (reason: ProviderErrorReason) => void
  ): AsyncGenerator<string> {
    const records = readSseRecords(upstream, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES, signal)
    const options = {
      model,
      classifyProviderError: (error: unknown) => normalizeProviderError(error).reason
    }
    const frames =
      this.wire === 'messages'
        ? responsesStreamToMessagesStream(records, options)
        : responsesStreamToChatCompletionsStream(records, { ...options, includeUsage })
    try {
      yield* withStreamHeartbeat(frames, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof ResponsesStreamError) || error.code !== 'response_failed') throw error
      const reason = readProviderErrorCode(error.reason) ?? 'provider_error'
      reportFailure(reason)
      const message =
        reason === 'request_timeout'
          ? PROVIDER_RESPONSE_TIMEOUT_MESSAGE
          : 'The model provider reported a streaming error.'
      if (this.wire === 'messages') {
        const event = { type: 'error', error: { type: 'api_error', code: reason, message } }
        yield `event: error\ndata: ${JSON.stringify(event)}\n\n`
      } else {
        yield `data: ${JSON.stringify({ error: { type: reason, code: reason, message } })}\n\n`
      }
    }
  }

  private advertise(id: string): void {
    if (id) this.advertisedIds.add(id)
  }

  private writeModels(response: ServerResponse, pathname: string): void {
    if (pathname === '/v1/models') {
      const models = [...this.advertisedIds].map((id) =>
        this.wire === 'messages' ? messagesModel(id) : { id, object: 'model', owned_by: 'xai' }
      )
      return json(
        response,
        200,
        this.wire === 'messages'
          ? { data: models, has_more: false }
          : { object: 'list', data: models }
      )
    }
    const id = decodeURIComponent(pathname.slice('/v1/models/'.length))
    if (!id) {
      return json(response, 404, {
        error: { type: 'not_found_error', message: 'Model not found' }
      })
    }
    if (this.wire === 'messages' || this.advertisedIds.has(id)) {
      this.advertise(id)
      return json(
        response,
        200,
        this.wire === 'messages' ? messagesModel(id) : { id, object: 'model', owned_by: 'xai' }
      )
    }
    return json(response, 404, {
      error: { type: 'not_found_error', message: `Model ${id} not found` }
    })
  }

  private async accessToken(signal: AbortSignal, forceRefresh: boolean): Promise<string> {
    signal.throwIfAborted()
    let abort: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    try {
      // Stop this caller's wait, not the shared refresh that may need to save a rotated token.
      const token = await Promise.race([this.getAccessToken(forceRefresh), cancelled])
      signal.throwIfAborted()
      return token
    } finally {
      signal.removeEventListener('abort', abort!)
    }
  }

  private writeMessagesStream(response: ServerResponse, message: Record<string, unknown>): void {
    const content = Array.isArray(message.content) ? message.content : []
    const event = (type: string, data: unknown): void => {
      response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    event('message_start', { type: 'message_start', message: { ...message, content: [] } })
    content.forEach((block, index) => {
      if (!block || typeof block !== 'object') return
      const typedBlock = block as Record<string, unknown>
      if (typedBlock.type === 'tool_use') {
        event('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: typedBlock.id,
            name: typedBlock.name,
            input: {}
          }
        })
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(typedBlock.input ?? {}) }
        })
      } else {
        event('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: { type: 'text', text: '' }
        })
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: String(typedBlock.text ?? '') }
        })
      }
      event('content_block_stop', { type: 'content_block_stop', index })
    })
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason },
      usage: message.usage
    })
    event('message_stop', { type: 'message_stop' })
    response.end()
  }

  private writeChatStream(
    response: ServerResponse,
    completion: Record<string, unknown>,
    includeUsage: boolean
  ): void {
    const choices = Array.isArray(completion.choices) ? completion.choices : []
    const first = choices[0] as Record<string, unknown> | undefined
    const message =
      first && typeof first.message === 'object' ? (first.message as Record<string, unknown>) : {}
    const chunk = (delta: unknown, finishReason: unknown = null): void => {
      response.write(
        `data: ${JSON.stringify({ id: completion.id, object: 'chat.completion.chunk', created: completion.created, model: completion.model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...(includeUsage ? { usage: null } : {}) })}\n\n`
      )
    }
    chunk({ role: 'assistant', content: message.content, tool_calls: message.tool_calls })
    chunk({}, first?.finish_reason)
    if (includeUsage) {
      response.write(
        `data: ${JSON.stringify({ id: completion.id, object: 'chat.completion.chunk', created: completion.created, model: completion.model, choices: [], usage: completion.usage })}\n\n`
      )
    }
    response.end('data: [DONE]\n\n')
  }
}

export const claudeCodeLoopbackEnv = (
  connection: XaiOAuthBridgeConnection,
  xai = false
): Record<string, string> => ({
  ANTHROPIC_BASE_URL: connection.baseUrl,
  ANTHROPIC_AUTH_TOKEN: connection.token,
  ANTHROPIC_API_KEY: connection.token,
  ...(xai
    ? {
        ANTHROPIC_MODEL: 'sonnet',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'fable'
      }
    : {})
})

export const createXaiOAuthProviderBridge = (
  targets: readonly XaiOAuthBridgeTarget[],
  initialTargetId: string,
  wire: Wire,
  getAccessToken: ((forceRefresh?: boolean) => Promise<string>) | undefined,
  fetchOrOptions: typeof fetch | XaiOAuthProviderBridgeOptions = netFetchStandard
): XaiOAuthProviderBridge => {
  if (!getAccessToken) throw new Error('xAI OAuth is unavailable.')
  const options =
    typeof fetchOrOptions === 'function' ? { fetchImpl: fetchOrOptions } : fetchOrOptions
  return new XaiOAuthProviderBridge(
    targets,
    initialTargetId,
    wire,
    getAccessToken,
    options.fetchImpl ?? netFetchStandard,
    options.adaptChatCompletionsRequest,
    options.token
  )
}
