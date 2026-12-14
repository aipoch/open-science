import {
  normalizeUpstreamErrorBody,
  PROVIDER_ERROR_BODY_LIMITS,
  providerErrorExcerpt,
  providerRequestIdHeaders
} from '@aipoch/providers/errors'
import { upstreamHttpErrorBody } from '../../shared/failure/messages'
import { resolveProviderHttpAccess } from './provider-http-access'
import {
  observeProviderFailure,
  type ProviderFailureObserver
} from './provider-failure-observation'
import type { ServerResponse } from 'node:http'

import {
  DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
  readBoundedResponseText,
  fetchProviderRequest,
  withProviderRequestPolicy,
  type ProviderRequestPolicy
} from '@aipoch/providers/transport'
import {
  ProviderLoopbackHttpHost,
  ProviderLoopbackRequestError,
  writeProviderLoopbackJson as json,
  type ProviderLoopbackHttpRequest
} from './provider-loopback-http-host'

import {
  chatCompletionsToResponses,
  responsesToChatCompletions,
  chatCompletionsToMessages,
  messagesToChatCompletions,
  encodeChatCompletionsStream
} from '@aipoch/providers/protocol'

type Json = Record<string, unknown>
type CompatibilityWire = 'messages' | 'responses'

export type ChatCompletionsCompatibilityTarget = Readonly<{
  onProviderFailure?: ProviderFailureObserver
  allowInsecureHttp?: boolean
  isInsecureHttpAllowed?: (url: string) => Promise<boolean>
  endpoint: string
  key?: string
  requestPolicy?: ProviderRequestPolicy
  model: string
  wire: CompatibilityWire
  maxOutputTokens?: number
  adaptRequest?: (request: Json) => Json
}>

export type ChatCompletionsCompatibilityConnection = Readonly<{
  baseUrl: string
  token: string
}>

export class ChatCompletionsCompatibilityBridge {
  private readonly host: ProviderLoopbackHttpHost<ChatCompletionsCompatibilityConnection>

  constructor(
    private readonly target: ChatCompletionsCompatibilityTarget,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.host = new ProviderLoopbackHttpHost({
      diagnosticName: `chat-${target.wire}`,
      credentialMode: 'bearer-or-api-key',
      createConnection: (origin, token) => ({ baseUrl: origin, token }),
      onUnauthorized: (response) =>
        json(response, 401, { error: { type: 'authentication_error', message: 'Unauthorized' } }),
      onError: (error, response) =>
        json(response, error instanceof ProviderLoopbackRequestError ? 400 : 502, {
          error: {
            type:
              error instanceof ProviderLoopbackRequestError ? 'invalid_request_error' : 'api_error',
            message:
              error instanceof Error ? error.message : 'Provider compatibility request failed.'
          }
        }),
      handle: (request, response) => this.handle(request, response)
    })
  }

  start(): Promise<ChatCompletionsCompatibilityConnection> {
    return this.host.start()
  }

  close(): Promise<void> {
    return this.host.close()
  }

  private async handle(
    request: ProviderLoopbackHttpRequest,
    response: ServerResponse
  ): Promise<void> {
    if (request.method !== 'POST' || request.url.pathname !== '/v1/chat/completions') {
      json(response, request.method === 'POST' ? 404 : 405, {
        error: { type: 'invalid_request_error', message: 'Not found' }
      })
      return
    }
    const original = await request.readJsonObject()
    const body = this.target.adaptRequest?.(original) ?? original
    const requestModel =
      typeof body.model === 'string' && body.model ? body.model : this.target.model
    const wantsStream = body.stream === true
    const upstreamBody =
      this.target.wire === 'responses'
        ? chatCompletionsToResponses(body, this.target.model)
        : chatCompletionsToMessages(body, this.target.model, this.target.maxOutputTokens)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.target.key) headers.authorization = `Bearer ${this.target.key}`
    if (this.target.wire === 'messages') headers['anthropic-version'] = '2023-06-01'
    const startedAt = Date.now()
    const allowInsecureHttp = await resolveProviderHttpAccess(this.target, this.target.endpoint)
    const fetchUpstream = withProviderRequestPolicy(
      this.fetchImpl,
      this.target.requestPolicy,
      this.target.key
    )
    const upstream = await fetchProviderRequest(fetchUpstream, this.target.endpoint, {
      allowInsecureHttp,
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: request.signal
    })
    const failureTarget = {
      model: typeof upstreamBody.model === 'string' ? upstreamBody.model : undefined,
      endpoint: this.target.wire,
      startedAt
    }
    for (const [name, id] of Object.entries(providerRequestIdHeaders(upstream.headers)))
      response.setHeader(name, id)
    if (!upstream.ok) {
      const errorSignal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(PROVIDER_ERROR_BODY_LIMITS.timeoutMs)
      ])
      const text = await readBoundedResponseText(
        upstream,
        PROVIDER_ERROR_BODY_LIMITS.maxBytes,
        'Provider compatibility error response',
        undefined,
        errorSignal
      ).catch(() => {
        request.signal.throwIfAborted()
        return undefined
      })
      await observeProviderFailure(
        this.target.onProviderFailure,
        failureTarget,
        upstream.status,
        text
      )
      const { reason, providerExcerpt: excerpt } = normalizeUpstreamErrorBody(
        text ?? '',
        upstream.status,
        upstream.headers.get('content-type'),
        text !== undefined,
        providerErrorExcerpt
      )
      return json(
        response,
        upstream.status,
        upstreamHttpErrorBody(upstream.status, reason, excerpt)
      )
    }
    const payload = JSON.parse(
      await readBoundedResponseText(
        upstream,
        DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
        'Provider compatibility response',
        undefined,
        request.signal
      )
    ) as Json
    const completion =
      this.target.wire === 'responses'
        ? responsesToChatCompletions(payload, requestModel)
        : messagesToChatCompletions(payload, requestModel)
    if (!wantsStream) {
      json(response, 200, completion)
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    response.end(encodeChatCompletionsStream(completion))
  }
}

export type { CompatibilityWire }
