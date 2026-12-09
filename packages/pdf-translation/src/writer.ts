import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import {
  sameTranslationCaller,
  silentDiagnostics,
  type TranslationDiagnostics,
  type TranslationCallerLease as ApplicationCallerLease
} from './contracts/ports.js'
import { pdfTranslationWorkerPath } from './resources.js'
import {
  PdfGenerationError,
  isPdfGenerationFailure,
  type PdfGenerationFailure,
  pdfTranslationLayoutFailureSchema,
  pdfTranslationLinkLocationSchema,
  type PdfTranslationPdfResult,
  pdfTranslationReflowLayoutSchema,
  type PdfTranslationPdfRequest as CachedPdfRequest
} from './contracts/contracts.js'

const measurement = z.number().finite().nonnegative()
const workerDiagnostics = z.object({
  generationMs: measurement,
  pdfiumSaveMs: measurement,
  formLabelsMs: measurement,
  mergeMs: measurement,
  mergeSaveMs: measurement,
  workerHeapUsedBytes: measurement,
  workerExternalBytes: measurement,
  retainedCount: z.number().int().min(0).max(10000),
  retained: z
    .array(
      z.object({
        unitIndex: z.number().int().min(0).max(9999),
        code: z.enum([
          'annotations',
          'overflow',
          'unsupported-layout',
          'source-mismatch',
          'multi-region',
          'font'
        ]),
        phase: z.enum(['planning', 'ownership', 'glyphs']),
        pageNumbers: z.array(z.number().int().min(1).max(500)).max(500),
        fragmentCount: z.number().int().min(0).max(10000)
      })
    )
    .max(20)
})

type PdfTranslationPdfRequest = Omit<CachedPdfRequest, 'cache'>

const linkLocations = z.array(pdfTranslationLinkLocationSchema).max(10000)

class PdfWorkerMemoryError extends PdfGenerationError {
  constructor() {
    super({ code: 'worker-failed' })
  }
}

// One live worker per request, including bounded recovery. Input/output remain memory-only.
export class PdfTranslationWriter {
  private readonly active = new Map<
    string,
    { caller: ApplicationCallerLease; cancel: () => void }
  >()
  constructor(
    private readonly entry: () => string = pdfTranslationWorkerPath,
    private readonly diagnostics: TranslationDiagnostics = silentDiagnostics
  ) {}

  async generate(
    input: PdfTranslationPdfRequest,
    caller: ApplicationCallerLease
  ): Promise<Uint8Array | null> {
    return (await this.generateDetailed(input, caller))?.data ?? null
  }

  async generateDetailed(
    input: PdfTranslationPdfRequest,
    caller: ApplicationCallerLease
  ): Promise<PdfTranslationPdfResult | null> {
    caller.signal.throwIfAborted()
    if (!caller.isCurrent() || !this.valid(input)) {
      this.diagnostics.warn('PDF generation admission rejected', {
        stage: 'pdf-generation',
        failureCode: 'invalid-input'
      })
      throw new PdfGenerationError({ code: 'invalid-input' })
    }
    if (this.active.size >= 2 || this.active.has(input.id)) {
      this.diagnostics.warn('PDF generation admission rejected', {
        requestId: input.id,
        stage: 'pdf-generation',
        failureCode: 'busy'
      })
      throw new PdfGenerationError({ code: 'busy' })
    }
    const controller = new AbortController()
    const lease: ApplicationCallerLease = {
      ...caller,
      signal: AbortSignal.any([caller.signal, controller.signal]),
      isCurrent: () => caller.isCurrent() && !controller.signal.aborted
    }
    this.active.set(input.id, { caller, cancel: () => controller.abort() })
    try {
      try {
        return await this.runWorker(input, lease, 60000)
      } catch (error) {
        if (lease.signal.aborted || !lease.isCurrent()) return null
        if (
          !(error instanceof PdfGenerationError) ||
          (!input.preserveUnsupported && input.layout !== 'reflow') ||
          !['timeout', 'worker-failed'].includes(error.failure.code)
        )
          throw error
        return await this.recoverPages(input, lease, error)
      }
    } finally {
      this.active.delete(input.id)
    }
  }

  private async recoverPages(
    input: PdfTranslationPdfRequest,
    caller: ApplicationCallerLease,
    originalError: PdfGenerationError
  ): Promise<PdfTranslationPdfResult | null> {
    // All fragments of a paragraph share one recovery decision, including chains
    // of paragraphs spanning neighboring pages. Never split their ownership.
    const parents = input.pages.map((_, index) => index)
    const root = (page: number): number => {
      while (parents[page] !== page) {
        parents[page] = parents[parents[page]]
        page = parents[page]
      }
      return page
    }
    for (const unit of input.units)
      for (const fragment of unit.fragments)
        parents[root(fragment.pageNumber - 1)] = root(unit.fragments[0].pageNumber - 1)
    const changedPages = input.incremental ? new Set(input.incremental.pageNumbers) : undefined
    const groups = new Map<number, number[]>()
    input.units.forEach((unit, index) => {
      if (
        unit.translation === unit.source ||
        (changedPages && !unit.fragments.some((fragment) => changedPages.has(fragment.pageNumber)))
      )
        return
      const page = root(unit.fragments[0].pageNumber - 1)
      const group = groups.get(page) ?? []
      group.push(index)
      groups.set(page, group)
    })
    // Retrying the identical document cannot isolate a failure.
    if (groups.size < 2) throw originalError
    const accepted = new Set<number>()
    const failures = new Map<number, PdfGenerationFailure>()
    let output: PdfTranslationPdfResult | undefined
    // Recovery has one additional document budget. Divide its remaining time
    // among remaining groups so one hung page cannot starve every later page.
    const deadline = performance.now() + 60000
    let remaining = groups.size
    for (const group of groups.values()) {
      if (caller.signal.aborted || !caller.isCurrent()) return null
      const timeout = Math.floor((deadline - performance.now()) / remaining--)
      const candidate = new Set([...accepted, ...group])
      const request: PdfTranslationPdfRequest = {
        ...input,
        // Preserve the original dirty-page set and baseline. The reader reuses
        // validation outside that set; every dirty page is rebuilt from source,
        // so a failed group cannot silently keep an older baseline translation.
        units: input.units.map((unit, index) =>
          candidate.has(index) ||
          (changedPages && !unit.fragments.some((f) => changedPages.has(f.pageNumber)))
            ? unit
            : { ...unit, translation: unit.source }
        )
      }
      let failure: PdfGenerationFailure = { code: 'timeout' }
      if (!this.valid(request)) throw originalError
      if (timeout > 0) {
        try {
          const result = await this.runWorker(request, caller, timeout)
          if (!result) return null
          output = result
          for (const index of group) accepted.add(index)
          continue
        } catch (error) {
          if (caller.signal.aborted || !caller.isCurrent()) return null
          if (
            !(error instanceof PdfGenerationError) ||
            !['timeout', 'worker-failed'].includes(error.failure.code)
          )
            throw error
          failure = error.failure
        }
      }
      for (const index of group) failures.set(index, failure)
    }
    if (!output) throw originalError
    return {
      ...output,
      layoutFailures: [
        ...output.layoutFailures.filter(({ unitIndex }) => !failures.has(unitIndex)),
        ...[...failures].map(([unitIndex, failure]) => ({
          unitIndex,
          code: failure.code as 'timeout' | 'worker-failed',
          phase: 'generation' as const,
          pageNumbers: [...new Set(input.units[unitIndex].fragments.map((f) => f.pageNumber))],
          fragmentCount: input.units[unitIndex].fragments.length
        }))
      ]
    }
  }

  private async runWorker(
    input: PdfTranslationPdfRequest,
    caller: ApplicationCallerLease,
    timeout: number
  ): Promise<PdfTranslationPdfResult | null> {
    const deadline = performance.now() + timeout
    try {
      return await this.startWorker(input, caller, timeout, false)
    } catch (error) {
      const remaining = Math.floor(deadline - performance.now())
      if (
        !(error instanceof PdfWorkerMemoryError) ||
        !input.preserveUnsupported ||
        input.layout === 'reflow' ||
        remaining <= 0
      )
        throw error
      if (caller.signal.aborted || !caller.isCurrent()) return null
      // Nested forms are an optional second pass. Retry at the same heap
      // limit and keep its regions native if the complete pass ran out of heap.
      return this.startWorker(input, caller, remaining, true)
    }
  }

  private async startWorker(
    input: PdfTranslationPdfRequest,
    caller: ApplicationCallerLease,
    timeout: number,
    skipFormLabels: boolean
  ): Promise<PdfTranslationPdfResult | null> {
    const startedAt = performance.now()
    let worker: Worker
    try {
      worker = new Worker(this.entry(), {
        workerData: {
          ...input,
          skipFormLabels,
          reportReflowNavigation:
            input.layout === 'reflow' && input.navigationPolicy === 'content-first-best-effort'
        },
        resourceLimits: { maxOldGenerationSizeMb: 256 }
      })
    } catch (error) {
      this.diagnostics.warn('PDF worker could not start', {
        requestId: input.id,
        stage: 'pdf-generation',
        failureCode: 'worker-failed',
        ...this.diagnostics.errorFields(error)
      })
      throw new PdfGenerationError({ code: 'worker-failed' })
    }
    return new Promise((resolve, reject) => {
      let layoutFailures: PdfTranslationPdfResult['layoutFailures'] = []
      let reflow: PdfTranslationPdfResult['reflow']
      let omittedLinks: PdfTranslationPdfResult['omittedLinks']
      let omittedNavigationTargets: number | undefined
      let measurements: Omit<z.infer<typeof workerDiagnostics>, 'retained'> | undefined
      let settled = false
      const finish = (
        data: Uint8Array | null,
        failure?: PdfGenerationFailure,
        memoryExhausted = false
      ): void => {
        if (settled) return
        settled = true
        const fields = {
          requestId: input.id,
          stage: 'pdf-generation',
          durationMs: performance.now() - startedAt,
          inputBytes: input.data.byteLength,
          baselineBytes: input.incremental?.data.byteLength ?? 0,
          outputBytes: data?.byteLength ?? 0,
          pageCount: input.pages.length,
          changedPageCount: input.incremental?.pageNumbers.length ?? input.pages.length,
          unitCount: input.units.length,
          ...(skipFormLabels ? { skipFormLabels } : {}),
          ...measurements,
          ...(failure ?? {})
        }
        if (failure) this.diagnostics.warn('PDF generation failed', fields)
        else this.diagnostics.info(data ? 'PDF generated' : 'PDF generation cancelled', fields)
        clearTimeout(timer)
        caller.signal.removeEventListener('abort', cancel)
        // Keep the slot occupied until the worker actually releases its WASM allocation.
        void worker
          .terminate()
          .catch(() => undefined)
          .finally(() => {
            if (failure && caller.isCurrent())
              reject(memoryExhausted ? new PdfWorkerMemoryError() : new PdfGenerationError(failure))
            else
              resolve(
                caller.isCurrent() && data
                  ? {
                      data,
                      layoutFailures,
                      ...(reflow ? { reflow } : {}),
                      ...(omittedNavigationTargets ? { omittedNavigationTargets } : {}),
                      ...(omittedLinks?.length ? { omittedLinks } : {})
                    }
                  : null
              )
          })
      }
      const cancel = (): void => finish(null)
      const timer = setTimeout(() => finish(null, { code: 'timeout' }), timeout)
      caller.signal.addEventListener('abort', cancel, { once: true })
      worker.once('message', (value) => {
        if (input.layout === 'reflow' && value?.data) {
          const parsed = pdfTranslationReflowLayoutSchema.safeParse(value.reflow)
          if (
            !parsed.success ||
            parsed.data.sourcePageNumbers.some((n) => n > input.pages.length) ||
            (parsed.data.sourcePages !== undefined &&
              (parsed.data.sourcePages.length !== parsed.data.sourcePageNumbers.length ||
                parsed.data.sourcePages.some((pages) =>
                  pages.some((n) => n > input.pages.length)
                ))) ||
            parsed.data.originalPageNumbers?.some(
              (n) => n > parsed.data.sourcePageNumbers.length
            ) ||
            parsed.data.units.some(
              (u) =>
                u.unitIndex >= input.units.length ||
                u.fragments.some((f) => f.pageNumber > parsed.data.sourcePageNumbers.length)
            )
          ) {
            finish(null, { code: 'worker-failed' })
            return
          }
          reflow = parsed.data
        }
        const reports = z
          .array(
            pdfTranslationLayoutFailureSchema.extend({
              unitIndex: z
                .number()
                .int()
                .min(0)
                .max(input.units.length - 1)
            })
          )
          .max(input.units.length)
          .safeParse(value?.layoutFailures ?? [])
        if (!reports.success) {
          finish(null, { code: 'worker-failed' })
          return
        }
        layoutFailures = reports.data

        const omitted = linkLocations.safeParse(value?.omittedLinks ?? [])
        if (
          !omitted.success ||
          (omitted.data.length > 0 && !input.allowLinkOmission) ||
          omitted.data.some((link) => link.pageNumber > input.pages.length)
        ) {
          finish(null, { code: 'worker-failed' })
          return
        }
        omittedLinks = omitted.data
        if (value?.omittedNavigationTargets !== undefined) {
          const count = value.omittedNavigationTargets
          if (
            input.navigationPolicy !== 'content-first-best-effort' ||
            !Number.isSafeInteger(count) ||
            count < 0 ||
            count > 100000
          ) {
            finish(null, { code: 'worker-failed' })
            return
          }
          omittedNavigationTargets = count
        }

        const diagnostic = workerDiagnostics.safeParse(value?.diagnostics)
        if (diagnostic.success) {
          const { retained, ...metrics } = diagnostic.data
          measurements = metrics
          if (metrics.retainedCount)
            this.diagnostics.warn('translated paragraphs retained their original layout', {
              requestId: input.id,
              stage: 'pdf-layout',
              retainedCount: metrics.retainedCount,
              sampledCount: retained.length,
              retained
            })
        }
        const data = value?.data ?? value
        if (data instanceof Uint8Array && data.byteLength > 0 && data.byteLength <= 64 * 1024 ** 2)
          finish(data)
        else
          finish(
            null,
            isPdfGenerationFailure(value?.failure) ? value.failure : { code: 'worker-failed' }
          )
      })
      const failed = (): void => finish(null, { code: 'worker-failed' })
      worker.once('error', (error: NodeJS.ErrnoException) =>
        finish(null, { code: 'worker-failed' }, error.code === 'ERR_WORKER_OUT_OF_MEMORY')
      )
      worker.once('exit', failed)
      if (caller.signal.aborted) cancel()
    })
  }

  cancel(id: string, caller: ApplicationCallerLease): void {
    const operation = this.active.get(id)
    if (operation && sameTranslationCaller(operation.caller, caller)) operation.cancel()
  }

  valid(input: PdfTranslationPdfRequest): boolean {
    if (
      !input ||
      (input.layout !== undefined && input.layout !== 'reflow') ||
      (input.navigationPolicy !== undefined &&
        (input.layout !== 'reflow' ||
          !input.allowLinkOmission ||
          input.navigationPolicy !== 'content-first-best-effort')) ||
      (input.layout === 'reflow' && input.incremental !== undefined) ||
      (input.originalRegions !== undefined &&
        (input.layout !== 'reflow' ||
          !Array.isArray(input.originalRegions) ||
          input.originalRegions.length > 10000 ||
          input.originalRegions.some(
            (region) =>
              !region ||
              !Number.isInteger(region.pageNumber) ||
              region.pageNumber < 1 ||
              region.pageNumber > input.pages?.length ||
              !region.rect ||
              ![region.rect.x, region.rect.y, region.rect.width, region.rect.height].every(
                Number.isFinite
              ) ||
              region.rect.x < 0 ||
              region.rect.y < 0 ||
              region.rect.width <= 0 ||
              region.rect.height <= 0 ||
              region.rect.x + region.rect.width > 1 ||
              region.rect.y + region.rect.height > 1
          ))) ||
      (input.incremental !== undefined &&
        (!input.incremental || typeof input.incremental !== 'object')) ||
      (input.preserveUnsupported !== undefined && typeof input.preserveUnsupported !== 'boolean') ||
      (input.preserveUnmatched !== undefined &&
        (typeof input.preserveUnmatched !== 'boolean' ||
          (input.preserveUnmatched && input.preserveUnsupported !== true))) ||
      (input.allowLinkOmission !== undefined && typeof input.allowLinkOmission !== 'boolean') ||
      (input.allowLinkOmission && input.layout !== 'reflow' && !input.preserveUnsupported) ||
      (input.dropLinks !== undefined &&
        (!input.allowLinkOmission ||
          !linkLocations.safeParse(input.dropLinks).success ||
          input.dropLinks.some((link) => link.pageNumber > input.pages?.length))) ||
      typeof input.id !== 'string' ||
      !/^[\w-]{1,64}$/.test(input.id) ||
      !(input.data instanceof Uint8Array) ||
      !input.data.byteLength ||
      input.data.byteLength > 64 * 1024 ** 2 ||
      !Array.isArray(input.pages) ||
      !input.pages.length ||
      input.pages.length > 500 ||
      !input.pages.every(
        (p) => p && [p.width, p.height].every((n) => Number.isFinite(n) && n > 0 && n <= 14400)
      ) ||
      !Array.isArray(input.units) ||
      !input.units.length ||
      input.units.length > 10000
    )
      return false
    if (input.incremental) {
      const { data, pageNumbers } = input.incremental
      if (
        !(data instanceof Uint8Array) ||
        !data.byteLength ||
        data.byteLength > 64 * 1024 ** 2 ||
        !Array.isArray(pageNumbers) ||
        !pageNumbers.length ||
        pageNumbers.length > input.pages.length ||
        new Set(pageNumbers).size !== pageNumbers.length ||
        !pageNumbers.every(
          (page) => Number.isInteger(page) && page >= 1 && page <= input.pages.length
        )
      )
        return false
      const changed = new Set(pageNumbers)
      // A joined paragraph must be repainted as a whole, including its other pages.
      if (
        input.units.some(
          (unit) =>
            Array.isArray(unit?.fragments) &&
            unit.fragments.some(
              (fragment: PdfTranslationPdfRequest['units'][number]['fragments'][number]) =>
                fragment && changed.has(fragment.pageNumber)
            ) &&
            unit.fragments.some(
              (fragment: PdfTranslationPdfRequest['units'][number]['fragments'][number]) =>
                !fragment || !changed.has(fragment.pageNumber)
            )
        )
      )
        return false
    }
    let characters = 0
    let fragments = 0
    return input.units.every((unit) => {
      if (
        !unit ||
        (unit.kind !== undefined && !['text', 'reference', 'visual'].includes(unit.kind)) ||
        typeof unit.source !== 'string' ||
        !unit.source.trim() ||
        typeof unit.translation !== 'string' ||
        !unit.translation.trim() ||
        unit.source.length > 100000 ||
        unit.translation.length > 100000 ||
        !Array.isArray(unit.fragments)
      )
        return false
      characters += unit.source.length + unit.translation.length
      fragments += unit.fragments.length
      return (
        characters <= 2_000_000 &&
        fragments <= 10000 &&
        unit.fragments.length > 0 &&
        unit.fragments.length <= 500 &&
        unit.fragments.every(
          (f: PdfTranslationPdfRequest['units'][number]['fragments'][number]) =>
            f &&
            Number.isInteger(f.pageNumber) &&
            f.pageNumber >= 1 &&
            f.pageNumber <= input.pages.length &&
            f.rect &&
            [f.rect.x, f.rect.y, f.rect.width, f.rect.height].every(Number.isFinite) &&
            f.rect.x >= 0 &&
            f.rect.y >= 0 &&
            f.rect.width > 0 &&
            f.rect.height > 0 &&
            f.rect.x + f.rect.width <= 1 &&
            f.rect.y + f.rect.height <= 1
        )
      )
    })
  }
}
