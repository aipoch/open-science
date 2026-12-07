import { flushLogs, initLogger } from '@aipoch/diagnostics/node'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer, request as httpRequest, type ServerResponse } from 'node:http'
import { createConnection, type AddressInfo } from 'node:net'
import { promisify } from 'node:util'

import { Agent, fetch as nodeFetch } from 'undici'
import { describe, expect, it, vi } from 'vitest'

import { projectDiagnosticLog } from '../session-diagnostics/projection'
import { ResponsesToChatCompletionsBridge } from './responses-to-chat-completions-bridge'
import { codexBridgeStaticMcpTools, createCodexBridgeMcpTools } from './codex-bridge-tools'
import { selectExplicitConnectorSkills } from './skill-selector-routing'

describe('Responses-compatible bridge conversion', () => {
  it('returns a retryable gateway error when the upstream fetch fails before headers', async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('private network detail'), { code: 'ECONNRESET' })
        })
      )
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://upstream.test' },
      upstream
    )
    try {
      const connection = await bridge.start()
      const send = (): Promise<Response> =>
        fetch(connection.baseUrl + '/responses', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + connection.token },
          body: JSON.stringify({ input: 'retry fixture', stream: false })
        })
      const first = await send()
      expect(first.status).toBe(502)
      expect(await first.json()).toEqual({
        error: {
          type: 'upstream_error',
          message: 'Could not connect to the model provider'
        }
      })
      expect(upstream).toHaveBeenCalledTimes(1)
      expect((await send()).status).toBe(200)
      expect(upstream).toHaveBeenCalledTimes(2)
    } finally {
      await bridge.close()
    }
  })

  it('keeps an upstream 502 distinguishable when its message matches a local disconnect', async () => {
    const message = 'Could not connect to the model provider'
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://upstream.test' },
      async () => Response.json({ error: { message } }, { status: 502 })
    )
    try {
      const connection = await bridge.start()
      const response = await fetch(connection.baseUrl + '/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + connection.token },
        body: JSON.stringify({ input: 'hello', stream: true })
      })
      expect(response.status).toBe(502)
      expect(await response.json()).toMatchObject({
        error: { status: 502, message: 'Upstream HTTP 502: ' + message }
      })
    } finally {
      await bridge.close()
    }
  })

  it.each([undefined, '', ' ', 'a,b', 'bad\nsession'])(
    'rejects missing or ambiguous Go identity %s before forwarding',
    async (session) => {
      const upstream = vi.fn<typeof fetch>()
      const bridge = new ResponsesToChatCompletionsBridge(
        { baseUrl: 'https://opencode.ai/zen/go/v1', vendorId: 'opencode-go' },
        upstream
      )
      const connection = await bridge.start()
      try {
        const response = await fetch(`${connection.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ input: 'hello', prompt_cache_key: session, stream: false })
        })
        expect(response.status).toBe(400)
        expect(upstream).not.toHaveBeenCalled()
      } finally {
        await bridge.close()
      }
    }
  )

  it('preserves valid replay after rejecting a Go session header', async () => {
    const upstreamRequests: Array<Record<string, unknown>> = []
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://opencode.ai/zen/go/v1', vendorId: 'opencode-go', model: 'm' },
      async (_url, init) => {
        upstreamRequests.push(JSON.parse(String(init?.body)))
        return Response.json({
          id: 'go-call',
          model: 'm',
          choices: [
            {
              message:
                upstreamRequests.length === 1
                  ? {
                      role: 'assistant',
                      reasoning_content: 'retained reasoning',
                      tool_calls: [
                        {
                          id: 'call-1',
                          type: 'function',
                          function: { name: 'lookup', arguments: '{}' }
                        }
                      ]
                    }
                  : { role: 'assistant', content: 'done' }
            }
          ]
        })
      }
    )
    const connection = await bridge.start()
    const post = (input: unknown, session = 'valid-session'): Promise<Response> =>
      fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'x-opencode-session': session
        },
        body: JSON.stringify({ input, prompt_cache_key: 'valid-session', stream: false })
      })
    try {
      const first = await post('start')
      expect(first.status).toBe(200)
      await first.json()
      const rejected = await post('must not prune history', 'ambiguous,session')
      expect(rejected.status).toBe(400)
      await rejected.json()
      expect(upstreamRequests).toHaveLength(1)
      const retry = await post([
        { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'found' }
      ])
      expect(retry.status).toBe(200)
      await retry.json()
      expect(upstreamRequests).toHaveLength(2)
      expect(upstreamRequests[1].messages).toEqual([
        {
          role: 'assistant',
          reasoning_content: 'retained reasoning',
          tool_calls: [
            { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'found' }
      ])
    } finally {
      await bridge.close()
    }
  })

  it('isolates Go errors by conversation and removes Go headers after a Zen target switch', async () => {
    const captured: Headers[] = []
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://opencode.ai/zen/go/v1', vendorId: 'opencode-go' },
      async (_url, init) => {
        const headers = new Headers(init?.headers)
        captured.push(headers)
        if (headers.get('x-opencode-session') === 'blocked-session') {
          return Response.json({ error: { message: 'Session rejected' } }, { status: 400 })
        }
        return Response.json({ choices: [{ message: { content: 'ok' } }] })
      }
    )
    const connection = await bridge.start()
    const send = (session: string): Promise<Response> =>
      fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'session-id': session
        },
        body: JSON.stringify({ input: 'identical body', stream: false })
      })
    try {
      expect((await send('blocked-session')).status).toBe(400)
      expect((await send('blocked-session')).status).toBe(400)
      expect((await send('working-session')).status).toBe(200)
      expect(captured).toHaveLength(2)
      bridge.setTarget({ baseUrl: 'https://opencode.ai/zen/v1', vendorId: 'opencode' })
      expect((await send('working-session')).status).toBe(200)
      expect(captured.at(-1)?.has('x-opencode-session')).toBe(false)
      expect(captured.at(-1)?.has('user-agent')).toBe(false)
    } finally {
      await bridge.close()
    }
  })

  it.each(['x-opencode-session', 'session-id', 'body'] as const)(
    'preserves Go conversation routing through the Codex Chat bridge using %s',
    async (source) => {
      const sessions: Array<string | null> = []
      const upstreamFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const headers = new Headers(init?.headers)
        const session = headers.get('x-opencode-session') ?? headers.get('session-id')
        sessions.push(session)
        expect(headers.get('user-agent')).toBe('open-science/codex-bridge')
        expect(headers.get('authorization')).toBe('Bearer upstream-key')
        expect(headers.has('x-private-header')).toBe(false)
        if (!session) {
          return Response.json(
            {
              error: {
                message:
                  'Error from provider (Console Go): Request is missing x-opencode-session and cannot be routed efficiently.'
              }
            },
            { status: 400 }
          )
        }
        return Response.json({
          id: 'chat-go',
          choices: [{ message: { role: 'assistant', content: 'ok' } }]
        })
      })
      const bridge = new ResponsesToChatCompletionsBridge(
        {
          baseUrl: 'https://opencode.ai/zen/go/v1',
          vendorId: 'opencode-go',
          model: 'probe-model',
          key: 'upstream-key'
        },
        upstreamFetch
      )
      const connection = await bridge.start()
      try {
        for (const session of ['session-a', 'session-a', 'session-b']) {
          const response = await fetch(`${connection.baseUrl}/responses`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json',
              ...(source === 'body' ? {} : { [source]: session }),
              'user-agent': 'codex-test/1.0',
              'x-private-header': 'must-not-forward'
            },
            body: JSON.stringify({
              model: 'probe-model',
              input: 'hello',
              stream: false,
              prompt_cache_key: source === 'body' ? session : 'cache-key'
            })
          })
          const body = await response.json()
          expect(response.status, JSON.stringify(body)).toBe(200)
        }
        expect(sessions).toEqual(['session-a', 'session-a', 'session-b'])
      } finally {
        await bridge.close()
      }
    }
  )

  it('identifies Go auxiliary skill selection requests', async () => {
    const sessions: Array<string | null> = []
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://opencode.ai/zen/go/v1', vendorId: 'opencode-go', model: 'probe-model' },
      async (_url, init) => {
        const headers = new Headers(init?.headers)
        sessions.push(headers.get('x-opencode-session'))
        expect(headers.get('user-agent')).toBe('open-science/skill-selector')
        if (!headers.get('x-opencode-session')) {
          return Response.json(
            {
              error: {
                message: 'Request is missing x-opencode-session and cannot be routed efficiently.'
              }
            },
            { status: 400 }
          )
        }
        if (sessions.length % 2 === 1)
          return Response.json({ error: { message: 'Use JSON instead' } }, { status: 400 })
        return Response.json({
          choices: [{ message: { content: '{"skill_names":["analyze-data"]}' } }]
        })
      }
    )
    try {
      for (let invocation = 0; invocation < 2; invocation++) {
        expect(
          await bridge.selectSkills('Analyze these measurements', [
            {
              name: 'analyze-data',
              description: 'Analyze scientific measurements',
              path: '/skills/analyze-data/SKILL.md'
            }
          ])
        ).toEqual([{ name: 'analyze-data', path: '/skills/analyze-data/SKILL.md' }])
      }
      expect(sessions).toHaveLength(4)
      expect(sessions[0]).toMatch(/^open-science-selector-/)
      expect(sessions[0]).toBe(sessions[1])
      expect(sessions[2]).toBe(sessions[3])
      expect(sessions[0]).not.toBe(sessions[2])
    } finally {
      await bridge.close()
    }
  })

  it('attributes a delayed rejection to the request target before retargeting', async () => {
    const originalObserver = vi.fn()
    const nextObserver = vi.fn()
    let complete!: (response: Response) => void
    let accept!: () => void
    const accepted = new Promise<void>((resolve) => {
      accept = resolve
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://original.example/v1',
        model: 'original-model',
        onProviderFailure: originalObserver
      },
      async () => {
        accept()
        return new Promise((resolve) => {
          complete = resolve
        })
      }
    )
    const connection = await bridge.start()
    try {
      const pending = fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello' })
      })
      await accepted
      bridge.setTarget({
        baseUrl: 'https://next.example/v1',
        model: 'next-model',
        onProviderFailure: nextObserver
      })
      complete(Response.json({ error: { type: 'authentication_error' } }, { status: 401 }))
      expect((await pending).status).toBe(400)
      expect(originalObserver).toHaveBeenCalledExactlyOnceWith({
        category: 'auth',
        status: 401,
        model: 'original-model',
        endpoint: 'chat-completions',
        startedAt: expect.any(Number)
      })
      expect(nextObserver).not.toHaveBeenCalled()
    } finally {
      await bridge.close()
    }
  })

  it.each([
    ['message', 'original'],
    ['tool output', 'original'],
    ['message', 'high'],
    ['tool output', 'high']
  ] as const)(
    'accepts %s images with %s detail through the HTTP boundary (issue #2647)',
    async (source, detail) => {
      const image = {
        type: 'input_image',
        image_url:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        detail
      }
      const input =
        source === 'message'
          ? [{ type: 'message', role: 'user', content: [image] }]
          : [
              { type: 'function_call', call_id: 'image-1', name: 'view_image', arguments: '{}' },
              { type: 'function_call_output', call_id: 'image-1', output: [image] }
            ]
      const upstreamFetch = vi.fn<typeof fetch>(async () =>
        Response.json({
          id: 'chat-image',
          model: 'glm-5.3-flash',
          choices: [{ message: { role: 'assistant', content: 'ok' } }]
        })
      )
      const bridge = new ResponsesToChatCompletionsBridge(
        { baseUrl: 'https://vendor.example/v1', model: 'glm-5.3-flash' },
        upstreamFetch
      )
      const connection = await bridge.start()
      try {
        const response = await fetch(`${connection.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ model: 'glm-5.3-flash', input, stream: false })
        })
        const body = await response.json()
        expect(
          response.status,
          `${JSON.stringify(body)}; upstream calls: ${upstreamFetch.mock.calls.length}`
        ).toBe(200)
        expect(upstreamFetch).toHaveBeenCalledOnce()
        const request = JSON.parse(String(upstreamFetch.mock.calls[0]![1]!.body))
        expect(request.messages).toContainEqual(
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              { type: 'image_url', image_url: { url: image.image_url, detail: 'high' } }
            ])
          })
        )
        expect(body).toMatchObject({ output: [{ content: [{ text: 'ok' }] }] })
      } finally {
        await bridge.close()
      }
    }
  )

  it('accepts a successful JSON response with a UTF-8 BOM', async () => {
    const upstreamFetch = vi.fn(
      async () =>
        new Response(
          `\uFEFF${JSON.stringify({
            id: 'chat-with-bom',
            model: 'model-a',
            choices: [{ message: { role: 'assistant', content: 'ok' } }]
          })}`,
          { headers: { 'content-type': 'application/json' } }
        )
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', input: 'hello', stream: false })
      })

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toMatchObject({
        id: 'chat-with-bom',
        output: [{ content: [{ text: 'ok' }] }]
      })
    } finally {
      await bridge.close()
    }
  })

  it('rejects an oversized successful JSON response before reading its body', async () => {
    let cancelBody: ReturnType<typeof vi.spyOn> | undefined
    const upstreamFetch = vi.fn(async () => {
      const upstream = Response.json(
        {
          id: 'chat-oversized',
          model: 'model-a',
          choices: [{ message: { role: 'assistant', content: 'too large' } }]
        },
        { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }
      )
      cancelBody = vi.spyOn(upstream.body!, 'cancel')
      return upstream
    })
    const { ResponsesToChatCompletionsBridge } =
      await import('./responses-to-chat-completions-bridge')
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', input: 'hello', stream: false })
      })

      expect(response.status).toBe(502)
      await expect(response.json()).resolves.toMatchObject({ error: { type: 'api_error' } })
      expect(cancelBody).toHaveBeenCalledOnce()
    } finally {
      await bridge.close()
    }
  })

  it('fails and cancels a streaming upstream that exceeds the limit after a stop frame', async () => {
    let cancelled = false
    const terminalFrame = new TextEncoder().encode(
      `data: ${JSON.stringify({
        id: 'chat-oversized-stream',
        choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }]
      })}\n\n`
    )
    const upstreamFetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(terminalFrame)
              controller.enqueue(new TextEncoder().encode('x'))
            },
            cancel() {
              cancelled = true
            }
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch,
      { maxResponseBytes: terminalFrame.byteLength }
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', input: 'hello', stream: true })
      })
      const body = await response.text()

      expect(body).toContain('response.failed')
      expect(body).not.toContain('response.completed')
      expect(cancelled).toBe(true)
    } finally {
      await bridge.close()
    }
  })

  const legacyReviewerMarker = '<open_science_reviewer_session>'
  it('serves an authenticated Responses SSE stream from a Chat Completions upstream', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            'data: ' +
              JSON.stringify({
                id: 'chat-1',
                model: 'model-a',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'bridge-ok' } }]
              }),
            '',
            'data: ' +
              JSON.stringify({
                id: 'chat-1',
                model: 'model-a',
                choices: [],
                usage: {
                  prompt_tokens: 3,
                  prompt_tokens_details: { cached_tokens: 1 },
                  completion_tokens: 2,
                  completion_tokens_details: { reasoning_tokens: 1 },
                  total_tokens: 5
                }
              }),
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const { ResponsesToChatCompletionsBridge } =
      await import('./responses-to-chat-completions-bridge')
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'upstream-key' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      expect(connection.continuityToken).toMatch(/^[0-9a-f]{32}$/)
      expect((await bridge.start()).continuityToken).toBe(connection.continuityToken)
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          instructions: 'Be brief.',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
          stream: true
        })
      })
      const output = await response.text()

      expect(response.status).toBe(200)
      expect(upstreamFetch).toHaveBeenCalledWith(
        'https://vendor.example/v1/chat/completions',
        expect.objectContaining({
          headers: { authorization: 'Bearer upstream-key', 'content-type': 'application/json' }
        })
      )
      expect(upstreamRequest).toMatchObject({
        model: 'model-a',
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: [{ type: 'text', text: 'hi' }] }
        ]
      })
      expect(output).toContain('response.output_text.delta')
      expect(output).toContain('bridge-ok')
      expect(output).toContain('response.completed')
      const completed = output
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
        .find((event) => event.type === 'response.completed') as {
        response: { usage: Record<string, unknown> }
      }
      expect(completed.response.usage).toEqual({
        input_tokens: 3,
        input_tokens_details: { cached_tokens: 1 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 5
      })
    } finally {
      await bridge.close()
    }
  })

  it('replays an identical deterministic provider error without a second upstream request', async () => {
    const onProviderFailure = vi.fn()
    const upstreamFetch = vi.fn(async () =>
      Response.json(
        { error: { type: 'authentication_error', message: 'Incorrect API key provided' } },
        { status: 401 }
      )
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.example/v1',
        key: 'wrong-key',
        model: 'model-a',
        onProviderFailure
      },
      upstreamFetch
    )
    const connection = await bridge.start()
    const send = (): Promise<Response> =>
      fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'ignored', input: 'hello', stream: true })
      })

    try {
      const first = await send()
      const second = await send()

      expect(first.status).toBe(400)
      expect(second.status).toBe(400)
      await expect(second.json()).resolves.toMatchObject({
        error: {
          type: 'upstream_error',
          message: 'Incorrect API key provided',
          status: 401
        }
      })
      expect(upstreamFetch).toHaveBeenCalledOnce()
      expect(onProviderFailure).toHaveBeenCalledExactlyOnceWith({
        startedAt: expect.any(Number),
        category: 'auth',
        status: 401,
        model: 'model-a',
        endpoint: 'chat-completions'
      })
    } finally {
      await bridge.close()
    }
  })

  it('overrides Codex\u2019s effort with the model-resolved value at the upstream gateway', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            'data: ' +
              JSON.stringify({
                id: 'chat-effort-1',
                model: 'model-a',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }]
              }),
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'upstream-key', reasoningEffort: 'max' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'hi',
          reasoning: { effort: 'xhigh' },
          stream: true
        })
      })
      await response.text()

      expect(response.status).toBe(200)
      expect(upstreamRequest).toMatchObject({ reasoning_effort: 'max' })
    } finally {
      await bridge.close()
    }
  })

  it('strips the reasoning effort when the user never chose a level', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            'data: ' +
              JSON.stringify({
                id: 'chat-effort-2',
                model: 'model-a',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }]
              }),
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    // No resolved override: Codex's own default effort must not change what existing bridged users
    // send upstream.
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'upstream-key' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'hi',
          reasoning: { effort: 'high' },
          stream: true
        })
      })
      await response.text()

      expect(response.status).toBe(200)
      expect(upstreamRequest).not.toHaveProperty('reasoning_effort')
    } finally {
      await bridge.close()
    }
  })

  it('flips effort forwarding on a live bridge without replacing its target', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            'data: ' +
              JSON.stringify({
                id: 'chat-effort-flip',
                model: 'model-a',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }]
              }),
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'upstream-key' },
      upstreamFetch
    )
    const connection = await bridge.start()
    const post = (): Promise<string> =>
      fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'hi',
          reasoning: { effort: 'high' },
          stream: true
        })
      }).then((response) => response.text())

    try {
      await post()
      expect(upstreamRequest).not.toHaveProperty('reasoning_effort')

      // The model profile resolves a concrete level (Codex applies it live over ACP — the bridge
      // never reconnects).
      bridge.setReasoningEffort('max')
      await post()
      expect(upstreamRequest).toMatchObject({ reasoning_effort: 'max' })

      // Back to default: stripping restored on the same live bridge.
      bridge.setReasoningEffort(undefined)
      await post()
      expect(upstreamRequest).not.toHaveProperty('reasoning_effort')
    } finally {
      await bridge.close()
    }
  })

  it('restores a namespaced MCP call when its Chat id, name, and arguments are fragmented', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            'data: ' +
              JSON.stringify({
                id: 'chat-mcp-1',
                model: 'model-a',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-note',
                          type: 'function',
                          function: {
                            name: 'mcp__open_science_',
                            arguments: ''
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              }),
            '',
            'data: ' +
              JSON.stringify({
                id: 'chat-mcp-1',
                model: 'model-a',
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'book-1',
                          function: {
                            name: 'notebook__notebook_execute',
                            arguments: '{"code":'
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              }),
            '',
            'data: ' +
              JSON.stringify({
                id: 'chat-mcp-1',
                model: 'model-a',
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [{ index: 0, function: { arguments: '"print(1)"}' } }]
                    },
                    finish_reason: null
                  }
                ]
              }),
            '',
            'data: ' +
              JSON.stringify({
                id: 'chat-mcp-1',
                model: 'model-a',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
              }),
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.example/v1',
        key: 'upstream-key',
        namespacedTools: [
          {
            namespace: 'mcp__open_science_notebook',
            name: 'notebook_execute',
            description: 'Execute notebook code.',
            parameters: {
              type: 'object',
              properties: { code: { type: 'string' } },
              required: ['code']
            }
          }
        ]
      },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: [{ type: 'message', role: 'user', content: 'Use PubMed to find cancer papers' }],
          tools: [
            { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
            { type: 'function', name: 'list_mcp_resources', parameters: { type: 'object' } },
            {
              type: 'function',
              name: 'list_mcp_resource_templates',
              parameters: { type: 'object' }
            },
            { type: 'function', name: 'read_mcp_resource', parameters: { type: 'object' } }
          ],
          stream: true
        })
      })
      const output = await response.text()

      expect(upstreamRequest).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({
            type: 'function',
            function: expect.objectContaining({
              name: 'mcp__open_science_notebook__notebook_execute',
              parameters: expect.objectContaining({ required: ['code'] })
            })
          })
        ])
      })
      const chatTools = (upstreamRequest?.tools ?? []) as Array<{
        function?: { name?: string }
      }>
      expect(chatTools.map((tool) => tool.function?.name)).toEqual([
        'exec_command',
        'mcp__open_science_notebook__notebook_execute'
      ])
      expect(output).toContain('"type":"function_call"')
      expect(output).toContain('"namespace":"mcp__open_science_notebook"')
      expect(output).toContain('"name":"notebook_execute"')
      expect(output).toContain('"call_id":"call-notebook-1"')
      expect(output).not.toContain('"name":"mcp__open_science_notebook__notebook_execute"')
    } finally {
      await bridge.close()
    }
  })

  it('projects image calls and replay only for a mounted session, then removes the catalog', async () => {
    const requests: Array<Record<string, unknown>> = []
    const source = {
      projectId: 'p',
      sourceKind: 'artifact-version',
      sourceFileId: 'file',
      inputFileVersionId: 'version'
    }
    const args = JSON.stringify({
      prompt: 'recolor',
      source,
      options: { size: 'auto' },
      idempotencyKey: 'image-call'
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.example/v1',
        namespacedTools: codexBridgeStaticMcpTools()
      },
      async (_url, init) => {
        const request = JSON.parse(String(init?.body))
        requests.push(request)
        return Response.json({
          id: 'chat-image',
          model: 'model-a',
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-image',
                    type: 'function',
                    function: { name: 'mcp__open_science_images__edit_image', arguments: args }
                  }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      }
    )
    const connection = await bridge.start()
    const post = async (
      session?: string,
      input: unknown = 'edit image'
    ): Promise<{ output: Array<{ type: string; [key: string]: unknown }> }> => {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', prompt_cache_key: session, input, stream: false })
      })
      expect(response.status).toBe(200)
      return response.json()
    }
    const imageNames = (): string[] =>
      (requests.at(-1)!.tools as Array<{ function: { name: string } }>)
        .map((tool: { function: { name: string } }) => tool.function.name)
        .filter((name: string) => name.startsWith('mcp__open_science_images__'))
    try {
      await post()
      expect(imageNames()).toEqual([])
      bridge.registerMcpSession('image-session', createCodexBridgeMcpTools({ images: true }), [
        'mcp__open_science_images'
      ])
      await post('other-session')
      expect(imageNames()).toEqual([])
      const result = await post('image-session')
      expect(imageNames()).toEqual([
        'mcp__open_science_images__generate_image',
        'mcp__open_science_images__edit_image'
      ])
      const call = result.output.find((item: { type: string }) => item.type === 'function_call')
      expect(call).toMatchObject({
        namespace: 'mcp__open_science_images',
        name: 'edit_image',
        call_id: 'call-image',
        arguments: args
      })
      await post('image-session', [
        call,
        { type: 'function_call_output', call_id: 'call-image', output: '{"versionId":"next"}' }
      ])
      expect(requests.at(-1)!.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [
              expect.objectContaining({
                id: 'call-image',
                function: { name: 'mcp__open_science_images__edit_image', arguments: args }
              })
            ]
          }),
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'call-image',
            content: '{"versionId":"next"}'
          })
        ])
      )
      bridge.registerMcpSession('image-session', [], ['mcp__open_science_images'])
      await post('image-session')
      expect(imageNames()).toEqual([])
      bridge.unregisterMcpSession('image-session')
      await post('image-session')
      expect(imageNames()).toEqual([])
    } finally {
      await bridge.close()
    }
  })

  it('replaces static MCP namespaces with the session capability catalog', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          [
            `data: ${JSON.stringify({ id: 'chat-session-mcp', model: 'model-a', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.example/v1',
        namespacedTools: [
          {
            namespace: 'mcp__open_science_notebook',
            name: 'notebook_execute',
            parameters: { type: 'object' }
          },
          {
            namespace: 'mcp__open_science_library',
            name: 'search_library',
            parameters: { type: 'object' }
          }
        ]
      },
      upstreamFetch
    )
    const connection = await bridge.start()
    bridge.registerMcpSession(
      'session-1',
      [
        {
          namespace: 'mcp__open_science_notebook',
          name: 'execute_shell',
          parameters: { type: 'object' }
        }
      ],
      ['mcp__open_science_notebook', 'mcp__open_science_library']
    )

    try {
      await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'hello',
          prompt_cache_key: 'session-1',
          tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
          stream: true
        })
      })
      const names = ((upstreamRequest?.tools ?? []) as Array<{ function?: { name?: string } }>).map(
        (entry) => entry.function?.name
      )
      expect(names).toContain('mcp__open_science_notebook__execute_shell')
      expect(names).not.toContain('mcp__open_science_notebook__notebook_execute')
      expect(names).not.toContain('mcp__open_science_library__search_library')
    } finally {
      await bridge.close()
    }
  })

  it('carries DeepSeek reviewer tool calls only for a trusted registered session key', async () => {
    const upstreamRequests: Array<Record<string, unknown>> = []
    const upstreamUrls: string[] = []
    const upstreamFetch = vi.fn(
      async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>
        const reviewer = upstreamRequests.length === 1
        upstreamUrls.push(String(url))
        upstreamRequests.push(request)
        return new Response(
          [
            `data: ${JSON.stringify({
              id: 'chat-reviewer-scope',
              model: 'deepseek-v4-pro',
              choices: [
                {
                  index: 0,
                  delta: reviewer
                    ? {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call-deepseek-reviewer',
                            type: 'function',
                            function: {
                              name: 'mcp__open_science_reviewer__submit_findings',
                              arguments: '{"checks":[]}'
                            }
                          }
                        ]
                      }
                    : {},
                  finish_reason: reviewer ? 'tool_calls' : 'stop'
                }
              ]
            })}`,
            '',
            'data: [DONE]',
            ''
          ].join('\n'),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://api.deepseek.com/v1',
        namespacedTools: [
          {
            namespace: 'mcp__open_science_notebook',
            name: 'notebook_execute',
            parameters: { type: 'object' }
          }
        ],
        reviewerScope: {
          namespacedTools: [
            {
              namespace: 'mcp__open_science_reviewer',
              name: 'read_turn',
              parameters: { type: 'object' }
            },
            {
              namespace: 'mcp__open_science_reviewer',
              name: 'submit_findings',
              parameters: { type: 'object' }
            }
          ]
        }
      },
      upstreamFetch
    )
    const connection = await bridge.start()
    const post = async (input: string, promptCacheKey: string): Promise<string> => {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          input,
          prompt_cache_key: promptCacheKey,
          stream: true,
          tools: [
            { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
            { type: 'local_shell' },
            { type: 'tool_search' }
          ],
          tool_choice: { type: 'function', name: 'exec_command' }
        })
      })
      return response.text()
    }

    try {
      bridge.registerReviewerSession('never-observed-reviewer-session')
      expect(bridge.unregisterReviewerSession('never-observed-reviewer-session')).toBe(false)

      await post(`${legacyReviewerMarker} normal user content`, 'normal-session')
      bridge.registerReviewerSession('reviewer-session')
      const reviewerOutput = await post(
        'review this turn without a model-visible routing marker',
        'reviewer-session'
      )
      expect(bridge.unregisterReviewerSession('reviewer-session')).toBe(true)

      const toolNames = upstreamRequests.map((request) =>
        ((request.tools ?? []) as Array<{ function?: { name?: string } }>).map(
          (tool) => tool.function?.name
        )
      )
      expect(toolNames[0]).toEqual(['exec_command', 'mcp__open_science_notebook__notebook_execute'])
      expect(toolNames[1]).toEqual([
        'mcp__open_science_reviewer__read_turn',
        'mcp__open_science_reviewer__submit_findings'
      ])
      expect(upstreamRequests[0]?.tool_choice).toEqual({
        type: 'function',
        function: { name: 'exec_command' }
      })
      expect(upstreamRequests[1]?.tool_choice).toBe('auto')
      expect(upstreamUrls).toEqual([
        'https://api.deepseek.com/v1/chat/completions',
        'https://api.deepseek.com/v1/chat/completions'
      ])
      expect(reviewerOutput).toContain('"type":"function_call"')
      expect(reviewerOutput).toContain('"namespace":"mcp__open_science_reviewer"')
      expect(reviewerOutput).toContain('"name":"submit_findings"')
      expect(reviewerOutput).toContain('"call_id":"call-deepseek-reviewer"')
    } finally {
      await bridge.close()
    }
  })

  it('removes all tool declarations for a registered one-shot session key', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'chat-tool-less',
          model: 'model-a',
          choices: [{ message: { role: 'assistant', content: 'print(1)' } }]
        })
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.example/v1',
        model: 'model-a',
        namespacedTools: [
          {
            namespace: 'mcp__open_science_notebook',
            name: 'notebook_execute',
            parameters: { type: 'object' }
          }
        ]
      },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      bridge.registerToolLessSession('reconstruction-session')
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'reconstruct',
          prompt_cache_key: 'reconstruction-session',
          stream: false,
          tools: [
            { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
            { type: 'local_shell' }
          ],
          tool_choice: { type: 'function', name: 'exec_command' }
        })
      })

      expect(response.ok).toBe(true)
      expect(upstreamRequest).not.toHaveProperty('tools')
      expect(JSON.stringify(upstreamRequest)).not.toContain('exec_command')
      expect(JSON.stringify(upstreamRequest)).not.toContain('notebook_execute')
      expect(bridge.unregisterToolLessSession('reconstruction-session')).toBe(true)
    } finally {
      await bridge.close()
    }
  })

  it('replaces Codex declarations with the registered host-message-only scope', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      vi.fn(async (_url, init) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'chat-host-message',
          model: 'model-a',
          choices: [{ message: { role: 'assistant', content: 'queued' } }]
        })
      })
    )
    const connection = await bridge.start()
    const scope = [
      {
        namespace: 'mcp__open_science_host_message',
        name: 'send_message',
        parameters: { type: 'object' }
      }
    ]

    try {
      bridge.registerHostMessageSession('side-session', scope)
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'send it',
          prompt_cache_key: 'side-session',
          stream: false,
          tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }]
        })
      })

      expect(response.ok).toBe(true)
      expect(upstreamRequest).toMatchObject({
        tool_choice: 'auto',
        tools: [
          {
            type: 'function',
            function: { name: 'mcp__open_science_host_message__send_message' }
          }
        ]
      })
      expect(JSON.stringify(upstreamRequest)).not.toContain('exec_command')

      const ordinaryResponse = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'ordinary turn',
          prompt_cache_key: 'ordinary-session',
          stream: false,
          tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }]
        })
      })
      expect(ordinaryResponse.ok).toBe(true)
      expect(JSON.stringify(upstreamRequest)).toContain('exec_command')
      expect(bridge.unregisterHostMessageSession('side-session')).toBe(true)
    } finally {
      await bridge.close()
    }
  })

  it('removes every tool when a strict host-message boundary sees an unexpected Session key', async () => {
    let upstreamRequest: Record<string, unknown> | undefined
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      vi.fn(async (_url, init) => {
        upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          id: 'chat-host-message-mismatch',
          model: 'model-a',
          choices: [{ message: { role: 'assistant', content: 'safe' } }]
        })
      })
    )
    const connection = await bridge.start()
    try {
      bridge.registerHostMessageSession(
        'expected-side-session',
        [
          {
            namespace: 'mcp__open_science_host_message',
            name: 'send_message',
            parameters: { type: 'object' }
          }
        ],
        { failClosedUnknownKeys: true }
      )
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: 'send it',
          prompt_cache_key: 'unexpected-session',
          stream: false,
          tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }]
        })
      })

      expect(response.ok).toBe(true)
      expect(upstreamRequest).not.toHaveProperty('tools')
      expect(upstreamRequest).not.toHaveProperty('tool_choice')
      expect(JSON.stringify(upstreamRequest)).not.toContain('exec_command')
      expect(JSON.stringify(upstreamRequest)).not.toContain('send_message')
      expect(bridge.unregisterHostMessageSession('expected-side-session')).toBe(false)
    } finally {
      await bridge.close()
    }
  })

  it('streams a clean, fully-readable body when the upstream emits reasoning_content', async () => {
    // Regression: a reasoning-model upstream interleaves reasoning_content deltas. The bridge must
    // drop them and finish the SSE stream instead of resetting the socket (which reaches the agent
    // as "error decoding response body" / stream disconnected before completion).
    const upstreamFetch = vi.fn(async () => {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
        'data: ' +
        JSON.stringify({
          id: 'c1',
          model: 'model-a',
          choices: [{ index: 0, delta, finish_reason }]
        })
      return new Response(
        [
          chunk({ role: 'assistant', content: '1' }),
          '',
          chunk({ reasoning_content: 'thinking about the number' }),
          '',
          chunk({ content: '1' }),
          '',
          chunk({}, 'stop'),
          '',
          'data: [DONE]',
          ''
        ].join('\n'),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const { ResponsesToChatCompletionsBridge } =
      await import('./responses-to-chat-completions-bridge')
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '11' }] }],
          stream: true
        })
      })
      // A reset socket makes reading the body throw; a clean stream reads to completion.
      const output = await response.text()

      expect(response.status).toBe(200)
      expect(output).toContain('response.completed')
      expect(output).not.toContain('thinking about the number')
      expect(output).toContain('response.output_text.done')
    } finally {
      await bridge.close()
    }
  })

  it('keeps cached reasoning isolated when Sessions reuse the same provider call id', async () => {
    const upstreamRequests: Array<Record<string, unknown>> = []
    const upstreamResponses = [
      {
        id: 'session-a-call',
        model: 'model-a',
        choices: [
          {
            message: {
              role: 'assistant',
              reasoning_content: 'session-a reasoning',
              tool_calls: [
                {
                  id: 'reused-call-id',
                  type: 'function',
                  function: { name: 'lookup', arguments: '{"session":"a"}' }
                }
              ]
            }
          }
        ]
      },
      {
        id: 'session-b-call',
        model: 'model-a',
        choices: [
          {
            message: {
              role: 'assistant',
              reasoning_content: 'session-b reasoning',
              tool_calls: [
                {
                  id: 'reused-call-id',
                  type: 'function',
                  function: { name: 'lookup', arguments: '{"session":"b"}' }
                }
              ]
            }
          }
        ]
      },
      {
        id: 'session-a-complete',
        model: 'model-a',
        choices: [{ message: { role: 'assistant', content: 'done' } }]
      }
    ]
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        upstreamRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return Response.json(upstreamResponses[upstreamRequests.length - 1])
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()
    const post = async (promptCacheKey: string, input: unknown): Promise<void> => {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          prompt_cache_key: promptCacheKey,
          input,
          stream: false
        })
      })
      expect(response.ok).toBe(true)
      await response.json()
    }

    try {
      await post('session-a', 'start a')
      await post('session-b', 'start b')
      const invalidResponse = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          prompt_cache_key: 'session-a',
          previous_response_id: 'unsupported',
          input: 'invalid retry',
          stream: false
        })
      })
      expect(invalidResponse.status).toBe(400)
      await post('session-a', [
        {
          type: 'function_call',
          call_id: 'reused-call-id',
          name: 'lookup',
          arguments: '{"session":"a"}'
        },
        { type: 'function_call_output', call_id: 'reused-call-id', output: 'a-result' }
      ])

      expect(upstreamRequests[2]?.messages).toEqual([
        {
          role: 'assistant',
          reasoning_content: 'session-a reasoning',
          tool_calls: [
            {
              id: 'reused-call-id',
              type: 'function',
              function: { name: 'lookup', arguments: '{"session":"a"}' }
            }
          ]
        },
        { role: 'tool', tool_call_id: 'reused-call-id', content: 'a-result' }
      ])
    } finally {
      await bridge.close()
    }
  })

  it('reports streamed upstream image output as unsupported', async () => {
    const upstreamFetch = vi.fn(async () => {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
        'data: ' +
        JSON.stringify({
          id: 'chat-image-stream',
          model: 'model-a',
          choices: [{ index: 0, delta, finish_reason }]
        })
      return new Response(
        [
          chunk({
            role: 'assistant',
            images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }]
          }),
          '',
          chunk({}, 'stop'),
          '',
          'data: [DONE]',
          ''
        ].join('\n'),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', input: 'draw', stream: true })
      })
      const output = await response.text()

      expect(response.status).toBe(200)
      expect(output).toContain('response.failed')
      expect(output).toContain('unsupported_upstream_output')
      expect(output).toContain('Upstream image output is not supported')
      expect(output).not.toContain('response.completed')
    } finally {
      await bridge.close()
    }
  })

  it.each([
    [
      'explicit service error',
      JSON.stringify({ error: { message: 'Model is overloaded' } }),
      'upstream_error',
      'Model is overloaded'
    ],
    [
      'HTML from a gateway',
      '<html>private gateway details</html>',
      'invalid_upstream_response',
      'The model service returned invalid JSON.'
    ],
    [
      'missing completion message',
      JSON.stringify({ choices: [] }),
      'invalid_upstream_response',
      'The model service returned no Chat Completions message.'
    ]
  ])(
    'identifies %s from a successful HTTP response as an upstream failure',
    async (_label, body, type, message) => {
      const bridge = new ResponsesToChatCompletionsBridge(
        { baseUrl: 'https://upstream.test' },
        async () => new Response(body)
      )
      try {
        const connection = await bridge.start()
        const response = await fetch(connection.baseUrl + '/responses', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + connection.token },
          body: JSON.stringify({ input: 'hello', stream: false })
        })
        expect({ status: response.status, body: await response.json() }).toEqual({
          status: 502,
          body: { error: { type, message } }
        })
      } finally {
        await bridge.close()
      }
    }
  )

  it('returns a clear error for non-streaming upstream image output', async () => {
    const upstreamFetch = vi.fn(async () =>
      Response.json({
        id: 'chat-image-json',
        model: 'model-a',
        choices: [
          {
            message: {
              role: 'assistant',
              images: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }]
            }
          }
        ]
      })
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'model-a', input: 'draw', stream: false })
      })
      const result = (await response.json()) as {
        error: { type: string; message: string }
      }

      expect(response.status).toBe(502)
      expect(result.error).toEqual({
        type: 'unsupported_upstream_output',
        message: 'Upstream image output is not supported by this gateway'
      })
    } finally {
      await bridge.close()
    }
  })

  it('aborts the upstream fetch when the incoming client connection closes', async () => {
    let signal: AbortSignal | undefined
    let markFetchStarted: (() => void) | undefined
    let markAborted: (() => void) | undefined
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve
    })
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve
    })
    const upstreamFetch = vi.fn(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        signal = init?.signal ?? undefined
        markFetchStarted?.()
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              markAborted?.()
              reject(signal?.reason)
            },
            { once: true }
          )
        })
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()
    const endpoint = new URL(`${connection.baseUrl}/responses`)
    const requestBody = JSON.stringify({ model: 'model-a', input: 'hello', stream: true })

    try {
      const clientRequest = httpRequest({
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: endpoint.pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(requestBody)
        }
      })
      clientRequest.on('error', () => undefined)
      clientRequest.end(requestBody)

      await fetchStarted
      clientRequest.destroy()
      await aborted

      expect(signal?.aborted).toBe(true)
      expect(upstreamFetch).toHaveBeenCalledWith(
        'https://vendor.example/v1/chat/completions',
        expect.objectContaining({ signal })
      )
    } finally {
      await bridge.close()
    }
  })

  it('closes promptly when a client keeps an incomplete request connection open', async () => {
    const bridge = new ResponsesToChatCompletionsBridge({
      baseUrl: 'https://vendor.example/v1',
      key: 'k'
    })
    const connection = await bridge.start()
    const endpoint = new URL(`${connection.baseUrl}/responses`)
    const socket = createConnection({ host: endpoint.hostname, port: Number(endpoint.port) })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(
      [
        `POST ${endpoint.pathname} HTTP/1.1`,
        `Host: ${endpoint.host}`,
        `Authorization: Bearer ${connection.token}`,
        'Content-Type: application/json',
        'Content-Length: 1000',
        '',
        '{'
      ].join('\r\n')
    )
    const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()))

    await expect(
      Promise.race([
        bridge.close(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('bridge close timed out')), 500)
        )
      ])
    ).resolves.toBeUndefined()
    await socketClosed
    expect(socket.destroyed).toBe(true)
  })

  it('reports a truncated upstream stream as failed rather than completed', async () => {
    // The upstream yields content but its connection drops mid-stream: no finish_reason, no [DONE].
    // The bridge must not present this as a complete turn.
    const upstreamFetch = vi.fn(async () => {
      return new Response(
        [
          'data: ' +
            JSON.stringify({
              id: 'c1',
              model: 'model-a',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' } }]
            }),
          '',
          ''
        ].join('\n'),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const { ResponsesToChatCompletionsBridge } =
      await import('./responses-to-chat-completions-bridge')
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
          stream: true
        })
      })
      const output = await response.text()

      expect(response.status).toBe(200)
      expect(output).toContain('response.failed')
      expect(output).toContain('upstream_incomplete')
      expect(output).not.toContain('response.completed')
    } finally {
      await bridge.close()
    }
  })

  it('reports a length-truncated stream as incomplete, not completed', async () => {
    const upstreamFetch = vi.fn(async () => {
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
        'data: ' +
        JSON.stringify({
          id: 'c1',
          model: 'model-a',
          choices: [{ index: 0, delta, finish_reason }]
        })
      // CRLF framing + a final chunk whose finish_reason is `length` (token cap hit mid-answer).
      return new Response(
        [
          chunk({ role: 'assistant', content: 'partial' }),
          chunk({}, 'length'),
          'data: [DONE]',
          ''
        ].join('\r\n\r\n'),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const { ResponsesToChatCompletionsBridge } =
      await import('./responses-to-chat-completions-bridge')
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'k' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'model-a',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
          stream: true
        })
      })
      const output = await response.text()
      // [DONE] is present but the answer was cut off by length: incomplete wins over a clean complete.
      expect(output).toContain('response.incomplete')
      expect(output).toContain('"incomplete_details":{"reason":"max_output_tokens"}')
      expect(output).not.toContain('response.completed')
    } finally {
      await bridge.close()
    }
  })

  it('appends /chat/completions to a vendor-versioned base verbatim (GLM /api/paas/v4, not /v1)', async () => {
    // The bridge receives the ALREADY-RESOLVED OpenAI base as target.baseUrl and only appends
    // /chat/completions. A GLM base carries its own /api/paas/v4 version segment, which must survive —
    // a consumer that hard-coded /v1/chat/completions would break here.
    const upstreamFetch = vi.fn(async () =>
      Response.json({
        id: 'c-glm',
        model: 'glm-5.2',
        choices: [{ message: { role: 'assistant', content: 'ok' } }]
      })
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://api.z.ai/api/paas/v4', key: 'k', model: 'glm-5.2' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'glm-5.2', input: 'hi', stream: false })
      })
      expect(response.status).toBe(200)
      expect(upstreamFetch).toHaveBeenCalledWith(
        'https://api.z.ai/api/paas/v4/chat/completions',
        expect.anything()
      )
    } finally {
      await bridge.close()
    }
  })

  it('appends /chat/completions to a custom-resolved <root>/v1 base', async () => {
    // A custom gateway is resolved upstream to `<root>/v1`; the bridge appends the endpoint onto that.
    const upstreamFetch = vi.fn(async () =>
      Response.json({
        id: 'c-proxy',
        model: 'm',
        choices: [{ message: { role: 'assistant', content: 'ok' } }]
      })
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://host/proxy/v1', key: 'k', model: 'm' },
      upstreamFetch
    )
    const connection = await bridge.start()

    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'm', input: 'hi', stream: false })
      })
      expect(response.status).toBe(200)
      expect(upstreamFetch).toHaveBeenCalledWith(
        'https://host/proxy/v1/chat/completions',
        expect.anything()
      )
    } finally {
      await bridge.close()
    }
  })

  it('clears the reasoning cache only when the upstream target actually changes', () => {
    const bridge = new ResponsesToChatCompletionsBridge({
      baseUrl: 'https://a.example/v1',
      model: 'm1',
      key: 'k1'
    })
    const clear = vi.spyOn((bridge as unknown as { adapter: { clear(): void } }).adapter, 'clear')
    // Same target (e.g. a skill-reload reconnect): cache is preserved so a resumed thinking session works.
    bridge.setTarget({ baseUrl: 'https://a.example/v1', model: 'm1', key: 'k1' })
    expect(clear).not.toHaveBeenCalled()
    // Real provider switch: cache is cleared so stale reasoning can't leak across providers.
    bridge.setTarget({ baseUrl: 'https://b.example/v1', model: 'm2', key: 'k2' })
    expect(clear).toHaveBeenCalledOnce()
  })

  it('retargets only model-owned fields and preserves the live endpoint credentials', () => {
    const bridge = new ResponsesToChatCompletionsBridge({
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      key: 'secret',
      vendorId: 'deepseek'
    })

    bridge.setModelTarget({
      model: 'model-b',
      vendorId: 'minimax',
      reasoningEffortTransport: 'minimax',
      reasoningEffort: 'high'
    })

    expect((bridge as unknown as { target: Record<string, unknown> }).target).toEqual({
      baseUrl: 'https://gateway.example/v1',
      key: 'secret',
      model: 'model-b',
      vendorId: 'minimax',
      reasoningEffortTransport: 'minimax',
      reasoningEffort: 'high'
    })
  })
})

describe('Responses bridge Skill selector', () => {
  const catalog = [
    {
      name: 'mcp-pubmed',
      description: 'Search biomedical literature.',
      path: '/private/pubmed/SKILL.md',
      source: 'connector' as const
    },
    {
      name: 'literature-review',
      description: 'Plan a systematic review.',
      path: '/private/review/SKILL.md'
    },
    { name: 'statistics', description: 'Analyze numerical data.', path: '/private/stats/SKILL.md' },
    { name: 'writing', description: 'Improve prose.', path: '/private/writing/SKILL.md' }
  ]

  it.each(['empty', 'throw'] as const)(
    'closes real upstream error responses after %s-mode selection and fallback',
    async (failureMode) => {
      const active = new Set<ServerResponse>()
      let requests = 0
      const upstream = createServer((request, response) => {
        request.resume()
        requests++
        active.add(response)
        response.once('close', () => active.delete(response))
        response.writeHead(503, { 'content-type': 'text/plain' })
        response.write('unavailable')
        // Leave the body open: returning from selection must release it without waiting for EOF.
      })
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
      const { port } = upstream.address() as AddressInfo
      const bridge = new ResponsesToChatCompletionsBridge(
        { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'model-a' },
        fetch,
        { skillSelectorFailureMode: failureMode }
      )
      try {
        const selecting = bridge.selectSkills('analyze numerical data', catalog)
        if (failureMode === 'throw') {
          await expect(selecting).rejects.toThrow('Skill selector failed (invalid-response).')
        } else {
          await expect(selecting).resolves.toEqual([])
        }
        expect(requests).toBe(2)
        await vi.waitFor(() => expect(active.size).toBe(0), { timeout: 1_000 })
      } finally {
        await bridge.close()
        upstream.closeAllConnections()
        await new Promise<void>((resolve) => upstream.close(() => resolve()))
      }
    }
  )

  it('releases a real failed response before retrying through a single-connection pool', async () => {
    let requests = 0
    const upstream = createServer((request, response) => {
      request.resume()
      requests++
      if (requests === 1) {
        response.writeHead(503, { 'content-type': 'text/plain' })
        response.write('unavailable')
      } else {
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({ choices: [{ message: { content: '{"skill_names":["statistics"]}' } }] })
        )
      }
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const { port } = upstream.address() as AddressInfo
    const pool = new Agent({ connections: 1, pipelining: 1 })
    const pooledFetch: typeof nodeFetch = (input, init) =>
      nodeFetch(input, { ...init, dispatcher: pool })
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'model-a' },
      pooledFetch as unknown as typeof fetch,
      { skillSelectorTimeoutMs: 2_000 }
    )
    try {
      await expect(bridge.selectSkills('analyze numerical data', catalog)).resolves.toEqual([
        { name: 'statistics', path: '/private/stats/SKILL.md' }
      ])
      expect(requests).toBe(2)
    } finally {
      await bridge.close()
      await pool.destroy()
      upstream.closeAllConnections()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })

  it('fails open and cancels an oversized successful selector response', async () => {
    let cancelBody: ReturnType<typeof vi.spyOn> | undefined
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      vi.fn(async () => {
        const response = Response.json(
          {
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: 'select_skills',
                        arguments: JSON.stringify({ skill_names: ['mcp-pubmed'] })
                      }
                    }
                  ]
                }
              }
            ]
          },
          { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }
        )
        cancelBody = vi.spyOn(response.body!, 'cancel')
        return response
      })
    )

    await expect(bridge.selectSkills('find biomedical papers', catalog)).resolves.toEqual([])
    expect(cancelBody).toHaveBeenCalledOnce()
  })

  it('sends only current text plus names and descriptions and returns canonical bounded results', async () => {
    let upstreamUrl = ''
    let upstreamHeaders: HeadersInit | undefined
    let upstreamBody: Record<string, unknown> = {}
    const upstreamFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      upstreamUrl = String(input)
      upstreamHeaders = init?.headers
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          id: 'selector-call-1',
          usage: {
            prompt_tokens: 45,
            prompt_tokens_details: { cached_tokens: 5 },
            completion_tokens: 3
          },
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: 'select_skills',
                      arguments: JSON.stringify({
                        skill_names: [
                          'mcp-pubmed',
                          'unknown',
                          'mcp-pubmed',
                          'literature-review',
                          'statistics',
                          'writing'
                        ]
                      })
                    }
                  }
                ]
              }
            }
          ]
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', key: 'secret-key', model: 'deepseek-v4-flash' },
      upstreamFetch
    )

    const observeUsage = vi.fn()
    const selected = await bridge.selectSkills(
      'Compare evidence sources for seasonal migration patterns.',
      catalog,
      undefined,
      observeUsage
    )

    expect(selected).toEqual(catalog.slice(0, 3).map(({ name, path }) => ({ name, path })))
    expect(observeUsage).toHaveBeenCalledWith({
      usage: {
        inputTokens: 40,
        cacheTokens: 5,
        cachedReadTokens: 5,
        cachedWriteTokens: 0,
        outputTokens: 3
      },
      sourceInvocationId: 'selector-call-1'
    })
    expect(upstreamUrl).toBe('https://vendor.example/v1/chat/completions')
    expect(upstreamHeaders).toMatchObject({ authorization: 'Bearer secret-key' })
    expect(upstreamBody).toMatchObject({
      model: 'deepseek-v4-flash',
      stream: false,
      temperature: 0,
      max_tokens: 512,
      tool_choice: { type: 'function', function: { name: 'select_skills' } },
      messages: [
        expect.objectContaining({ role: 'system' }),
        { role: 'user', content: 'Compare evidence sources for seasonal migration patterns.' }
      ],
      tools: [
        {
          type: 'function',
          function: expect.objectContaining({
            name: 'select_skills',
            parameters: expect.objectContaining({
              properties: expect.objectContaining({
                skill_names: expect.objectContaining({ maxItems: 3 })
              })
            })
          })
        }
      ]
    })
    const serialized = JSON.stringify(upstreamBody)
    expect(serialized).toContain('Search biomedical literature.')
    expect(serialized.match(/mcp-pubmed/g)).toHaveLength(1)
    expect(serialized).not.toContain('/private/')
    expect(serialized).not.toContain('secret-key')
  })

  it('selects an explicitly named connector Skill locally without an upstream request', async () => {
    const upstreamFetch = vi.fn<typeof fetch>()
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'deepseek-v4-flash' },
      upstreamFetch
    )

    await expect(
      bridge.selectSkills('Use PubMed to find articles about protein folding.', catalog)
    ).resolves.toEqual([{ name: 'mcp-pubmed', path: '/private/pubmed/SKILL.md' }])
    expect(upstreamFetch).not.toHaveBeenCalled()
  })

  it('does not treat an ordinary Skill name in natural text as an explicit local selection', async () => {
    const upstreamFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: 'select_skills',
                        arguments: JSON.stringify({ skill_names: ['research'] })
                      }
                    }
                  ]
                }
              }
            ]
          })
        )
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const mixedCatalog = [
      ...catalog,
      { name: 'research', description: 'Research a topic.', path: '/skills/research/SKILL.md' }
    ]

    await expect(bridge.selectSkills('research cancer treatments', mixedCatalog)).resolves.toEqual([
      { name: 'research', path: '/skills/research/SKILL.md' }
    ])
    expect(upstreamFetch).toHaveBeenCalledOnce()
  })

  it('does not infer connector provenance from a user-controlled mcp-* name', () => {
    expect(
      selectExplicitConnectorSkills('use personal for this task', [
        {
          name: 'mcp-personal',
          description: 'A user-authored Skill.',
          path: '/skills/personal/SKILL.md'
        }
      ])
    ).toEqual([])
  })

  it('finds an explicitly named connector before bounding the inference catalog', async () => {
    const upstreamFetch = vi.fn<typeof fetch>()
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const largeCatalog = [
      ...Array.from({ length: 140 }, (_, index) => ({
        name: `skill-${index}`,
        description: `Description ${index}`,
        path: `/skills/${index}/SKILL.md`
      })),
      {
        name: 'mcp-pubmed',
        description: 'Search PubMed.',
        path: '/skills/pubmed/SKILL.md',
        source: 'connector' as const
      }
    ]

    await expect(
      bridge.selectSkills('Use PubMed to find articles about microbial ecology.', largeCatalog)
    ).resolves.toEqual([{ name: 'mcp-pubmed', path: '/skills/pubmed/SKILL.md' }])
    expect(upstreamFetch).not.toHaveBeenCalled()
  })

  it('accepts strict JSON content when the model ignores forced tool choice', async () => {
    const upstreamFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '```json\n{"skill_names":["mcp-pubmed"]}\n```' } }]
          })
        )
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )

    await expect(bridge.selectSkills('find biomedical papers', catalog)).resolves.toEqual([
      { name: 'mcp-pubmed', path: '/private/pubmed/SKILL.md' }
    ])
    expect(upstreamFetch).toHaveBeenCalledOnce()
  })

  it.each([
    ['MiniMax-M3', { type: 'disabled' }, undefined],
    ['MiniMax-M3.1-Flash', { type: 'adaptive' }, 'low'],
    ['MiniMax-M3.1-Flash-Preview', { type: 'adaptive' }, 'low']
  ] as const)(
    'uses the lowest supported reasoning for %s Skill routing',
    async (model, thinking, effort) => {
      let upstreamBody: Record<string, unknown> = {}
      const upstreamFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: 'select_skills',
                        arguments: JSON.stringify({ skill_names: ['literature-review'] })
                      }
                    }
                  ]
                }
              }
            ]
          })
        )
      })
      const bridge = new ResponsesToChatCompletionsBridge(
        {
          baseUrl: 'https://vendor.example/v1',
          model,
          vendorId: 'minimax'
        },
        upstreamFetch
      )

      await expect(
        bridge.selectSkills(
          'Prepare a compact evidence map for river restoration options.',
          catalog
        )
      ).resolves.toEqual([{ name: 'literature-review', path: '/private/review/SKILL.md' }])
      expect(upstreamBody).toMatchObject({ thinking })
      expect(upstreamBody.reasoning_effort).toBe(effort)
    }
  )

  it('omits reasoning controls for Kilo models without reasoning support', async () => {
    let upstreamBody: Record<string, unknown> = {}
    const upstreamFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: 'select_skills',
                    arguments: JSON.stringify({ skill_names: ['literature-review'] })
                  }
                }
              ]
            }
          }
        ]
      })
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
        model: 'baidu/ernie-5.5-flash-preview:free',
        vendorId: 'kilo',
        reasoningSupported: false
      },
      upstreamFetch,
      { skillSelectorFailureMode: 'throw' }
    )

    await expect(bridge.selectSkills('Prepare a literature review.', catalog)).resolves.toEqual([
      { name: 'literature-review', path: '/private/review/SKILL.md' }
    ])
    expect(upstreamBody).not.toHaveProperty('reasoning_effort')
    expect(upstreamBody).not.toHaveProperty('reasoning')
    expect(upstreamBody).not.toHaveProperty('thinking')
  })

  it.each([
    ['Codex', undefined],
    ['CodeBuddy', { skillSelectorFailureMode: 'throw' as const }]
  ])(
    'omits unsupported Apodex Chat reasoning controls for %s Skill routing',
    async (_framework, options) => {
      let upstreamBody: Record<string, unknown> = {}
      const upstreamFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: 'select_skills',
                      arguments: JSON.stringify({ skill_names: ['literature-review'] })
                    }
                  }
                ]
              }
            }
          ]
        })
      })
      const bridge = new ResponsesToChatCompletionsBridge(
        {
          baseUrl: 'https://api.apodex.ai/v1',
          model: 'apodex-1.1',
          vendorId: 'apodex'
        },
        upstreamFetch,
        options
      )

      await expect(bridge.selectSkills('Prepare a literature review.', catalog)).resolves.toEqual([
        { name: 'literature-review', path: '/private/review/SKILL.md' }
      ])
      expect(upstreamBody).not.toHaveProperty('thinking')
      expect(upstreamBody).not.toHaveProperty('reasoning_effort')
    }
  )

  it('retries without tools when forced tool choice produces ordinary content', async () => {
    const requests: Array<Record<string, unknown>> = []
    const upstreamFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          id: `selector-${requests.length}`,
          usage: { prompt_tokens: 10 * requests.length, completion_tokens: requests.length },
          choices: [
            {
              message: {
                content:
                  requests.length === 1
                    ? 'I will inspect the catalog first.'
                    : '{"skill_names":["literature-review"]}'
              }
            }
          ]
        })
      )
    })
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const observeUsage = vi.fn()

    await expect(
      bridge.selectSkills('find recent papers', catalog, undefined, observeUsage)
    ).resolves.toEqual([{ name: 'literature-review', path: '/private/review/SKILL.md' }])
    expect(requests).toHaveLength(2)
    expect(requests[0]).toHaveProperty('tool_choice')
    expect(requests[1]).not.toHaveProperty('tools')
    expect(requests[1]).not.toHaveProperty('tool_choice')
    expect(observeUsage.mock.calls.map(([observation]) => observation)).toEqual([
      {
        usage: {
          inputTokens: 10,
          cacheTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          outputTokens: 1
        },
        sourceInvocationId: 'selector-1'
      },
      {
        usage: {
          inputTokens: 20,
          cacheTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          outputTokens: 2
        },
        sourceInvocationId: 'selector-2'
      }
    ])
  })

  it.each([
    ['an upstream error', new Response('provider unavailable', { status: 503 })],
    ['a malformed function result', new Response(JSON.stringify({ choices: [{ message: {} }] }))],
    [
      'a Skill outside the offered catalog',
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: 'select_skills',
                      arguments: '{"skill_names":["not-offered"]}'
                    }
                  }
                ]
              }
            }
          ]
        })
      )
    ]
  ])('keeps Codex Skill selection fail-open for %s', async (_label, response) => {
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      vi.fn(async () => response.clone())
    )

    await expect(bridge.selectSkills('hello', catalog)).resolves.toEqual([])
  })

  it('bounds candidate fields, catalog count, and the complete serialized request', async () => {
    let upstreamBody = ''
    const upstreamFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      upstreamBody = String(init?.body)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: 'select_skills',
                      arguments: JSON.stringify({ skill_names: [] })
                    }
                  }
                ]
              }
            }
          ]
        })
      )
    })
    const oversizedCatalog = [
      { name: 'oversized', description: 'x'.repeat(1_000_000), path: '/oversized/SKILL.md' },
      ...Array.from({ length: 300 }, (_, index) => ({
        name: `skill-${index}`,
        description: `Description ${index}`,
        path: `/skills/${index}/SKILL.md`
      }))
    ]
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )

    await expect(bridge.selectSkills('hello', oversizedCatalog)).resolves.toEqual([])

    const request = JSON.parse(upstreamBody) as {
      messages: Array<{ content: string }>
      tools: Array<{
        function: {
          parameters: { properties: { skill_names: { items: Record<string, unknown> } } }
        }
      }>
    }
    const catalogJson = request.messages[0].content.split('Skill catalog:\n')[1]
    const names = (JSON.parse(catalogJson) as Array<{ name: string }>).map(({ name }) => name)
    expect(names).toHaveLength(128)
    expect(names).not.toContain('oversized')
    expect(request.tools[0].function.parameters.properties.skill_names.items).toEqual({
      type: 'string'
    })
    expect(request.messages[0].content).not.toContain('x'.repeat(10_000))
    expect(Buffer.byteLength(upstreamBody, 'utf8')).toBeLessThan(300 * 1024)
  })

  it('keeps Codex Skill selection fail-open when the selection deadline expires', async () => {
    const upstreamFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch,
      { skillSelectorTimeoutMs: 5 }
    )

    await expect(bridge.selectSkills('hello', catalog)).resolves.toEqual([])
  })

  it('lets CodeBuddy opt into a fail-closed selector', async () => {
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      vi.fn(async () => new Response('provider unavailable', { status: 503 })),
      { skillSelectorFailureMode: 'throw' }
    )

    await expect(bridge.selectSkills('hello', catalog)).rejects.toThrow(
      'Skill selector failed (invalid-response).'
    )
  })

  it('aborts the upstream selection when the caller cancels the turn', async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const upstreamFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        markStarted()
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'model-a' },
      upstreamFetch
    )
    const controller = new AbortController()

    const selecting = bridge.selectSkills('hello', catalog, controller.signal)
    await started
    controller.abort()

    await expect(selecting).resolves.toEqual([])
  })
})

it('exports the original local stack when the Responses bridge returns a stack overflow', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'responses-stack-'))
  initLogger({ logDir, mirrorToConsole: false })
  const message = 'Maximum call stack size exceeded'
  const bridge = new ResponsesToChatCompletionsBridge(
    { baseUrl: 'https://upstream.test' },
    async function failingTransport(_url, init) {
      const input = JSON.parse(String(init?.body)).messages[0].content
      if (input === 'invalid')
        return new Response('<html>private gateway details</html>', {
          headers: { 'x-request-id': 'gateway-200' }
        })
      if (input === 'remote') {
        return Response.json(
          { error: { type: 'invalid_request_error', message } },
          {
            status: 400,
            headers: { 'x-request-id': 'fixture-123' }
          }
        )
      }
      throw new RangeError(message)
    }
  )
  try {
    const connection = await bridge.start()
    const response = await fetch(connection.baseUrl + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + connection.token },
      body: JSON.stringify({ input: 'private prompt' })
    })
    expect(await response.json()).toEqual({ error: { type: 'invalid_request_error', message } })
    const remote = await fetch(connection.baseUrl + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + connection.token },
      body: JSON.stringify({ input: 'remote', model: 'fixture-model' })
    })
    expect(await remote.json()).toMatchObject({ error: { type: 'upstream_error', status: 400 } })
    const invalid = await fetch(connection.baseUrl + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + connection.token },
      body: JSON.stringify({ input: 'invalid', model: 'fixture-model', stream: false })
    })
    expect(invalid.status).toBe(502)
    await invalid.json()
    await flushLogs()
    const records = (await readFile(join(logDir, 'main.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => projectDiagnosticLog(JSON.parse(line)))
    expect(records).toContainEqual(
      expect.objectContaining({
        scope: 'acp-bridge',
        event: 'Responses bridge stack overflow',
        diagnostics: {
          error: { name: 'RangeError', message, stack: expect.stringContaining('failingTransport') }
        }
      })
    )
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'bridge upstream error',
        diagnostics: {
          model: 'fixture-model',
          requestId: 'fixture-123',
          error: { message },
          phase: 'upstream-http',
          status: 400
        }
      })
    )
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'bridge upstream error',
        diagnostics: {
          model: 'fixture-model',
          status: 200,
          requestId: 'gateway-200',
          phase: 'response',
          reason: 'invalid_upstream_response'
        }
      })
    )
    expect(JSON.stringify(records)).not.toContain('private gateway details')
    expect(JSON.stringify(records)).not.toContain('private prompt')
  } finally {
    await bridge.close()
    await flushLogs()
    await rm(logDir, { recursive: true, force: true })
  }
})

it('exports and returns the same safe provider explanation for HTTP, JSON and stream errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'responses-provider-detail-'))
  initLogger({ logDir: dir, mirrorToConsole: false })
  const safe = "Unsupported parameter: 'temperature'"
  const privateTail = 'private@example.test sent PRIVATE_PROMPT using opaque-fixture-key'
  const payload = { error: { message: safe + '. ' + privateTail, extra: privateTail } }
  const bridge = new ResponsesToChatCompletionsBridge(
    { baseUrl: 'https://upstream.test', key: 'opaque-fixture-key' },
    async (_url, init) => {
      const request = JSON.parse(String(init?.body))
      if (request.stream)
        return new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n')
      return Response.json(payload, { status: request.messages[0].content === 'http' ? 400 : 200 })
    }
  )
  try {
    const connection = await bridge.start()
    for (const input of ['http', 'json', 'stream']) {
      const response = await fetch(connection.baseUrl + '/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + connection.token },
        body: JSON.stringify({ input, stream: input === 'stream' })
      })
      const body = await response.text()
      expect(body).toContain(safe)
      expect(body).not.toMatch(/private@example|PRIVATE_PROMPT|opaque-fixture-key/)
    }
    await flushLogs()
    const raw = await readFile(join(dir, 'main.log'), 'utf8')
    expect(raw).not.toMatch(/private@example|PRIVATE_PROMPT|opaque-fixture-key/)
    const projected = raw
      .trim()
      .split('\n')
      .map((line) => projectDiagnosticLog(JSON.parse(line)))
    for (const phase of ['upstream-http', 'response', 'stream']) {
      expect(projected).toContainEqual(
        expect.objectContaining({
          diagnostics: expect.objectContaining({ phase, error: { message: safe } })
        })
      )
    }
  } finally {
    await bridge.close()
    await flushLogs()
    await rm(dir, { recursive: true, force: true })
  }
})

describe('FIX-14 large base64 image validation regressions', () => {
  const execFileAsync = promisify(execFile)

  it('forwards large (> 4.2M chars) tool output images and replayed image history through HTTP without stack overflow', async () => {
    const largePayload = 'A'.repeat(4_400_000)
    const toolImageUrl = `data:image/png;base64,${largePayload}`
    const historyImageUrl = `data:image/jpeg;base64,${'B'.repeat(4_400_000 - 4)}aG8=`
    const upstreamFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        id: 'chat-large-image',
        model: 'deepseek-v4-flash-vision-exp',
        choices: [{ message: { role: 'assistant', content: 'ok' } }]
      })
    )
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'deepseek-v4-flash-vision-exp' },
      upstreamFetch
    )
    const connection = await bridge.start()
    try {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'deepseek-v4-flash-vision-exp',
          stream: false,
          input: [
            {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: '复查历史图片和当前工具输出图片' },
                { type: 'input_image', image_url: historyImageUrl, detail: 'original' }
              ]
            },
            { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{}' },
            {
              type: 'function_call_output',
              call_id: 'view-1',
              output: [{ type: 'input_image', image_url: toolImageUrl, detail: 'original' }]
            }
          ]
        })
      })
      expect(response.status).toBe(200)
      expect(upstreamFetch).toHaveBeenCalledOnce()
      const forwarded = JSON.parse(String(upstreamFetch.mock.calls[0]![1]!.body)) as {
        messages: Array<{ role: string; content?: unknown }>
      }
      expect(forwarded.messages).toContainEqual(
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            { type: 'image_url', image_url: { url: historyImageUrl, detail: 'high' } }
          ])
        })
      )
      expect(forwarded.messages).toContainEqual({
        role: 'user',
        content: [
          { type: 'text', text: 'Images from tool call view-1:' },
          { type: 'image_url', image_url: { url: toolImageUrl, detail: 'high' } }
        ]
      })
    } finally {
      await bridge.close()
    }
  })

  it('returns local 400 invalid_request_error for malformed large (> 4.2M chars) base64 image URLs', async () => {
    const upstreamFetch = vi.fn<typeof fetch>()
    const bridge = new ResponsesToChatCompletionsBridge(
      { baseUrl: 'https://vendor.example/v1', model: 'deepseek-v4-flash-vision-exp' },
      upstreamFetch
    )
    const connection = await bridge.start()
    try {
      const malformedUrl = `data:image/png;base64,${'A'.repeat(4_400_000 - 1)}!`
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'deepseek-v4-flash-vision-exp',
          stream: false,
          input: [
            { type: 'function_call', call_id: 'view-bad', name: 'view_image', arguments: '{}' },
            {
              type: 'function_call_output',
              call_id: 'view-bad',
              output: [{ type: 'input_image', image_url: malformedUrl, detail: 'high' }]
            }
          ]
        })
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: {
          type: 'invalid_request_error',
          message: 'Responses image data URL must contain valid base64 image data'
        }
      })
      expect(upstreamFetch).not.toHaveBeenCalled()
    } finally {
      await bridge.close()
    }
  })

  it('does not throw RangeError under --no-regexp-optimization across native and Node 22 fallback paths', async () => {
    const requestModulePath = resolve(
      __dirname,
      '../../../packages/providers/dist/responses/request.js'
    )
    const script = `
      const assert = require('node:assert/strict');
      const { inputToMessages } = require(${JSON.stringify(requestModulePath)});
      const largeValid = 'data:image/png;base64,' + 'A'.repeat(4_400_000);
      const largeInvalid = 'data:image/png;base64,' + 'A'.repeat(4_400_000 - 1) + '!';
      const runCheck = () => {
        const messages = inputToMessages({
          input: [
            { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{}' },
            {
              type: 'function_call_output',
              call_id: 'view-1',
              output: [{ type: 'input_image', image_url: largeValid, detail: 'original' }]
            }
          ]
        });
        assert.equal(messages.at(-1).content[1].image_url.url.length, largeValid.length);
        assert.throws(
          () => inputToMessages({
            input: [
              { type: 'function_call', call_id: 'view-bad', name: 'view_image', arguments: '{}' },
              {
                type: 'function_call_output',
                call_id: 'view-bad',
                output: [{ type: 'input_image', image_url: largeInvalid, detail: 'high' }]
              }
            ]
          }),
          /Responses image data URL must contain valid base64 image data/
        );
      };
      // Run native path (if setFromBase64 exists)
      runCheck();
      // Force Node 22 lookup-table fallback path
      Object.defineProperty(Uint8Array.prototype, 'setFromBase64', {
        value: undefined,
        configurable: true,
        writable: true
      });
      runCheck();
      console.log('OK');
    `
    const { stdout } = await execFileAsync(process.execPath, [
      '--no-regexp-optimization',
      '-e',
      script
    ])
    expect(stdout.trim()).toBe('OK')
  })
})
