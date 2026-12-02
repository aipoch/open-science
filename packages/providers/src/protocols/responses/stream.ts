type Json = Record<string, unknown>
type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter'

export type ResponsesToChatCompletionsStreamOptions = Readonly<{
  model: string
  includeUsage?: boolean
}>

/** A Responses stream rejected the turn, violated its protocol, or ended before its terminal event. */
export class ResponsesStreamError extends Error {
  constructor(
    readonly code: 'invalid_response' | 'response_failed' | 'missing_terminal',
    message: string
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
  if (event === 'error' || value.error != null) return { type: 'error' }
  return { ...value, type: value.type ?? event }
}

function chatUsage(value: unknown): Json {
  const usage = object(value) ? value : {}
  const prompt = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const completion = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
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

function terminalReason(type: string, response: Json): 'length' | 'content_filter' | undefined {
  if (response.status != null && type !== 'response.' + response.status)
    return invalid('Inconsistent terminal Responses stream status.')
  if (type === 'response.completed') return undefined
  const reason = object(response.incomplete_details) && response.incomplete_details.reason
  if (reason === 'max_output_tokens') return 'length'
  if (reason === 'content_filter') return 'content_filter'
  return invalid('Upstream response is incomplete for an unsupported reason.')
}

type ToolCall = { index: number; id: string; name: string; arguments: string }

/** Convert complete SSE records as they arrive. Only a Responses terminal event can finish the chat. */
export async function* responsesStreamToChatCompletionsStream(
  source: AsyncIterable<string>,
  options: ResponsesToChatCompletionsStreamOptions
): AsyncGenerator<string> {
  let id: string | undefined
  let created = Math.floor(Date.now() / 1000)
  let started = false
  const byItemId = new Map<string, ToolCall>()
  const byCallId = new Map<string, ToolCall>()
  const pendingArguments = new Map<string, Json>()
  const textLengths = new Map<string, number>()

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

  function* text(
    value: unknown,
    output: unknown,
    part: unknown,
    snapshot: boolean
  ): Generator<string> {
    if (typeof value !== 'string') return
    // Responses snapshots repeat previous deltas. Track offsets independently for each content part.
    const key = `${output ?? 0}:${part ?? 0}`
    const sent = textLengths.get(key) ?? 0
    const delta = snapshot ? value.slice(sent) : value
    if (!delta) return
    textLengths.set(key, sent + delta.length)
    yield chunk({ content: delta })
  }

  function* argumentsDelta(call: ToolCall, value: unknown, snapshot: boolean): Generator<string> {
    if (typeof value !== 'string' || !value) return
    if (snapshot && !value.startsWith(call.arguments))
      return invalid('Conflicting tool arguments in a Responses stream.')
    const delta = snapshot ? value.slice(call.arguments.length) : value
    if (!delta) return
    call.arguments += delta
    yield chunk({ tool_calls: [{ index: call.index, function: { arguments: delta } }] })
  }

  function* outputItem(item: Json, output: unknown): Generator<string> {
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
      yield chunk({
        tool_calls: [
          {
            index: call.index,
            id: callId,
            type: 'function',
            function: { name: call.name, arguments: '' }
          }
        ]
      })
    }
    if (itemId) {
      byItemId.set(itemId, call)
      const pending = pendingArguments.get(itemId)
      if (pending) {
        pendingArguments.delete(itemId)
        yield* argumentsDelta(call, pending.arguments, true)
      }
    }
    yield* argumentsDelta(call, item.arguments, true)
  }

  for await (const record of source) {
    const event = parseRecord(record)
    if (!event) continue
    if (event === '[DONE]') break
    const response = object(event.response) ? event.response : undefined
    if (!started && response) {
      if (typeof response.id === 'string' && response.id) id ??= response.id
      if (typeof response.created_at === 'number') created = response.created_at
    }
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning.delta':
        yield ': keep-alive\n\n'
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
        if (object(event.item)) yield* outputItem(event.item, event.output_index)
        break
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        if (typeof event.item_id !== 'string')
          return invalid('Missing tool item ID in a Responses stream.')
        const call = byItemId.get(event.item_id) ?? byCallId.get(event.item_id)
        const snapshot = event.type === 'response.function_call_arguments.done'
        if (call) yield* argumentsDelta(call, snapshot ? event.arguments : event.delta, snapshot)
        else if (snapshot) pendingArguments.set(event.item_id, event)
        else return invalid('Tool argument delta precedes its Responses output item.')
        break
      }
      case 'response.completed':
      case 'response.incomplete': {
        if (!response) return invalid('Missing terminal response in a Responses stream.')
        const reason = terminalReason(event.type, response)
        if (Array.isArray(response.output)) {
          for (const [index, item] of response.output.entries()) {
            if (object(item)) yield* outputItem(item, index)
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
            done.output_index
          )
        }
        yield chunk({}, reason ?? (byCallId.size ? 'tool_calls' : 'stop'))
        if (options.includeUsage) yield frame([], chatUsage(response.usage))
        yield 'data: [DONE]\n\n'
        return
      }
      case 'response.failed':
      case 'error':
        throw new ResponsesStreamError(
          'response_failed',
          'The upstream Responses stream reported a failure.'
        )
    }
  }
  throw new ResponsesStreamError(
    'missing_terminal',
    'Responses stream ended before a terminal event.'
  )
}
