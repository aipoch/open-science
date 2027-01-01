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
  const streaming = (
    events: unknown[],
    end: 'reset' | 'eof' | 'open' = 'eof'
  ): ReturnType<typeof createResponsesModel> =>
    createResponsesModel({
      endpoint: 'https://fixture.example/responses',
      model: 'fixture',
      apiKey: () => 'key',
      fetch: async () => {
        let sent = false
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) {
                if (end === 'reset') controller.error(new Error('stream reset'))
                else if (end === 'eof') controller.close()
                return
              }
              sent = true
              controller.enqueue(new TextEncoder().encode(sse(events)))
            }
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
    })
  const completed = { type: 'response.completed', response: { status: 'completed' } }
  const delta = { type: 'response.output_text.delta', delta: 'hello' }
  const fullText = { type: 'output_text', text: 'hello world' }
  const finalMessage = { type: 'message', role: 'assistant', content: [fullText] }
  const withOutput = (item: object): object => ({
    type: 'response.completed',
    response: { status: 'completed', output: [item] }
  })
  it.each(['reset', 'open'] as const)(
    'finishes a completed Responses stream when the socket remains %s',
    async (end) => {
      await expect(finish(streaming([delta, completed], end))).resolves.toMatchObject({
        type: 'finish',
        reason: 'complete',
        content: [{ text: 'hello' }]
      })
    },
    1500
  )
  it('rejects a stream reset without a completion even after [DONE]', async () => {
    await expect(finish(streaming([delta], 'reset'))).rejects.toMatchObject({ code: 'network' })
  })
  it('preserves caller cancellation while awaiting a Responses tail', async () => {
    const controller = new AbortController()
    const run = async (): Promise<void> => {
      for await (const event of streaming([completed], 'open').stream(request, controller.signal))
        throw new Error('unexpected ' + event.type)
    }
    const pending = run()
    const cancelled = new Error('cancelled')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
    controller.abort(cancelled)
    await expect(pending).rejects.toBe(cancelled)
  })
  it.each([
    {
      frames: [
        delta,
        { type: 'response.output_text.done', text: fullText.text },
        withOutput(finalMessage)
      ]
    },
    { frames: [withOutput(finalMessage)] },
    { frames: [delta, withOutput(finalMessage)] },
    { frames: [delta, { type: 'response.output_item.done', item: finalMessage }, completed] },
    {
      frames: [{ type: 'response.output_item.done', item: finalMessage }, withOutput(finalMessage)]
    },
    { frames: [{ type: 'response.output_text.done', text: fullText.text }, completed] }
  ])('recovers only the missing text once from Responses output %#', async ({ frames }) => {
    const events = []
    for await (const e of streaming(frames).stream(request, new AbortController().signal))
      events.push(e)
    expect(events.map((e) => (e.type === 'text-delta' ? e.text : '')).join('')).toBe(fullText.text)
    expect(events.at(-1)).toMatchObject({ type: 'finish', content: [{ text: fullText.text }] })
  })
  it('rejects conflicting final text instead of persisting partial output', async () => {
    await expect(
      finish(streaming([{ ...delta, delta: 'wrong' }, withOutput(finalMessage)]))
    ).rejects.toMatchObject({ code: 'protocol' })
  })
  it('keeps multipart text in order without repeating snapshots', async () => {
    const first = { ...delta, output_index: 0, content_index: 0 }
    const part = {
      type: 'response.output_text.done',
      output_index: 0,
      content_index: 0,
      text: 'hello'
    }
    const next = { ...part, content_index: 1, text: ' world' }
    const result = await finish(streaming([first, part, next, withOutput(finalMessage)]))
    expect(result).toMatchObject({ content: [{ text: fullText.text }] })
  })
  const call = { type: 'function_call', id: 'fc_1', call_id: 'c', name: 'sum', arguments: '' }
  const added = { type: 'response.output_item.added', output_index: 0, item: call }
  const argDelta = {
    type: 'response.function_call_arguments.delta',
    item_id: call.id,
    output_index: 0,
    delta: '{"x":2}'
  }
  const argDone = {
    type: 'response.function_call_arguments.done',
    item_id: call.id,
    output_index: 0,
    arguments: argDelta.delta
  }
  const done = { type: 'response.output_item.done', output_index: 0, item: call }
  it('keeps confirmed tool arguments across an empty final item and a reset', async () => {
    await expect(
      finish(streaming([added, argDelta, argDone, done, withOutput(call)], 'reset'))
    ).resolves.toMatchObject({
      type: 'finish',
      reason: 'tools',
      calls: [{ id: 'c', name: 'sum', arguments: { x: 2 } }]
    })
  })
  it('rejects a malformed tool payload even when a reset follows completion', async () => {
    await expect(
      finish(streaming([added, { ...argDelta, delta: '{"x":' }, done, completed], 'reset'))
    ).rejects.toMatchObject({ code: 'protocol', diagnostics: { phase: 'tool-arguments' } })
  })
  it('does not dispatch or validate incomplete calls truncated by the output limit', async () => {
    const stop = {
      type: 'response.incomplete',
      response: { incomplete_details: { reason: 'max_output_tokens' } }
    }
    const result = await finish(
      streaming([
        added,
        { ...argDelta, delta: '{"x":' },
        { ...done, item: { ...call, status: 'incomplete' } },
        stop
      ])
    )
    expect(result).toMatchObject({ reason: 'length' })
    expect(result).not.toHaveProperty('calls')
  })
  it('does not mix concurrent calls with interleaved argument events', async () => {
    const second = { ...call, id: 'fc_2', call_id: 'c2' }
    const result = await finish(
      streaming([
        added,
        { ...added, output_index: 1, item: second },
        { ...argDelta, item_id: second.id, output_index: 1, delta: '{"x":3}' },
        argDelta,
        { ...done, output_index: 1, item: second },
        done,
        completed
      ])
    )
    expect(result).toMatchObject({
      calls: [
        { id: 'c', arguments: { x: 2 } },
        { id: 'c2', arguments: { x: 3 } }
      ]
    })
  })
  it.each([
    { frames: [added, argDelta, { ...argDone, arguments: '{"x":3}' }, done, completed] },
    { frames: [added, argDelta, { ...done, item: { ...call, name: 'another' } }, completed] },
    { frames: [added, argDelta, { ...done, output_index: 1 }, completed] },
    { frames: [added, { ...argDelta, item_id: call.call_id }, done, completed] },
    { frames: [added, { ...argDelta, namespace: 'wrong' }, done, completed] },
    { frames: [added, { ...argDelta, delta: '{"x":' }, done, completed] },
    { frames: [added, { ...argDelta, delta: 'null' }, done, completed] },
    { frames: [added, argDelta, done, withOutput({ ...call, call_id: 'wrong' })] },
    { frames: [added, argDelta, done, withOutput(finalMessage)] },
    { frames: [added, argDelta, done, { ...completed, response: { output: null } }] },
    { frames: [added, argDelta, done, { ...completed, response: { status: 'failed' } }] }
  ])('rejects ambiguous or incomplete Responses calls %#', async ({ frames }) => {
    await expect(finish(streaming(frames))).rejects.toMatchObject({ code: 'protocol' })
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
