import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_MAX_PROVIDER_RESPONSE_BYTES, readSseRecords } from '@aipoch/providers/transport'

import { XaiOAuthController } from './xai-oauth'
import {
  createXaiOAuthProviderBridge,
  type XaiOAuthProviderBridge
} from './xai-oauth-provider-bridge'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock(import('@aipoch/diagnostics/node'), async (original) => {
  const diagnostics = await original()
  return {
    ...diagnostics,
    createLogger: (scope) => {
      const logger = diagnostics.createLogger(scope)
      return scope === 'xai-oauth-bridge' ? { ...logger, warn } : logger
    }
  }
})

const bridges: XaiOAuthProviderBridge[] = []

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()))
})

const responsesPayload = {
  id: 'resp_1',
  output: [
    { type: 'message', content: [{ type: 'output_text', text: 'Hello from Grok' }] },
    { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"science"}' }
  ],
  usage: { input_tokens: 8, output_tokens: 4 }
}

async function sendModelRequest(
  fetchImpl: typeof fetch,
  getAccessToken: (forceRefresh?: boolean) => Promise<string> = async () => 'fixture-token',
  wire: 'responses' | 'chat-completions' | 'messages' = 'responses',
  stream = false,
  chatOptions: Record<string, unknown> = {}
): Promise<Response> {
  const bridge = createXaiOAuthProviderBridge(
    [{ id: 'active', model: 'grok-4.7' }],
    'active',
    wire,
    getAccessToken,
    fetchImpl
  )
  bridges.push(bridge)
  const connection = await bridge.start()
  const path = wire === 'chat-completions' ? 'chat/completions' : wire
  return fetch(connection.baseUrl + '/v1/' + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + connection.token },
    body: JSON.stringify(
      wire !== 'responses'
        ? { ...chatOptions, messages: [{ role: 'user', content: 'hello' }], stream }
        : { input: 'hello', stream }
    )
  })
}

describe('xAI OAuth provider bridge', () => {
  it.each([
    [502, 'server_error', undefined],
    [503, 'server_error', 'server_error', 'The model is overloaded'],
    [524, 'request_timeout', undefined],
    [403, 'permission_denied', undefined],
    [403, 'content_filtered', 'content_policy_violation'],
    [429, 'rate_limit_exceeded', undefined],
    [429, 'insufficient_quota', 'insufficient_quota', 'Too many requests']
  ] as const)(
    'preserves upstream HTTP %i, %s and the validated request ID',
    async (status, reason, code, excerpt?: string) => {
      warn.mockClear()
      const gateway = createServer((_request, response) => {
        response.writeHead(status, {
          'content-type': code ? 'application/json' : 'text/html',
          'request-id': 'invalid private value',
          'x-request-id': 'gw-request:1',
          'set-cookie': 'private-cookie'
        })
        response.end(
          code
            ? JSON.stringify({
                error: { code, message: excerpt ? `${excerpt} (private detail)` : 'private detail' }
              })
            : '<html>private gateway page</html>'
        )
      })
      await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
      try {
        const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
        const response = await sendModelRequest(
          (_url, init) => fetch(gatewayUrl, init),
          undefined,
          'chat-completions'
        )
        expect(response.status).toBe(status)
        expect(response.headers.get('x-request-id')).toBe('gw-request:1')
        expect(response.headers.has('request-id')).toBe(false)
        expect(response.headers.has('set-cookie')).toBe(false)
        const body = await response.json()
        expect(body.error).toMatchObject({
          code: reason,
          status,
          message: `Upstream HTTP ${status}: ${reason}${excerpt ? `: ${excerpt}` : ''}`
        })
        expect(JSON.stringify(body)).not.toMatch(/private|SyntaxError|Unexpected token/)
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          'loopback request failed',
          expect.objectContaining({
            phase: 'response',
            status,
            upstreamStatus: status,
            requestId: 'gw-request:1',
            connectionFailure: false,
            reason
          })
        )
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private')
      } finally {
        await new Promise<void>((resolve) => gateway.close(() => resolve()))
      }
    }
  )

  it.each(['credential refresh fails', 'second request is unauthorized'])(
    'retains the final 401 when %s',
    async (scenario) => {
      const refreshFails = scenario === 'credential refresh fails'
      const token = vi.fn(async (refresh?: boolean) => {
        if (refresh && refreshFails) throw new Error('private refresh error')
        return 'fixture-token'
      })
      let attempts = 0
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: { message: 'private token' } },
          { status: 401, headers: { 'request-id': 'attempt-' + ++attempts } }
        )
      )
      const response = await sendModelRequest(upstream, token)
      expect(response.status).toBe(401)
      expect(response.headers.get('request-id')).toBe(refreshFails ? 'attempt-1' : 'attempt-2')
      expect(await response.text()).not.toContain('private')
      expect(token.mock.calls).toEqual([[false], [true]])
      expect(upstream).toHaveBeenCalledTimes(refreshFails ? 1 : 2)
    }
  )

  it('distinguishes a response timeout from a connection failure before headers', async () => {
    const response = await sendModelRequest(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('private'), { code: 'UND_ERR_HEADERS_TIMEOUT' })
      })
    })
    expect(response.status).toBe(504)
    expect(response.headers.has('x-open-science-provider-failure')).toBe(false)
    expect(await response.json()).toMatchObject({
      error: { status: 504, message: 'Model response timed out' }
    })
  })

  it.each([
    ['ECONNRESET', 502, 'Could not connect to the model provider'],
    ['UND_ERR_HEADERS_TIMEOUT', 504, 'Model response timed out'],
    [undefined, 502, 'Could not connect to the model provider']
  ] as const)(
    'preserves a refresh network failure (%s) after a 401',
    async (code, status, message) => {
      warn.mockClear()
      const getAccessToken = vi.fn(async (refresh?: boolean) => {
        if (refresh) {
          throw new TypeError(
            'fetch failed',
            code
              ? { cause: Object.assign(new Error('private network detail'), { code }) }
              : undefined
          )
        }
        return 'fixture-token'
      })
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: { code: 'invalid_api_key' } },
          { status: 401, headers: { 'request-id': 'first-attempt' } }
        )
      )
      const response = await sendModelRequest(upstream, getAccessToken)
      expect(response.status).toBe(status)
      expect(response.headers.get('request-id')).toBe('first-attempt')
      expect(response.headers.get('x-open-science-provider-failure')).toBe(
        status === 502 ? 'connection' : null
      )
      await expect(response.json()).resolves.toMatchObject({ error: { status, message } })
      expect(getAccessToken.mock.calls).toEqual([[false], [true]])
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        'loopback request failed',
        expect.objectContaining({
          phase: 'refresh',
          status,
          upstreamStatus: 401,
          requestId: 'first-attempt',
          connectionFailure: status === 502,
          errorCode: code
        })
      )
    }
  )

  it.each([
    ['an OAuth gateway timeout', 504, 'Model response timed out'],
    ['a reset while reading the OAuth response', 502, 'Could not connect to the model provider']
  ] as const)('keeps %s separate from credential rejection', async (_case, status, message) => {
    const fetchOAuth = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          issuer: 'https://auth.x.ai',
          device_authorization_endpoint: 'https://auth.x.ai/device',
          token_endpoint: 'https://auth.x.ai/token'
        })
      )
      .mockResolvedValueOnce(Response.json({ access_token: 'fixture-access' }))
      .mockImplementationOnce(async () =>
        status === 504
          ? new Response('<html>private gateway response</html>', { status })
          : new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError('terminated', { cause: { code: 'ECONNRESET' } }))
                }
              })
            )
      )
    const store = {
      load: async () => ({ keyRef: 'fixture-ref', refreshToken: 'fixture-refresh' }),
      save: vi.fn(async () => 'fixture-ref'),
      clear: vi.fn(async () => undefined)
    }
    const oauth = new XaiOAuthController({ store, fetch: fetchOAuth })
    onTestFinished(() => oauth.dispose())
    const response = await sendModelRequest(
      async () => new Response(null, { status: 401, headers: { 'request-id': 'first-attempt' } }),
      (refresh) => oauth.getAccessToken(refresh)
    )
    expect(response.status).toBe(status)
    expect(response.headers.get('request-id')).toBe('first-attempt')
    expect(response.headers.get('x-open-science-provider-failure')).toBe(
      status === 502 ? 'connection' : null
    )
    await expect(response.json()).resolves.toEqual({
      error: { status, message, type: 'upstream_error' }
    })
    expect(store.save).not.toHaveBeenCalled()
    expect(store.clear).not.toHaveBeenCalled()
  })

  it.each(['responses', 'chat-completions'] as const)(
    'preserves an upstream disconnect after headers on %s',
    async (wire) => {
      let disconnect!: () => void
      const gateway = createServer((_req, res) => {
        res.writeHead(200, {
          'x-request-id': 'partial-response',
          'content-type': wire === 'responses' ? 'text/event-stream' : 'application/json'
        })
        res.write(wire === 'responses' ? 'data: first\n\n' : '{"output":')
        disconnect = () => res.destroy()
        if (wire !== 'responses') setTimeout(disconnect, 50)
      })
      await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
      try {
        const url = 'http://127.0.0.1:' + (gateway.address() as AddressInfo).port
        const response = await sendModelRequest(
          (_url, init) => fetch(url, init),
          undefined,
          wire,
          true
        )
        expect(response.headers.get('x-request-id')).toBe('partial-response')
        if (wire === 'responses') {
          expect(response.status).toBe(200)
          const reader = response.body!.getReader()
          expect(new TextDecoder().decode((await reader.read()).value)).toContain('first')
          disconnect()
          await expect(reader.read()).rejects.toThrow()
        } else {
          expect(response.status).toBe(502)
          expect(response.headers.has('x-open-science-provider-failure')).toBe(false)
          expect(await response.json()).toMatchObject({
            error: { message: 'API Error: Connection closed mid-response' }
          })
        }
      } finally {
        gateway.closeAllConnections()
        await new Promise<void>((resolve) => gateway.close(() => resolve()))
      }
    }
  )

  it.each(['disconnect', 'close'])(
    'does not dispatch after %s while another session waits for the shared credential',
    async (action) => {
      let finish!: (token: string) => void
      const credential = new Promise<string>((resolve) => {
        finish = resolve
      })
      const getAccessToken = vi.fn(() => credential)
      const upstream = vi.fn<typeof fetch>(async () => Response.json(responsesPayload))
      const sessions = Array.from({ length: 2 }, () =>
        createXaiOAuthProviderBridge(
          [{ id: 'active', model: 'grok-4.6' }],
          'active',
          'chat-completions',
          getAccessToken,
          upstream
        )
      )
      bridges.push(...sessions)
      const connections = await Promise.all(sessions.map((bridge) => bridge.start()))
      const abort = new AbortController()
      const requests = connections.map((connection, index) =>
        fetch(`${connection.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ messages: [{ role: 'user', content: `session-${index}` }] }),
          ...(index === 0 ? { signal: abort.signal } : {})
        })
      )
      const cancelled = expect(requests[0]).rejects.toBeDefined()
      await vi.waitFor(() => expect(getAccessToken).toHaveBeenCalledTimes(2))
      if (action === 'disconnect') abort.abort()
      else await sessions[0]!.close()
      await cancelled
      // Closing the first listener settles server-side cancellation before releasing the token.
      await sessions[0]!.close()
      finish('shared-rotated-token')
      const response = await requests[1]!
      expect(response.status).toBe(200)
      await response.text()
      expect(upstream).toHaveBeenCalledOnce()
      expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
        input: [{ role: 'user', content: 'session-1' }]
      })
    }
  )

  it('marks a rejected upstream fetch and preserves a real upstream HTTP 502', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ error: { message: 'unavailable' } }, { status: 502 }))
    const bridge = createXaiOAuthProviderBridge(
      [{ id: 'active', model: 'grok-4.6' }],
      'active',
      'responses',
      async () => 'token',
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const send = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ input: 'hello' })
      })
    const rejected = await send()
    expect(rejected.status).toBe(502)
    expect(rejected.headers.get('x-open-science-provider-failure')).toBe('connection')
    const unavailable = await send()
    expect(unavailable.status).toBe(502)
    expect(unavailable.headers.get('x-open-science-provider-failure')).toBeNull()
  })

  it('rejects an oversized successful response before reading its body', async () => {
    let cancelBody: ReturnType<typeof vi.spyOn> | undefined
    const upstream = vi.fn<typeof fetch>(async () => {
      const response = Response.json(responsesPayload, {
        headers: { 'content-length': String(64 * 1024 * 1024 + 1) }
      })
      cancelBody = vi.spyOn(response.body!, 'cancel')
      return response
    })
    const bridge = createXaiOAuthProviderBridge(
      [{ id: 'active', model: 'grok-4.6' }],
      'active',
      'chat-completions',
      vi.fn(async () => 'access-token'),
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello' }] })
    })

    expect(response.status).toBe(502)
    expect(response.headers.get('x-open-science-provider-failure')).toBeNull()
    expect(cancelBody).toHaveBeenCalledOnce()
  })

  it('serves Anthropic messages, local token counts, streams, and a forced 401 refresh', async () => {
    const getAccessToken = vi
      .fn<(forceRefresh?: boolean) => Promise<string>>()
      .mockResolvedValueOnce('access-old')
      .mockResolvedValueOnce('access-new')
      .mockResolvedValue('access-new')
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'expired' } }, { status: 401 }))
      .mockResolvedValue(Response.json(responsesPayload))
    const bridge = createXaiOAuthProviderBridge(
      [{ id: 'active', model: 'grok-4.6' }],
      'active',
      'messages',
      getAccessToken,
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const count = await fetch(`${connection.baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Count this input' }] })
    })
    expect(await count.json()).toMatchObject({ input_tokens: expect.any(Number) })
    expect(upstream).not.toHaveBeenCalled()

    const response = await fetch(`${connection.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': connection.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 128,
        stream: true,
        messages: [
          { role: 'user', content: 'Hello' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'previous thought' },
              { type: 'redacted_thinking', data: 'claude-opaque' },
              { type: 'tool_use', id: 'prior_call', name: 'lookup', input: {} }
            ]
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'prior_call', content: 'result' }]
          }
        ]
      })
    })
    const stream = await response.text()

    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(stream).toContain('"model":"claude-sonnet-5"')
    expect(stream).toContain('"type":"text_delta","text":"Hello from Grok"')
    expect(stream).toContain('"type":"input_json_delta"')
    expect(getAccessToken).toHaveBeenNthCalledWith(1, false)
    expect(getAccessToken).toHaveBeenNthCalledWith(2, true)
    expect(upstream).toHaveBeenCalledTimes(2)
    const retriedRequest = upstream.mock.calls[1]
    expect(retriedRequest?.[0]).toBe('https://api.x.ai/v1/responses')
    expect(retriedRequest?.[1]?.headers).toMatchObject({ authorization: 'Bearer access-new' })
    expect(JSON.parse(String(retriedRequest?.[1]?.body))).toMatchObject({
      model: 'grok-4.6',
      max_output_tokens: 128,
      stream: true,
      input: [
        { role: 'user', content: 'Hello' },
        { type: 'function_call', call_id: 'prior_call', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'prior_call', output: 'result' }
      ]
    })
  })

  it('lists registered Anthropic models so Claude Code can resolve grok-4.6', async () => {
    const bridge = createXaiOAuthProviderBridge(
      [
        { id: 'active', model: 'grok-4.6' },
        { id: 'other', model: 'grok-4.5' }
      ],
      'active',
      'messages',
      vi.fn(async () => 'access-token'),
      vi.fn<typeof fetch>()
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const headers = { authorization: `Bearer ${connection.token}` }

    const list = await fetch(`${connection.baseUrl}/v1/models`, { headers })
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject({
      has_more: false,
      data: expect.arrayContaining([
        { id: 'grok-4.6', type: 'model', display_name: 'grok-4.6' },
        { id: 'grok-4.5', type: 'model', display_name: 'grok-4.5' },
        { id: 'claude-sonnet-5', type: 'model', display_name: 'claude-sonnet-5' },
        { id: 'sonnet', type: 'model', display_name: 'sonnet' }
      ])
    })

    const found = await fetch(`${connection.baseUrl}/v1/models/grok-4.6`, { headers })
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual({
      id: 'grok-4.6',
      type: 'model',
      display_name: 'grok-4.6'
    })

    const alias = await fetch(`${connection.baseUrl}/v1/models/claude-sonnet-4-6`, { headers })
    expect(alias.status).toBe(200)
    expect(await alias.json()).toEqual({
      id: 'claude-sonnet-4-6',
      type: 'model',
      display_name: 'claude-sonnet-4-6'
    })

    const future = await fetch(`${connection.baseUrl}/v1/models/claude-sonnet-6`, { headers })
    expect(future.status).toBe(200)
    const learned = await fetch(`${connection.baseUrl}/v1/models`, { headers })
    expect(await learned.json()).toMatchObject({
      data: expect.arrayContaining([
        { id: 'claude-sonnet-6', type: 'model', display_name: 'claude-sonnet-6' }
      ])
    })
  })

  it('serves OpenAI Chat Completions through the same Responses endpoint', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json(responsesPayload))
    const bridge = createXaiOAuthProviderBridge(
      [{ id: 'active', model: 'grok-4.6' }],
      'active',
      'chat-completions',
      vi.fn(async () => 'access-token'),
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'openai-request-model',
        messages: [{ role: 'user', content: 'Hello' }]
      })
    })
    const completion = (await response.json()) as Record<string, unknown>

    expect(completion).toMatchObject({
      object: 'chat.completion',
      model: 'openai-request-model',
      choices: [{ finish_reason: 'tool_calls' }]
    })
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'grok-4.6',
      input: [{ role: 'user', content: 'Hello' }],
      stream: false
    })
  })

  it('adapts CodeBuddy Chat Completions before translating them to Responses', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json(responsesPayload))
    const adaptChatCompletionsRequest = vi.fn((request: Record<string, unknown>) => ({
      ...request,
      messages: [{ role: 'user', content: 'Adapted input' }]
    }))
    const bridge = createXaiOAuthProviderBridge(
      [{ id: 'active', model: 'grok-4.6' }],
      'active',
      'chat-completions',
      vi.fn(async () => 'access-token'),
      { fetchImpl: upstream, adaptChatCompletionsRequest }
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'openai-request-model',
        messages: [{ role: 'user', content: 'Original input' }]
      })
    })

    expect(adaptChatCompletionsRequest).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: 'user', content: 'Original input' }] })
    )
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'grok-4.6',
      input: [{ role: 'user', content: 'Adapted input' }]
    })
  })
})

it('passes native Responses SSE through before completion, with one refresh on 401', async () => {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const old = Response.json({ error: 'expired' }, { status: 401 })
  const cancelled = vi.spyOn(old.body!, 'cancel')
  const upstream = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(old)
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(value) {
            controller = value
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    )
  const token = vi.fn(async (force?: boolean) => (force ? 'new' : 'old'))
  const bridge = createXaiOAuthProviderBridge(
    [{ id: 'active', model: 'grok' }],
    'active',
    'responses',
    token,
    upstream
  )
  bridges.push(bridge)
  const connection = await bridge.start()
  const pending = fetch(`${connection.baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'override', input: [], stream: true })
  })
  controller.enqueue(encoder.encode('data: {"type":"response.created"}\n\n'))
  const response = await pending
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('response.created')
  expect(cancelled).toHaveBeenCalledOnce()
  expect(token.mock.calls).toEqual([[false], [true]])
  expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toEqual({
    model: 'grok',
    input: [],
    stream: true
  })
  expect(new Headers(upstream.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer new')
  controller.close()
  expect((await reader.read()).done).toBe(true)
})

async function openSseGateway(): Promise<{ fetch: typeof fetch; response: ServerResponse }> {
  let active: ServerResponse
  const server = createServer((request, response) => {
    request.resume()
    if (request.headers.authorization === 'Bearer expired') {
      response.writeHead(401, { 'request-id': 'first-attempt' })
      response.end('Expired credential')
      return
    }
    active = response
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-request-id': 'stream-attempt'
    })
    response.flushHeaders()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  return {
    fetch: (_url, init) => fetch(url, init),
    get response() {
      return active
    }
  }
}

const sse = (event: Record<string, unknown>): string => 'data: ' + JSON.stringify(event) + '\n\n'

it('streams chat headers, heartbeats, text, parallel tools and requested usage through a refreshed HTTP connection', async () => {
  const gateway = await openSseGateway()
  const upstream = vi.fn(gateway.fetch)
  const token = vi.fn(async (force?: boolean) => (force ? 'fresh' : 'expired'))
  // Advance the heartbeat clock while the client and gateway exchange data over real sockets.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const response = await sendModelRequest(upstream, token, 'chat-completions', true, {
      model: 'client-model',
      reasoning_effort: 'xhigh',
      stream_options: { include_usage: true }
    })
    expect(token.mock.calls).toEqual([[false], [true]])
    for (const [, init] of upstream.mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'grok-4.7',
        input: [{ role: 'user', content: 'hello' }],
        reasoning: { effort: 'xhigh' },
        stream: true
      })
    }
    // The upstream has sent only HTTP headers. A buffering bridge cannot reach this point.
    expect(response.status).toBe(200)
    expect(response.headers.get('x-request-id')).toBe('stream-attempt')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    const records = readSseRecords(response, 64 * 1024)
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await records.next()).value).toBe(': keep-alive')
    gateway.response.write(sse({ type: 'response.created', response: { id: 'r1' } }))
    expect((await records.next()).value).toBe(': keep-alive')
    gateway.response.write(sse({ type: 'response.reasoning_text.delta', delta: 'fixture thought' }))
    expect(JSON.parse((await records.next()).value.slice(5))).toMatchObject({
      id: 'r1',
      choices: [{ delta: { role: 'assistant', reasoning_content: 'fixture thought' } }],
      usage: null
    })
    gateway.response.write(
      sse({ type: 'response.reasoning_summary_text.delta', delta: 'redundant thought' })
    )
    expect((await records.next()).value).toBe(': keep-alive')
    gateway.response.write(sse({ type: 'response.output_text.delta', delta: 'first' }))
    expect(JSON.parse((await records.next()).value.slice(5))).toMatchObject({
      id: 'r1',
      model: 'client-model',
      choices: [{ delta: { content: 'first' }, finish_reason: null }],
      usage: null
    })
    for (const id of ['a', 'b']) {
      gateway.response.write(
        sse({
          type: 'response.output_item.added',
          item: {
            type: 'function_call',
            id,
            call_id: 'call_' + id,
            name: 'lookup_' + id,
            arguments: ''
          }
        })
      )
    }
    gateway.response.write(
      sse({ type: 'response.function_call_arguments.delta', item_id: 'b', delta: '{"b":2}' })
    )
    gateway.response.write(
      sse({ type: 'response.function_call_arguments.done', item_id: 'a', arguments: '{}' })
    )
    // End the Responses turn while its HTTP connection is still open.
    gateway.response.write(
      sse({
        type: 'response.completed',
        response: { status: 'completed', usage: { input_tokens: 8, output_tokens: 4 } }
      })
    )
    const rest: string[] = []
    for await (const record of records) rest.push(record)
    expect(rest.pop()).toBe('data: [DONE]')
    const chunks = rest.map((record) => JSON.parse(record.slice(5)))
    expect(chunks.slice(0, 4).map((chunk) => chunk.choices[0].delta.tool_calls[0])).toEqual([
      { index: 0, id: 'call_a', type: 'function', function: { name: 'lookup_a', arguments: '' } },
      { index: 1, id: 'call_b', type: 'function', function: { name: 'lookup_b', arguments: '' } },
      { index: 1, function: { arguments: '{"b":2}' } },
      { index: 0, function: { arguments: '{}' } }
    ])
    expect(chunks.at(-2)).toMatchObject({ choices: [{ finish_reason: 'tool_calls' }], usage: null })
    expect(chunks.at(-1)).toMatchObject({
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
    })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('streams Messages headers, thinking, and serialized tool blocks over the heartbeat pipeline', async () => {
  const gateway = await openSseGateway()
  const upstream = vi.fn(gateway.fetch)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const response = await sendModelRequest(upstream, undefined, 'messages', true, {
      model: 'claude-client',
      max_tokens: 128
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('x-request-id')).toBe('stream-attempt')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({
      model: 'grok-4.7',
      max_output_tokens: 128,
      stream: true
    })
    const records = readSseRecords(response, 64 * 1024)
    await vi.advanceTimersByTimeAsync(30_000)
    expect((await records.next()).value).toBe(': keep-alive')
    expect((await records.next()).value).toBe(': keep-alive')
    gateway.response.write(sse({ type: 'response.created', response: { id: 'resp_messages' } }))
    const decode = (record: string): Record<string, unknown> =>
      JSON.parse(record.split('\ndata: ')[1])
    expect(decode((await records.next()).value)).toMatchObject({
      type: 'message_start',
      message: { id: 'resp_messages', model: 'claude-client', role: 'assistant' }
    })
    gateway.response.write(
      sse({ type: 'response.reasoning_summary_text.delta', delta: 'Think first' })
    )
    expect(decode((await records.next()).value)).toMatchObject({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking' }
    })
    expect(decode((await records.next()).value)).toMatchObject({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Think first' }
    })
    const emit = (event: Record<string, unknown>): void => {
      gateway.response.write(sse(event))
    }
    for (const id of ['a', 'b']) {
      emit({
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id,
          call_id: 'call_' + id,
          name: 'lookup_' + id,
          arguments: ''
        }
      })
    }
    emit({ type: 'response.function_call_arguments.delta', item_id: 'a', delta: '{"a":' })
    emit({ type: 'response.function_call_arguments.delta', item_id: 'b', delta: '{}' })
    emit({ type: 'response.function_call_arguments.delta', item_id: 'a', delta: '2}' })
    emit({ type: 'response.function_call_arguments.done', item_id: 'a', arguments: '{"a":2}' })
    emit({ type: 'response.function_call_arguments.done', item_id: 'b', arguments: '{}' })
    emit({
      type: 'response.completed',
      response: { status: 'completed', usage: { input_tokens: 8, output_tokens: 4 } }
    })
    const rest: Record<string, unknown>[] = []
    for await (const record of records) rest.push(decode(record))
    expect(rest).toEqual([
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'call_a', name: 'lookup_a', input: {} }
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"a":2}' }
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'call_b', name: 'lookup_b', input: {} }
      },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{}' }
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { input_tokens: 8, output_tokens: 4 }
      },
      { type: 'message_stop' }
    ])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['chat-completions', 'socket disconnect'],
  ['chat-completions', 'premature EOF'],
  ['messages', 'socket disconnect'],
  ['messages', 'premature EOF'],
  ['messages', 'invalid tool arguments']
] as const)('interrupts the %s stream on %s without a success frame', async (wire, failure) => {
  warn.mockClear()
  const gateway = await openSseGateway()
  const response = await sendModelRequest(gateway.fetch, undefined, wire, true)
  const records = readSseRecords(response, 64 * 1024)
  gateway.response.write(sse({ type: 'response.output_text.delta', delta: 'partial' }))
  if (wire === 'messages') {
    expect((await records.next()).value).toContain('event: message_start')
    expect((await records.next()).value).toContain('event: content_block_start')
  }
  expect((await records.next()).value).toContain(
    wire === 'messages' ? '"text":"partial"' : '"content":"partial"'
  )
  if (failure === 'socket disconnect') gateway.response.destroy()
  else if (failure === 'invalid tool arguments') {
    gateway.response.end(
      sse({
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'invalid', name: 'lookup', arguments: '[]' }
      })
    )
  } else gateway.response.end()
  const afterFailure: string[] = []
  await expect(
    (async () => {
      for await (const record of records) afterFailure.push(record)
    })()
  ).rejects.toThrow()
  expect(afterFailure).toEqual([])
  expect(warn).toHaveBeenCalledWith(
    'loopback request failed',
    expect.objectContaining({
      operationId: expect.any(String),
      phase: 'stream',
      status: 200,
      upstreamStatus: 200,
      requestId: 'stream-attempt',
      connectionFailure: failure === 'socket disconnect' || failure === 'premature EOF',
      errorCode:
        failure === 'premature EOF'
          ? 'missing_terminal'
          : failure === 'invalid tool arguments'
            ? 'invalid_response'
            : expect.stringMatching(/^(?:UND_ERR_SOCKET|ECONNRESET)$/)
    })
  )
})

it.each([
  ['chat-completions', 'request_timeout', 'request_timeout'],
  ['messages', 'request_timeout', 'request_timeout'],
  ['messages', 'private error identifier', 'provider_error']
] as const)('emits a sanitized %s SSE error for %s', async (wire, code, reason) => {
  warn.mockClear()
  const gateway = await openSseGateway()
  const response = await sendModelRequest(gateway.fetch, undefined, wire, true)
  expect(response.status).toBe(200)
  expect(response.headers.get('x-request-id')).toBe('stream-attempt')
  const records = readSseRecords(response, 64 * 1024)
  gateway.response.write(sse({ type: 'response.output_text.delta', delta: 'partial' }))
  if (wire === 'messages') {
    expect((await records.next()).value).toContain('event: message_start')
    expect((await records.next()).value).toContain('event: content_block_start')
  }
  expect((await records.next()).value).toContain('partial')
  const upstreamError = { code, message: 'private upstream detail' }
  gateway.response.end(
    wire === 'messages'
      ? 'event: error\n' + sse({ error: upstreamError })
      : sse({ type: 'response.failed', response: { error: upstreamError } })
  )
  const frame = (await records.next()).value as string
  const payload = JSON.parse(frame.split('data: ')[1])
  expect(payload.error).toEqual({
    type: wire === 'messages' ? 'api_error' : reason,
    code: reason,
    message:
      reason === 'request_timeout'
        ? 'Model response timed out'
        : 'The model provider reported a streaming error.'
  })
  if (wire === 'messages') {
    expect(frame).toMatch(/^event: error\n/)
    expect(payload.type).toBe('error')
  }
  expect((await records.next()).done).toBe(true)
  expect(frame).not.toMatch(/private|\[DONE\]|message_stop/)
  expect(warn).toHaveBeenCalledWith(
    'loopback request failed',
    expect.objectContaining({
      phase: 'stream',
      status: 200,
      requestId: 'stream-attempt',
      connectionFailure: false,
      errorCode: 'response_failed',
      reason
    })
  )
})

it('cancels the native Responses body when an unannounced chunk exceeds the byte limit', async () => {
  warn.mockClear()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      controller.enqueue(new TextEncoder().encode('data: first\n\n'))
    },
    cancel
  })
  const response = await sendModelRequest(
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    undefined,
    'responses',
    true
  )
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
    stream.enqueue(new Uint8Array(DEFAULT_MAX_PROVIDER_RESPONSE_BYTES))
    await expect(reader.read()).rejects.toThrow()
    expect(cancel).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(
      'loopback request failed',
      expect.objectContaining({ phase: 'stream', connectionFailure: false })
    )
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
})

it.each(['chat-completions', 'messages'] as const)(
  'releases a silent upstream and clears the %s heartbeat when the reader cancels',
  async (wire) => {
    warn.mockClear()
    const gateway = await openSseGateway()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const response = await sendModelRequest(gateway.fetch, undefined, wire, true)
      const upstreamClosed = new Promise<void>((resolve) => gateway.response.once('close', resolve))
      await response.body!.cancel()
      await upstreamClosed
      expect(vi.getTimerCount()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  }
)
