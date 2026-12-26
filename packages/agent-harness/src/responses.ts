import { mediaCapabilities, nativeMedia, requestBody, type InputCapabilities } from './media'
import { ChatCompletionsError, dataEvents } from './chat-completions'
import {
  classifyStandardProviderError,
  isProviderResponseTimeout,
  responseErrorDiagnostics,
  type ProviderErrorOptions,
  type UpstreamErrorDiagnostics
} from './errors/adapter-error'
import { frozen, json } from './session-state'
import type {
  AgentModel,
  ContentBlock,
  Json,
  ModelRequest,
  ModelUsage,
  ToolCall
} from './session-types'

export type ResponsesModelOptions = ProviderErrorOptions & {
  endpoint: string
  model: string
  id?: string
  apiKey(signal: AbortSignal): string | Promise<string>
  fetch?: typeof globalThis.fetch
  parameters?: Readonly<Record<string, Json>>
  maxResponseBytes?: number
  /** Serialized request limit; defaults to 32 MiB. Not a media-token budget. */
  maxRequestBytes?: number
  /** Host-declared input support. Video enables the MiniMax-compatible extension. */
  inputCapabilities?: InputCapabilities
}
export class ResponsesError extends Error {
  readonly diagnostics: UpstreamErrorDiagnostics
  constructor(
    public readonly code:
      | 'http'
      | 'network'
      | 'protocol'
      | 'limit'
      | 'insufficient_quota'
      | 'rate_limit_exceeded'
      | 'model_not_found'
      | 'authentication_error',
    public readonly status?: number,
    diagnostics: UpstreamErrorDiagnostics = {}
  ) {
    super(status === undefined ? `Responses ${code} error` : `Responses HTTP ${status}`)
    this.name = 'ResponsesError'
    this.diagnostics = Object.freeze({
      phase: code === 'http' || code === 'network' ? 'response' : 'provider',
      ...diagnostics
    })
  }
}
const fail = (): never => {
  throw new ResponsesError('protocol')
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail()
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail()
// Responses may normalize an omitted strict flag by requiring every property.
// Tools with alternative argument shapes (e.g. plan content or a decision) rely on omission.
function hasOptionalTopLevelProperties(schema: Json): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const { type, properties, required = [] } = schema
  if (type !== 'object' || !Array.isArray(required)) return false
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return false
  const requiredKeys = new Set(required)
  return Object.keys(properties).some((key) => !requiredKeys.has(key))
}
const textOf = (blocks: ContentBlock[]): string =>
  blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
function inputOf(
  request: ModelRequest,
  adapterId: string,
  capabilities: AgentModel['capabilities']
): unknown[] {
  const calls = new Map<string, string>()
  const result: unknown[] = []
  for (const message of request.messages) {
    const content = message.content.map((block) => {
      if (block.type === 'text')
        return message.role === 'assistant'
          ? { type: 'output_text', text: block.text, annotations: [] }
          : { type: 'input_text', text: block.text }
      if (message.role === 'assistant' || message.role === 'summary') return fail()
      return nativeMedia(block, 'responses', adapterId, capabilities)
    })
    if (message.role === 'tool') {
      const id = calls.get(message.invocationId!)
      if (!id) return fail()
      result.push({
        type: 'function_call_output',
        call_id: id,
        output: message.content.every((block) => block.type === 'text')
          ? textOf(message.content)
          : content
      })
    } else {
      if (message.role === 'assistant' && message.providerState?.adapterId === adapterId) {
        const state = object(message.providerState.value)
        if (Array.isArray(state.reasoning_items)) result.push(...state.reasoning_items)
      }
      if (content.length)
        result.push({
          ...(message.role === 'assistant' ? { type: 'message' } : {}),
          role: message.role === 'summary' ? 'user' : message.role,
          content
        })
      for (const call of message.calls ?? []) {
        calls.set(`${message.id}/${call.id}`, call.id)
        result.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments)
        })
      }
    }
  }
  return result
}
export function createResponsesModel(input: ResponsesModelOptions): AgentModel {
  const endpoint = new URL(input.endpoint)
  if (
    !['https:', 'http:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Invalid Responses endpoint')
  if (
    endpoint.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  )
    throw new Error('Non-loopback Responses endpoints require HTTPS')
  if (!input.model.trim()) throw new Error('Missing model identity')
  const id = input.id ?? `responses:${endpoint.href}:${input.model}`
  const parameters = frozen(input.parameters ?? {})
  json(parameters)
  for (const key of [
    'model',
    'tools',
    'tool_choice',
    'stream',
    'input',
    'instructions',
    'max_output_tokens',
    'previous_response_id',
    'conversation',
    'background'
  ])
    if (key in parameters) throw new Error('Reserved responses parameter')
  const transport = input.fetch ?? globalThis.fetch
  const limit = input.maxResponseBytes ?? 16 * 1024 * 1024
  const classifyProviderError = input.classifyProviderError ?? classifyStandardProviderError
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid response limit')
  const requestLimit = input.maxRequestBytes ?? 32 * 1024 * 1024
  if (!Number.isSafeInteger(requestLimit) || requestLimit < 1)
    throw new Error('Invalid request limit')
  const capabilities = mediaCapabilities('responses', input.inputCapabilities)
  return {
    id,
    capabilities,
    async *stream(request, signal) {
      signal.throwIfAborted()
      const items = inputOf(request, id, capabilities)
      const body = requestBody(
        {
          ...parameters,
          model: input.model,
          instructions: request.instructions,
          input: items,
          store: false,
          include: [
            ...new Set([
              ...(Array.isArray(parameters.include) ? parameters.include : []),
              'reasoning.encrypted_content'
            ])
          ],
          stream: true,
          ...(request.useProviderOutputDefault
            ? {}
            : { max_output_tokens: request.maxOutputTokens }),
          ...(request.tools.length
            ? {
                tools: request.tools.map((tool) => ({
                  type: 'function',
                  name: tool.name,
                  description: tool.description,
                  ...(hasOptionalTopLevelProperties(tool.parameters) ? { strict: false } : {}),
                  parameters: tool.parameters
                }))
              }
            : {})
        },
        requestLimit
      )
      const key = await input.apiKey(signal)
      signal.throwIfAborted()
      if (!key || /[\r\n]/.test(key)) throw new Error('Invalid model credential')
      let response: Response
      try {
        response = await transport(endpoint.href, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            authorization: `Bearer ${key}`
          },
          body
        })
      } catch (error) {
        signal.throwIfAborted()
        throw new ResponsesError(
          'network',
          undefined,
          isProviderResponseTimeout(error) ? { reason: 'request_timeout' } : {}
        )
      }
      if (
        !response.ok ||
        !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
      ) {
        const diagnostics = await classifyProviderError(
          { kind: 'http', response, signal },
          input.summarizeProviderError
        )
        throw new ResponsesError(response.ok ? 'protocol' : 'http', response.status, {
          ...diagnostics,
          phase: 'response'
        })
      }
      let text = '',
        reasoning = '',
        finish: boolean | undefined,
        finishReason: 'complete' | 'tools' | 'length' = 'complete',
        usage: ModelUsage | undefined,
        responseId: string | undefined
      type Pending = {
        id: string
        name: string
        itemId: string
        outputIndex?: number
        namespace: unknown
        arguments: string
        confirmed?: string
        finalized?: boolean
        unfinished?: boolean
        recovered?: boolean
        index: number
      }
      const calls = new Map<string, Pending>()
      const reasoningItems: Json[] = []
      const callAliases = new Map<string, string>()
      const callIndexes = new Map<number, string>()
      const checkIndex = (call: Pending, index: unknown): void => {
        if (index === undefined) return
        const slot = count(index)
        if (call.outputIndex !== undefined && slot !== call.outputIndex) return fail()
        if (callIndexes.has(slot) && callIndexes.get(slot) !== call.id) return fail()
        call.outputIndex = slot
        callIndexes.set(slot, call.id)
      }
      const acceptArguments = (call: Pending, value: unknown): void => {
        if (typeof value !== 'string' || !value.startsWith(call.arguments)) return fail()
        if (call.confirmed !== undefined && value !== call.confirmed) return fail()
        call.confirmed = value
      }
      const readCall = (
        item: Record<string, unknown>,
        index: unknown,
        stage: 'added' | 'done' | 'terminal'
      ): void => {
        const callId = typeof item.call_id === 'string' ? item.call_id : ''
        const itemId = typeof item.id === 'string' ? item.id : ''
        const id = callId || itemId
        const name = typeof item.name === 'string' ? item.name : ''
        if (!id || !name) return fail()
        const known = calls.get(id)
        if (!known && stage === 'terminal') return fail()
        if (known && (stage === 'added' || (stage === 'done' && known.finalized))) return fail()
        const current: Pending = known ?? {
          id,
          itemId,
          name,
          namespace: item.namespace,
          arguments: '',
          index: calls.size
        }
        if (
          current.name !== name ||
          current.itemId !== itemId ||
          current.namespace !== item.namespace
        )
          return fail()
        for (const alias of [itemId, callId]) {
          if (!alias) continue
          if (callAliases.has(alias) && callAliases.get(alias) !== id) return fail()
          callAliases.set(alias, id)
        }
        checkIndex(current, index)
        if (item.arguments !== undefined && typeof item.arguments !== 'string') return fail()
        if (stage === 'added') current.arguments = item.arguments ?? ''
        else {
          if (item.status !== undefined && item.status !== 'completed') current.unfinished = true
          if (item.arguments) acceptArguments(current, item.arguments)
          else if (!current.confirmed) current.recovered = true
          current.finalized = true
        }
        calls.set(id, current)
      }
      const textParts = new Map<string, string>()
      const partKey = (event: Record<string, unknown>): string =>
        JSON.stringify([event.output_index ?? event.item_id ?? 0, event.content_index ?? 0])
      const suffix = (prefix: string, value: unknown): string => {
        if (typeof value !== 'string' || !value.startsWith(prefix)) return fail()
        return value.slice(prefix.length)
      }
      const messageText = (item: Record<string, unknown>): string | undefined => {
        if (item.type !== 'message' || (item.role !== undefined && item.role !== 'assistant'))
          return undefined
        if (item.content === undefined) return undefined
        if (!Array.isArray(item.content)) return fail()
        const parts: string[] = []
        for (const rawPart of item.content) {
          const part = object(rawPart)
          if (part.type !== 'output_text') continue
          if (typeof part.text !== 'string') return fail()
          parts.push(part.text)
        }
        return parts.length ? parts.join('') : undefined
      }
      let messageStart = 0
      // Drain buffered error events, but never wait indefinitely for TCP EOF after completion.
      // Only transport teardown may be ignored. Caller cancellation and malformed frames win.
      let completedStream = false
      async function* events(): AsyncGenerator<string> {
        const drain = new AbortController()
        const readSignal = AbortSignal.any([signal, drain.signal])
        let deadline: ReturnType<typeof setTimeout> | undefined
        try {
          for await (const raw of dataEvents(response, limit, readSignal)) {
            yield raw
            if (completedStream && !deadline) deadline = setTimeout(() => drain.abort(), 100)
          }
        } catch (error) {
          signal.throwIfAborted()
          if (
            !completedStream ||
            !(
              (error === drain.signal.reason && drain.signal.aborted) ||
              (error instanceof ChatCompletionsError &&
                error.code === 'network' &&
                error.diagnostics?.phase === 'stream')
            )
          )
            throw error
        } finally {
          clearTimeout(deadline)
        }
      }
      let phase: NonNullable<UpstreamErrorDiagnostics['phase']> = 'stream'
      try {
        for await (const raw of events()) {
          if (raw === '[DONE]') continue
          phase = 'event-json'
          const event = object(JSON.parse(raw)),
            type = event.type
          phase = type === 'error' || type === 'response.failed' ? 'provider' : 'choice'
          if (finish && phase !== 'provider') return fail()
          if (type === 'response.created') {
            responseId =
              typeof object(event.response).id === 'string'
                ? (object(event.response).id as string)
                : undefined
            continue
          }
          if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
            const key = partKey(event)
            const prior = textParts.get(key) ?? ''
            const delta =
              type === 'response.output_text.delta' ? event.delta : suffix(prior, event.text)
            if (typeof delta !== 'string') return fail()
            if (!delta) continue
            textParts.set(key, prior + delta)
            text += delta
            yield { type: 'text-delta', text: delta }
            continue
          }
          if (type === 'response.reasoning_summary_text.delta') {
            const delta = event.delta
            if (typeof delta !== 'string') return fail()
            reasoning += delta
            yield { type: 'reasoning-delta', text: delta }
            continue
          }
          if (type === 'response.output_item.added' || type === 'response.output_item.done') {
            const item = object(event.item)
            if (type === 'response.output_item.done' && item.type === 'message') {
              const snapshot = messageText(item)
              if (snapshot !== undefined) {
                const delta = suffix(text.slice(messageStart), snapshot)
                if (delta) {
                  text += delta
                  yield { type: 'text-delta', text: delta }
                }
              }
              messageStart = text.length
              textParts.clear()
            }
            if (type === 'response.output_item.done' && item.type === 'reasoning') {
              json(item)
              reasoningItems.push(item as Json)
            }
            if (item.type === 'function_call') {
              readCall(
                item,
                event.output_index,
                type === 'response.output_item.added' ? 'added' : 'done'
              )
            }
            continue
          }
          if (
            type === 'response.function_call_arguments.delta' ||
            type === 'response.function_call_arguments.done'
          ) {
            phase = 'tool-delta'
            const rawId =
              typeof event.item_id === 'string'
                ? event.item_id
                : typeof event.call_id === 'string'
                  ? event.call_id
                  : ''
            const id = callAliases.get(rawId) ?? rawId
            const prior = calls.get(id)
            if (!prior || prior.finalized || prior.confirmed !== undefined) return fail()
            if (event.item_id !== undefined && prior.itemId && event.item_id !== prior.itemId)
              return fail()
            if (event.call_id !== undefined && event.call_id !== prior.id) return fail()
            if (event.namespace !== undefined && event.namespace !== prior.namespace) return fail()
            if (event.name !== undefined && event.name !== prior.name) return fail()
            checkIndex(prior, event.output_index)
            if (type === 'response.function_call_arguments.done') {
              acceptArguments(prior, event.arguments)
              prior.recovered = true
              continue
            }
            const delta = event.delta
            if (typeof delta !== 'string') return fail()
            prior.arguments += delta
            yield {
              type: 'tool-delta',
              index: prior.index,
              arguments: delta,
              id: prior.id,
              ...(prior.name ? { name: prior.name } : {})
            }
            continue
          }
          if (type === 'response.completed' || type === 'response.incomplete') {
            const completed = object(event.response)
            if (type === 'response.completed') {
              if (
                completed.error != null ||
                (completed.status !== undefined && completed.status !== 'completed')
              )
                return fail()
              if (responseId && completed.id !== undefined && completed.id !== responseId)
                return fail()
              if (completed.output !== undefined) {
                if (!Array.isArray(completed.output)) return fail()
                const finalText: string[] = []
                let finalCallCount = 0
                for (const [index, rawItem] of completed.output.entries()) {
                  const item = object(rawItem)
                  if (item.type === 'function_call') {
                    readCall(item, index, 'terminal')
                    finalCallCount++
                  }
                  const snapshot = messageText(item)
                  if (snapshot !== undefined) finalText.push(snapshot)
                }
                // An explicit final snapshot must agree with every streamed call before dispatch.
                if (finalCallCount !== calls.size) return fail()
                if (finalText.length) {
                  const delta = suffix(text, finalText.join(''))
                  if (delta) {
                    text += delta
                    yield { type: 'text-delta', text: delta }
                  }
                }
              }
              completedStream = true
            }
            const status =
              type === 'response.completed'
                ? 'completed'
                : object(completed.incomplete_details).reason
            if (status === 'content_filter') {
              phase = 'provider'
              throw new ResponsesError('limit', response.status, { reason: 'content_filtered' })
            }
            finish = true
            finishReason =
              status === 'max_output_tokens' ? 'length' : calls.size ? 'tools' : 'complete'
            phase = 'usage'
            const value = completed.usage
            if (value) {
              const u = object(value)
              const details = u.input_tokens_details
              const cached =
                details && typeof details === 'object' && !Array.isArray(details)
                  ? (details as Record<string, unknown>).cached_tokens
                  : undefined
              usage = {
                inputTokens: count(u.input_tokens),
                outputTokens: count(u.output_tokens),
                ...(cached === undefined ? {} : { cacheReadTokens: count(cached) })
              }
            }
            continue
          }
          if (type === 'response.failed' || type === 'error') {
            const detail = object(
              type === 'response.failed' ? object(event.response).error : (event.error ?? event)
            )
            // Preserve the four existing semantic codes; use protocol and fixed enums for other reasons.
            const diagnostics = await classifyProviderError(
              { kind: 'event', error: { error: detail } },
              input.summarizeProviderError
            )
            const reason = diagnostics.reason
            const code =
              reason === 'insufficient_quota' ||
              reason === 'rate_limit_exceeded' ||
              reason === 'model_not_found' ||
              reason === 'authentication_error'
                ? reason
                : 'protocol'
            throw new ResponsesError(code, response.status, diagnostics)
          }
        }
        signal.throwIfAborted()
        phase = 'missing-finish'
        if (!finish) return fail()
        phase = 'tool-arguments'
        const finalCalls: ToolCall[] = []
        if (finishReason === 'tools') {
          for (const call of calls.values()) {
            if (!call.name || call.unfinished) return fail()
            const args = JSON.parse(call.confirmed ?? call.arguments)
            if (call.recovered) object(args)
            json(args)
            finalCalls.push({ id: call.id, name: call.name, arguments: args })
          }
        }
        yield {
          type: 'finish',
          reason: finishReason,
          content: text ? [{ type: 'text', text }] : [],
          ...(finalCalls.length ? { calls: finalCalls } : {}),
          ...(usage ? { usage } : {}),
          ...(reasoning || responseId || reasoningItems.length
            ? {
                providerState: {
                  ...(reasoning ? { reasoning_content: reasoning } : {}),
                  ...(responseId ? { response_id: responseId } : {}),
                  ...(reasoningItems.length ? { reasoning_items: reasoningItems } : {})
                }
              }
            : {})
        }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ResponsesError)
          throw new ResponsesError(error.code, error.status, {
            ...error.diagnostics,
            ...responseErrorDiagnostics(response),
            phase
          })
        if (error instanceof ChatCompletionsError)
          throw new ResponsesError(error.code, error.status, {
            ...responseErrorDiagnostics(response),
            reason: error.diagnostics?.reason,
            phase: error.diagnostics?.phase ?? phase
          })
        throw new ResponsesError('protocol', undefined, {
          ...responseErrorDiagnostics(response),
          phase
        })
      }
    }
  }
}
