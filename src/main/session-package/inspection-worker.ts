import type { VerifiedArchive } from './archive'
import type { Worker, WorkerOptions } from 'node:worker_threads'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { PackageProgress, SessionPackagePreview } from '../../shared/session-package'
import { PackageCapacityError } from './capacity'
import {
  createOwnedTemporaryDirectory,
  PackageCleanupPendingError,
  withPackageCleanup
} from './cleanup'
import { withPackageTransfer } from './transfer'
import type { inspectSessionPackage } from './inspection'

export type InspectionWorkerInput = {
  path: string
  directory: string
  temporaryRoot: string
  verifySource?: boolean
}
export type InspectionWorkerMessage =
  | { kind: 'pace'; id: number; bytes: number }
  | { kind: 'prisma-request' }
  | { kind: 'result'; preview: SessionPackagePreview; verified?: VerifiedArchive }
  | { kind: 'progress'; progress: PackageProgress }
  | {
      kind: 'error'
      message: string
      tarCode?: 'TAR_BAD_ARCHIVE'
      capacity?: { directory: string; requiredBytes: number; freeBytes: number }
    }

export type InspectionWorkerCommand =
  { kind: 'pace-granted'; id: number } | { kind: 'prisma-granted' } | { kind: 'cancel' }

const workerCancelGraceMs = 250

// The composition root supplies electron-vite's bundled worker constructor. Neither application
// DB access nor a Session graph crosses this boundary; the caller owns source staging.
export const createPackageInspector =
  (createWorker: (options: WorkerOptions) => Worker): typeof inspectSessionPackage =>
  async (path, directory, signal, temporaryRoot, onProgress, onVerified) =>
    withPackageTransfer(async (transfer) => {
      signal = AbortSignal.any([signal, transfer.signal])
      signal.throwIfAborted()
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const inspectionParent = temporaryRoot ?? directory
      await mkdir(inspectionParent, { recursive: true, mode: 0o700 })
      const inspectionRoot = temporaryRoot
        ? await createOwnedTemporaryDirectory(inspectionParent, 'open-science-package-inspection-')
        : await mkdtemp(join(inspectionParent, '.inspection-'))
      try {
        const inspected = await withPackageCleanup(
          async () => {
            signal.throwIfAborted()
            const worker = createWorker({
              execArgv: [],
              resourceLimits: { maxOldGenerationSizeMb: 1024, maxYoungGenerationSizeMb: 32 },
              workerData: {
                path,
                directory,
                temporaryRoot: inspectionRoot,
                ...(onVerified ? { verifySource: true } : {})
              } satisfies InspectionWorkerInput
            })
            const pacing = new AbortController()
            const exited = Promise.withResolvers<number>()
            let prismaGranted = false
            let finished = false
            let forceStop: ReturnType<typeof setTimeout> | undefined
            let result: Extract<InspectionWorkerMessage, { kind: 'result' }> | undefined
            let failure: { reason: unknown } | undefined
            const send = (command: InspectionWorkerCommand): void => worker.postMessage(command)
            const stop = (reason: unknown): void => {
              if (failure || finished) return
              failure = { reason }
              pacing.abort(reason)
              send({ kind: 'cancel' })
              if (!prismaGranted) {
                // Before granting Prisma access, even a Worker stuck in synchronous work can
                // be stopped. After the grant, native work and disconnect must finish on their own.
                forceStop = setTimeout(() => {
                  void worker.terminate().catch(onError)
                }, workerCancelGraceMs)
              }
            }
            const abort = (): void => stop(signal.reason)
            const onError = (reason: unknown): void => {
              failure ??= { reason }
            }
            const message = (value: InspectionWorkerMessage): void => {
              if (failure || result) return
              switch (value.kind) {
                case 'prisma-request':
                  // Record the grant before sending it. If cancellation wins first (even
                  // with a request in flight), the Worker can no longer receive a grant.
                  prismaGranted = true
                  send({ kind: 'prisma-granted' })
                  break
                case 'result':
                  result = value
                  break
                case 'progress':
                  try {
                    onProgress?.(value.progress)
                  } catch (error) {
                    stop(error)
                  }
                  break
                case 'error': {
                  const capacity = value.capacity
                  onError(
                    capacity
                      ? new PackageCapacityError(
                          capacity.directory,
                          capacity.requiredBytes,
                          capacity.freeBytes,
                          new Error(value.message)
                        )
                      : Object.assign(
                          new Error(value.message),
                          value.tarCode ? { tarCode: value.tarCode } : {}
                        )
                  )
                  break
                }
                case 'pace':
                  // AsyncLocalStorage does not propagate into Workers. The parent still
                  // owns the live rate, speed meter and inactivity budget.
                  void transfer
                    .pace(value.bytes, pacing.signal)
                    .then(() => {
                      if (!failure && !result) send({ kind: 'pace-granted', id: value.id })
                    })
                    .catch(stop)
              }
            }
            worker.on('message', message)
            worker.once('error', onError)
            worker.once('exit', exited.resolve)
            signal.addEventListener('abort', abort, { once: true })
            try {
              if (signal.aborted) abort()
              const code = await exited.promise
              if (failure) throw failure.reason
              if (code !== 0 || !result) throw new Error('Session package inspection stopped.')
              return result
            } finally {
              finished = true
              pacing.abort()
              clearTimeout(forceStop)
              signal.removeEventListener('abort', abort)
              worker.off('message', message)
              worker.off('error', onError)
            }
          },
          () => rm(inspectionRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        )
        signal.throwIfAborted()
        if (inspected.verified) onVerified?.(inspected.verified)
        return inspected.preview
      } catch (error) {
        if (error instanceof PackageCleanupPendingError && 'value' in error.outcome) {
          // Inspection is an intermediate step: a cleanup failure must not masquerade as a
          // successfully published import when the desktop unwraps cleanup-pending outcomes.
          throw new PackageCleanupPendingError(
            {
              error: signal.aborted
                ? signal.reason
                : new Error('Session package inspection cleanup failed.')
            },
            error.retryCleanup,
            error
          )
        }
        throw error
      }
    })
