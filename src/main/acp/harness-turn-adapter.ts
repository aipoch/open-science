import { z } from 'zod'
import { isTeamUsageRecordRef } from '../../shared/team'
import { createLogger } from '@aipoch/diagnostics/node'
import { HARNESS_CONTEXT_BUDGET } from '../harness-acp/config'
import { LocalContextBudgetError } from './prompt-error'
import type { AcpProviderModelCallUsage, AcpProviderTurnAdapter } from './provider-turn-adapter'

const log = createLogger('acp:harness')
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const receipt = z
  .array(
    z.object({
      id: z.string().min(1),
      status: z.enum(['started', 'completed', 'failed', 'interrupted']),
      purpose: z.literal('compaction').optional(),
      teamUsageRecordRef: z.unknown().optional(),
      usage: z
        .object({
          inputTokens: count,
          outputTokens: count,
          cacheReadTokens: count.optional(),
          cacheWriteTokens: count.optional()
        })
        .optional()
    })
  )
  .min(1)
const contextBudget = z.object({
  protocol: z.enum(['chat-completions', 'messages', 'responses']),
  contextWindow: count,
  inputBudget: count
})

/** Host accounting consumes package receipts; it does not run another model loop. */
export const harnessTurnAdapter: AcpProviderTurnAdapter = {
  getPromptError: (response, providerSessionId) => {
    if (response.stopReason !== 'max_turn_requests') return undefined
    const budget = contextBudget.safeParse(response._meta?.[HARNESS_CONTEXT_BUDGET])
    if (!budget.success) return undefined
    log.warn('Built-in Agent input budget exhausted before dispatch', {
      providerSessionId,
      ...budget.data
    })
    return new LocalContextBudgetError(budget.data.protocol)
  },
  begin: () => ({
    finalize: ({ response }) => {
      const parsed = receipt.safeParse(response._meta?.['open-science-agent/requests'])
      if (!parsed.success || new Set(parsed.data.map((r) => r.id)).size !== parsed.data.length)
        return {}
      const modelTurnCount = parsed.data.length
      const calls: AcpProviderModelCallUsage[] = []
      let completeUsage = true
      for (const request of parsed.data) {
        const failedSummary = request.purpose === 'compaction' && request.status === 'failed'
        const usage = request.usage
        if (failedSummary && !usage) {
          // An interrupted summary can leave usable receipts for the other model calls.
          completeUsage = false
          continue
        }
        if (!usage || (request.status !== 'completed' && !failedSummary)) return { modelTurnCount }
        const cache = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        if (!Number.isSafeInteger(cache) || cache > usage.inputTokens) return { modelTurnCount }
        calls.push({
          sourceInvocationId: request.id,
          ...(isTeamUsageRecordRef(request.teamUsageRecordRef)
            ? { teamUsageRecordRef: request.teamUsageRecordRef }
            : {}),
          inputTokens: usage.inputTokens - cache,
          outputTokens: usage.outputTokens,
          cacheTokens: cache,
          ...(usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined
            ? {
                cachedReadTokens: usage.cacheReadTokens,
                cachedWriteTokens: usage.cacheWriteTokens
              }
            : {}),
          contextUsedTokens: usage.inputTokens
        })
      }
      const total = calls.reduce(
        (a, c) => ({
          inputTokens: a.inputTokens + c.inputTokens,
          outputTokens: a.outputTokens + c.outputTokens,
          cacheTokens: a.cacheTokens + c.cacheTokens
        }),
        { inputTokens: 0, outputTokens: 0, cacheTokens: 0 }
      )
      if (!Object.values(total).every(Number.isSafeInteger)) return { modelTurnCount }
      const last = calls.at(-1)
      if (!last) return { modelTurnCount }
      return {
        modelTurnCount,
        modelCalls: calls,
        ...(completeUsage && { turnUsage: total }),
        contextUsedTokens: last.contextUsedTokens,
        lastModelStepUsage: last
      }
    },
    cancel: () => undefined
  })
}
