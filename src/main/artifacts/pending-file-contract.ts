import type { BigIntStats } from 'node:fs'
import type {
  ArtifactFile,
  ArtifactSourceFileObservation,
  WritePendingArtifactFileRequest
} from '../../shared/artifacts'

export type PendingFileReference = Pick<ArtifactFile, 'name' | 'path'> & {
  /** Observed under the pending write lock before handing off to version allocation. */
  digest?: PendingFileDigest
}

export type PendingFileDigest = {
  stats: BigIntStats
  checksum: string
}

export type PendingFileBudgetReservation = {
  id: string
  fileBytes: number
}

export type BindPendingArtifactVersionRouting<Routing> = (
  routing: Routing,
  sourcePath: string,
  pendingDigest?: PendingFileDigest
) => Promise<void>

export type PendingFileOperation<Result, Routing> = (
  file: PendingFileReference,
  sourceFileObservation: ArtifactSourceFileObservation | undefined,
  bindVersionRouting: BindPendingArtifactVersionRouting<Routing>,
  fileDigest: { sizeBytes: number; checksum: string },
  reservation: PendingFileBudgetReservation | undefined
) => Promise<Result>

/** Present only for a pending payload revalidated under the publication lock. */
export type VerifiedPendingPublication = {
  reusedPayload: boolean
  /** Directory observed while resolving this route, before its mandatory sync. */
  parentStats?: BigIntStats
}

type PendingFileTransactionRequest = Omit<WritePendingArtifactFileRequest, 'source'> & {
  source:
    | WritePendingArtifactFileRequest['source']
    | { kind: 'inline'; content: Buffer; encoding: 'base64' }
}

type PendingFileTransactionOptions = {
  allowedImportRoots?: string[]
  grantedImportRoots?: string[]
  relativeBaseDirs?: string[]
  maxFileBytes?: number
  maxInlineBytes?: number
  diskReserveBytes?: number
  deferMimeTypeToRouting?: boolean
  preserveRecoveryState?: () => Promise<boolean>
  signal?: AbortSignal
  reserveFile?: (fileBytes: number) => Promise<PendingFileBudgetReservation>
  releaseFileReservation?: (reservationId: string) => Promise<void>
}

type PendingFileTransactionStorage = {
  getPendingRunDir: (projectId: string, sessionId: string, runId: string) => string
  getArtifactMetadataPath: (directory: string, filename: string) => string
  resolveArtifactFilename: (
    directory: string,
    filename: string,
    expectExisting?: boolean,
    observeParent?: (stats: BigIntStats) => void
  ) => Promise<string>
  resolveAllowedImportFile: (
    path: string,
    allowedImportRoots: string[],
    relativeBaseDirs?: string[],
    purpose?: 'artifact' | 'literature',
    grantedImportRoots?: string[]
  ) => Promise<{ path: string; stats: BigIntStats }>
  renameIfPresent: (sourcePath: string, targetPath: string) => Promise<boolean>
  writeArtifactMetadata: (
    directory: string,
    filename: string,
    metadata: { mimeType?: string; kind?: 'plan' },
    publication?: VerifiedPendingPublication
  ) => Promise<void>
}

export type {
  PendingFileTransactionOptions,
  PendingFileTransactionRequest,
  PendingFileTransactionStorage
}
