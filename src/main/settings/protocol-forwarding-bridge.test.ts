import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'

import { fetch as nodeFetch } from 'undici'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { bufferChatCompletionsToolNames } from '@aipoch/providers/protocol'

import { adaptCodeBuddyChatCompletionsRequest } from './codebuddy-chat-request-adapter'
import { TeamApiError } from './team-api'
import {
  ProtocolForwardingBridge,
  type ProtocolForwardingBridgeTarget
} from './protocol-forwarding-bridge'
import { OPENCODE_TOOL_IMAGE_REQUEST_FIXTURE } from './provider-tool-image-wire.test-fixtures'
import { TeamTurnReceipts } from './team-turn-receipts'
import { TEAM_USAGE_SESSION_HEADER } from '../../shared/team'

type CapturedRequest = {
  authorization?: string
  body: Record<string, unknown>
  path?: string
}

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

const close = async (server: Server): Promise<void> => {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
}

const createUpstream = (): { requests: CapturedRequest[]; server: Server } => {
  const requests: CapturedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      requests.push({
        authorization: request.headers.authorization,
        body,
        path: request.url
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ model: body.model }))
    })
  })
  return { requests, server }
}

describe('ProtocolForwardingBridge', () => {
  const servers: Server[] = []
  const bridges: ProtocolForwardingBridge[] = []

  afterEach(async () => {
    await Promise.all(bridges.splice(0).map((bridge) => bridge.close()))
    await Promise.all(servers.splice(0).map(close))
  })

  it('binds each Team receipt to the prompt that admitted the request', async () => {
    const receipts = new TeamTurnReceipts()
    const deploymentKey = 'f'.repeat(64)
    const oldId = 'req_abcdefghijklmnop'
    const newId = 'req_qrstuvwxyzABCDEF'
    const started = Promise.withResolvers<void>()
    const oldResponse = Promise.withResolvers<Response>()
    const fetchUpstream = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        started.resolve()
        return oldResponse.promise
      })
      .mockResolvedValueOnce(new Response('{}', { headers: { 'x-request-id': newId } }))
    const endpoint = 'https://team.example.com/v1/chat/completions'
    const bridge = new ProtocolForwardingBridge(
      [
        {
          id: 'team',
          model: 'model',
          wire: 'chat-completions',
          endpoint,
          teamUsageDeploymentKey: deploymentKey,
          captureTeamReceipt: receipts.forHeaders(TEAM_USAGE_SESSION_HEADER),
          resolveConnection: async () => ({ endpoint, key: 'local-only' })
        }
      ],
      'team',
      fetchUpstream
    )
    bridges.push(bridge)
    const { baseUrl, token } = await bridge.start()
    const send = (): Promise<string> =>
      fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, [TEAM_USAGE_SESSION_HEADER]: 'ses_x' },
        body: JSON.stringify({ messages: [] })
      }).then((response) => response.text())

    const stopOld = receipts.begin('ses_x')
    const pending = send()
    await Promise.race([
      started.promise,
      pending.then(() => {
        throw new Error('Request was not forwarded')
      })
    ])
    expect(stopOld()).toEqual({ recordRefs: [], incomplete: true })
    const stopNew = receipts.begin('ses_x')
    try {
      await send()
    } finally {
      oldResponse.resolve(new Response('{}', { headers: { 'x-request-id': oldId } }))
      await pending
    }
    expect(stopNew()).toEqual({ recordRefs: [`${deploymentKey}:${newId}`] })
    expect(
      fetchUpstream.mock.calls.every(
        ([, init]) => !new Headers(init?.headers).has(TEAM_USAGE_SESSION_HEADER)
      )
    ).toBe(true)
  })

  it.each([
    [false, 'text/event-stream; charset=utf-8'],
    [true, 'text/event-stream; charset=utf-8'],
    [true, 'Text/Event-Stream ; charset=utf-8']
  ] as const)(
    'adapts late tool names only for an opted-in stream (%s, %s)',
    async (enabled, contentType) => {
      const chunk = (fn: Record<string, unknown>, first = false): string =>
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    ...(first ? { id: 'call-1', type: 'function' } : {}),
                    function: fn
                  }
                ]
              }
            }
          ]
        })}\n\n`
      const input =
        chunk({ arguments: '{' }, true) +
        chunk({ name: 'lookup', arguments: '}' }) +
        'data: [DONE]\n\n'
      const target: ProtocolForwardingBridgeTarget = {
        id: 'late-name',
        wire: 'chat-completions',
        endpoint: 'https://provider.example/v1/chat/completions',
        model: 'model-a',
        ...(enabled ? { adaptStream: bufferChatCompletionsToolNames } : {})
      }
      const bridge = new ProtocolForwardingBridge(
        [target],
        target.id,
        async () => new Response(input, { headers: { 'content-type': contentType } })
      )
      bridges.push(bridge)
      const connection = await bridge.start()
      const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ messages: [], stream: true })
      })
      expect(await response.text()).toBe(
        enabled
          ? chunk({ arguments: '{', name: 'lookup' }, true) +
              chunk({ arguments: '}' }) +
              'data: [DONE]\n\n'
          : input
      )
    }
  )

  it.each([false, true])(
    'decodes upstream compression when the client accepts zstd (stream=%s)',
    async (stream) => {
      const json = '{"type":"message_stop"}'
      const payload = stream ? `event: message_stop\ndata: ${json}\n\n` : json
      // Real Zstandard frames: reproduces the '(' (0x28) JSON error without a zstd runtime dependency.
      const zstd = Buffer.from(
        stream
          ? 'KLUv/SAzfQEAdAJldmVudDogbWVzc2FnZV9zdG9wCmRhdGE6IHsidHlwZSI6IiJ9CgoBAHtuPgE='
          : 'KLUv/SAXuQAAeyJ0eXBlIjoibWVzc2FnZV9zdG9wIn0=',
        'base64'
      )
      const upstream = createServer((request, response) => {
        request.resume()
        request.on('end', () => {
          const encoding = request.headers['accept-encoding']?.includes('zstd') ? 'zstd' : 'gzip'
          response.writeHead(200, {
            'content-type': stream ? 'text/event-stream' : 'application/json',
            'content-encoding': encoding
          })
          response.end(encoding === 'zstd' ? zstd : gzipSync(payload))
        })
      })
      servers.push(upstream)
      const target: ProtocolForwardingBridgeTarget = {
        id: 'compressed-provider',
        wire: 'chat-completions',
        endpoint: `${await listen(upstream)}/v1/chat/completions`,
        model: 'model-a'
      }
      const bridge = new ProtocolForwardingBridge(
        [target],
        target.id,
        nodeFetch as unknown as typeof fetch
      )
      const requestPath = '/v1/chat/completions'
      bridges.push(bridge)
      const connection = await bridge.start()
      const response = await fetch(`${connection.baseUrl}${requestPath}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'accept-encoding': 'gzip, deflate, br, zstd'
        },
        body: JSON.stringify({ model: 'model-a', messages: [], stream })
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-encoding')).toBeNull()
      if (stream) expect(await response.text()).toBe(payload)
      else expect(await response.json()).toEqual({ type: 'message_stop' })
    }
  )

  it('retargets endpoint, credential, and model without replacing the loopback connection', async () => {
    const first = createUpstream()
    const second = createUpstream()
    servers.push(first.server, second.server)
    const targets: ProtocolForwardingBridgeTarget[] = [
      {
        id: 'provider-a/model-a',
        wire: 'chat-completions',
        endpoint: `${await listen(first.server)}/v1/chat/completions`,
        key: 'key-a',
        model: 'model-a'
      },
      {
        id: 'provider-b/model-b',
        wire: 'chat-completions',
        endpoint: `${await listen(second.server)}/custom/chat/completions`,
        key: 'key-b',
        model: 'model-b'
      }
    ]
    const bridge = new ProtocolForwardingBridge(targets, targets[0].id)
    bridges.push(bridge)
    const connection = await bridge.start()

    const send = (model: string): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/chat/completions?ignored=1`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model, messages: [] })
      })

    await expect((await send('untrusted-model')).json()).resolves.toEqual({ model: 'model-a' })
    expect(bridge.setTarget(targets[1].id)).toBe(true)
    await expect((await send('still-untrusted')).json()).resolves.toEqual({ model: 'model-b' })

    expect(first.requests).toEqual([
      {
        authorization: 'Bearer key-a',
        body: { model: 'model-a', messages: [] },
        path: '/v1/chat/completions'
      }
    ])
    expect(second.requests).toEqual([
      {
        authorization: 'Bearer key-b',
        body: { model: 'model-b', messages: [] },
        path: '/custom/chat/completions'
      }
    ])
  })

  it('forwards the Responses wire and fails closed for other paths and unknown targets', async () => {
    const upstream = createUpstream()
    servers.push(upstream.server)
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: `${await listen(upstream.server)}/v1/responses`,
      key: 'key-a',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id)
    bridges.push(bridge)
    const connection = await bridge.start()

    expect(bridge.setTarget('missing/model')).toBe(false)
    const wrongPath = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', input: [] })
    })
    const response = await fetch(`${connection.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'x-api-key': connection.token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', input: [] })
    })

    expect(wrongPath.status).toBe(404)
    expect(response.status).toBe(200)
    expect(upstream.requests).toEqual([
      {
        authorization: 'Bearer key-a',
        body: { model: 'model-a', input: [] },
        path: '/v1/responses'
      }
    ])
  })

  it.each([
    [400, { error: { code: 'model_not_found', message: 'synthetic-secret' } }, 'model-not-found'],
    [404, { error: { type: 'model_not_found' } }, 'model-not-found'],
    [400, { error: { type: 'invalid_request_error', message: 'model not found' } }, undefined],
    [403, { error: { type: 'permission_error' } }, undefined],
    [404, { error: { type: 'not_found_error' } }, undefined],
    [429, { error: { type: 'rate_limit_error' } }, undefined],
    [500, { error: { type: 'server_error' } }, undefined]
  ] as const)(
    'reports only definitive failure for upstream %s %j',
    async (status, body, category) => {
      const onProviderFailure = vi.fn()
      const target: ProtocolForwardingBridgeTarget = {
        id: 'provider/model-a',
        wire: 'responses',
        endpoint: 'https://provider.example.test/v1/responses',
        model: 'model-a',
        onProviderFailure
      }
      const bridge = new ProtocolForwardingBridge([target], target.id, async () =>
        Response.json(body, {
          status,
          headers: { 'x-open-science-upstream-status': 'vendor-metadata' }
        })
      )
      bridges.push(bridge)
      const connection = await bridge.start()
      const response = await fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ input: 'hello' })
      })
      expect(response.status).toBe(status >= 429 ? status : 400)
      expect(response.headers.get('x-open-science-upstream-status')).toBe(
        status >= 429 ? null : String(status)
      )
      if (category)
        expect(onProviderFailure).toHaveBeenCalledExactlyOnceWith({
          startedAt: expect.any(Number),
          category,
          status,
          model: 'model-a',
          endpoint: 'responses'
        })
      else expect(onProviderFailure).not.toHaveBeenCalled()
    }
  )

  it('keeps the failed request observer when its target changes during the request', async () => {
    const firstObserver = vi.fn()
    const nextObserver = vi.fn()
    let finish!: (response: Response) => void
    let started!: () => void
    const accepted = new Promise<void>((resolve) => {
      started = resolve
    })
    const targets: ProtocolForwardingBridgeTarget[] = ['first', 'next'].map((name, index) => ({
      id: name,
      wire: 'responses',
      endpoint: `https://${name}.example.test/v1/responses`,
      model: `${name}-model`,
      onProviderFailure: index ? nextObserver : firstObserver
    }))
    const bridge = new ProtocolForwardingBridge(targets, 'first', async () => {
      started()
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    bridges.push(bridge)
    const connection = await bridge.start()
    const pending = fetch(`${connection.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello' })
    })
    await accepted
    expect(bridge.setTarget('next')).toBe(true)
    finish(Response.json({ error: { type: 'authentication_error' } }, { status: 401 }))
    expect((await pending).status).toBe(400)
    expect(firstObserver).toHaveBeenCalledExactlyOnceWith({
      startedAt: expect.any(Number),
      category: 'auth',
      status: 401,
      model: 'first-model',
      endpoint: 'responses'
    })
    expect(nextObserver).not.toHaveBeenCalled()
  })

  it('preserves the original failure response if health persistence fails', async () => {
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      model: 'model-a',
      onProviderFailure: async () => {
        throw new Error('synthetic-secret-in-persistence-error')
      }
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, async () =>
      Response.json({ error: { type: 'authentication_error' } }, { status: 401 })
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello' })
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { type: 'authentication_error' } })
  })

  it('filters Fetch Metadata headers before invoking the upstream fetch', async () => {
    let upstreamHeaders: Headers | undefined
    const fetchImpl: typeof fetch = async (_input, init) => {
      upstreamHeaders = new Headers(init?.headers)
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' }
      })
    }
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      key: 'key-a',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'x-request-id': 'request-1',
        'session-id': 'codex-conversation',
        'x-opencode-session': 'opencode-conversation'
      },
      body: JSON.stringify({ model: 'ignored', input: [] })
    })

    expect(response.status).toBe(200)
    expect(upstreamHeaders?.get('sec-fetch-site')).toBeNull()
    expect(upstreamHeaders?.get('x-request-id')).toBe('request-1')
    expect(upstreamHeaders?.get('session-id')).toBe('codex-conversation')
    expect(upstreamHeaders?.get('x-opencode-session')).toBe('opencode-conversation')
  })

  it('replays an identical deterministic provider error without a second upstream request', async () => {
    const onProviderFailure = vi.fn()
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { error: { type: 'authentication_error', message: 'Incorrect API key provided' } },
        { status: 401 }
      )
    )
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      key: 'wrong-key',
      onProviderFailure,
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()
    const send = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello' })
      })

    const first = await send()
    const second = await send()

    expect(first.status).toBe(400)
    expect(second.status).toBe(400)
    expect(second.headers.get('x-open-science-upstream-status')).toBe('401')
    await expect(second.json()).resolves.toMatchObject({
      error: { type: 'authentication_error', message: 'Incorrect API key provided' }
    })
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(onProviderFailure).toHaveBeenCalledExactlyOnceWith({
      startedAt: expect.any(Number),
      category: 'auth',
      status: 401,
      model: 'model-a',
      endpoint: 'responses'
    })
  })

  it('turns a declared terminal Team upstream status into a local 400', async () => {
    const target: ProtocolForwardingBridgeTarget = {
      id: 'builtin-lab',
      wire: 'chat-completions',
      endpoint: 'https://lab.example.test/v1/chat/completions',
      model: 'lab:research-default',
      resolveConnection: async () => ({
        endpoint: 'https://lab.example.test/v1/chat/completions',
        key: 'lab-access-token'
      }),
      terminalUpstreamStatuses: [502, 503],
      mapUpstreamError: () => ({
        code: 'UPSTREAM_ERROR',
        message: 'The Lab server could not reach the model provider.'
      })
    }
    const bridge = new ProtocolForwardingBridge(
      [target],
      target.id,
      vi.fn(async () => Response.json({ error: { code: 'UPSTREAM_ERROR' } }, { status: 503 }))
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', messages: [] })
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('x-open-science-upstream-status')).toBe('503')
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'UPSTREAM_ERROR',
        message: 'The Lab server could not reach the model provider.'
      }
    })
  })

  it('leaves an undeclared upstream status unchanged for other providers', async () => {
    const target: ProtocolForwardingBridgeTarget = {
      id: 'custom-provider',
      wire: 'chat-completions',
      endpoint: 'https://provider.example.test/v1/chat/completions',
      model: 'model-a',
      resolveConnection: async () => ({
        endpoint: 'https://provider.example.test/v1/chat/completions',
        key: 'provider-access-token'
      })
    }
    const bridge = new ProtocolForwardingBridge(
      [target],
      target.id,
      vi.fn(async () =>
        Response.json({ error: { message: 'temporary upstream failure' } }, { status: 503 })
      )
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', messages: [] })
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('x-open-science-upstream-status')).toBe('503')
  })

  it('still refreshes a host-owned credential after one upstream 401', async () => {
    const resolveConnection = vi
      .fn()
      .mockResolvedValueOnce({
        endpoint: 'https://provider.example.test/v1/chat/completions',
        key: 'first-token'
      })
      .mockResolvedValueOnce({
        endpoint: 'https://provider.example.test/v1/chat/completions',
        key: 'refreshed-token'
      })
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: { message: 'expired' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ ok: true }, { status: 200 }))
    const target: ProtocolForwardingBridgeTarget = {
      id: 'lab',
      wire: 'chat-completions',
      endpoint: 'https://provider.example.test/v1/chat/completions',
      model: 'model-a',
      resolveConnection,
      refreshOnUnauthorized: true
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', messages: [] })
    })

    expect(response.status).toBe(200)
    expect(resolveConnection).toHaveBeenLastCalledWith(expect.any(AbortSignal), true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('maps a Team unauthorized connection error to a terminal local response', async () => {
    const target: ProtocolForwardingBridgeTarget = {
      id: 'builtin-lab',
      wire: 'chat-completions',
      endpoint: 'https://lab.example.test/v1/chat/completions',
      model: 'lab:research-default',
      resolveConnection: async () => {
        throw new TeamApiError('unauthorized', 'refresh failed')
      },
      mapConnectionError: (error) =>
        error instanceof TeamApiError && error.code === 'unauthorized'
          ? {
              status: 401,
              code: 'unauthorized',
              message: 'Your team sign-in expired. Sign in again.'
            }
          : undefined,
      privateCredentialsErrorMessage: 'The team request failed.'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id)
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', messages: [] })
    })

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      error: {
        type: 'authentication_error',
        code: 'unauthorized',
        message: 'Your team sign-in expired. Sign in again.'
      }
    })
  })

  it('keeps a content filter and validated request ID through a host-owned credential', async () => {
    const endpoint = 'https://provider.example.test/v1/responses'
    const target: ProtocolForwardingBridgeTarget = {
      id: 'private',
      model: 'fixture',
      wire: 'responses',
      endpoint,
      resolveConnection: async () => ({ endpoint, key: 'host-only-key' })
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, async () =>
      Response.json(
        { error: { type: 'content_policy_violation', message: 'private prompt' } },
        {
          status: 403,
          headers: {
            'request-id': 'invalid value',
            'x-request-id': 'subscription-1',
            'set-cookie': 'private cookie'
          }
        }
      )
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(connection.baseUrl + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + connection.token },
      body: JSON.stringify({ input: 'hello' })
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('x-request-id')).toBe('subscription-1')
    expect(response.headers.has('request-id')).toBe(false)
    expect(response.headers.has('set-cookie')).toBe(false)
    const body = await response.json()
    expect(body.error.code).toBe('content_filtered')
    expect(JSON.stringify(body)).not.toContain('private')
  })

  it('keeps a non-auth Team connection failure as a stable 502 without rethrowing', async () => {
    const target: ProtocolForwardingBridgeTarget = {
      id: 'builtin-lab',
      wire: 'chat-completions',
      endpoint: 'https://lab.example.test/v1/chat/completions',
      model: 'lab:research-default',
      resolveConnection: async () => {
        throw new Error('secret network diagnostic')
      },
      privateCredentialsErrorMessage: 'The team request failed.'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id)
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ model: 'ignored', messages: [] })
    })

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      error: { type: 'api_error', message: 'The team request failed.' }
    })
  })

  it('labels a bounded fallback error as JSON on the first response and replay', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('oversized', {
          status: 401,
          headers: {
            'content-encoding': 'gzip',
            'content-length': String(256 * 1024 + 1),
            'content-type': 'text/event-stream'
          }
        })
    )
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      key: 'wrong-key',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()
    const send = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello' })
      })

    for (const response of [await send(), await send()]) {
      expect(response.headers.get('content-type')).toBe('application/json')
      expect(response.headers.get('content-encoding')).toBeNull()
      await expect(response.json()).resolves.toMatchObject({
        error: { message: 'Provider request failed with status 401' }
      })
    }
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('does not replay an error after an upstream-visible request header changes', async () => {
    const fetchImpl = vi.fn(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      return headers.get('x-provider-feature') === 'invalid'
        ? Response.json({ error: { message: 'Invalid feature' } }, { status: 400 })
        : Response.json({ output: [], model: 'model-a' })
    })
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      key: 'key-a',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()
    const send = (feature?: string): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          ...(feature ? { 'x-provider-feature': feature } : {})
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello' })
      })

    expect((await send('invalid')).status).toBe(400)
    expect((await send()).status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('keeps retryable 429 responses out of the deterministic replay cache', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ error: { message: 'Rate limited' } }, { status: 429 })
    )
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'responses',
      endpoint: 'https://provider.example.test/v1/responses',
      key: 'key-a',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id, fetchImpl)
    bridges.push(bridge)
    const connection = await bridge.start()
    const send = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello' })
      })

    expect((await send()).status).toBe(429)
    expect((await send()).status).toBe(429)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('preserves the captured OpenCode MCP image fixture at the final Chat boundary', async () => {
    const upstream = createUpstream()
    servers.push(upstream.server)
    const target: ProtocolForwardingBridgeTarget = {
      id: 'provider/model-a',
      wire: 'chat-completions',
      endpoint: `${await listen(upstream.server)}/v1/chat/completions`,
      key: 'key-a',
      model: 'model-a'
    }
    const bridge = new ProtocolForwardingBridge([target], target.id)
    bridges.push(bridge)
    const connection = await bridge.start()
    await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...OPENCODE_TOOL_IMAGE_REQUEST_FIXTURE,
        model: 'untrusted'
      })
    })

    expect(upstream.requests[0].body).toMatchObject({
      model: 'model-a',
      messages: OPENCODE_TOOL_IMAGE_REQUEST_FIXTURE.messages
    })
  })

  it('applies a target-scoped CodeBuddy request adapter before forwarding', async () => {
    const upstream = createUpstream()
    servers.push(upstream.server)
    const target: ProtocolForwardingBridgeTarget = {
      id: 'codebuddy/provider/model-a',
      wire: 'chat-completions',
      endpoint: `${await listen(upstream.server)}/v1/chat/completions`,
      key: 'key-a',
      model: 'model-a',
      adaptRequest: adaptCodeBuddyChatCompletionsRequest
    }
    const bridge = new ProtocolForwardingBridge([target], target.id)
    bridges.push(bridge)
    const connection = await bridge.start()
    await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'untrusted',
        messages: [
          {
            role: 'user',
            content:
              'Earlier image.\n<image_local_path>/data/clipboard-images/clipboard-2026-08-27T12-02-12-366Z-c876a6d7.png</image_local_path>'
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '<image_local_path>/data/clipboard-images/clipboard-2026-08-27T12-02-12-366Z-c876a6d7.png</image_local_path>'
              },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
            ]
          }
        ]
      })
    })

    expect(upstream.requests[0].body).toEqual({
      model: 'model-a',
      messages: [
        { role: 'user', content: 'Earlier image.' },
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }]
        }
      ]
    })
  })
})

it('refuses a persisted remote HTTP target before forwarding a prompt or credential', async () => {
  const upstream = vi.fn<typeof fetch>(async () => new Response('{}'))
  const bridge = new ProtocolForwardingBridge(
    [
      {
        id: 'legacy',
        wire: 'chat-completions',
        endpoint: 'http://remote-gateway.invalid/v1/chat/completions',
        key: 'PRIVATE_KEY_CANARY',
        model: 'test-model'
      }
    ],
    'legacy',
    upstream
  )
  const connection = await bridge.start()
  try {
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'PRIVATE_RESEARCH_CANARY' }] })
    })
    expect(upstream).not.toHaveBeenCalled()
    expect(response.ok).toBe(false)
    expect(await response.text()).toContain('HTTPS')
  } finally {
    await bridge.close()
  }
})

it('rechecks shared HTTP authorization for every open-session request', async () => {
  let allowed = true
  const upstream = vi.fn<typeof fetch>(async () =>
    Response.json({ error: { message: 'Provider rejected the model' } }, { status: 400 })
  )
  const bridge = new ProtocolForwardingBridge(
    [
      {
        id: 'shared-http',
        wire: 'chat-completions',
        endpoint: 'http://remote-gateway.invalid/v1/chat/completions',
        key: 'PRIVATE_KEY_CANARY',
        model: 'test-model',
        isInsecureHttpAllowed: async () => allowed
      }
    ],
    'shared-http',
    upstream
  )
  const connection = await bridge.start()
  try {
    const request = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] })
      })

    // The first error is cacheable. A later denial must take precedence over its replay.
    expect((await request()).status).toBe(400)
    allowed = false
    const blocked = await request()
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({
      error: { code: 'MODEL_HTTP_DESTINATION_NOT_ALLOWED' }
    })
    expect(upstream).toHaveBeenCalledTimes(1)
  } finally {
    await bridge.close()
  }
})
