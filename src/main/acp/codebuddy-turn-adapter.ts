import { RequestError } from '@agentclientprotocol/sdk'
import { normalizeProviderError } from '@aipoch/providers/errors'
import type { AcpTurnTokenUsage } from '../../shared/acp-usage-contract'
import { normalizeChatCompletionsUsage } from '@aipoch/providers/protocol'
import type {
  AcpProviderModelCallUsage,
  AcpProviderTurnAdapter,
  AcpProviderTurnResult
} from './provider-turn-adapter'

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const sumModelSteps = (
  steps: readonly AcpProviderModelCallUsage[]
): AcpProviderTurnResult | undefined => {
  if (steps.length === 0) return undefined

  let inputTokens = 0
  let cachedReadTokens = 0
  let cachedWriteTokens = 0
  let outputTokens = 0
  for (const usage of steps) {
    inputTokens += usage.inputTokens
    cachedReadTokens += usage.cachedReadTokens ?? 0
    cachedWriteTokens += usage.cachedWriteTokens ?? 0
    outputTokens += usage.outputTokens
    if (
      !Number.isSafeInteger(inputTokens) ||
      !Number.isSafeInteger(cachedReadTokens) ||
      !Number.isSafeInteger(cachedWriteTokens) ||
      !Number.isSafeInteger(outputTokens)
    ) {
      return undefined
    }
  }

  const cacheTokens = cachedReadTokens + cachedWriteTokens
  if (!Number.isSafeInteger(cacheTokens)) return undefined
  const lastModelStepUsage = steps.at(-1)!
  const contextUsedTokens = lastModelStepUsage.inputTokens + lastModelStepUsage.cacheTokens
  if (!Number.isSafeInteger(contextUsedTokens)) return undefined

  const turnUsage: Omit<AcpTurnTokenUsage, 'turnCount'> = {
    inputTokens,
    cacheTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens
  }
  return {
    turnUsage,
    modelTurnCount: steps.length,
    modelCalls: steps.map((step) => Object.freeze({ ...step })),
    contextUsedTokens,
    lastModelStepUsage: {
      inputTokens: lastModelStepUsage.inputTokens,
      cacheTokens: lastModelStepUsage.cacheTokens,
      cachedReadTokens: lastModelStepUsage.cachedReadTokens,
      cachedWriteTokens: lastModelStepUsage.cachedWriteTokens,
      outputTokens: lastModelStepUsage.outputTokens
    }
  }
}

export const codeBuddyTurnAdapter: AcpProviderTurnAdapter = {
  getPromptError: (response) => {
    const detail = response._meta?.['codebuddy.ai/errorMessage']
    if (response.stopReason !== 'refusal' || typeof detail !== 'string' || !detail.trim())
      return undefined
    // Vendor details contain nested RPC/provider data, request URLs, and account information.
    // Extract only bounded provider facts; never forward the vendor envelope as visible text.
    let data: Record<string, unknown> | undefined
    try {
      data = record(record(JSON.parse(detail))?.data)
    } catch {
      // Older versions can return a status-prefixed message instead of a JSON envelope.
    }
    const explicitStatus = data?.statusCode
    const status =
      typeof explicitStatus === 'number' &&
      Number.isInteger(explicitStatus) &&
      explicitStatus >= 400 &&
      explicitStatus <= 599
        ? explicitStatus
        : Number(
            detail.match(/(?:^|\b(?:error|status(?: code)?|http)[:=]?\s+)([45]\d{2})\b/i)?.[1]
          ) || undefined
    if (status === undefined) return new Error('CodeBuddy could not complete the request.')
    const { reason } = normalizeProviderError(data, status)
    return new RequestError(-32603, 'CodeBuddy request failed.', {
      errorKind: 'provider-error',
      protocol: 'chat-completions',
      status,
      code: reason,
      adapterCode: 'http',
      phase: 'provider'
    })
  },
  begin: ({ providerSessionId }) => {
    // CodeBuddy omits PromptResponse.usage. Its per-model-call usage snapshots arrive as ACP
    // updates instead, so keep one latest snapshot per message for turn totals and context.
    const usageByMessageId = new Map<string, AcpProviderModelCallUsage>()
    let closed = false
    let responseStarted = false
    let networkRetry = false
    const close = (): void => {
      closed = true
      usageByMessageId.clear()
      responseStarted = false
      networkRetry = false
    }

    return {
      observe: (value) => {
        if (closed) return
        const notification = record(value)
        if (notification?.sessionId !== providerSessionId) return
        const update = record(notification.update)
        if (!update) return
        const meta = record(update._meta)
        const content = record(update.content)
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          !record(meta?.['codebuddy.ai/hook']) &&
          content?.type === 'text' &&
          typeof content.text === 'string' &&
          content.text.trim()
        )
          responseStarted = true
        if (update.sessionUpdate === 'tool_call') {
          responseStarted = false
          networkRetry = false
        }
        if (update.sessionUpdate === 'session_info_update') {
          const phase = record(meta?.['codebuddy.ai/agentPhase'])
          if (phase?.phase === 'retrying' && record(phase.retry)?.reason === 'network')
            networkRetry = true
        }
        if (update.sessionUpdate !== 'usage_update') return
        const messageId = meta?.['codebuddy.ai/messageId']
        if (typeof messageId !== 'string' || !messageId) return
        const usage = normalizeChatCompletionsUsage(meta?.usage)
        if (usage) usageByMessageId.set(messageId, { ...usage, sourceInvocationId: messageId })
      },
      getPromptError: (response) => {
        // The pinned CLI reports exhausted transport retries as CANCELLED without errorMessage.
        // The executor excludes a locally accepted Stop before asking this turn-scoped probe.
        if (closed || response.stopReason !== 'cancelled' || !networkRetry) return undefined
        return new RequestError(-32603, 'CodeBuddy provider connection failed.', {
          errorKind: 'provider-error',
          protocol: 'chat-completions',
          adapterCode: 'network',
          phase: responseStarted ? 'stream' : 'response'
        })
      },
      finalize: () => {
        if (closed) return {}
        const steps = [...usageByMessageId.values()]
        close()
        return sumModelSteps(steps) ?? {}
      },
      cancel: close
    }
  }
}
