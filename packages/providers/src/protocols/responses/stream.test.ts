import { describe, expect, it, vi } from 'vitest'
import { responsesToChatCompletions } from './conversion'
import { responsesStreamToChatCompletionsStream, responsesStreamToMessagesStream } from './stream'

type Json = Record<string, unknown>

async function* records(...events: (string | Json)[]): AsyncGenerator<string> {
  for (const event of events)
    yield typeof event === 'string' ? event : 'data: ' + JSON.stringify(event)
}

async function collect(source: AsyncIterable<string>): Promise<string[]> {
  const frames: string[] = []
  for await (const frame of source) frames.push(frame)
  return frames
}

const model = 'request-model'
const done = 'data: [DONE]\n\n'
const heartbeat = ': keep-alive\n\n'
const completed = (fields: Json = {}): Json => ({
  type: 'response.completed',
  response: { status: 'completed', ...fields }
})
type ChatChunk = {
  id: string
  usage?: Json | null
  choices: {
    delta: { role?: string; content?: string; reasoning_content?: string; tool_calls?: Json[] }
    finish_reason: string | null
  }[]
}
const decode = (frame: string): ChatChunk => JSON.parse(frame.slice(5))
const tool = (id: string, name: string, args = ''): Json => ({
  type: 'function_call',
  id,
  call_id: 'call_' + id,
  name,
  arguments: args
})
const added = (item: Json): Json => ({ type: 'response.output_item.added', item })
const argument = (item_id: string, delta: string): Json => ({
  type: 'response.function_call_arguments.delta',
  item_id,
  delta
})

it('classifies a failed Responses event using only its structured identifiers', async () => {
  const classifyProviderError = vi.fn(() => 'request_timeout')
  const source = records({
    type: 'response.failed',
    response: { error: { code: 'timeout_error', message: 'private upstream detail' } }
  })

  await expect(
    collect(responsesStreamToChatCompletionsStream(source, { model, classifyProviderError }))
  ).rejects.toMatchObject({
    code: 'response_failed',
    reason: 'request_timeout',
    message: 'The upstream Responses stream reported a failure.'
  })
  expect(classifyProviderError).toHaveBeenCalledExactlyOnceWith({
    code: 'timeout_error',
    type: undefined
  })
})

describe('Responses to Chat Completions streaming', () => {
  it('streams progress and text immediately, with one identity and timestamp across all chunks', async () => {
    const source = records(
      '',
      ': upstream comment',
      'id: 1\r\nevent: response.created\r\ndata: {"response":\r\ndata: {"id":"resp_1","created_at":123}}',
      { type: 'response.in_progress', response: { id: 'resp_1' } },
      { type: 'response.reasoning.delta', delta: '' },
      { type: 'response.reasoning_summary_text.delta', delta: 'First thought' },
      { type: 'response.reasoning_text.delta', delta: 'Duplicate thought' },
      { type: 'response.reasoning.delta', delta: 'Duplicate thought' },
      { type: 'response.reasoning_summary_text.delta', delta: ' continues' },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_text.delta', delta: ' world' },
      { type: 'response.output_text.done', text: 'Hello world' },
      completed({
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello world' }] }]
      }),
      'data: [DONE]'
    )
    const stream = responsesStreamToChatCompletionsStream(source, { model })
    for (let n = 0; n < 3; n++)
      expect(await stream.next()).toEqual({ value: heartbeat, done: false })
    const first = (await stream.next()).value!
    expect(decode(first).choices[0].delta).toEqual({
      role: 'assistant',
      reasoning_content: 'First thought'
    })
    const chunks = [first, ...(await collect(stream)).filter((frame) => frame !== heartbeat)]
    expect(chunks.pop()).toBe(done)
    const parsed = chunks.map(decode)
    for (const chunk of parsed) {
      expect(chunk).toMatchObject({
        id: 'resp_1',
        object: 'chat.completion.chunk',
        model,
        created: 123
      })
      expect(chunk).not.toHaveProperty('usage')
    }
    expect(parsed.map((chunk) => chunk.choices[0])).toEqual([
      {
        index: 0,
        delta: { role: 'assistant', reasoning_content: 'First thought' },
        finish_reason: null
      },
      { index: 0, delta: { reasoning_content: ' continues' }, finish_reason: null },
      { index: 0, delta: { content: 'Hello' }, finish_reason: null },
      { index: 0, delta: { content: ' world' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' }
    ])
  })

  it('preserves parallel tool indices, replays only missing arguments and emits opt-in usage last', async () => {
    const usage = {
      input_tokens: 8,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 2 }
    }
    const output = [
      tool('one', 'lookup', '{"id":1}'),
      tool('two', 'next', '{"n":2}'),
      tool('three', 'empty', '{}'),
      tool('four', 'finalOnly', '{}')
    ]
    const frames = await collect(
      responsesStreamToChatCompletionsStream(
        records(
          added(tool('one', 'lookup')),
          added(tool('two', 'next')),
          argument('two', '{"n":'),
          argument('one', '{"id":'),
          argument('two', '2}'),
          argument('one', '1}'),
          { type: 'response.function_call_arguments.done', item_id: 'two', arguments: '{"n":2}' },
          added(tool('three', 'empty')),
          { type: 'response.function_call_arguments.done', item_id: 'three', arguments: '{}' },
          { type: 'response.output_item.done', item: output[2] },
          completed({ output, usage })
        ),
        { model, includeUsage: true }
      )
    )
    expect(frames.pop()).toBe(done)
    const chunks = frames.map(decode)
    expect(chunks.at(-1)).toMatchObject({
      choices: [],
      usage: responsesToChatCompletions({ usage }, model).usage
    })
    expect(chunks.at(-2)!.choices[0]).toEqual({ index: 0, delta: {}, finish_reason: 'tool_calls' })
    expect(chunks.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true)
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1)
    expect(chunks[0].id).toMatch(/^chatcmpl_/)
    expect(chunks[0].choices[0].delta.role).toBe('assistant')
    expect(chunks.slice(1, -2).every((chunk) => !('role' in chunk.choices[0].delta))).toBe(true)
    const header = (index: number, id: string, name: string): Json => ({
      index,
      id: 'call_' + id,
      type: 'function',
      function: { name, arguments: '' }
    })
    const args = (index: number, value: string): Json => ({ index, function: { arguments: value } })
    expect(chunks.slice(0, -2).map((chunk) => chunk.choices[0].delta.tool_calls![0])).toEqual([
      header(0, 'one', 'lookup'),
      header(1, 'two', 'next'),
      args(1, '{"n":'),
      args(0, '{"id":'),
      args(1, '2}'),
      args(0, '1}'),
      header(2, 'three', 'empty'),
      args(2, '{}'),
      header(3, 'four', 'finalOnly'),
      args(3, '{}')
    ])
  })

  it('recovers done-only calls using the full output item identity, including empty argument objects', async () => {
    const frames = await collect(
      responsesStreamToChatCompletionsStream(
        records(
          { type: 'response.function_call_arguments.done', item_id: 'i', arguments: '{}' },
          { type: 'response.output_item.done', item: tool('i', 'first', '{}') },
          {
            type: 'response.function_call_arguments.done',
            item_id: 'j',
            call_id: 'call_j',
            name: 'second',
            arguments: '{}'
          },
          completed()
        ),
        { model }
      )
    )
    expect(
      frames.slice(0, 4).map((frame) => decode(frame).choices[0].delta.tool_calls![0])
    ).toEqual([
      { index: 0, id: 'call_i', type: 'function', function: { name: 'first', arguments: '' } },
      { index: 0, function: { arguments: '{}' } },
      { index: 1, id: 'call_j', type: 'function', function: { name: 'second', arguments: '' } },
      { index: 1, function: { arguments: '{}' } }
    ])
  })

  it.each([
    ['max_output_tokens', 'length'],
    ['content_filter', 'content_filter']
  ])('preserves incomplete reason %s even with a tool call', async (reason, expected) => {
    const frames = await collect(
      responsesStreamToChatCompletionsStream(
        records({
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason },
            output: [tool('t', 'lookup', '{}')]
          }
        }),
        { model }
      )
    )
    expect(decode(frames.at(-2)!).choices[0].finish_reason).toBe(expected)
    expect(frames.at(-1)).toBe(done)
  })

  it.each([
    ['EOF', [], 'missing_terminal'],
    ['premature DONE', ['data: [DONE]'], 'missing_terminal'],
    [
      'failed turn',
      [{ type: 'response.failed', response: { error: { message: 'private detail' } } }],
      'response_failed'
    ],
    [
      'untyped gateway error',
      [{ error: { message: 'private detail' } }, completed()],
      'response_failed'
    ],
    ['named error', ['event: error\ndata: {"message":"private detail"}'], 'response_failed'],
    [
      'unsupported incomplete reason',
      [{ type: 'response.incomplete', response: { incomplete_details: { reason: 'unknown' } } }],
      'invalid_response'
    ],
    ['contradictory status', [completed({ status: 'failed' })], 'invalid_response'],
    ['malformed data', ['data: private detail'], 'invalid_response'],
    ['missing tool', [argument('unknown', '{}')], 'invalid_response']
  ] as const)(
    'rejects %s after already delivered text without closing as success',
    async (_name, tail, code) => {
      const stream = responsesStreamToChatCompletionsStream(
        records({ type: 'response.output_text.delta', delta: 'partial' }, ...tail),
        { model }
      )
      expect(decode((await stream.next()).value!).choices[0].delta.content).toBe('partial')
      await expect(stream.next()).rejects.toMatchObject({
        code,
        message: expect.not.stringContaining('private detail')
      })
      expect((await stream.next()).done).toBe(true)
    }
  )
})

const decodeMessage = (frame: string): Json => JSON.parse(frame.split('\ndata: ')[1])
const namedFrames = (frames: string[]): Json[] =>
  frames.filter((frame) => frame !== heartbeat).map(decodeMessage)
const argumentDone = (item_id: string, args: unknown): Json => ({
  type: 'response.function_call_arguments.done',
  item_id,
  arguments: args
})
const itemDone = (item: Json): Json => ({ type: 'response.output_item.done', item })

describe('Responses to Messages streaming', () => {
  it('streams thinking and text in order, then serializes each validated parallel tool once', async () => {
    const stream = responsesStreamToMessagesStream(
      records(
        {
          type: 'response.created',
          response: { id: 'resp_messages', usage: { input_tokens: 11 } }
        },
        { type: 'response.reasoning_text.delta', output_index: 0, delta: 'Think' },
        { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Duplicate' },
        { type: 'response.output_text.delta', output_index: 1, delta: 'Hello' },
        { type: 'response.output_text.done', output_index: 1, text: 'Hello!' },
        { type: 'response.output_text.delta', output_index: 2, delta: 'Next' },
        added(tool('one', 'empty')),
        added(tool('two', 'lookup')),
        argument('one', '{'),
        argument('two', '{"id":'),
        argument('one', '}'),
        argument('two', '1}'),
        argumentDone('one', '{}'),
        itemDone(tool('two', 'lookup', '{"id":1}')),
        completed({
          output: [
            { type: 'reasoning' },
            { type: 'message', content: [{ type: 'output_text', text: 'Hello!' }] },
            { type: 'message', content: [{ type: 'output_text', text: 'Next' }] },
            tool('one', 'empty', '{}'),
            tool('two', 'lookup', '{"id":1}')
          ],
          usage: { input_tokens: 11, output_tokens: 5 }
        })
      ),
      { model }
    )
    expect(decodeMessage((await stream.next()).value!)).toEqual({
      type: 'message_start',
      message: {
        id: 'resp_messages',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 11, output_tokens: 0 }
      }
    })
    const start = (index: number, content_block: Json): Json => ({
      type: 'content_block_start',
      index,
      content_block
    })
    const delta = (index: number, delta: Json): Json => ({
      type: 'content_block_delta',
      index,
      delta
    })
    const stop = (index: number): Json => ({ type: 'content_block_stop', index })
    expect(namedFrames(await collect(stream))).toEqual([
      start(0, { type: 'thinking', thinking: '' }),
      delta(0, { type: 'thinking_delta', thinking: 'Think' }),
      stop(0),
      start(1, { type: 'text', text: '' }),
      delta(1, { type: 'text_delta', text: 'Hello' }),
      delta(1, { type: 'text_delta', text: '!' }),
      stop(1),
      start(2, { type: 'text', text: '' }),
      delta(2, { type: 'text_delta', text: 'Next' }),
      stop(2),
      start(3, { type: 'tool_use', id: 'call_one', name: 'empty', input: {} }),
      delta(3, { type: 'input_json_delta', partial_json: '{}' }),
      stop(3),
      start(4, { type: 'tool_use', id: 'call_two', name: 'lookup', input: {} }),
      delta(4, { type: 'input_json_delta', partial_json: '{"id":1}' }),
      stop(4),
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { input_tokens: 11, output_tokens: 5 }
      },
      { type: 'message_stop' }
    ])
  })

  it.each([
    [completed(), 'end_turn'],
    ...[
      ['max_output_tokens', 'max_tokens'],
      ['content_filter', 'refusal']
    ].map(
      ([reason, mapped]) =>
        [
          {
            type: 'response.incomplete',
            response: { status: 'incomplete', incomplete_details: { reason } }
          },
          mapped
        ] as const
    )
  ] as const)('maps a valid terminal response to %s', async (terminal, reason) => {
    const frames = namedFrames(
      await collect(responsesStreamToMessagesStream(records(terminal), { model }))
    )
    expect(frames[0].type).toBe('message_start')
    expect(frames[0].message).toMatchObject({ id: expect.stringMatching(/^msg_/) })
    expect(frames[1]).toMatchObject({ type: 'message_delta', delta: { stop_reason: reason } })
    expect(frames[2]).toEqual({ type: 'message_stop' })
  })

  it.each([
    ['truncated arguments.done', [argumentDone('one', '{"value":')], 'invalid_response'],
    ['array in output_item.done', [itemDone(tool('one', 'call', '[]'))], 'invalid_response'],
    [
      'null in terminal output',
      [completed({ output: [tool('one', 'call', 'null')] })],
      'invalid_response'
    ],
    ['missing final arguments', [argument('one', '{'), completed()], 'invalid_response'],
    ['failed response', [{ type: 'response.failed' }], 'response_failed'],
    ['named error', ['event: error\ndata: {"message":"upstream failure"}'], 'response_failed'],
    ['premature EOF', [], 'missing_terminal']
  ] as const)('rejects %s without a success frame', async (_name, tail, code) => {
    const frames: string[] = []
    await expect(
      (async () => {
        for await (const frame of responsesStreamToMessagesStream(
          records(added(tool('one', 'call')), ...tail),
          { model }
        ))
          frames.push(frame)
      })()
    ).rejects.toMatchObject({ code })
    expect(namedFrames(frames).map((frame) => frame.type)).toEqual(['message_start'])
  })
})
