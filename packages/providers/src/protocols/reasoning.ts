import type {
  CustomReasoningEffortTransport,
  ModelProtocol,
  ModelReasoningEffort,
  ReasoningCapability
} from './types'

const isAlwaysThinkingMiniMaxModel = (
  vendorId: string | undefined,
  model: string | undefined,
  supportedEfforts?: readonly ModelReasoningEffort[]
): boolean =>
  vendorId === 'minimax' &&
  !supportedEfforts?.includes('none') &&
  (model === 'MiniMax-M4' ||
    model === 'MiniMax-M4-Highspeed' ||
    model === 'MiniMax-Internal-Model' ||
    model === 'MiniMax-M3.1-Flash' ||
    model === 'MiniMax-M3.1-Flash-Preview')

const isMiniMaxFlash = (vendorId: string | undefined, model: string | undefined): boolean =>
  vendorId === 'minimax' && (model === 'DeepSeek-Flash' || model === 'deepseek-flash')

const canDisableClaudeThinking = (
  vendorId: string | undefined,
  model: string | undefined
): boolean =>
  vendorId === 'anthropic' &&
  /^claude-(?:opus-(?:4-[5-8]|5)|sonnet-(?:4-[5-6]|5))(?:\[1m\]|-\d{8})?$/.test(model ?? '')

/** Only official routes can override the effort values declared for the session. */
export function resolveCompactionReasoningEffort({
  protocol,
  vendorId,
  model,
  lowestEffort,
  catalogCapability
}: {
  protocol: ModelProtocol
  vendorId?: string
  model: string
  lowestEffort?: ModelReasoningEffort
  catalogCapability?: ReasoningCapability
}): ModelReasoningEffort | undefined {
  // The native MiniMax Responses route receives the effective list after discovery.
  if (vendorId === 'minimax' && (protocol === 'responses' || lowestEffort === 'none'))
    return lowestEffort
  if (isAlwaysThinkingMiniMaxModel(vendorId, model)) return 'low'
  if (
    vendorId === 'deepseek' ||
    vendorId === 'xiaomimimo' ||
    vendorId === 'minimax' ||
    (vendorId === 'openrouter' &&
      catalogCapability?.supported &&
      catalogCapability.values.includes('none')) ||
    (protocol === 'messages' && canDisableClaudeThinking(vendorId, model))
  )
    return 'none'
  return lowestEffort
}

export type ChatReasoningTransport = {
  reasoningEffort?: ModelReasoningEffort
  thinking?: { type: 'adaptive' | 'disabled' | 'enabled' }
  reasoning?: { effort?: ModelReasoningEffort; enabled?: boolean }
}

// Model profiles describe the values the user may select; this resolver describes how an official
// provider expects that value on its Chat Completions wire. `none` is especially non-portable:
// GLM accepts it as reasoning_effort, while DeepSeek/MiniMax/MiMo use a thinking switch and
// OpenRouter uses its normalized reasoning object. Apodex exposes thinking only on Anthropic
// Messages, so its OpenAI-compatible Chat requests omit reasoning controls. Custom providers select
// one of the same request shapes explicitly; absence remains the backwards-compatible literal
// reasoning_effort field.
export const resolveChatReasoningTransport = (
  vendorId: string | undefined,
  model: string | undefined,
  effort: ModelReasoningEffort,
  customTransport?: CustomReasoningEffortTransport,
  supportedEfforts?: readonly ModelReasoningEffort[]
): ChatReasoningTransport => {
  const transport = vendorId ?? customTransport

  if (transport === 'apodex') return {}

  if (transport === 'openrouter') {
    // Qwen 3.7 Max exposes a hybrid-thinking toggle but no continuous effort levels in OpenRouter's
    // public model metadata. Keep that model-name lookup scoped to the built-in provider catalog;
    // custom gateways select only a request shape and are never inferred from user-entered ids.
    if (vendorId === 'openrouter' && model === 'qwen/qwen3.7-max') {
      return { reasoning: { enabled: effort !== 'none' } }
    }
    return effort === 'none' ? { reasoning: { enabled: false } } : { reasoning: { effort } }
  }

  if (transport === 'minimax') {
    if (isAlwaysThinkingMiniMaxModel(vendorId, model, supportedEfforts)) {
      // These models always think. Auxiliary callers requesting no thinking use the lowest tier;
      // sending `none` or disabled thinking would fail with HTTP 400.
      // https://platform.minimax.io/docs/api-reference/text-openai-api
      return {
        reasoningEffort: effort === 'none' ? 'low' : effort,
        thinking: { type: 'adaptive' }
      }
    }
    if (isMiniMaxFlash(vendorId, model) && effort !== 'none')
      return { reasoningEffort: effort, thinking: { type: 'adaptive' } }
    return { thinking: { type: effort === 'none' ? 'disabled' : 'adaptive' } }
  }

  if (transport === 'xiaomimimo') {
    return { thinking: { type: effort === 'none' ? 'disabled' : 'enabled' } }
  }

  if (transport === 'deepseek') {
    return effort === 'none'
      ? { thinking: { type: 'disabled' } }
      : { reasoningEffort: effort, thinking: { type: 'enabled' } }
  }

  return { reasoningEffort: effort }
}

type MessagesReasoningTransport = {
  thinking?: { type: 'adaptive' | 'disabled' }
  outputConfig?: { effort: ModelReasoningEffort }
}

export const resolveMessagesReasoningTransport = (
  vendorId: string | undefined,
  model: string | undefined,
  effort: ModelReasoningEffort,
  customTransport?: CustomReasoningEffortTransport,
  supportedEfforts?: readonly ModelReasoningEffort[]
): MessagesReasoningTransport => {
  if (isAlwaysThinkingMiniMaxModel(vendorId, model, supportedEfforts)) {
    return {
      thinking: { type: 'adaptive' },
      outputConfig: { effort: effort === 'none' ? 'low' : effort }
    }
  }
  if (effort === 'none' || (effort === 'low' && canDisableClaudeThinking(vendorId, model))) {
    return { thinking: { type: 'disabled' } }
  }
  if (isMiniMaxFlash(vendorId, model))
    return { thinking: { type: 'adaptive' }, outputConfig: { effort } }
  return vendorId === 'minimax' || customTransport === 'minimax'
    ? { thinking: { type: 'adaptive' } }
    : { outputConfig: { effort } }
}

export const resolveResponsesReasoningTransport = (
  vendorId: string | undefined,
  model: string | undefined,
  effort: ModelReasoningEffort,
  supportedEfforts?: readonly ModelReasoningEffort[]
): { reasoning: { effort: ModelReasoningEffort } } => ({
  reasoning: {
    effort:
      effort === 'none' && isAlwaysThinkingMiniMaxModel(vendorId, model, supportedEfforts)
        ? 'low'
        : effort
  }
})
