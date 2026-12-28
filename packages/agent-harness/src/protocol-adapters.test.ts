import { describe, expect, it, vi } from 'vitest'
import { frozen } from './session-state'
import { createMessagesModel } from './messages'
import { createResponsesModel } from './responses'
import { createChatCompletionsModel } from './chat-completions'
import type { ModelRequest } from './session-types'
const request: ModelRequest = {
  requestId: 'r',
  instructions: 'system',
  messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  tools: [{ name: 'sum', version: '1', description: 'add', parameters: { type: 'object' } }],
  maxOutputTokens: 64
}
const response = (
  wire: string,
  headers: Record<string, string> = { 'content-type': 'text/event-stream' }
): Response => new Response(wire, { headers })
const sse = (events: unknown[]): string =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
async function finish(
  model: { stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<AdapterEvent> },
  input = request
): Promise<AdapterEvent> {
  let last
  for await (const event of model.stream(input, new AbortController().signal)) last = event
  if (!last) throw new Error('missing finish event')
  return last
}
type AdapterEvent = { type: string; [key: string]: unknown }
describe('independent protocol adapter subpaths', () => {
  const captureMessagesBody = async (
    messages: ModelRequest['messages'],
    options: Pick<Parameters<typeof createMessagesModel>[0], 'promptCachePlacement' | 'parameters'>
  ): Promise<Record<string, unknown>> => {
    const bodies: string[] = []
    const model = createMessagesModel({
      id: 'fixture',
      endpoint: 'https://fixture.example/messages',
      model: 'fixture',
      apiKey: () => 'key',
      ...options,
      fetch: async (_url, init) => {
        bodies.push(String(init?.body))
        return response(
          sse([
            { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
            { type: 'message_stop' }
          ])
        )
      }
    })
    const input = frozen({ ...request, messages })
    await finish(model, input)
    await finish(model, input)
    expect(bodies[0]).toEqual(bodies[1])
    return JSON.parse(bodies[0])
  }
  const ephemeral = { type: 'ephemeral' }
  it('marks only the last outer parallel tool result, including on replay', async () => {
    const calls = ['a', 'b'].map((id) => ({ id, name: 'sum', arguments: {} }))
    const messages: ModelRequest['messages'] = [
      ...request.messages,
      { id: 'assistant', role: 'assistant', content: [], calls },
      ...calls.map(({ id }) => ({
        id,
        role: 'tool' as const,
        invocationId: 'assistant/' + id,
        content: [{ type: 'text' as const, text: id }]
      }))
    ]
    const body = await captureMessagesBody(messages, {
      promptCachePlacement: 'last-eligible-block'
    })
    expect(body.messages).toMatchObject([
      {},
      {},
      {
        content: [
          { type: 'tool_result', tool_use_id: 'a' },
          {
            type: 'tool_result',
            tool_use_id: 'b',
            content: [{ type: 'text', text: 'b' }],
            cache_control: ephemeral
          }
        ]
      }
    ])
    expect(JSON.stringify(body).match(/"cache_control":/g)).toHaveLength(1)
  })
  it('walks back across empty text and ineligible reasoning blocks without modifying history', async () => {
    const assistant: ModelRequest['messages'][number] = {
      id: 'a',
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: '' }],
      providerState: {
        adapterId: 'fixture',
        value: {
          thinking_blocks: [
            { type: 'thinking', thinking: 'reason' },
            { type: 'redacted_thinking', data: 'opaque' }
          ]
        }
      }
    }
    const options = { promptCachePlacement: 'last-eligible-block' as const }
    const body = await captureMessagesBody([...request.messages, assistant], options)
    expect(body.messages).toMatchObject([
      { content: [{ type: 'text', text: 'hello', cache_control: ephemeral }] },
      {}
    ])
    expect(JSON.stringify(body).match(/"cache_control":/g)).toHaveLength(1)
    expect(JSON.stringify(await captureMessagesBody([assistant], options))).not.toContain(
      '"cache_control":'
    )
  })
  it('sets one top-level marker and preserves explicit parameters for standalone callers', async () => {
    const body = await captureMessagesBody(request.messages, { promptCachePlacement: 'top-level' })
    expect(body.cache_control).toEqual(ephemeral)
    expect(JSON.stringify(body).match(/"cache_control":/g)).toHaveLength(1)
    const parameters = { cache_control: { ...ephemeral, ttl: '1h' } }
    expect((await captureMessagesBody(request.messages, { parameters })).cache_control).toEqual(
      parameters.cache_control
    )
    await expect(
      captureMessagesBody(request.messages, {
        parameters,
        promptCachePlacement: 'last-eligible-block'
      })
    ).rejects.toThrow('Conflicting Messages cache controls')
  })

  it('replays Responses assistant text as output alongside reasoning and tool calls', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response(sse([{ type: 'response.completed', response: {} }])))
    const model = createResponsesModel({
      id: 'fixture',
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    const reasoning = { type: 'reasoning', id: 'rs_1' }
    const messages: ModelRequest['messages'] = [
      { id: 's', role: 'summary', content: [{ type: 'text', text: 'summary' }] },
      {
        id: 'a',
        role: 'assistant',
        providerState: { adapterId: model.id, value: { reasoning_items: [reasoning] } },
        content: [{ type: 'text', text: 'Checking.' }],
        calls: [{ id: 'c', name: 'sum', arguments: {} }]
      },
      { id: 't', role: 'tool', invocationId: 'a/c', content: [{ type: 'text', text: '3' }] },
      {
        id: 'answer',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Total: ' },
          { type: 'text', text: '3' }
        ]
      },
      ...request.messages
    ]
    await finish(model, frozen({ ...request, messages }))
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'summary' }] },
      reasoning,
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Checking.', annotations: [] }]
      },
      { type: 'function_call', name: 'sum', call_id: 'c', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: '3' },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Total: ', annotations: [] },
          { type: 'output_text', text: '3', annotations: [] }
        ]
      },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] }
    ])
  })

  it('maps Responses SSE text and function output items', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          { type: 'response.created', response: { id: 'resp' } },
          { type: 'response.output_text.delta', delta: 'answer' },
          {
            type: 'response.output_item.added',
            item: { type: 'function_call', id: 'fc_1', call_id: 'c', name: 'sum' }
          },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"x":2}' },
          {
            type: 'response.output_item.done',
            item: { type: 'function_call', id: 'fc_1', call_id: 'c', name: 'sum' }
          },
          {
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 4,
                output_tokens: 2,
                input_tokens_details: { cached_tokens: 3 }
              }
            }
          }
        ])
      )
    )
    const model = createResponsesModel({
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    expect(await finish(model)).toMatchObject({
      type: 'finish',
      reason: 'tools',
      calls: [{ id: 'c', name: 'sum', arguments: { x: 2 } }],
      content: [{ text: 'answer' }],
      usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 3 }
    })
  })
  it.each([
    { required: undefined, optional: true },
    { required: [], optional: true },
    { required: ['summary'], optional: true },
    { required: ['summary', 'decision'], optional: false }
  ])(
    'preserves Responses tool optionality with required=$required',
    async ({ required, optional }) => {
      const parameters = {
        type: 'object',
        properties: { summary: { type: 'string' }, decision: { type: 'string' } },
        ...(required && { required }),
        additionalProperties: false
      }
      const bodies: string[] = []
      const model = createResponsesModel({
        endpoint: 'https://fixture.example/responses',
        model: 'fixture',
        apiKey: () => 'key',
        fetch: async (_url, init) => {
          bodies.push(String(init?.body))
          return response(sse([{ type: 'response.completed', response: {} }]))
        }
      })
      const tools = [{ ...request.tools[0], name: 'plan', parameters }, ...request.tools]
      await finish(model, frozen({ ...request, tools }))
      const [tool, other] = JSON.parse(bodies[0]).tools
      expect(other).not.toHaveProperty('strict')
      expect(tool.parameters).toEqual(parameters)
      if (optional) expect(tool.strict).toBe(false)
      else expect(tool).not.toHaveProperty('strict')
    }
  )
  it('rejects unknown Responses error events even after a completion without retaining provider prose', async () => {
    const model = createResponsesModel({
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch: async () =>
        response(
          sse([
            { type: 'response.completed', response: {} },
            {
              type: 'error',
              error: { code: 'unknown_private_code', message: 'private account details' }
            }
          ])
        )
    })
    const failure = await finish(model).catch((error: unknown) => error)
    expect(failure).toMatchObject({
      code: 'protocol',
      status: 200,
      diagnostics: { reason: 'provider_error' }
    })
    expect(JSON.stringify(failure)).not.toMatch(/private account|unknown_private_code/)
    expect((failure as Error).message).not.toContain('private account')
  })
  it('maps Anthropic Messages SSE thinking, tool use and stop reason', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          {
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 4,
                cache_read_input_tokens: 3,
                cache_creation_input_tokens: 1
              }
            }
          },
          {
            type: 'content_block_start',
            content_block: { type: 'tool_use', id: 'c', name: 'sum', input: {} }
          },
          {
            type: 'content_block_delta',
            delta: { type: 'input_json_delta', partial_json: '{"x":2}' }
          },
          { type: 'content_block_stop' },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 3 }
          },
          { type: 'message_stop' }
        ])
      )
    )
    const model = createMessagesModel({
      endpoint: 'https://fixture.example/messages',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    expect(await finish(model)).toMatchObject({
      type: 'finish',
      reason: 'tools',
      calls: [{ id: 'c', name: 'sum', arguments: { x: 2 } }],
      usage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 3, cacheWriteTokens: 1 }
    })
  })
  it('drops incomplete Responses tool arguments when output is truncated', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          {
            type: 'response.output_item.added',
            item: { type: 'function_call', id: 'fc_1', call_id: 'c', name: 'sum' }
          },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"x":' },
          {
            type: 'response.incomplete',
            response: { incomplete_details: { reason: 'max_output_tokens' } }
          }
        ])
      )
    )
    const model = createResponsesModel({
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    const result = await finish(model)
    expect(result).toMatchObject({ type: 'finish', reason: 'length' })
    expect(result).not.toHaveProperty('calls')
  })
  it('rejects Responses content filtering instead of persisting partial output', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          { type: 'response.output_text.delta', delta: 'partial' },
          {
            type: 'response.incomplete',
            response: { incomplete_details: { reason: 'content_filter' } }
          }
        ])
      )
    )
    const model = createResponsesModel({
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    await expect(finish(model)).rejects.toMatchObject({
      code: 'limit',
      status: 200,
      diagnostics: { reason: 'content_filtered' }
    })
  })
  it.each([
    [
      createChatCompletionsModel,
      { choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }
    ],
    [createMessagesModel, { type: 'message_delta', delta: { stop_reason: 'refusal' } }]
  ] as const)(
    'retains a native content policy stop without completing the turn',
    async (create, terminal) => {
      const model = create({
        endpoint: 'https://fixture.example/model',
        model: 'fixture',
        apiKey: () => 'key',
        fetch: async () =>
          response(sse([terminal]), {
            'content-type': 'text/event-stream',
            'request-id': 'policy-1'
          })
      })
      await expect(finish(model)).rejects.toMatchObject({
        status: 200,
        diagnostics: { reason: 'content_filtered', requestId: 'policy-1' }
      })
    }
  )
  it.each([createChatCompletionsModel, createResponsesModel, createMessagesModel])(
    'classifies standard HTTP codes without requiring host policy',
    async (create) => {
      const headers = { 'x-request-id': 'standard-error' }
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          Response.json({ error: { code: 'model_not_found' } }, { status: 400, headers })
        )
        .mockResolvedValueOnce(new Response('Model is unavailable', { status: 400, headers }))
      const model = create({
        endpoint: 'https://fixture.example/model',
        model: 'fixture',
        apiKey: () => 'key',
        fetch
      })
      await expect(finish(model)).rejects.toMatchObject({
        code: 'http',
        status: 400,
        diagnostics: { reason: 'model_not_found', requestId: 'standard-error' }
      })
      await expect(finish(model)).rejects.toMatchObject({
        status: 400,
        diagnostics: { reason: 'provider_error', requestId: 'standard-error' }
      })
    }
  )

  it.each([createChatCompletionsModel, createResponsesModel, createMessagesModel])(
    'distinguishes response timeouts from connect timeouts and body interruptions',
    async (create) => {
      const network = (code: string): Error =>
        new TypeError('private gateway details', { cause: Object.assign(new Error(), { code }) })
      const events = { 'content-type': 'text/event-stream', 'request-id': 'body-1' }
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValueOnce(network('UND_ERR_CONNECT_TIMEOUT'))
        .mockRejectedValueOnce(network('UND_ERR_HEADERS_TIMEOUT'))
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(network('UND_ERR_BODY_TIMEOUT'))
              }
            }),
            { headers: events }
          )
        )
      const model = create({
        endpoint: 'https://fixture.example/model',
        model: 'fixture',
        apiKey: () => 'key',
        fetch
      })
      await expect(finish(model)).rejects.toMatchObject({ code: 'network', status: undefined })
      await expect(finish(model)).rejects.toMatchObject({
        code: 'network',
        status: undefined,
        diagnostics: { reason: 'request_timeout' }
      })
      await expect(finish(model)).rejects.toMatchObject({
        code: 'network',
        status: 200,
        diagnostics: { reason: 'request_timeout', phase: 'stream', requestId: 'body-1' }
      })
    }
  )
  it.each([
    ['Chat Completions', createChatCompletionsModel],
    ['Responses', createResponsesModel],
    ['Messages', createMessagesModel]
  ] as const)(
    'reports a mid-stream interruption as a network error (%s)',
    async (label, create) => {
      const fetch = vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('stream ended prematurely'))
              }
            }),
            { headers: { 'content-type': 'text/event-stream' } }
          )
      )
      const model = create({
        endpoint: 'https://fixture.example/model',
        model: 'fixture',
        apiKey: () => 'key',
        fetch
      })
      await expect(finish(model)).rejects.toMatchObject({
        code: 'network',
        status: 200,
        message: `${label} network error`
      })
    }
  )
  it('drops incomplete Messages tool arguments when output is truncated', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          {
            type: 'content_block_start',
            content_block: { type: 'tool_use', id: 'c', name: 'sum', input: {} }
          },
          {
            type: 'content_block_delta',
            delta: { type: 'input_json_delta', partial_json: '{"x":' }
          },
          { type: 'content_block_stop' },
          { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
          { type: 'message_stop' }
        ])
      )
    )
    const model = createMessagesModel({
      endpoint: 'https://fixture.example/messages',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    const result = await finish(model)
    expect(result).toMatchObject({ type: 'finish', reason: 'length' })
    expect(result).not.toHaveProperty('calls')
  })
  it('replays Messages thinking only for the same adapter identity', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 }
          },
          { type: 'message_stop' }
        ])
      )
    )
    const model = createMessagesModel({
      endpoint: 'https://fixture.example/messages',
      model: 'fixture',
      id: 'messages-fixture',
      apiKey: () => 'key',
      fetch
    })
    const input: ModelRequest = {
      ...request,
      messages: [
        ...request.messages,
        {
          id: 'a',
          role: 'assistant',
          content: [{ type: 'text', text: 'calling' }],
          calls: [{ id: 'c', name: 'sum', arguments: { x: 2 } }],
          providerState: {
            adapterId: model.id,
            value: {
              thinking_blocks: [
                { type: 'thinking', thinking: 'private thought', signature: 'signed' }
              ]
            }
          }
        }
      ]
    }
    await finish(model, input)
    const body = JSON.parse(
      String((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body)
    ) as {
      messages: Array<{ content: unknown[] }>
    }
    expect(body.messages.at(-1)!.content[0]).toEqual({
      type: 'thinking',
      thinking: 'private thought',
      signature: 'signed'
    })
  })
  it.each(['context_length_exceeded', 'invalid_request_error'] as const)(
    'propagates the machine reason of an HTTP 400 response: %s',
    async (reason) => {
      const model = createChatCompletionsModel({
        endpoint: 'https://fixture.example/chat',
        model: 'fixture',
        apiKey: () => 'key',
        fetch: async () =>
          Response.json({ error: { code: reason, type: 'invalid_request_error' } }, { status: 400 })
      })
      await expect(finish(model)).rejects.toMatchObject({ status: 400, diagnostics: { reason } })
    }
  )
  it('maps image content through Chat Completions without enabling files', async () => {
    const fetch = vi.fn(async () =>
      response(
        sse([
          { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } }
        ])
      )
    )
    const model = createChatCompletionsModel({
      endpoint: 'https://fixture.example/chat',
      model: 'fixture',
      apiKey: () => 'key',
      fetch
    })
    const input = {
      ...request,
      messages: [
        {
          id: 'i',
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: 'describe' },
            { type: 'image' as const, mimeType: 'image/png', source: 'data:image/png;base64,AA==' }
          ]
        }
      ]
    }
    expect((await finish(model, input)).reason).toBe('complete')
    expect(
      (
        JSON.parse(String((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body)) as {
          messages: Array<{ content: unknown[] }>
        }
      ).messages[1].content[1]
    ).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })
    expect(model.capabilities).toEqual({
      tools: true,
      images: true,
      files: true,
      audio: true,
      video: false
    })
  })
})
