type Json = Record<string, unknown>
type IncompleteReason = 'length' | 'content_filter'
type FinishReason = 'stop' | 'tool_calls' | IncompleteReason

type ResponsesStreamOptions = Readonly<{
  model: string
  /** Classify structured error identifiers without receiving upstream prose. */
  classifyProviderError?: (error: Readonly<{ code?: string; type?: string }>) => string | undefined
}>

export type ResponsesToChatCompletionsStreamOptions = ResponsesStreamOptions &
  Readonly<{
    includeUsage?: boolean
  }>

export type ResponsesToMessagesStreamOptions = ResponsesStreamOptions

const heartbeat = ': keep-alive\n\n'

/** A Responses stream rejected the turn, violated its protocol, or ended before its terminal event. */
export class ResponsesStreamError extends Error {
  constructor(
    readonly code: 'invalid_response' | 'response_failed' | 'missing_terminal',
    message: string,
    readonly reason?: string
  ) {
    super(message)
  }
}

const object = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function invalid(message: string): never {
  throw new ResponsesStreamError('invalid_response', message)
}

function parseRecord(record: string): Json | '[DONE]' | undefined {
  const data: string[] = []
  let event: string | undefined
  for (const line of record.split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    else if (line.startsWith('event:')) event = line.slice(6).trim()
  }
  const payload = data.join('\n').trim()
  if (!payload) return undefined
  if (payload === '[DONE]') return payload
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return invalid('Invalid JSON in a Responses stream event.')
  }
  if (!object(value)) return invalid('Invalid Responses stream event.')
  if (event === 'error' || value.error != null)
    return { type: 'error', error: value.error ?? value }
  return { ...value, type: value.type ?? event }
}

function tokenCounts(value: unknown): { input_tokens: number; output_tokens: number } {
  const usage = object(value) ? value : {}
  return {
    input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
  }
}

function chatUsage(value: unknown): Json {
  const usage = object(value) ? value : {}
  const { input_tokens: prompt, output_tokens: completion } = tokenCounts(usage)
  const cached = object(usage.input_tokens_details) && usage.input_tokens_details.cached_tokens
  const reasoning =
    object(usage.output_tokens_details) && usage.output_tokens_details.reasoning_tokens
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(typeof cached === 'number' ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(typeof reasoning === 'number'
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {})
  }
}

function terminalReason(type: string, response: Json): IncompleteReason | undefined {
  if (response.status != null && type !== 'response.' + response.status)
    return invalid('Inconsistent terminal Responses stream status.')
  if (type === 'response.completed') return undefined
  const reason = object(response.incomplete_details) && response.incomplete_details.reason
  if (reason === 'max_output_tokens') return 'length'
  if (reason === 'content_filter') return 'content_filter'
  return invalid('Upstream response is incomplete for an unsupported reason.')
}

function validateToolArguments(value: unknown): void {
  let input: unknown
  try {
    if (typeof value === 'string') input = JSON.parse(value)
  } catch {
    return invalid('Upstream tool arguments must be a valid JSON object.')
  }
  if (!object(input)) return invalid('Upstream tool arguments must be a valid JSON object.')
}

type ToolCall = { index: number; id: string; name: string; arguments: string; finished?: true }
type ResponsesUpdate =
  | { type: 'progress'; response: Json | undefined }
  | { type: 'terminal_snapshot'; response: Json }
  | { type: 'heartbeat' }
  | { type: 'reasoning' | 'text'; block: string; delta: string }
  | { type: 'tool_start' | 'tool_done'; call: ToolCall }
  | { type: 'tool_delta'; call: ToolCall; delta: string }
  | { type: 'terminal'; response: Json; reason: IncompleteReason | undefined; hasTools: boolean }

async function* readResponsesUpdates(
  source: AsyncIterable<string>,
  requireValidToolInput: boolean,
  classifyProviderError: ResponsesStreamOptions['classifyProviderError']
): AsyncGenerator<ResponsesUpdate> {
  let reasoningSource: string | undefined
  const byItemId = new Map<string, ToolCall>()
  const byCallId = new Map<string, ToolCall>()
  const pendingArguments = new Map<string, Json>()
  const textLengths = new Map<string, number>()

  function* text(
    value: unknown,
    output: unknown,
    part: unknown,
    snapshot: boolean
  ): Generator<ResponsesUpdate> {
    if (typeof value !== 'string') return
    // Responses snapshots repeat previous deltas. Track offsets independently for each content part.
    const key = `${output ?? 0}:${part ?? 0}`
    const sent = textLengths.get(key) ?? 0
    const delta = snapshot ? value.slice(sent) : value
    if (!delta) return
    textLengths.set(key, sent + delta.length)
    yield { type: 'text', block: 'text:' + key, delta }
  }

  function* argumentsDelta(
    call: ToolCall,
    value: unknown,
    snapshot: boolean
  ): Generator<ResponsesUpdate> {
    if (typeof value !== 'string' || !value) return
    if (snapshot && !value.startsWith(call.arguments))
      return invalid('Conflicting tool arguments in a Responses stream.')
    const delta = snapshot ? value.slice(call.arguments.length) : value
    if (!delta) return
    if (call.finished) return invalid('Tool arguments changed after their Responses item finished.')
    call.arguments += delta
    yield { type: 'tool_delta', call, delta }
  }

  function* finishTool(call: ToolCall, snapshot?: unknown): Generator<ResponsesUpdate> {
    if (!requireValidToolInput) return
    if (snapshot !== undefined || !call.finished)
      validateToolArguments(snapshot === undefined ? call.arguments : snapshot)
    if (call.finished) return
    call.finished = true
    yield { type: 'tool_done', call }
  }

  function* outputItem(item: Json, output: unknown, done: boolean): Generator<ResponsesUpdate> {
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const [part, content] of item.content.entries()) {
        if (object(content) && content.type === 'output_text')
          yield* text(content.text, output, part, true)
      }
    }
    if (item.type !== 'function_call') return
    const itemId = typeof item.id === 'string' ? item.id : undefined
    const knownItem = itemId ? byItemId.get(itemId) : undefined
    const callId = typeof item.call_id === 'string' ? item.call_id : (knownItem?.id ?? itemId)
    if (!callId) return invalid('Missing tool call ID in a Responses stream.')
    let call = knownItem ?? byCallId.get(callId)
    if (call) {
      if (call.id !== callId || (item.name != null && call.name !== item.name))
        return invalid('Conflicting tool identity in a Responses stream.')
    } else {
      if (typeof item.name !== 'string' || !item.name)
        return invalid('Missing tool name in a Responses stream.')
      call = { index: byCallId.size, id: callId, name: item.name, arguments: '' }
      byCallId.set(callId, call)
      yield { type: 'tool_start', call }
    }
    if (itemId) {
      byItemId.set(itemId, call)
      const pending = pendingArguments.get(itemId)
      if (pending) {
        pendingArguments.delete(itemId)
        yield* argumentsDelta(call, pending.arguments, true)
        yield* finishTool(call, pending.arguments)
      }
    }
    yield* argumentsDelta(call, item.arguments, true)
    if (done) yield* finishTool(call, item.arguments)
  }

  for await (const record of source) {
    const event = parseRecord(record)
    if (!event) continue
    if (event === '[DONE]') break
    const response = object(event.response) ? event.response : undefined
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
        yield { type: 'progress', response }
        break
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning.delta':
        if (
          typeof event.delta === 'string' &&
          event.delta &&
          (!reasoningSource || reasoningSource === event.type)
        ) {
          reasoningSource = event.type
          yield {
            type: 'reasoning',
            block: `reasoning:${event.output_index ?? 0}`,
            delta: event.delta
          }
        } else yield { type: 'heartbeat' }
        break
      case 'response.output_text.delta':
      case 'response.output_text.done': {
        const snapshot = event.type === 'response.output_text.done'
        yield* text(
          snapshot ? event.text : event.delta,
          event.output_index,
          event.content_index,
          snapshot
        )
        break
      }
      case 'response.output_item.added':
      case 'response.output_item.done':
        if (object(event.item))
          yield* outputItem(
            event.item,
            event.output_index,
            event.type === 'response.output_item.done'
          )
        break
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        if (typeof event.item_id !== 'string')
          return invalid('Missing tool item ID in a Responses stream.')
        const call = byItemId.get(event.item_id) ?? byCallId.get(event.item_id)
        const snapshot = event.type === 'response.function_call_arguments.done'
        if (call) {
          yield* argumentsDelta(call, snapshot ? event.arguments : event.delta, snapshot)
          if (snapshot) yield* finishTool(call, event.arguments)
        } else if (snapshot) {
          if (requireValidToolInput) validateToolArguments(event.arguments)
          pendingArguments.set(event.item_id, event)
        } else return invalid('Tool argument delta precedes its Responses output item.')
        break
      }
      case 'response.completed':
      case 'response.incomplete': {
        if (!response) return invalid('Missing terminal response in a Responses stream.')
        const reason = terminalReason(event.type, response)
        yield { type: 'terminal_snapshot', response }
        if (Array.isArray(response.output)) {
          for (const [index, item] of response.output.entries()) {
            if (object(item)) yield* outputItem(item, index, true)
          }
        }
        // Some producers only send arguments.done and omit the output item from the final snapshot.
        for (const [itemId, done] of pendingArguments) {
          yield* outputItem(
            {
              type: 'function_call',
              id: itemId,
              call_id: done.call_id,
              name: done.name,
              arguments: done.arguments
            },
            done.output_index,
            true
          )
        }
        for (const call of byCallId.values()) yield* finishTool(call)
        yield { type: 'terminal', response, reason, hasTools: byCallId.size > 0 }
        return
      }
      case 'response.failed':
      case 'error': {
        const failure = response?.error ?? event.error ?? event
        const reason = object(failure)
          ? classifyProviderError?.({
              code: typeof failure.code === 'string' ? failure.code : undefined,
              type: typeof failure.type === 'string' ? failure.type : undefined
            })
          : undefined
        throw new ResponsesStreamError(
          'response_failed',
          'The upstream Responses stream reported a failure.',
          reason
        )
      }
    }
  }
  throw new ResponsesStreamError(
    'missing_terminal',
    'Responses stream ended before a terminal event.'
  )
}

/** Convert complete SSE records as they arrive. Only a Responses terminal event can finish the chat. */
export async function* responsesStreamToChatCompletionsStream(
  source: AsyncIterable<string>,
  options: ResponsesToChatCompletionsStreamOptions
): AsyncGenerator<string> {
  let id: string | undefined
  let created = Math.floor(Date.now() / 1000)
  let started = false

  const readIdentity = (response: Json | undefined): void => {
    if (started || !response) return
    if (typeof response.id === 'string' && response.id) id ??= response.id
    if (typeof response.created_at === 'number') created = response.created_at
  }
  const frame = (choices: Json[], usage: Json | null = null): string => {
    id ??= 'chatcmpl_' + crypto.randomUUID()
    return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: options.model, choices, ...(options.includeUsage ? { usage } : {}) })}\n\n`
  }
  const chunk = (delta: Json, reason: FinishReason | null = null): string => {
    if (!started) {
      delta = { role: 'assistant', ...delta }
      started = true
    }
    return frame([{ index: 0, delta, finish_reason: reason }])
  }

  for await (const update of readResponsesUpdates(source, false, options.classifyProviderError)) {
    switch (update.type) {
      case 'progress':
        readIdentity(update.response)
        yield heartbeat
        break
      case 'terminal_snapshot':
        readIdentity(update.response)
        break
      case 'heartbeat':
        yield heartbeat
        break
      case 'reasoning':
        yield chunk({ reasoning_content: update.delta })
        break
      case 'text':
        yield chunk({ content: update.delta })
        break
      case 'tool_start': {
        const { index, id, name } = update.call
        yield chunk({
          tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }]
        })
        break
      }
      case 'tool_delta':
        yield chunk({
          tool_calls: [{ index: update.call.index, function: { arguments: update.delta } }]
        })
        break
      case 'terminal':
        yield chunk({}, update.reason ?? (update.hasTools ? 'tool_calls' : 'stop'))
        if (options.includeUsage) yield frame([], chatUsage(update.response.usage))
        yield 'data: [DONE]\n\n'
        return
    }
  }
}

/** Project Responses SSE to Messages, with a single active content block on the wire. */
export async function* responsesStreamToMessagesStream(
  source: AsyncIterable<string>,
  options: ResponsesToMessagesStreamOptions
): AsyncGenerator<string> {
  let started = false
  let index = -1
  let active: string | undefined
  const frame = (type: string, fields: Json = {}): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`

  function* stopBlock(): Generator<string> {
    if (active === undefined) return
    active = undefined
    yield frame('content_block_stop', { index })
  }

  function* startBlock(key: string, content_block: Json): Generator<string> {
    if (active === key) return
    yield* stopBlock()
    active = key
    index++
    yield frame('content_block_start', { index, content_block })
  }

  for await (const update of readResponsesUpdates(source, true, options.classifyProviderError)) {
    if (update.type === 'heartbeat' || (update.type === 'progress' && started)) {
      yield heartbeat
      continue
    }
    if (!started) {
      const response =
        update.type === 'progress' || update.type === 'terminal_snapshot'
          ? update.response
          : undefined
      const id =
        typeof response?.id === 'string' && response.id ? response.id : 'msg_' + crypto.randomUUID()
      started = true
      yield frame('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: options.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: tokenCounts(response?.usage)
        }
      })
    }
    switch (update.type) {
      case 'reasoning':
        yield* startBlock(update.block, { type: 'thinking', thinking: '' })
        yield frame('content_block_delta', {
          index,
          delta: { type: 'thinking_delta', thinking: update.delta }
        })
        break
      case 'text':
        yield* startBlock(update.block, { type: 'text', text: '' })
        yield frame('content_block_delta', {
          index,
          delta: { type: 'text_delta', text: update.delta }
        })
        break
      case 'tool_done':
        // Responses can interleave argument fragments. Write each validated call as one block.
        yield* startBlock('tool:' + update.call.index, {
          type: 'tool_use',
          id: update.call.id,
          name: update.call.name,
          input: {}
        })
        yield frame('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: update.call.arguments }
        })
        yield* stopBlock()
        break
      case 'terminal': {
        yield* stopBlock()
        const stop_reason =
          update.reason === 'length'
            ? 'max_tokens'
            : update.reason === 'content_filter'
              ? 'refusal'
              : update.hasTools
                ? 'tool_use'
                : 'end_turn'
        yield frame('message_delta', {
          delta: { stop_reason, stop_sequence: null },
          usage: tokenCounts(update.response.usage)
        })
        yield frame('message_stop')
        return
      }
    }
  }
}
