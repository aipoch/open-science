import type { PackageProgress } from '../../shared/session-package'
import { parentPort, workerData } from 'node:worker_threads'
import { isInvalidPackageArchive, type VerifiedArchive } from './archive'
import { inspectSessionPackage } from './inspection'
import { withFileIoPacing } from '../file-io-pacing'
import { PackageCapacityError } from './capacity'
import type {
  InspectionWorkerCommand,
  InspectionWorkerInput,
  InspectionWorkerMessage
} from './inspection-worker'

if (!parentPort) throw new Error('Session package inspection requires a worker.')
const port = parentPort
const input = workerData as InspectionWorkerInput
const controller = new AbortController()
const { signal } = controller
const paceGrants = new Map<number, PromiseWithResolvers<void>>()
let prismaGrant: PromiseWithResolvers<void> | undefined
let sequence = 0
const post = (message: InspectionWorkerMessage): void => port.postMessage(message)
port.on('message', (command: InspectionWorkerCommand) => {
  switch (command.kind) {
    case 'pace-granted':
      paceGrants.get(command.id)?.resolve()
      paceGrants.delete(command.id)
      break
    case 'prisma-granted':
      prismaGrant?.resolve()
      break
    case 'cancel':
      controller.abort()
      prismaGrant?.reject(signal.reason)
      for (const grant of paceGrants.values()) grant.reject(signal.reason)
      paceGrants.clear()
  }
})
const requestPrismaAccess = async (): Promise<void> => {
  signal.throwIfAborted()
  prismaGrant = Promise.withResolvers<void>()
  post({ kind: 'prisma-request' })
  await prismaGrant.promise
  signal.throwIfAborted()
}
let lastProgressAt = 0
let previousStage = ''
const reportProgress = (progress: PackageProgress): void => {
  if (signal.aborted) return
  const stage =
    progress.importStage ??
    (progress.totalBytes !== undefined
      ? 'reading'
      : progress.totalFiles !== undefined
        ? 'files'
        : 'records')
  const complete =
    progress.stageProgress === 1 ||
    (progress.totalBytes !== undefined
      ? progress.completedBytes === progress.totalBytes
      : progress.totalFiles !== undefined && progress.completedFiles === progress.totalFiles)
  const now = performance.now()
  if (stage !== previousStage || complete || now - lastProgressAt >= 150) {
    previousStage = stage
    lastProgressAt = now
    post({ kind: 'progress', progress })
  }
}
let verified: VerifiedArchive | undefined
void withFileIoPacing(
  async (bytes) => {
    signal.throwIfAborted()
    const id = sequence++
    const grant = Promise.withResolvers<void>()
    paceGrants.set(id, grant)
    post({ kind: 'pace', id, bytes })
    await grant.promise
    signal.throwIfAborted()
  },
  () =>
    inspectSessionPackage(
      input.path,
      input.directory,
      signal,
      input.temporaryRoot,
      reportProgress,
      input.verifySource
        ? (result) => {
            verified = result
          }
        : undefined,
      requestPrismaAccess
    )
)
  .then(
    (preview) => {
      if (!signal.aborted) post({ kind: 'result', preview, ...(verified ? { verified } : {}) })
    },
    (error: unknown) => {
      if (signal.aborted) return
      post({
        kind: 'error',
        message: (error instanceof Error
          ? error.message
          : 'Session package inspection failed.'
        ).slice(0, 8192),
        ...(isInvalidPackageArchive(error) ? { tarCode: 'TAR_BAD_ARCHIVE' as const } : {}),
        ...(error instanceof PackageCapacityError
          ? {
              capacity: {
                directory: error.directory,
                requiredBytes: error.requiredBytes,
                freeBytes: error.freeBytes
              }
            }
          : {})
      })
    }
  )
  .finally(() => port.close())
