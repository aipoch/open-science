import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatCompletionsCompatibilityBridge } from './chat-completions-compatibility'
import { resolveConfiguredProviderTarget } from './manual-provider-target'

const bridges: ChatCompletionsCompatibilityBridge[] = []

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()))
})

describe('ChatCompletionsCompatibilityBridge', () => {
  it.each([true, false])(
    'sends the Foundry Messages key only to the configured resource (endpoint matches: %s)',
    async (matches) => {
      const target = resolveConfiguredProviderTarget(
        'microsoft-foundry',
        { manualConnection: { location: 'research', protocol: 'messages' } },
        'claude-deployment',
        'resource-key'
      )
      const endpoint = matches
        ? `${target.baseUrl}/v1/messages`
        : 'https://other.services.ai.azure.com/anthropic/v1/messages'
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json({ type: 'message', role: 'assistant', content: [] })
      )
      const bridge = new ChatCompletionsCompatibilityBridge(
        {
          wire: 'messages',
          endpoint,
          model: target.model!,
          key: target.key,
          requestPolicy: target.requestPolicy
        },
        upstream
      )
      bridges.push(bridge)
      const connection = await bridge.start()
      const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] })
      })
      expect(response.status).toBe(matches ? 200 : 502)
      if (!matches) {
        expect(upstream).not.toHaveBeenCalled()
        return
      }
      expect(upstream).toHaveBeenCalledOnce()
      const [url, init] = upstream.mock.calls[0]
      expect(url).toBe(endpoint)
      const headers = new Headers(init?.headers)
      expect(headers.get('x-api-key')).toBe('resource-key')
      expect(headers.has('authorization')).toBe(false)
      expect(init?.redirect).toBe('error')
    }
  )

  it('observes upstream authentication failure without exposing upstream diagnostics', async () => {
    const onProviderFailure = vi.fn()
    const bridge = new ChatCompletionsCompatibilityBridge(
      {
        wire: 'responses',
        endpoint: 'https://provider.example/v1/responses',
        model: 'upstream-model',
        onProviderFailure
      },
      async () =>
        Response.json(
          { error: { type: 'authentication_error', message: 'synthetic-secret' } },
          { status: 401 }
        )
    )
    bridges.push(bridge)
    const connection = await bridge.start()
    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'upstream-model',
        messages: [{ role: 'user', content: 'hello' }]
      })
    })
    expect(response.status).toBe(401)
    expect(onProviderFailure).toHaveBeenCalledExactlyOnceWith({
      startedAt: expect.any(Number),
      category: 'auth',
      status: 401,
      model: 'upstream-model',
      endpoint: 'responses'
    })
  })

  it.each([
    [401, 'credential rejected', 'authentication_error'],
    [403, 'credential rejected', 'permission_denied'],
    [503, '<html>private gateway</html>', 'server_error']
  ] as const)(
    'retains a non-JSON HTTP %i through the compatibility bridge',
    async (status, body, code) => {
      const onProviderFailure = vi.fn()
      const bridge = new ChatCompletionsCompatibilityBridge(
        {
          wire: 'responses',
          endpoint: 'https://provider.example/v1/responses',
          model: 'upstream-model',
          onProviderFailure
        },
        async () => new Response(body, { status, headers: { 'x-request-id': 'gateway-1' } })
      )
      bridges.push(bridge)
      const connection = await bridge.start()
      const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ messages: [] })
      })
      expect(response.status).toBe(status)
      expect(response.headers.get('x-request-id')).toBe('gateway-1')
      const payload = await response.json()
      expect(payload.error).toMatchObject({ status, code })
      expect(JSON.stringify(payload)).not.toContain(body)
      if (status === 503) return expect(onProviderFailure).not.toHaveBeenCalled()
      expect(onProviderFailure).toHaveBeenCalledExactlyOnceWith({
        category: 'auth',
        status,
        model: 'upstream-model',
        endpoint: 'responses',
        startedAt: expect.any(Number)
      })
    }
  )

  it('rejects an oversized successful JSON response before reading its body', async () => {
    let cancelBody: ReturnType<typeof vi.spyOn> | undefined
    const upstream = vi.fn<typeof fetch>(async () => {
      const response = Response.json(
        { id: 'resp_oversized', output: [], usage: { input_tokens: 1, output_tokens: 1 } },
        { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }
      )
      cancelBody = vi.spyOn(response.body!, 'cancel')
      return response
    })
    const bridge = new ChatCompletionsCompatibilityBridge(
      {
        wire: 'responses',
        endpoint: 'https://provider.example/v1/responses',
        model: 'upstream-model'
      },
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] })
    })

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({ error: { type: 'api_error' } })
    expect(cancelBody).toHaveBeenCalledOnce()
  })

  it('adapts Chat Completions tool calls to a Responses-only provider', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        id: 'resp_1',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
          { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"id":1}' }
        ],
        usage: { input_tokens: 7, output_tokens: 3 }
      })
    )
    const bridge = new ChatCompletionsCompatibilityBridge(
      {
        wire: 'responses',
        endpoint: 'https://provider.example/v1/responses',
        key: 'provider-key',
        model: 'upstream-model'
      },
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'client-model',
        messages: [{ role: 'user', content: 'find it' }],
        tools: [
          {
            type: 'function',
            function: { name: 'lookup', parameters: { type: 'object', properties: {} } }
          }
        ]
      })
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      model: 'client-model',
      choices: [
        {
          message: {
            content: 'done',
            tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"id":1}' } }]
          },
          finish_reason: 'tool_calls'
        }
      ],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
    })
    const request = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
    expect(request).toMatchObject({ model: 'upstream-model', input: [{ role: 'user' }] })
    expect(upstream.mock.calls[0]?.[0]).toBe('https://provider.example/v1/responses')
  })

  it('adapts Chat Completions streaming to a Messages-only provider', async () => {
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'ready' },
          { type: 'tool_use', id: 'call_2', name: 'search', input: { query: 'term' } }
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 11, output_tokens: 4, cache_read_input_tokens: 5 }
      })
    )
    const bridge = new ChatCompletionsCompatibilityBridge(
      {
        wire: 'messages',
        endpoint: 'https://provider.example/v1/messages',
        model: 'upstream-model'
      },
      upstream
    )
    bridges.push(bridge)
    const connection = await bridge.start()

    const response = await fetch(`${connection.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'client-model',
        stream: true,
        messages: [
          { role: 'system', content: 'be concise' },
          { role: 'user', content: 'search' }
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'search', parameters: { type: 'object', properties: {} } }
          }
        ],
        tool_choice: 'required'
      })
    })

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('"content":"ready"')
    expect(body).toContain('"name":"search"')
    expect(body).toContain('"prompt_tokens":16')
    expect(body).toContain('data: [DONE]')
    const request = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
    expect(request).toMatchObject({
      model: 'upstream-model',
      stream: false,
      system: 'be concise',
      tool_choice: { type: 'any' }
    })
    expect(upstream.mock.calls[0]?.[1]?.headers).toMatchObject({
      'anthropic-version': '2023-06-01'
    })
  })
})
