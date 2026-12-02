import { PdfTranslationError } from '../contracts/contracts.js'
import type { TranslationRunState } from './run-state.js'
import { extractTranslationUsage, type TranslationInferenceResult } from './inference.js'
import { pdfTranslationBatchSourceIndices } from './batching.js'
import { pdfTranslationSourceIndices } from './recovery.js'
import {
  abbreviationDefinitions,
  boundedText,
  isRecord,
  numericLiterals,
  translationAnswer
} from './validation.js'
import {
  pdfTranslationProtectInlineFormulas,
  pdfTranslationWrittenNumericLiterals
} from './protected-literals.js'
import { SYSTEM_PROMPT } from './prompts.js'
import type { PdfTranslationRetryFeedback } from './output-review.js'

type BatchUnit = {
  sourceIndex: number
  source: string
  requiredNumericLiterals: string[]
  definitionSourceUnits: ReturnType<typeof abbreviationDefinitions>
}
export function reserveTranslationBatch(
  state: TranslationRunState,
  pending: string | undefined,
  retryFeedback: PdfTranslationRetryFeedback | undefined
): BatchUnit[] {
  const { operation, request } = state

  const saved = new Set(
    operation.checkpoint ? pdfTranslationSourceIndices(operation.checkpoint) : []
  )
  const batch =
    pending === undefined &&
    operation.input.batchShortSources &&
    !operation.batchDisabled &&
    !operation.batchFallbackIndices?.has(request.sourceIndex) &&
    !retryFeedback &&
    !request.replaceExisting
      ? pdfTranslationBatchSourceIndices(
          operation.input.sources,
          request.sourceIndex,
          (index) =>
            saved.has(index) ||
            Boolean(operation.checkpoint?.failedSourceIndices?.includes(index)) ||
            Boolean(operation.prefetched?.has(index)) ||
            Boolean(operation.batchReserved?.has(index)) ||
            Boolean(operation.batchFallbackIndices?.has(index)) ||
            Boolean(
              pdfTranslationProtectInlineFormulas(operation.input.sources[index])?.onlyFormulas
            ) ||
            (index !== request.sourceIndex && operation.running.has(index))
        ).map((sourceIndex) => {
          const original = operation.input.sources[sourceIndex]
          const source = pdfTranslationProtectInlineFormulas(original)?.source ?? original
          return {
            sourceIndex,
            source,
            requiredNumericLiterals: operation.input.contentFirst
              ? pdfTranslationWrittenNumericLiterals(source)
              : numericLiterals(source),
            definitionSourceUnits: abbreviationDefinitions(operation.input.sources, sourceIndex)
          }
        })
      : []
  // Reserve before awaiting provider admission so direct callers cannot start
  // an overlapping batch. Renderer lanes drain these disjoint groups in order.
  if (batch.length > 1) {
    state.reservedIndices = batch.map(({ sourceIndex }) => sourceIndex)
    operation.batchReserved ??= new Set()
    for (const index of state.reservedIndices) operation.batchReserved.add(index)
  }
  return batch
}

function parseBatch(
  batch: BatchUnit[],
  batchResult: TranslationInferenceResult | undefined
): Map<number, string> | undefined {
  let values: Map<number, string> | undefined
  try {
    const parsed: unknown = batchResult
      ? JSON.parse(translationAnswer(batchResult.text))
      : undefined
    if (
      batchResult?.stopReason === 'end_turn' &&
      Array.isArray(parsed) &&
      parsed.length === batch.length
    ) {
      const allowed = new Set(batch.map((unit) => unit.sourceIndex))
      values = new Map()
      for (const item of parsed) {
        if (
          !isRecord(item) ||
          !Number.isInteger(item.sourceIndex) ||
          !allowed.has(item.sourceIndex as number) ||
          values.has(item.sourceIndex as number) ||
          !boundedText(item.translation, 100000) ||
          Object.keys(item).some((key) => key !== 'sourceIndex' && key !== 'translation')
        ) {
          values = undefined
          break
        }
        values.set(item.sourceIndex as number, item.translation)
      }
    }
  } catch {
    /* Malformed batches fall back to the existing single-unit route. */
  }
  return values
}

export async function runTranslationBatch(
  state: TranslationRunState,
  batch: BatchUnit[],
  run: (
    prompt: string,
    systemPrompt: string,
    unitCount?: number
  ) => Promise<TranslationInferenceResult>,
  prompt: string,
  singleSystemPrompt: string
): Promise<TranslationInferenceResult> {
  const { operation, request } = state

  const batchEnd = batch.at(-1)!.sourceIndex + 1
  const contextStart = Math.max(0, request.sourceIndex - 2)
  const nearbySourceUnits = operation.input.sources
    .slice(contextStart, batchEnd + 2)
    .flatMap((text, offset) => {
      const index = contextStart + offset
      return index >= request.sourceIndex && index < batchEnd
        ? []
        : [
            {
              index,
              text: index < request.sourceIndex ? text.slice(-1500) : text.slice(0, 1500),
              truncated: text.length > 1500
            }
          ]
    })
  let batchResult: Awaited<ReturnType<typeof run>> | undefined
  try {
    batchResult = await run(
      JSON.stringify({
        language: operation.input.language,
        glossary: operation.input.glossary,
        units: batch,
        nearbySourceUnits
      }),
      SYSTEM_PROMPT.replace(
        'Return only the translation, without commentary or Markdown fences.',
        'Use the batch JSON output format below, without commentary or Markdown fences.'
      ).replace(
        'Return only the finished translation without reasoning or explanation.',
        'Return only the batch JSON without reasoning or explanation.'
      ) +
        '\nBatch mode: translate each units[].source independently. Return ONLY a JSON array of {"sourceIndex": number, "translation": string}, one entry for every supplied sourceIndex, exactly once. Do not merge, split or copy text between units. nearbySourceUnits and definitionSourceUnits are context only; never translate them or include their indices in the output. All preservation rules apply independently to each unit. The JSON format replaces the single-source plain-text output format.',
      batch.length
    )
  } catch (error) {
    operation.controller.signal.throwIfAborted()
    if (
      !(state.providerErrors.isProviderError(error) || error instanceof PdfTranslationError) ||
      error.code !== 'incomplete-output'
    )
      throw error
    state.reportedUsage ??= extractTranslationUsage(error)
  }
  const values = parseBatch(batch, batchResult)
  if (values && batchResult) {
    operation.batchFailureStreak = 0
    operation.prefetched ??= new Map()
    for (const [index, text] of values)
      if (index !== request.sourceIndex) operation.prefetched.set(index, text)
    const result = { ...batchResult, text: values.get(request.sourceIndex)! }
    values.delete(request.sourceIndex)
    return result
  }

  // Retry this group as individual paragraphs, not overlapping smaller batches.
  // Two consecutive rejected batch responses stop future batching for this run;
  // an already-running successful batch must not reopen that circuit.
  operation.batchFallbackIndices ??= new Set()
  for (const { sourceIndex } of batch) operation.batchFallbackIndices.add(sourceIndex)
  operation.batchFailureStreak = (operation.batchFailureStreak ?? 0) + 1
  if (operation.batchFailureStreak >= 2) operation.batchDisabled = true
  operation.metrics.batchFallbackCount++
  state.diagnostics.warn('batch output rejected; using individual requests', {
    operationId: request.operationId,
    stage: 'translation',
    reasonCode: 'invalid-batch-output',
    blockIndex: request.sourceIndex,
    batchSize: batch.length,
    consecutiveBatchFailures: operation.batchFailureStreak,
    batchDisabled: Boolean(operation.batchDisabled)
  })
  await state.finishUsage?.({
    status: 'failed',
    usage: state.reportedUsage,
    model: state.reportedModel
  })
  state.finishUsage = undefined
  state.reportedUsage = undefined
  state.reportedModel = undefined
  return run(prompt, singleSystemPrompt)
}
