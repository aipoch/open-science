import { resolveProviderHttpAccess } from './provider-http-access'
import type { EmptyOutputRecovery } from './backend-target'
import {
  observeProviderFailure,
  type ProviderFailureObserver
} from './provider-failure-observation'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { createLogger, errorLogFields, type Logger } from '@aipoch/diagnostics/node'
import { normalizeMessagesRootUrl } from '@aipoch/providers/protocol'
import {
  DEFAULT_MAX_PROVIDER_RESPONSE_BYTES,
  readSseRecords,
  fetchProviderRequest,
  withProviderRequestPolicy,
  type ProviderRequestPolicy
} from '@aipoch/providers/transport'
import {
  copyProviderResponseHeaders,
  PROVIDER_HOP_BY_HOP_HEADERS,
  ProviderLoopbackHttpHost,
  ProviderLoopbackRequestError,
  writeProviderLoopbackJson as json,
  withProviderConnectionMarker,
  type ProviderLoopbackHttpRequest
} from './provider-loopback-http-host'
import {
  DeterministicProviderErrorReplay,
  isDeterministicProviderErrorStatus,
  providerErrorClientStatus,
  providerRequestHeadersFingerprint,
  providerRequestFingerprint,
  readBoundedProviderErrorBody
} from './provider-error-replay'

const ALLOWED_PATHS = new Set(['/v1/messages', '/v1/messages/count_tokens'])
type ProviderErrorSnapshot = Readonly<{
  body: Buffer
  headers: Record<string, string>
  status: number
}>

const defaultDiagnostics = createLogger('provider-loopback')

const upstreamOrigin = (baseUrl: string): string | undefined => {
  try {
    return new URL(baseUrl).origin
  } catch {
    return undefined
  }
}

export type MessagesBridgeTarget = Readonly<{
  id: string
  onProviderFailure?: ProviderFailureObserver
  allowInsecureHttp?: boolean
  isInsecureHttpAllowed?: (url: string) => Promise<boolean>
  baseUrl: string
  key?: string
  requestPolicy?: ProviderRequestPolicy
  model: string
  emptyOutputRecovery?: EmptyOutputRecovery
  backgroundModel?: string
  useApiKeyHeader?: boolean
}>

export type MessagesBridgeConnection = Readonly<{
  baseUrl: string
  token: string
}>

const requestHeaders = (
  request: ProviderLoopbackHttpRequest,
  key?: string,
  useApiKeyHeader = false
): Headers => {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    const normalized = name.toLowerCase()
    if (
      PROVIDER_HOP_BY_HOP_HEADERS.has(normalized) ||
      normalized === 'content-encoding' ||
      // Fetch decodes upstream responses, so it must negotiate its own supported encodings.
      normalized === 'accept-encoding' ||
      normalized === 'authorization' ||
      normalized === 'x-api-key' ||
      normalized.startsWith('sec-fetch-') ||
      value === undefined
    ) {
      continue
    }
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }
  if (key) {
    if (useApiKeyHeader) headers.set('x-api-key', key)
    else headers.set('authorization', `Bearer ${key}`)
  }
  headers.set('content-type', 'application/json')
  return headers
}

async function* observeEmptyOutput(
  records: AsyncIterable<string>,
  onExhausted: () => void
): AsyncGenerator<string> {
  let thinking = false
  let otherContent = false
  for await (const record of records) {
    const data = record
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5))
      .join('\n')
    if (data) {
      try {
        const event = JSON.parse(data)
        if (event.type === 'content_block_start') {
          const block = event.content_block
          if (block?.type === 'thinking') thinking = true
          else if (block?.type !== 'text' || block.text?.trim()) otherContent = true
        } else if (event.delta?.type === 'text_delta' && event.delta.text?.trim())
          otherContent = true
        else if (
          event.type === 'message_delta' &&
          event.delta?.stop_reason === 'max_tokens' &&
          thinking &&
          !otherContent
        )
          onExhausted()
      } catch {
        // An unknown record cannot establish that the response contained only thinking.
        otherContent = true
      }
    }
    yield record + '\n\n'
  }
}

export class MessagesBridge {
  private readonly targets: ReadonlyMap<string, MessagesBridgeTarget>
  private readonly host: ProviderLoopbackHttpHost<MessagesBridgeConnection>
  private target: MessagesBridgeTarget
  private readonly fetchImpl: typeof fetch
  private readonly diagnostics: Pick<Logger, 'error'>
  private readonly deterministicErrors =
    new DeterministicProviderErrorReplay<ProviderErrorSnapshot>()

  constructor(
    targets: readonly MessagesBridgeTarget[],
    initialTargetId: string,
    fetchImpl: typeof fetch = fetch,
    diagnostics: Pick<Logger, 'error'> = defaultDiagnostics,
    options: Readonly<{ token?: string }> = {}
  ) {
    this.targets = new Map(targets.map((target) => [target.id, target]))
    const initial = this.targets.get(initialTargetId)
    this.fetchImpl = fetchImpl
    this.diagnostics = diagnostics
    if (!initial) throw new Error('The initial Messages bridge target is not registered.')
    this.target = initial
    this.host = new ProviderLoopbackHttpHost({
      diagnosticName: 'messages',
      credentialMode: 'bearer-or-api-key',
      ...(options.token ? { token: options.token } : {}),
      createConnection: (origin, token) => Object.freeze({ baseUrl: origin, token }),
      onUnauthorized: (response) =>
        json(response, 401, {
          error: { type: 'authentication_error', message: 'Unauthorized' }
        }),
      onError: (error, response) => {
        if (response.headersSent) {
          response.destroy(error instanceof Error ? error : undefined)
          return
        }
        const requestError = error instanceof ProviderLoopbackRequestError
        json(response, requestError ? 400 : 502, {
          error: {
            type: requestError ? 'invalid_request_error' : 'api_error',
            message: error instanceof Error ? error.message : 'Messages provider request failed.'
          }
        })
      },
      handle: (request, response) => this.handle(request, response)
    })
  }

  setTarget(targetId: string): boolean {
    const target = this.targets.get(targetId)
    if (!target) return false
    if (this.target.id !== target.id) this.deterministicErrors.clear()
    this.target = target
    return true
  }

  clearErrorReplay(): void {
    this.deterministicErrors.clear()
  }

  async start(): Promise<MessagesBridgeConnection> {
    return this.host.start()
  }

  async close(): Promise<void> {
    this.deterministicErrors.clear()
    await this.host.close()
  }

  private async handle(
    request: ProviderLoopbackHttpRequest,
    response: ServerResponse
  ): Promise<void> {
    if (request.method !== 'POST') {
      json(response, 405, {
        error: { type: 'invalid_request_error', message: 'Method not allowed' }
      })
      return
    }

    const requestUrl = request.url
    if (!ALLOWED_PATHS.has(requestUrl.pathname)) {
      json(response, 404, { error: { type: 'not_found_error', message: 'Not found' } })
      return
    }

    const target = this.target
    const parsed = await request.readJsonObject()
    const requestedModel = typeof parsed.model === 'string' ? parsed.model : undefined
    const background =
      target.backgroundModel !== undefined && requestedModel === target.backgroundModel
    const model = background ? requestedModel : target.model
    const recovery =
      !background && requestUrl.pathname === '/v1/messages' ? target.emptyOutputRecovery : undefined
    if (recovery?.mode === 'disable-thinking') {
      defaultDiagnostics.info('Sending Film model request with thinking disabled', { model })
      parsed.thinking = { type: 'disabled' }
      if (
        parsed.output_config &&
        typeof parsed.output_config === 'object' &&
        'effort' in parsed.output_config
      )
        delete parsed.output_config.effort
    }
    const body = JSON.stringify({ ...parsed, model })
    const headersToForward = requestHeaders(request, target.key, target.useApiKeyHeader)
    const replayKey = providerRequestFingerprint(
      target.id,
      `${requestUrl.pathname}${requestUrl.search}`,
      providerRequestHeadersFingerprint(headersToForward),
      body
    )
    const baseUrl = normalizeMessagesRootUrl(target.baseUrl)
    if (!baseUrl) throw new Error('The Messages provider target has no valid base URL.')
    const upstreamUrl = `${baseUrl}${requestUrl.pathname}${requestUrl.search}`
    const allowInsecureHttp = await resolveProviderHttpAccess(target, upstreamUrl)
    const replay = this.deterministicErrors.get(replayKey)
    if (replay) {
      response.writeHead(replay.status, replay.headers)
      response.end(replay.body)
      return
    }
    const startedAt = Date.now()
    let upstream: Response
    try {
      if (recovery?.mode === 'observe') {
        const disabled =
          parsed.thinking &&
          typeof parsed.thinking === 'object' &&
          'type' in parsed.thinking &&
          parsed.thinking.type === 'disabled'
        recovery.onRequest(disabled ? undefined : target.id)
      }
      upstream = await fetchProviderRequest(
        withProviderConnectionMarker(
          withProviderRequestPolicy(this.fetchImpl, target.requestPolicy, target.key),
          response
        ),
        upstreamUrl,
        {
          allowInsecureHttp,
          method: 'POST',
          headers: headersToForward,
          body,
          signal: request.signal
        }
      )
    } catch (error) {
      const origin = upstreamOrigin(baseUrl)
      this.diagnostics.error('anthropic provider request failed', {
        targetId: target.id,
        path: requestUrl.pathname,
        ...(origin ? { upstreamOrigin: origin } : {}),
        ...errorLogFields(error)
      })
      throw error
    }
    const headers = copyProviderResponseHeaders(upstream.headers)
    if (isDeterministicProviderErrorStatus(upstream.status)) {
      const upstreamBody = await readBoundedProviderErrorBody(upstream, {
        signal: request.signal
      })
      await observeProviderFailure(
        target.onProviderFailure,
        { model, endpoint: 'messages', startedAt },
        upstream.status,
        upstreamBody.complete ? upstreamBody.body.toString('utf8') : undefined
      )
      delete headers['content-encoding']
      if (!upstreamBody.complete) headers['content-type'] = 'application/json'
      const bodyToReplay = upstreamBody.complete
        ? upstreamBody.body
        : Buffer.from(
            JSON.stringify({
              error: {
                type: 'invalid_request_error',
                message: `Provider request failed with status ${upstream.status}`
              }
            })
          )
      const snapshot = {
        body: bodyToReplay,
        headers: {
          ...headers,
          'content-length': String(bodyToReplay.byteLength),
          'x-open-science-upstream-status': String(upstream.status)
        },
        status: providerErrorClientStatus(upstream.status)
      }
      this.deterministicErrors.remember(replayKey, upstream.status, snapshot)
      response.writeHead(snapshot.status, snapshot.headers)
      response.end(snapshot.body)
      return
    }
    response.statusCode = upstream.status
    response.statusMessage = upstream.statusText
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value)
    if (!upstream.body) {
      response.end()
      return
    }
    if (
      recovery?.mode === 'observe' &&
      upstream.ok &&
      parsed.stream === true &&
      upstream.headers.get('content-type')?.includes('text/event-stream')
    ) {
      const records = readSseRecords(upstream, DEFAULT_MAX_PROVIDER_RESPONSE_BYTES, request.signal)
      await pipeline(
        Readable.from(
          observeEmptyOutput(records, () => {
            defaultDiagnostics.info('Model exhausted thinking budget without text', { model })
          })
        ),
        response
      )
      return
    }
    await pipeline(Readable.from(upstream.body as AsyncIterable<Uint8Array>), response)
  }
}
