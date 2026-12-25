import type { ArtifactFile, MovePendingRunArtifactsRequest } from '../../shared/artifacts'
import type { FileDurability } from '@aipoch/durable-files'
import type {
  PendingFileTransactionOptions,
  PendingFileTransactionStorage
} from './pending-file-contract'

type ArtifactMetadata = {
  mimeType?: string
  artifactId?: string
  versionId?: string
  versionNumber?: number
  artifactRunId?: string
  checksum?: string
  kind?: 'plan'
}

type PendingArtifactVersionRouting = Required<
  Pick<
    ArtifactMetadata,
    'artifactId' | 'versionId' | 'versionNumber' | 'artifactRunId' | 'checksum'
  >
> &
  Pick<ArtifactMetadata, 'mimeType'>

type PendingArtifactVersionRoute = PendingArtifactVersionRouting & {
  storageSessionId: string
  filename: string
  path: string
}

type ArtifactRunFinalizationMarker = {
  sessionId: string
  messageId?: string
  artifactVersionIds?: string[]
  provenanceContext?: NonNullable<MovePendingRunArtifactsRequest['provenanceContext']>
}

type ArtifactRunMarkerReadResult = {
  present: boolean
  marker?: ArtifactRunFinalizationMarker
}

type PendingArtifactRunPublication = {
  sourceSessionId: string
  runId: string
  marker?: ArtifactRunFinalizationMarker
}

type PrepareArtifactRunFinalizationRequest = {
  projectId: string
  sourceSessionId: string
  sessionId: string
  runId: string
  artifactVersionIds?: string[]
  provenanceContext: NonNullable<MovePendingRunArtifactsRequest['provenanceContext']>
}

type PendingArtifactVersionRoutingRequest = {
  projectId: string
  sessionId: string
  runId: string
  filename: string
  sourcePath: string
  sizeHint?: number
  routing: PendingArtifactVersionRouting
  allowRoutingReplacement?: boolean
  replaceUnroutedBytes?: boolean
  signal?: AbortSignal
}

type ArtifactPublicationStorage = PendingFileTransactionStorage & {
  createArtifactFile: (request: {
    projectId: string
    sessionId: string
    filename: string
    filePath: string
    mimeType?: string
    metadata?: { kind?: 'plan' }
    runId?: string
  }) => Promise<ArtifactFile>
  durability: FileDurability & { readMarkerFile?: (path: string) => Promise<string> }
  assertSafePathSegment: (segment: string) => string
  assertSafeFilename: (filename: string) => string
  normalizeArtifactVersionIds: (versionIds: readonly string[]) => string[]
  getProjectArtifactDir: (projectId: string) => string
  getMessageDir: (projectId: string, sessionId: string, messageId: string) => string
  readSubdirectoryNames: (directory: string) => Promise<string[]>
  readFileEntries: (
    directory: string,
    include?: (name: string) => boolean
  ) => Promise<Array<{ name: string }>>
  isPendingArtifactRunDirectory: (name: string) => boolean
  cleanupLegacyExecutionHandoffs: (directory: string) => Promise<void>
  createBudgetRouteReader: () => (directory: string, filename: string) => Promise<boolean>
  readArtifactMetadata: (directory: string, filename: string) => Promise<ArtifactMetadata>
  readReplayMetadata: (
    directory: string,
    filename: string
  ) => Promise<{ metadata: ArtifactMetadata; regularFile: boolean }>
  syncReplayedMetadataDirectory: (directory: string) => Promise<void>
  toPendingRouting: (metadata: ArtifactMetadata) => PendingArtifactVersionRouting | undefined
  moveArtifactMetadata: (
    sourceDirectory: string,
    targetDirectory: string,
    filename: string
  ) => Promise<void>
  recoverMovedArtifactMetadata: (
    sourceDirectory: string,
    targetDirectory: string,
    moved: ReadonlySet<string>
  ) => Promise<void>
  listMessageFiles: (request: {
    projectId: string
    sessionId: string
    messageId: string
  }) => Promise<ArtifactFile[]>
  sha256: (value: Buffer) => string
  isMissingFileError: (error: unknown) => boolean
}

export type {
  ArtifactMetadata,
  ArtifactPublicationStorage,
  ArtifactRunFinalizationMarker,
  ArtifactRunMarkerReadResult,
  PendingArtifactRunPublication,
  PendingArtifactVersionRoute,
  PendingArtifactVersionRouting,
  PendingArtifactVersionRoutingRequest,
  PendingFileTransactionOptions,
  PrepareArtifactRunFinalizationRequest
}
