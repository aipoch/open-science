import { acquirePdfStructureOcr, pdfStructureOcrFingerprint, type PdfStructureOcrUse } from './ocr'
import { PDF_CLEANUP_PENDING } from '../../../shared/pdf-structure'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

import { createLogger } from '@aipoch/diagnostics/node'

import type { LocalModelOwner } from '../../local-models/owner'
import { acquireDataRootWriter } from '../../storage/migration-state'
import { resolveDataRoot } from '../../storage-root'
import type { ResolvedSessionPdfVersion } from '../session-pdf-source-resolver'
import {
  parsePdfStructureResult,
  type PdfStructureIdentity,
  type PdfStructureResult
} from '@aipoch/pdf-structure/result'
import { isPdfStructureResourceLimitError, type PdfStructureEngine } from '@aipoch/pdf-structure'
import { PdfStructureSourceAuthority, type PdfStructureSourceRequest } from './source'
import { PdfStructureCache, type PdfStructureCacheClearResult } from './cache'
import {
  createPdfStagingDirectory,
  currentPdfStagingIdentity,
  PDF_STAGING_RECEIPT,
  type PdfStagingDirectory,
  type PdfStagingIdentity
} from './staging'

const log = createLogger('pdf-structure')

export type PdfStructureProgress = Readonly<{
  state: 'queued' | 'running'
  phase?: string
  requestedPages: readonly number[]
  processedPages: readonly number[]
}>

type Dependencies = {
  sources: PdfStructureSourceAuthority
  models: Pick<LocalModelOwner, 'acquireUse'>
  engine: PdfStructureEngine
  ocrModels?: Pick<LocalModelOwner, 'getSnapshot' | 'acquireUse'>
  dataRoot?: () => string
  acquireWriter?: () => () => void
  /** Receipt identity and liveness rule for staging recovery; defaults to this process. */
  staging?: PdfStagingIdentity
  /** Sweep staging left by dead owners as soon as the owner is created (default true). */
  recoverStagingOnStart?: boolean
}
type Consumer = {
  request: PdfStructureSourceRequest
  source: ResolvedSessionPdfVersion
  progress?: (progress: PdfStructureProgress) => void
  resolve: (result: PdfStructureResult) => void
  reject: (error: unknown) => void
}
type Job = {
  ocr?: PdfStructureOcrUse
  ocrInExecution?: boolean
  key: string
  identity: PdfStructureIdentity
  baseEngineFingerprint: string
  modelRevision: string
  controller: AbortController
  consumers: Set<Consumer>
  accepting: boolean
  progress: PdfStructureProgress
  settled: Promise<void>
  finish: () => void
}
const cancelled = (): Error => new DOMException('PDF parsing was cancelled.', 'AbortError')

export type PdfStructureOwner = {
  acquire(
    request: PdfStructureSourceRequest,
    pages: readonly number[],
    options?: {
      signal?: AbortSignal
      onProgress?: (progress: PdfStructureProgress) => void
    }
  ): { result: Promise<PdfStructureResult>; release(): void }
  close(): Promise<void>
  clearCache(): Promise<PdfStructureCacheClearResult>
  readCached(
    request: PdfStructureSourceRequest,
    pages: readonly number[],
    signal?: AbortSignal
  ): Promise<PdfStructureResult | undefined>
  readThumbnail(
    request: PdfStructureSourceRequest,
    pages: readonly number[],
    extractionId: string,
    thumbnailId: string,
    signal?: AbortSignal
  ): Promise<Buffer | undefined>
}

// One bounded FIFO owner shared by previews and Agents. Cancellation remains consumer-local.
export const createPdfStructureOwner = (dependencies: Dependencies): PdfStructureOwner => {
  const acquireWriter = dependencies.acquireWriter ?? acquireDataRootWriter
  const root = dependencies.dataRoot ?? resolveDataRoot
  const staging = dependencies.staging ?? currentPdfStagingIdentity()
  const cache = new PdfStructureCache({ dataRoot: root, staging })
  const jobs = new Map<string, Job>()
  const queue: Job[] = []
  const requests = new Map<AbortController, Promise<void>>()
  const retained = new Set<() => Promise<void>>()
  const reads = new Set<Promise<void>>()
  let running = 0
  let closed = false
  let closing: Promise<void> | undefined
  let clearing: Promise<PdfStructureCacheClearResult> | undefined
  // Crash recovery of staging from previous host processes. It never touches this process's own
  // directories, so jobs may run beside it; they only join an in-flight sweep, or retry a sweep
  // that could not start (for example during a data-root migration) under their own writer.
  let stagingRecovered = false
  let stagingRecovery: Promise<void> | undefined
  const recoverStaging = (holdsWriter: boolean): Promise<void> => {
    if (stagingRecovered) return Promise.resolve()
    stagingRecovery ??= (async () => {
      const release = holdsWriter ? undefined : acquireWriter()
      try {
        const report = await cache.recoverStaging()
        stagingRecovered = true
        if (report.retained.length || report.removedBytes)
          log.warn('PDF staging recovery finished', {
            removedBytes: report.removedBytes,
            retained: report.retained.length
          })
      } finally {
        release?.()
      }
    })().finally(() => {
      stagingRecovery = undefined
    })
    return stagingRecovery
  }
  if (dependencies.recoverStagingOnStart !== false)
    setImmediate(() => {
      if (!closed) void recoverStaging(false).catch(() => undefined)
    })

  const admit = (): void => {
    if (closed) throw new Error('PDF structure owner is closed.')
    if (clearing) throw new Error('PDF structure cache is being cleared.')
    if (retained.size) throw new Error(PDF_CLEANUP_PENDING)
  }
  let recovering: Promise<void> | undefined
  const retryCleanup = (): Promise<void> => {
    recovering ??= (async () => {
      const failures = await Promise.allSettled([...retained].map((cleanup) => cleanup()))
      const errors = failures.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (errors.length) throw new AggregateError(errors, 'PDF worker cleanup is incomplete.')
    })().finally(() => {
      recovering = undefined
    })
    return recovering
  }
  const withWriter = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = acquireWriter()
    try {
      return await operation()
    } finally {
      release()
    }
  }
  const notify = (consumer: Consumer, progress: PdfStructureProgress): void => {
    // A view callback must not terminate shared work or mutate another consumer's progress.
    try {
      consumer.progress?.(structuredClone(progress))
    } catch {
      /* detached view */
    }
  }
  const releaseOcr = (job: Job): void => {
    job.ocr?.release()
    job.ocr = undefined
  }
  const cancelJob = (job: Job): void => {
    job.controller.abort(cancelled())
    const index = queue.indexOf(job)
    if (index !== -1) {
      queue.splice(index, 1)
      jobs.delete(job.key)
      releaseOcr(job)
      for (const consumer of job.consumers) consumer.reject(cancelled())
      job.finish()
    }
  }
  const stagingDirectory = async (): Promise<PdfStagingDirectory> => {
    let directory = root()
    for (const part of ['pdf-structure', 'v1', 'staging']) {
      directory = join(directory, part)
      await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      const entry = await lstat(directory)
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new Error('Unsafe PDF staging directory.')
    }
    return createPdfStagingDirectory(directory, 'job', staging)
  }
  const execute = async (job: Job): Promise<void> => {
    job.controller.signal.throwIfAborted()
    // No outer writer here: the model use acquires the single long-lived migration reservation.
    const model = await dependencies.models.acquireUse()
    job.ocrInExecution = Boolean(job.ocr)
    let directory: string | undefined
    let owned: PdfStagingDirectory | undefined
    let copy: ReturnType<PdfStructureSourceAuthority['stage']> | undefined
    let worker: ReturnType<PdfStructureEngine['start']> | undefined
    let stopped = false
    const stop = async (): Promise<void> => {
      if (worker && !stopped) {
        await worker.stop()
        stopped = true
      }
    }
    const cleanupFiles = async (): Promise<void> => {
      if (directory) {
        await copy?.dispose()
        // Never recursively delete files an unexpected worker/user may have added. The receipt
        // goes only once nothing else remains, so a retained directory stays recoverable.
        if ((await readdir(directory)).some((name) => !name.startsWith(PDF_STAGING_RECEIPT)))
          throw new Error('PDF staging directory is not empty.')
        await owned?.release()
        await rmdir(directory)
        directory = undefined
      }
    }
    const cleanup = async (): Promise<void> => {
      await stop()
      await cleanupFiles()
      model.release()
      releaseOcr(job)
      retained.delete(cleanup)
    }
    try {
      job.controller.signal.throwIfAborted()
      if (model.revision !== job.modelRevision) {
        throw new Error(PDF_MODEL_CHANGED)
      }
      await recoverStaging(true).catch(() => undefined)
      job.controller.signal.throwIfAborted()
      owned = await stagingDirectory()
      directory = owned.path
      const inputPath = join(directory, 'input.pdf')
      let copied = false
      let sourceError: unknown = new Error('No authorized PDF consumer remains.')
      for (const consumer of job.consumers) {
        job.controller.signal.throwIfAborted()
        copy = dependencies.sources.stage(
          consumer.request,
          consumer.source,
          inputPath,
          job.controller.signal
        )
        try {
          await copy.ready
          copied = true
          break
        } catch (error) {
          sourceError = error
          await copy.dispose()
          copy = undefined
        }
      }
      if (!copied) throw sourceError
      job.controller.signal.throwIfAborted()
      const executeWorker = async (
        identity: PdfStructureIdentity,
        withOcr: boolean
      ): Promise<unknown> => {
        // Record that a spawn is in flight: a crash before the pid is known stays unprovable.
        await owned!.recordWorker('starting')
        job.controller.signal.throwIfAborted()
        worker = dependencies.engine.start({
          inputPath,
          model: { revision: model.revision, assets: model.assets.map((asset) => ({ ...asset })) },
          identity: structuredClone(identity),
          ...(withOcr && job.ocr ? { ocr: job.ocr.options } : {}),
          signal: job.controller.signal,
          onProgress: ({ phase, processedPages }) => {
            if (job.controller.signal.aborted) return
            if (
              new Set(processedPages).size !== processedPages.length ||
              processedPages.some((page) => !job.identity.requestedPages.includes(page)) ||
              job.progress.processedPages.some((page) => !processedPages.includes(page))
            )
              return
            job.progress = {
              state: 'running',
              phase,
              requestedPages: job.identity.requestedPages,
              processedPages: [...processedPages].sort((a, b) => a - b)
            }
            for (const consumer of job.consumers) notify(consumer, job.progress)
          }
        })
        stopped = false
        const started = worker
        // Observe early failures during the journal write. The race below delivers the original rejection.
        void started.result.catch(() => undefined)
        // An engine that cannot report its pid leaves the worker unprovable (kept on recovery).
        await owned!.recordWorker(started.pid === undefined ? 'starting' : { pid: started.pid })
        let abortListener!: () => void
        const aborted = new Promise<never>((_, reject) => {
          abortListener = () => reject(job.controller.signal.reason)
          job.controller.signal.addEventListener('abort', abortListener, { once: true })
          if (job.controller.signal.aborted) abortListener()
        })
        try {
          return await Promise.race([started.result, aborted])
        } finally {
          job.controller.signal.removeEventListener('abort', abortListener)
        }
      }
      let output: unknown
      try {
        output = await executeWorker(job.identity, Boolean(job.ocr))
      } catch (error) {
        if (!job.ocr || !isPdfStructureResourceLimitError(error)) throw error
        const original = error
        await stop()
        releaseOcr(job)
        job.ocrInExecution = false
        job.controller.signal.throwIfAborted()
        const retryIdentity = { ...job.identity, engineFingerprint: job.baseEngineFingerprint }
        job.identity = retryIdentity
        try {
          output = await executeWorker(retryIdentity, false)
        } catch (retryError) {
          throw new AggregateError(
            [original, retryError],
            'PDF resource-limit retry without OCR failed.'
          )
        }
      }
      // Parsing the result and delivering it only happens after confirmed process teardown.
      await stop()
      job.controller.signal.throwIfAborted()
      const thumbnails = worker?.thumbnails
      if (!thumbnails) throw new Error('PDF worker returned no thumbnail inventory.')
      const result = await cache.publish(
        parsePdfStructureResult(output, job.identity),
        thumbnails,
        job.controller.signal
      )
      job.accepting = false
      await cleanupFiles()
      // The admitted model use still owns the writer. Reentering the migration gate here would
      // reject an already running job when a migration starts waiting for that very job.
      for (const consumer of job.consumers) {
        try {
          await dependencies.sources.reauthorize(consumer.request, consumer.source)
          job.controller.signal.throwIfAborted()
          // Deliver each result immediately after its own recheck. Another consumer's slow
          // authorization must not extend the lifetime of this consumer's access decision.
          consumer.resolve(structuredClone(result))
        } catch (error) {
          consumer.reject(error)
        }
      }
    } finally {
      if (stopped && !directory) {
        model.release()
        releaseOcr(job)
      } else
        await cleanup().catch((error: unknown) => {
          retained.add(cleanup)
          throw new Error(PDF_CLEANUP_PENDING, { cause: error })
        })
    }
  }
  const pump = (): void => {
    // Per-job RSS watchdogs remain in the engine; never multiply this limit per view.
    while (running < 4 && queue.length) {
      const job = queue.shift()!
      running++
      void (async () => {
        try {
          if (retained.size) throw new Error(PDF_CLEANUP_PENDING)
          job.controller.signal.throwIfAborted()
          job.progress = { ...job.progress, state: 'running' }
          for (const consumer of job.consumers) notify(consumer, job.progress)
          await execute(job)
        } catch (error) {
          for (const consumer of job.consumers) consumer.reject(error)
        } finally {
          jobs.delete(job.key)
          if (!job.ocrInExecution) releaseOcr(job)
          job.finish()
          running--
          pump()
        }
      })()
    }
  }
  const acquire = (
    request: PdfStructureSourceRequest,
    pages: readonly number[],
    options: { signal?: AbortSignal; onProgress?: Consumer['progress'] } = {}
  ): { result: Promise<PdfStructureResult>; release(): void } => {
    const sourceRequest = structuredClone(request)
    const requestedPages = [...new Set(pages)].sort((a, b) => a - b)
    const controller = new AbortController()
    let job: Job | undefined
    let consumer: Consumer | undefined
    let unclaimedOcr: PdfStructureOcrUse | undefined
    const detach = (): void => {
      if (!job || !consumer) return
      consumer.reject(controller.signal.reason ?? cancelled())
      job.consumers.delete(consumer)
      consumer = undefined
      if (!job.consumers.size) cancelJob(job)
    }
    const release = (): void => {
      controller.abort(cancelled())
      detach()
    }
    options.signal?.addEventListener('abort', release, { once: true })
    if (options.signal?.aborted) release()
    const operation = (async (): Promise<PdfStructureResult> => {
      controller.signal.throwIfAborted()
      // Retry only owned cleanup, once per new request; concurrent requests join it.
      if (retained.size && !closed && !clearing) {
        await retryCleanup().catch((cause: unknown) => {
          throw new Error(PDF_CLEANUP_PENDING, { cause })
        })
      }
      admit()
      controller.signal.throwIfAborted()
      if (
        !requestedPages.length ||
        requestedPages.some((page) => !Number.isSafeInteger(page) || page <= 0)
      ) {
        throw new Error('PDF parsing requires positive physical page numbers.')
      }
      const source = await withWriter(() => dependencies.sources.resolve(sourceRequest))
      controller.signal.throwIfAborted()
      if (source.sizeBytes > 50 * 1024 ** 2)
        throw new Error('PDF source exceeds the 50 MiB parsing limit.')
      const baseRecipe = await dependencies.engine.describe()
      if (!/^[a-f0-9]{64}$/.test(baseRecipe.fingerprint) || !baseRecipe.modelRevision) {
        throw new Error('PDF engine recipe is invalid.')
      }
      const baseCacheKey = {
        sourceChecksum: source.checksum,
        sourceSizeBytes: source.sizeBytes,
        engineFingerprint: baseRecipe.fingerprint,
        requestedPages
      }
      const baseCached = await withWriter(async () => {
        controller.signal.throwIfAborted()
        const result = await cache.read(baseCacheKey)
        if (result) await dependencies.sources.reauthorize(sourceRequest, source)
        controller.signal.throwIfAborted()
        return result
      })
      if (baseCached) return baseCached
      unclaimedOcr = await acquirePdfStructureOcr(dependencies.ocrModels)
      const recipe = {
        ...baseRecipe,
        fingerprint: pdfStructureOcrFingerprint(baseRecipe.fingerprint, unclaimedOcr)
      }
      controller.signal.throwIfAborted()
      const cacheKey = {
        sourceChecksum: source.checksum,
        sourceSizeBytes: source.sizeBytes,
        engineFingerprint: recipe.fingerprint,
        requestedPages
      }
      const readCached = (): Promise<PdfStructureResult | undefined> =>
        withWriter(async () => {
          controller.signal.throwIfAborted()
          const result = await cache.read(cacheKey)
          if (result) await dependencies.sources.reauthorize(sourceRequest, source)
          controller.signal.throwIfAborted()
          return result
        })
      const cached = await readCached()
      if (cached) return cached
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            source.checksum,
            source.sizeBytes,
            recipe.fingerprint,
            recipe.modelRevision,
            requestedPages
          ])
        )
        .digest('hex')
      let waited = false
      while (
        jobs.has(key) &&
        (!jobs.get(key)!.accepting || jobs.get(key)!.controller.signal.aborted)
      ) {
        await jobs.get(key)!.settled
        waited = true
      }
      admit()
      controller.signal.throwIfAborted()
      if (waited) {
        const cached = await readCached()
        if (cached) return cached
      }
      job = jobs.get(key)
      if (!job) {
        let finish!: Job['finish']
        const settled = new Promise<void>((yes) => {
          finish = yes
        })
        job = {
          key,
          ocr: unclaimedOcr,
          modelRevision: recipe.modelRevision,
          controller: new AbortController(),
          consumers: new Set(),
          accepting: true,
          identity: {
            extractionId: randomUUID(),
            sourceChecksum: source.checksum,
            sourceSizeBytes: source.sizeBytes,
            engineFingerprint: recipe.fingerprint,
            requestedPages
          },
          baseEngineFingerprint: baseRecipe.fingerprint,
          progress: { state: 'queued', requestedPages, processedPages: [] },
          settled,
          finish
        }
        unclaimedOcr = undefined
        jobs.set(key, job)
        queue.push(job)
      }
      unclaimedOcr?.release()
      unclaimedOcr = undefined
      let resolve!: Consumer['resolve']
      let reject!: Consumer['reject']
      const completion = new Promise<PdfStructureResult>((yes, no) => {
        resolve = yes
        reject = no
      })
      consumer = { request: sourceRequest, source, progress: options.onProgress, resolve, reject }
      job.consumers.add(consumer)
      notify(consumer, job.progress)
      void pump()
      const result = await completion
      controller.signal.throwIfAborted()
      return result
    })()
    let abortListener!: () => void
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', abortListener, { once: true })
      if (controller.signal.aborted) abortListener()
    })
    const finished = operation
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        unclaimedOcr?.release()
        detach()
        requests.delete(controller)
        options.signal?.removeEventListener('abort', release)
        controller.signal.removeEventListener('abort', abortListener)
      })
    requests.set(controller, finished)
    const result = Promise.race([operation, aborted])
    // Release is allowed before the consumer starts awaiting its result.
    void result.catch(() => undefined)
    return { result, release }
  }
  const stopJobs = (): void => {
    for (const controller of requests.keys()) controller.abort(cancelled())
    for (const job of jobs.values()) cancelJob(job)
  }
  let draining: Promise<void> | undefined
  const drain = (): Promise<void> => {
    if (draining) return draining
    draining = (async () => {
      await Promise.all([
        ...requests.values(),
        ...reads,
        ...[...jobs.values()].map(({ settled }) => settled)
      ])
      await retryCleanup()
    })().finally(() => {
      draining = undefined
    })
    return draining
  }
  const clearCache = (): Promise<PdfStructureCacheClearResult> => {
    if (closed) return Promise.reject(new Error('PDF structure owner is closed.'))
    if (clearing) return clearing
    const operation = Promise.resolve()
      .then(async () => {
        stopJobs()
        await drain()
        return withWriter(() => cache.clear())
      })
      .finally(() => {
        if (clearing === operation) clearing = undefined
      })
    clearing = operation
    return operation
  }
  const readFromCache = <T>(
    request: PdfStructureSourceRequest,
    pages: readonly number[],
    read: (key: Parameters<PdfStructureCache['read']>[0]) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> => {
    const sourceRequest = structuredClone(request)
    const requestedPages = [...new Set(pages)].sort((a, b) => a - b)
    const operation = (async () => {
      admit()
      signal?.throwIfAborted()
      const recipe = await dependencies.engine.describe()
      const source = await withWriter(() => dependencies.sources.resolve(sourceRequest))
      let ocr: PdfStructureOcrUse | undefined
      try {
        const baseValue = await withWriter(() =>
          read({
            sourceChecksum: source.checksum,
            sourceSizeBytes: source.sizeBytes,
            engineFingerprint: recipe.fingerprint,
            requestedPages
          })
        )
        if (baseValue) {
          await dependencies.sources.reauthorize(sourceRequest, source)
          signal?.throwIfAborted()
          return baseValue
        }
        ocr = await acquirePdfStructureOcr(dependencies.ocrModels)
        const engineFingerprint = pdfStructureOcrFingerprint(recipe.fingerprint, ocr)
        return await withWriter(async () => {
          admit()
          signal?.throwIfAborted()
          const value = await read({
            sourceChecksum: source.checksum,
            sourceSizeBytes: source.sizeBytes,
            engineFingerprint,
            requestedPages
          })
          await dependencies.sources.reauthorize(sourceRequest, source)
          signal?.throwIfAborted()
          if (closed) throw new Error('PDF structure owner is closed.')
          return value
        })
      } finally {
        ocr?.release()
      }
    })()
    const finished = operation
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        reads.delete(finished)
      })
    reads.add(finished)
    return operation
  }
  const readCached: PdfStructureOwner['readCached'] = (request, pages, signal) =>
    readFromCache(request, pages, (key) => cache.read(key), signal)
  const readThumbnail: PdfStructureOwner['readThumbnail'] = (
    request,
    pages,
    extractionId,
    thumbnailId,
    signal
  ) =>
    readFromCache(
      request,
      pages,
      (key) => cache.readThumbnail(key, extractionId, thumbnailId),
      signal
    )
  const close = (): Promise<void> => {
    closed = true
    if (closing) return closing
    stopJobs()
    closing = (async () => {
      const results = await Promise.allSettled([
        drain(),
        ...(clearing ? [clearing] : []),
        ...(stagingRecovery ? [stagingRecovery.catch(() => undefined)] : [])
      ])
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (errors.length) throw new AggregateError(errors, 'PDF worker cleanup is incomplete.')
    })().finally(() => {
      closing = undefined
    })
    return closing
  }
  return { acquire, close, clearCache, readThumbnail, readCached }
}
import { PDF_MODEL_CHANGED } from '../../../shared/local-models'
