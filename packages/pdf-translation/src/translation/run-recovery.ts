import {
  PdfTranslationError,
  pdfTranslationFailure,
  type PdfTranslationBlockFailure
} from '../contracts/contracts.js'
import { extractTranslationUsage } from './inference.js'
import type { TranslationRunState } from './run-state.js'

// Serialize writes against the latest checkpoint so concurrent completions use the next CAS revision.
async function saveTranslationCheckpoint(
  state: TranslationRunState,
  text: string | undefined,
  diagnostic?: PdfTranslationBlockFailure,
  signal = state.operation.controller.signal
): Promise<void> {
  const { operation, request } = state

  const saving = operation.saving.then(async () => {
    signal.throwIfAborted()
    if (!operation.checkpoint) return
    try {
      operation.checkpoint = await state.checkpoints!.append(
        operation.checkpoint,
        request.sourceIndex,
        text,
        signal,
        request.replaceExisting,
        ...(diagnostic ? [diagnostic] : [])
      )
    } catch (error) {
      if (!signal.aborted)
        state.diagnostics.warn('checkpoint write failed', {
          operationId: request.operationId,
          stage: 'checkpoint',
          failureCode: 'checkpoint-failed',
          blockIndex: request.sourceIndex,
          ...state.diagnostics.errorFields(error)
        })
      throw new PdfTranslationError('checkpoint-failed', 'Could not save translation progress.')
    }
  })
  operation.saving = saving.catch(() => undefined)
  await saving
}

export async function acceptTranslation(state: TranslationRunState, text: string): Promise<string> {
  const { operation } = state

  const startedAt = performance.now()
  try {
    await saveTranslationCheckpoint(state, text)
  } finally {
    operation.metrics.saveMs += performance.now() - startedAt
  }
  operation.metrics.acceptedCount++
  operation.controller.signal.throwIfAborted()
  return text
}

export async function recoverTranslationFailure(
  state: TranslationRunState,
  error: unknown
): Promise<never> {
  const { operation, request, attempt, startedAt } = state

  state.reportedUsage ??= extractTranslationUsage(error)
  const providerIncomplete =
    state.providerErrors.isProviderError(error) && error.code === 'incomplete-output'
  const failureCode = state.timedOut
    ? 'timeout'
    : operation.controller.signal.aborted
      ? 'cancelled'
      : providerIncomplete
        ? 'incomplete-output'
        : pdfTranslationFailure(error)
  const feedback = providerIncomplete ? undefined : operation.retryFeedback.get(request.sourceIndex)
  operation.metrics.failureCount++
  const fields = {
    operationId: request.operationId,
    stage: failureCode === 'checkpoint-failed' ? 'checkpoint' : 'translation',
    blockIndex: request.sourceIndex,
    attempt,
    failureCode,
    reasonCode:
      failureCode === 'incomplete-output'
        ? (feedback?.reason ?? failureCode)
        : (state.providerErrors.failure(error)?.kind ?? failureCode),
    durationMs: performance.now() - startedAt,
    sourceCharacters: request.source.length,
    checkpointKey: operation.checkpoint?.key,
    ...operation.input.sourceLocations?.[request.sourceIndex],
    ...state.providerErrors.failure(error),
    ...state.diagnostics.errorFields(error),
    missingNumericCount: feedback?.missingNumericLiterals?.length ?? 0,
    missingNumericUnitCount: feedback?.requiredNumericUnits?.length ?? 0,
    missingCitationCount: feedback?.missingCitationIdentities?.length ?? 0,
    missingMathCount: feedback?.missingMathIdentifiers?.length ?? 0
  }
  if (failureCode === 'cancelled') state.diagnostics.debug('paragraph cancelled', fields)
  else state.diagnostics.warn('paragraph failed', fields)
  const diagnostic: PdfTranslationBlockFailure = {
    disposition: 'retryable',
    reasonCode:
      failureCode === 'incomplete-output'
        ? (feedback?.reason ?? 'incomplete-output')
        : state.timedOut || failureCode === 'timeout'
          ? 'timeout'
          : 'provider-failed',
    pageNumbers: [
      ...(operation.input.sourceLocations?.[request.sourceIndex]?.pageNumbers ??
        operation.checkpoint?.failures?.find(
          ({ sourceIndex }) => sourceIndex === request.sourceIndex
        )?.pageNumbers ??
        [])
    ],
    attempts: attempt
  }
  if (operation.controller.signal.aborted && !state.timedOut)
    throw new PdfTranslationError('cancelled', 'PDF translation was cancelled.')
  // A rejected paragraph remains source-only, but must not block later paragraphs.
  // Persist before returning the failure; storage/global failures still stop the run.
  if (
    (!operation.controller.signal.aborted || state.timedOut) &&
    !request.replaceExisting &&
    (failureCode === 'incomplete-output' ||
      failureCode === 'timeout' ||
      ['network', 'unavailable'].includes(state.providerErrors.failure(error)?.kind ?? '')) &&
    operation.checkpoint
  ) {
    // A deadline aborts model work, but its diagnostic still belongs to this reader.
    await saveTranslationCheckpoint(
      state,
      undefined,
      diagnostic,
      state.timedOut ? operation.caller.signal : operation.controller.signal
    )
  }
  if (state.timedOut) throw new PdfTranslationError('timeout', 'Translation timed out.', diagnostic)
  if (state.providerErrors.isProviderError(error) && error.code === 'incomplete-output') {
    operation.retryFeedback.set(request.sourceIndex, {
      sourceIndex: request.sourceIndex,
      reason: 'incomplete-output'
    })
    throw new PdfTranslationError(
      'incomplete-output',
      'The model did not finish the translation.',
      diagnostic
    )
  }
  if (error instanceof PdfTranslationError && error.code === 'incomplete-output')
    throw new PdfTranslationError(
      error.code,
      error.message.replace(/^\[pdf-translation:[^\]]+\] /, ''),
      diagnostic
    )
  if (state.providerErrors.isProviderError(error) || error instanceof PdfTranslationError)
    throw error
  throw new Error(state.providerErrors.details(error))
}
