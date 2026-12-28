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
    super(
      status !== undefined && (code === 'http' || status >= 400)
        ? `Responses HTTP ${status}`
        : `Responses ${code} error`
    )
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
      const calls = new Map<string, { id: string; name: string; arguments: string }>()
      const reasoningItems: Json[] = []
      const callAliases = new Map<string, string>()
      let phase: NonNullable<UpstreamErrorDiagnostics['phase']> = 'stream'
      try {
        for await (const raw of dataEvents(response, limit, signal)) {
          if (raw === '[DONE]') continue
          phase = 'event-json'
          const event = object(JSON.parse(raw)),
            type = event.type
          phase = type === 'error' || type === 'response.failed' ? 'provider' : 'choice'
          if (type === 'response.created') {
            responseId =
              typeof object(event.response).id === 'string'
                ? (object(event.response).id as string)
                : undefined
            continue
          }
          if (type === 'response.output_text.delta') {
            const delta = event.delta
            if (typeof delta !== 'string') return fail()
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
            if (type === 'response.output_item.done' && item.type === 'reasoning') {
              json(item)
              reasoningItems.push(item as Json)
            }
            if (item.type === 'function_call') {
              const callId = typeof item.call_id === 'string' ? item.call_id : ''
              const itemId = typeof item.id === 'string' ? item.id : ''
              const id = callId || itemId
              const name = typeof item.name === 'string' ? item.name : ''
              if (!id || !name) return fail()
              if (itemId) callAliases.set(itemId, id)
              if (callId) callAliases.set(callId, id)
              const prior = calls.get(id) ?? { id, name, arguments: '' }
              if (typeof item.arguments === 'string') prior.arguments = item.arguments
              calls.set(id, prior)
            }
            continue
          }
          if (type === 'response.function_call_arguments.delta') {
            phase = 'tool-delta'
            const delta = event.delta
            if (typeof delta !== 'string') return fail()
            const rawId =
              typeof event.item_id === 'string'
                ? event.item_id
                : typeof event.call_id === 'string'
                  ? event.call_id
                  : ''
            const id = callAliases.get(rawId) ?? rawId
            const prior = calls.get(id) ?? { id, name: '', arguments: '' }
            prior.arguments += delta
            calls.set(id, prior)
            yield {
              type: 'tool-delta',
              index: calls.size - 1,
              arguments: delta,
              id: prior.id,
              ...(prior.name ? { name: prior.name } : {})
            }
            continue
          }
          if (type === 'response.completed' || type === 'response.incomplete') {
            const completed = object(event.response)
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
        phase = 'missing-finish'
        if (!finish) return fail()
        phase = 'tool-arguments'
        const finalCalls: ToolCall[] = []
        if (finishReason === 'tools') {
          for (const call of calls.values()) {
            if (!call.name) return fail()
            const args = JSON.parse(call.arguments)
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
