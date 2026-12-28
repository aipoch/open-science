import {
  defaultProviderErrors,
  type TranslationAgentTarget,
  type TranslationApiTarget,
  type TranslationProviderErrors
} from './inference.js'
import {
  silentDiagnostics,
  standaloneWriteAdmission,
  type TranslationCallerLease as ApplicationCallerLease,
  type TranslationDiagnostics,
  type TranslationWriteAdmission
} from '../contracts/ports.js'
import {
  PdfTranslationError,
  pdfTranslationAgentModelSchema,
  pdfTranslationFailure,
  pdfTranslationGlossarySchema,
  pdfTranslationSelectEditionSchema,
  pdfTranslationSourceKey,
  pdfTranslationSourceSchema,
  type PdfTranslationBeginRequest,
  type PdfTranslationBeginResult,
  type PdfTranslationBlockFailure,
  type PdfTranslationCheckpoint,
  type PdfTranslationCheckpointRequest,
  type PdfTranslationEdition,
  type PdfTranslationModel,
  type PdfTranslationRecordLayoutRequest,
  type PdfTranslationRunRequest,
  type PdfTranslationSaveSnapshotRequest,
  type PdfTranslationSelectEditionRequest
} from '../contracts/contracts.js'
import { boundedText, isRecord } from './validation.js'
import { isPdfTranslationLanguageSupported } from './languages.js'
import {
  pdfTranslationLayoutSnapshotSchema,
  pdfTranslationSnapshotMatchesSources
} from '../contracts/snapshot.js'
import { createHash, randomUUID } from 'node:crypto'
import { nextPdfTranslationSourceIndex, pdfTranslationSourceIndices } from './recovery.js'
import { runTranslationAttempt } from './attempt.js'
import type {
  PdfTranslationOptions,
  TranslationOperation,
  TranslationRunState
} from './run-state.js'
import { recoverTranslationFailure } from './run-recovery.js'

export type { PdfTranslationOptions } from './run-state.js'

// This owner never creates Projects or chat transcripts. Its caller lease
// fences window reload/disconnect; the reader closes the operation on completion or source change.
export class PdfTranslationOwner<
  AgentTarget extends TranslationAgentTarget = TranslationAgentTarget,
  ApiTarget extends TranslationApiTarget = TranslationApiTarget
> {
  private readonly operations = new Map<string, TranslationOperation<AgentTarget, ApiTarget>>()
  private readonly selections = new Map<string, string | undefined>()
  private readonly pendingRuns = new Set<Promise<void>>()
  private readonly shutdownController = new AbortController()
  private stopping = false
  constructor(private readonly options: PdfTranslationOptions<AgentTarget, ApiTarget>) {}
  private get diagnostics(): TranslationDiagnostics {
    return this.options.diagnostics ?? silentDiagnostics
  }
  private get writes(): TranslationWriteAdmission {
    return this.options.writes ?? standaloneWriteAdmission
  }
  private get providerErrors(): TranslationProviderErrors {
    return this.options.providerErrors ?? defaultProviderErrors
  }

  async begin(
    input: PdfTranslationBeginRequest,
    caller: ApplicationCallerLease
  ): Promise<PdfTranslationBeginResult> {
    caller.signal.throwIfAborted()
    if (this.stopping || !caller.isCurrent()) throw new Error('Translation is unavailable.')
    if (
      !isRecord(input) ||
      !boundedText(input.resourceRequestKey, 8192) ||
      !boundedText(input.fingerprint, 256) ||
      (input.targetId !== undefined && !['agent', 'api', 'local'].includes(input.targetId)) ||
      (input.agentModel !== undefined &&
        ((input.targetId !== undefined && input.targetId !== 'agent') ||
          !pdfTranslationAgentModelSchema.safeParse(input.agentModel).success)) ||
      (input.apiModel !== undefined &&
        (input.targetId !== 'api' ||
          !isRecord(input.apiModel) ||
          !boundedText(input.apiModel.providerId, 256) ||
          !boundedText(input.apiModel.modelId, 512))) ||
      (input.batchShortSources !== undefined && typeof input.batchShortSources !== 'boolean') ||
      (input.concurrency !== undefined && ![1, 2, 4].includes(input.concurrency)) ||
      (input.contentFirst !== undefined && typeof input.contentFirst !== 'boolean') ||
      !boundedText(input.language, 80) ||
      (input.expectedTargetKey !== undefined && !boundedText(input.expectedTargetKey, 64)) ||
      (input.sourceId !== undefined &&
        !pdfTranslationSourceSchema.safeParse(input.sourceId).success) ||
      (input.checkpoint !== undefined &&
        (!isRecord(input.checkpoint) ||
          !boundedText(input.checkpoint.key, 64) ||
          !Number.isSafeInteger(input.checkpoint.revision) ||
          input.checkpoint.revision < 0)) ||
      !pdfTranslationGlossarySchema.safeParse(input.glossary).success ||
      !Array.isArray(input.sources) ||
      !input.sources.length ||
      input.sources.length > 10000 ||
      !input.sources.every((s) => boundedText(s, 100000)) ||
      (input.sourceLocations !== undefined &&
        (!Array.isArray(input.sourceLocations) ||
          input.sourceLocations.length !== input.sources.length ||
          !input.sourceLocations.every(
            (location) =>
              isRecord(location) &&
              typeof location.fragmentCount === 'number' &&
              Number.isInteger(location.fragmentCount) &&
              location.fragmentCount >= 0 &&
              location.fragmentCount <= 10000 &&
              Array.isArray(location.pageNumbers) &&
              location.pageNumbers.length <= 500 &&
              new Set(location.pageNumbers).size === location.pageNumbers.length &&
              location.pageNumbers.every(
                (page) => Number.isInteger(page) && page >= 1 && page <= 500
              )
          ))) ||
      Buffer.byteLength(JSON.stringify({ ...input, layoutSnapshot: undefined }), 'utf8') >
        4 * 1024 * 1024
    ) {
      throw new Error('Invalid PDF translation source.')
    }
    input = { ...input, glossary: pdfTranslationGlossarySchema.parse(input.glossary) }
    if (!isPdfTranslationLanguageSupported(input.language))
      throw new PdfTranslationError(
        'unsupported-language',
        'This target language is not supported for translated PDFs. Choose a supported language.'
      )
    if (input.layoutSnapshot !== undefined) {
      const snapshot = pdfTranslationLayoutSnapshotSchema.parse(input.layoutSnapshot)
      if (!pdfTranslationSnapshotMatchesSources(snapshot, input.fingerprint, input.sources))
        throw new Error('PDF layout snapshot does not match translation.')
      input = { ...input, layoutSnapshot: snapshot }
    }
    // Reserve the immutable document before awaiting model/storage admission. Two readers
    // must not both spend a provider request before the checkpoint CAS chooses a winner.
    const sourceKey = (value: PdfTranslationBeginRequest): string | undefined => {
      const source = value.sourceId
      return source === undefined
        ? undefined
        : (this.options.sourceKey ?? pdfTranslationSourceKey)(source)
    }
    const requestedSource = sourceKey(input)
    if (
      requestedSource &&
      (this.selections.has(requestedSource) ||
        [...this.operations.values()].some(
          (operation) => sourceKey(operation.input) === requestedSource
        ))
    )
      throw new PdfTranslationError(
        'document-busy',
        'This PDF is already being translated in another reader.'
      )
    if (this.operations.size >= 8) throw new Error('Too many PDF translation operations.')
    const operationId = randomUUID()
    const controller = new AbortController()
    const mode = input.targetId ?? 'agent'
    if (mode === 'agent' && (!this.options.captureTarget || !this.options.runner)) {
      throw new PdfTranslationError('unsupported-model', 'Agent translation is unavailable.')
    }
    if (mode === 'api' && (!this.options.captureApiTarget || !this.options.apiRunner)) {
      throw new PdfTranslationError('unsupported-model', 'Direct translation API is unavailable.')
    }
    if (mode === 'local') {
      if (!this.options.localRunner)
        throw new PdfTranslationError('unsupported-model', 'Local translation is unavailable.')
      if (input.concurrency !== undefined && input.concurrency !== 1)
        throw new PdfTranslationError(
          'unsupported-model',
          'Local translation runs one paragraph at a time.'
        )
      input = { ...input, concurrency: 1, batchShortSources: false }
    }
    const abort = (): void => this.close(operationId, caller)
    const operation: TranslationOperation<AgentTarget, ApiTarget> = {
      caller,
      controller,
      input: {
        ...input,
        sources: [...input.sources],
        ...(input.sourceLocations
          ? {
              sourceLocations: input.sourceLocations.map(({ pageNumbers, fragmentCount }) => ({
                pageNumbers: [...pageNumbers],
                fragmentCount
              }))
            }
          : {})
      },
      mode,
      metrics: {
        startedAt: performance.now(),
        requestCount: 0,
        requestedUnitCount: 0,
        batchFallbackCount: 0,
        acceptedCount: 0,
        skippedCount: 0,
        failureCount: 0,
        saveMs: 0,
        attempts: new Map()
      },
      detach: () => caller.signal.removeEventListener('abort', abort),
      running: new Set(),
      saving: Promise.resolve(),
      retryFeedback: new Map()
    }
    this.operations.set(operationId, operation)
    caller.signal.addEventListener('abort', abort, { once: true })
    try {
      const source = input.sourceId
      if (source !== undefined && this.options.checkpoints?.contentKey) {
        let contentKey: string
        try {
          contentKey = await this.options.checkpoints.contentKey(source)
        } catch (error) {
          controller.signal.throwIfAborted()
          this.diagnostics.warn('checkpoint source verification failed', {
            operationId,
            stage: 'checkpoint-open',
            failureCode: 'checkpoint-failed',
            ...this.diagnostics.errorFields(error)
          })
          throw new PdfTranslationError('checkpoint-failed', 'Could not open translation progress.')
        }
        controller.signal.throwIfAborted()
        // The trusted content identity joins Workspace and Literature before any
        // checkpoint exists. Check and reserve without yielding to another begin.
        if (
          [...this.operations.values()].some((active) => active.contentKey === contentKey) ||
          [...this.selections.values()].includes(contentKey)
        )
          throw new PdfTranslationError(
            'document-busy',
            'This PDF is already being translated in another reader.'
          )
        operation.contentKey = contentKey
      }
      let targetKey: string
      let model: PdfTranslationModel
      if (mode === 'local') {
        operation.localTarget = this.options.localRunner!.acquireTarget()
        const target = await operation.localTarget
        controller.signal.throwIfAborted()
        targetKey = createHash('sha256')
          .update(JSON.stringify(['local-onnx', target.modelId, target.revision]))
          .digest('hex')
        model = { frameworkId: 'local-onnx', modelId: target.modelId, mode: 'local' }
      } else if (mode === 'api') {
        operation.apiTarget = this.options.captureApiTarget!(input.apiModel)
        const target = await operation.apiTarget!
        controller.signal.throwIfAborted()
        if (
          !(this.options.isApiTargetAllowed?.(target) ?? true) ||
          !this.options.apiRunner!.supportsTarget(target)
        )
          throw new PdfTranslationError(
            'unsupported-model',
            'The selected provider does not expose a direct translation API.'
          )
        targetKey = this.options.apiTargetKey
          ? this.options.apiTargetKey(target)
          : createHash('sha256')
              .update(
                JSON.stringify([
                  'api',
                  target.providerId,
                  target.model,
                  target.reasoningEffort ?? 'default'
                ])
              )
              .digest('hex')
        if (
          input.apiModel &&
          (target.providerId !== input.apiModel.providerId ||
            target.model !== input.apiModel.modelId)
        )
          throw new PdfTranslationError(
            'model-changed',
            'The selected translation model is no longer available.'
          )
        model = {
          frameworkId: 'direct-api',
          providerId: target.providerId,
          ...(target.providerName ? { providerName: target.providerName } : {}),
          modelId: target.model,
          mode: 'api'
        }
      } else {
        operation.target = this.options.captureTarget!(input.agentModel)
        const target = await operation.target!
        controller.signal.throwIfAborted()
        if (
          input.agentModel &&
          (target.frameworkId !== input.agentModel.frameworkId ||
            target.providerId !== input.agentModel.providerId ||
            (target.model.kind === 'required' ? target.model.id : undefined) !==
              input.agentModel.modelId ||
            target.reasoningEffort !== input.agentModel.reasoningEffort)
        )
          throw new PdfTranslationError(
            'model-changed',
            'The selected translation model is no longer available.'
          )
        if (!this.options.runner!.supportsTarget(target))
          throw new PdfTranslationError(
            'unsupported-model',
            'The selected model cannot run tool-less translation.'
          )
        // Preserve the existing fingerprint so older Agent checkpoints can resume unchanged.
        const identity = [
          target.frameworkId,
          target.providerId,
          target.model.kind,
          target.model.kind === 'required' ? target.model.id : null,
          target.reasoningEffort
        ]
        targetKey = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
        model = {
          frameworkId: target.frameworkId,
          providerId: target.providerId,
          ...(target.providerName ? { providerName: target.providerName } : {}),
          reasoningEffort: target.reasoningEffort,
          mode: 'agent',
          ...(target.model.kind === 'required' ? { modelId: target.model.id } : {})
        }
      }
      if (input.expectedTargetKey !== undefined && input.expectedTargetKey !== targetKey)
        throw new PdfTranslationError(
          'model-changed',
          'Translation model changed. Restore the previous model or start a new translation.'
        )
      if (input.sourceId) {
        try {
          if (!this.options.checkpoints) throw new Error('Translation storage is unavailable.')
          operation.checkpoint = await this.options.checkpoints.open(input, targetKey, model)
        } catch (error) {
          this.diagnostics.warn('checkpoint open failed', {
            operationId,
            stage: 'checkpoint-open',
            failureCode: 'checkpoint-failed',
            ...this.diagnostics.errorFields(error)
          })
          throw new PdfTranslationError('checkpoint-failed', 'Could not open translation progress.')
        }
        controller.signal.throwIfAborted()
      }
      return {
        operationId,
        targetKey,
        model,
        ...(operation.checkpoint
          ? {
              checkpoint: { key: operation.checkpoint.key, revision: operation.checkpoint.revision }
            }
          : {})
      }
    } catch (error) {
      this.diagnostics.warn('translation admission rejected', {
        operationId,
        stage: 'admission',
        failureCode: controller.signal.aborted ? 'cancelled' : pdfTranslationFailure(error),
        ...this.diagnostics.errorFields(error)
      })
      this.close(operationId, caller)
      throw error
    }
  }

  async translate(
    request: PdfTranslationRunRequest,
    caller: ApplicationCallerLease
  ): Promise<string> {
    // Admit the request while the data root is available, then release the writer
    // lease before waiting on the model. Checkpoint and usage writes acquire their
    // own short leases. Holding this lease across a 180s model call blocks data-root
    // migration and makes cancellation races surface as "operation was aborted".
    await this.writes.write(async () => undefined)
    return this.translateInWriteLease(request, caller)
  }

  async skip(request: PdfTranslationRunRequest, caller: ApplicationCallerLease): Promise<void> {
    // Skipping is a checkpoint-only operation. It deliberately never enters the
    // provider path, and its storage write keeps the same short lease as a normal
    // accepted result.
    await this.writes.write(async () => undefined)
    if (!isRecord(request)) throw new Error('Invalid PDF translation request.')
    const operation = this.operations.get(request.operationId)
    if (!operation || operation.caller !== caller || !caller.isCurrent())
      throw new Error('Translation operation is unavailable.')
    if (
      request.replaceExisting !== undefined ||
      !Number.isInteger(request.sourceIndex) ||
      request.sourceIndex < 0 ||
      request.sourceIndex >= operation.input.sources.length ||
      operation.input.sources[request.sourceIndex] !== request.source
    )
      throw new Error('Translation source does not match the prepared document.')
    operation.controller.signal.throwIfAborted()
    if (
      operation.running.has(request.sourceIndex) ||
      operation.batchReserved?.has(request.sourceIndex)
    )
      throw new Error('A translation paragraph is already running.')
    if (operation.running.size >= (operation.input.concurrency ?? 1))
      throw new Error('The translation concurrency limit has been reached.')
    if (!operation.checkpoint) return
    if (pdfTranslationSourceIndices(operation.checkpoint).includes(request.sourceIndex))
      throw new Error('A translated paragraph cannot be skipped.')
    operation.running.add(request.sourceIndex)
    const saving = operation.saving.then(async () => {
      operation.controller.signal.throwIfAborted()
      try {
        const savedFailure = operation.checkpoint!.failures?.find(
          ({ sourceIndex }) => sourceIndex === request.sourceIndex
        )
        const diagnostic: PdfTranslationBlockFailure = savedFailure
          ? {
              disposition: 'skipped',
              reasonCode: savedFailure.reasonCode,
              pageNumbers: savedFailure.pageNumbers,
              attempts: savedFailure.attempts
            }
          : {
              disposition: 'skipped',
              reasonCode: 'skipped',
              pageNumbers: [
                ...(operation.input.sourceLocations?.[request.sourceIndex]?.pageNumbers ?? [])
              ],
              attempts: operation.metrics.attempts.get(request.sourceIndex) ?? 0
            }
        operation.checkpoint = await this.options.checkpoints!.append(
          operation.checkpoint!,
          request.sourceIndex,
          undefined,
          operation.controller.signal,
          false,
          diagnostic
        )
      } catch (error) {
        operation.controller.signal.throwIfAborted()
        this.diagnostics.warn('checkpoint skip failed', {
          operationId: request.operationId,
          stage: 'checkpoint',
          failureCode: 'checkpoint-failed',
          blockIndex: request.sourceIndex,
          ...this.diagnostics.errorFields(error)
        })
        throw new PdfTranslationError('checkpoint-failed', 'Could not save translation progress.')
      }
    })
    const settled = saving.catch(() => undefined)
    operation.saving = settled
    this.pendingRuns.add(settled)
    try {
      await saving
      operation.metrics.skippedCount++
      this.diagnostics.info('paragraph skipped', {
        operationId: request.operationId,
        blockIndex: request.sourceIndex,
        stage: 'translation',
        ...operation.input.sourceLocations?.[request.sourceIndex]
      })
    } finally {
      operation.running.delete(request.sourceIndex)
      this.pendingRuns.delete(settled)
    }
  }

  private async translateInWriteLease(
    request: PdfTranslationRunRequest,
    caller: ApplicationCallerLease
  ): Promise<string> {
    if (!isRecord(request)) throw new Error('Invalid PDF translation request.')
    const operation = this.operations.get(request.operationId)
    if (!operation || operation.caller !== caller || !caller.isCurrent())
      throw new Error('Translation operation is unavailable.')
    if (
      (request.replaceExisting !== undefined && typeof request.replaceExisting !== 'boolean') ||
      !Number.isInteger(request.sourceIndex) ||
      request.sourceIndex < 0 ||
      request.sourceIndex >= operation.input.sources.length ||
      operation.input.sources[request.sourceIndex] !== request.source
    )
      throw new Error('Translation source does not match the prepared document.')
    if (
      operation.running.has(request.sourceIndex) ||
      operation.batchReserved?.has(request.sourceIndex)
    )
      throw new Error('A translation paragraph is already running.')
    if (operation.running.size >= (operation.input.concurrency ?? 1))
      throw new Error('The translation concurrency limit has been reached.')
    operation.controller.signal.throwIfAborted()
    if (operation.checkpoint) {
      const position = pdfTranslationSourceIndices(operation.checkpoint).indexOf(
        request.sourceIndex
      )
      const cached = operation.checkpoint.translations[position]
      if (cached !== undefined && !request.replaceExisting) return cached
      if (request.replaceExisting && cached === undefined)
        throw new Error('No saved paragraph to replace.')
      if (
        !request.replaceExisting &&
        (operation.input.concurrency ?? 1) === 1 &&
        request.sourceIndex !== nextPdfTranslationSourceIndex(operation.checkpoint) &&
        !operation.checkpoint.failedSourceIndices?.includes(request.sourceIndex)
      )
        throw new Error('Translation prefix is incomplete.')
    }
    operation.running.add(request.sourceIndex)
    const startedAt = performance.now()
    const attempt =
      (operation.metrics.attempts.get(request.sourceIndex) ??
        operation.checkpoint?.failures?.find(
          ({ sourceIndex }) => sourceIndex === request.sourceIndex
        )?.attempts ??
        0) + 1
    operation.metrics.attempts.set(request.sourceIndex, attempt)
    let finishRun!: () => void
    const pendingRun = new Promise<void>((resolve) => {
      finishRun = resolve
    })
    this.pendingRuns.add(pendingRun)
    const state: TranslationRunState<AgentTarget, ApiTarget> = {
      operation,
      request,
      startedAt,
      attempt,
      diagnostics: this.diagnostics,
      providerErrors: this.providerErrors,
      checkpoints: this.options.checkpoints,
      reservedIndices: [],
      succeeded: false,
      timedOut: false
    }

    const timeout = setTimeout(() => {
      state.timedOut = true
      operation.controller.abort()
    }, 180000)
    try {
      return await runTranslationAttempt(state, this.options)
    } catch (error) {
      return await recoverTranslationFailure(state, error)
    } finally {
      clearTimeout(timeout)
      try {
        await state.finishUsage?.({
          status: state.succeeded
            ? 'completed'
            : operation.controller.signal.aborted && !state.timedOut
              ? 'interrupted'
              : 'failed',
          usage: state.reportedUsage,
          model: state.reportedModel
        })
      } finally {
        operation.running.delete(request.sourceIndex)
        for (const index of state.reservedIndices) operation.batchReserved?.delete(index)
        finishRun()
        this.pendingRuns.delete(pendingRun)
      }
    }
  }

  async saveSnapshot(
    request: PdfTranslationSaveSnapshotRequest,
    caller: ApplicationCallerLease
  ): Promise<void> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || this.stopping || !this.options.checkpoints)
      throw new Error('Translation storage is unavailable.')
    await this.options.checkpoints.saveSnapshot(request, caller.signal)
  }

  async recordLayout(
    request: PdfTranslationRecordLayoutRequest,
    caller: ApplicationCallerLease
  ): Promise<void> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || this.stopping || !this.options.checkpoints)
      throw new Error('Translation storage is unavailable.')
    await this.options.checkpoints.recordLayout(request, caller.signal)
  }

  async readCheckpoint(
    source: PdfTranslationCheckpointRequest,
    caller: ApplicationCallerLease,
    checkpointKey?: string
  ): Promise<PdfTranslationCheckpoint | null> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || this.stopping || !this.options.checkpoints)
      throw new Error('Translation storage is unavailable.')
    const value = await this.options.checkpoints.read(source, checkpointKey)
    caller.signal.throwIfAborted()
    if (!caller.isCurrent()) throw new Error('Translation caller changed.')
    return value
  }

  async listEditions(
    source: PdfTranslationCheckpointRequest,
    caller: ApplicationCallerLease
  ): Promise<PdfTranslationEdition[]> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || this.stopping || !this.options.checkpoints)
      throw new Error('Translation storage is unavailable.')
    const editions = await this.options.checkpoints.list(source)
    caller.signal.throwIfAborted()
    if (!caller.isCurrent()) throw new Error('Translation caller changed.')
    return editions
  }

  async selectEdition(
    input: PdfTranslationSelectEditionRequest,
    caller: ApplicationCallerLease
  ): Promise<PdfTranslationCheckpoint> {
    return this.changeEdition(input, caller, (request, signal) =>
      this.options.checkpoints!.select(request, signal)
    )
  }

  async deleteEdition(
    input: PdfTranslationSelectEditionRequest,
    caller: ApplicationCallerLease
  ): Promise<void> {
    return this.changeEdition(input, caller, (request, signal) =>
      this.options.checkpoints!.delete(request, signal)
    )
  }

  private async changeEdition<T>(
    input: PdfTranslationSelectEditionRequest,
    caller: ApplicationCallerLease,
    write: (request: PdfTranslationSelectEditionRequest, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || this.stopping || !this.options.checkpoints)
      throw new Error('Translation storage is unavailable.')
    const request = pdfTranslationSelectEditionSchema.parse(input)
    const keyFor = (source: PdfTranslationCheckpointRequest): string =>
      (this.options.sourceKey ?? pdfTranslationSourceKey)(source)
    const sourceKey = keyFor(request.source)
    const sourceBusy = (): boolean =>
      [...this.operations.values()].some(({ input }) => {
        const source = input.sourceId
        return source !== undefined && keyFor(source) === sourceKey
      })
    const busy = (): never => {
      throw new PdfTranslationError(
        'document-busy',
        'This PDF is already being translated in another reader.'
      )
    }
    if (this.selections.has(sourceKey) || sourceBusy()) busy()
    this.selections.set(sourceKey, undefined)
    const signal = AbortSignal.any([caller.signal, this.shutdownController.signal])
    const pending = Promise.withResolvers<void>()
    this.pendingRuns.add(pending.promise)
    try {
      const contentKey = await this.options.checkpoints.contentKey(request.source)
      signal.throwIfAborted()
      if (!caller.isCurrent() || this.stopping) throw new Error('Translation caller changed.')
      if (
        sourceBusy() ||
        [...this.operations.values()].some((operation) => operation.contentKey === contentKey) ||
        [...this.selections.values()].includes(contentKey)
      )
        busy()
      this.selections.set(sourceKey, contentKey)
      const selected = await write(request, signal)
      signal.throwIfAborted()
      return selected
    } finally {
      this.selections.delete(sourceKey)
      this.pendingRuns.delete(pending.promise)
      pending.resolve()
    }
  }

  close(operationId: string, caller: ApplicationCallerLease): void {
    const operation = this.operations.get(operationId)
    if (!operation || operation.caller !== caller) return
    this.operations.delete(operationId)
    const { startedAt, attempts, ...metrics } = operation.metrics
    this.diagnostics.info('translation operation closed', {
      operationId,
      mode: operation.mode,
      ...metrics,
      durationMs: performance.now() - startedAt,
      unitCount: operation.input.sources.length,
      attemptedUnitCount: attempts.size,
      pendingCount: operation.running.size
    })
    operation.detach()
    operation.controller.abort()
    if (operation.localTarget) {
      const cleanup = operation.localTarget
        .then((target) => this.options.localRunner!.release(target))
        .catch((error) => {
          this.diagnostics.warn('local model release failed', {
            operationId,
            ...this.diagnostics.errorFields(error)
          })
        })
      this.pendingRuns.add(cleanup)
      void cleanup.finally(() => this.pendingRuns.delete(cleanup))
    }
  }

  async sweepStaleProfiles(): Promise<void> {
    await this.writes.recover(() => this.options.usage.recover())
    await this.options.runner?.sweepStaleProfiles()
  }
  async shutdown(): Promise<void> {
    this.stopping = true
    this.shutdownController.abort()
    for (const [id, operation] of this.operations) this.close(id, operation.caller)
    await this.options.runner?.shutdown()
    await this.options.localRunner?.shutdown()
    await Promise.all(this.pendingRuns)
    await this.options.usage.flush()
  }
}
