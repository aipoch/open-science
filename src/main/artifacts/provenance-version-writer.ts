import { bindManagedPdfVersion } from '../pdf-annotations/source-bindings'
import { lstat, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { Prisma, type ArtifactVersion, type PrismaClient } from '@prisma/client'

import type {
  ArtifactVersionFile,
  CreateArtifactVersionRequest,
  ReserveArtifactWriteRequest
} from '../../shared/artifact-provenance'
import type { FileDurability } from '@aipoch/durable-files'
import type { PendingFileDigest, PendingFileReference } from './pending-file-contract'
import { artifactFailureDiagnostic } from './pending-file-transaction'
import { normalizeArtifactFilename } from './storage-layout'
import type {
  AppGeneratedArtifactWriteProducer,
  ArtifactVersionProducerCapture,
  PreparedArtifactVersionPersistence
} from './provenance-producer-capture'
import type { ArtifactRepository } from './repository'
import {
  requireGeneratedArtifactVersion,
  requireAgentArtifactMetadata,
  type ArtifactVersionWithNullableAgentProvenance
} from './provenance-version-kind'
import type {
  ArtifactBudgetUsage,
  ArtifactWriteBudgetOwner,
  ReservationUsage
} from './write-budget-owner'
import type { ArtifactVersionMirrors } from './provenance-storage'
import { assertDiskReserve, canReuseFileDigest, copyFileWithinBudget } from '../bounded-file-io'
import { LOCAL_RESOURCE_BUDGETS, type LocalResourceBudgetOverrides } from '../resource-budget'
import { availableBytes } from '../storage/usage'
import {
  contentBlobIdForVersion,
  publishVerifiedContentBlob
} from '../storage/content-blob-registry'
import type { PreparedArtifactLiteratureManifest } from './literature-manifest'

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const VERSION_ALLOCATION_MAX_ATTEMPTS = 3

// Preserve the stream's cancellation diagnostic without exposing a caller's abort reason.
const checkMirrorCancellation = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
}

const assertSafeSegment = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.length === 0 || !SAFE_SEGMENT_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: ${String(value)}`)
  }
  return value
}

const assertChecksum = (value: string, label: string): string => {
  if (!SHA256_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: expected lowercase SHA-256`)
  }
  return value
}

const storageKey = (...segments: string[]): string => segments.join('/')
const isRetryableLineageVersionConflict = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'P2002') {
    return false
  }
  const meta =
    'meta' in error && typeof error.meta === 'object' && error.meta ? error.meta : undefined
  const target = meta && 'target' in meta ? meta.target : undefined
  const fields = Array.isArray(target) ? target.map(String) : [String(target ?? '')]
  const joined = fields.join(' ')
  return (
    (joined.includes('artifactId') && joined.includes('versionNumber')) ||
    (joined.includes('projectId') &&
      joined.includes('sessionId') &&
      joined.includes('normalizedFilename'))
  )
}

const withVersionAllocationRetry = async <T>(operation: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (attempt >= VERSION_ALLOCATION_MAX_ATTEMPTS || !isRetryableLineageVersionConflict(error)) {
        throw error
      }
    }
  }
}

const COUNTED_VERSION_STATES = ['staging', 'pending', 'finalized']

// Share the query, never its result. The allocation transaction must see
// writes made since reservation, including writes in other storage sessions.
const usageQuery = ({
  projectId,
  appSessionId,
  artifactRunId
}: Pick<
  ReserveArtifactWriteRequest,
  'projectId' | 'appSessionId' | 'artifactRunId'
>): Prisma.Sql => {
  const states = Prisma.join(COUNTED_VERSION_STATES)
  return Prisma.sql`
    SELECT
      (SELECT SUM(sizeBytes) FROM ArtifactVersion
       WHERE artifactRunId = ${artifactRunId} AND state IN (${states})) AS turnBytes,
      (SELECT SUM(v.sizeBytes) FROM ArtifactLineage AS a
       JOIN ArtifactVersion AS v ON v.artifactId = a.id
       WHERE a.projectId = ${projectId} AND a.sessionId = ${appSessionId}
         AND v.state IN (${states})) AS sessionBytes
  `
}

// Read ownership and totals from one SQLite snapshot so a version
// published during reservation cannot be counted twice. One JSON
// parameter keeps large batches below SQLite's bind variable limit.
export async function readReservationUsage(
  client: PrismaClient,
  request: ReserveArtifactWriteRequest,
  operationIds: string[]
): Promise<ReservationUsage> {
  const persisted = operationIds.length
    ? Prisma.sql`, (SELECT json_group_array(writeOperationId) FROM ArtifactVersion
          WHERE writeOperationId IN (
            SELECT value FROM json_each(${JSON.stringify(operationIds)})
          ) AND state IN (${Prisma.join(COUNTED_VERSION_STATES)})) AS persistedIds`
    : Prisma.empty
  const [usage] = await client.$queryRaw<ReservationUsage[]>`
    SELECT (SELECT sizeBytes FROM ArtifactVersion
            WHERE writeOperationId = ${request.writeOperationId}) AS operationBytes,
           usage.turnBytes, usage.sessionBytes ${persisted}
    FROM (${usageQuery(request)}) AS usage
  `
  return usage
}

type VersionAllocation = ArtifactBudgetUsage & {
  originState: string | null
  lineageId: string | null
  lineageFilename: string | null
  basedOnVersionId: string | null
  versionNumber: number | bigint | null
}

// Every state reserves its number. Only the current version or an eligible
// same-run version can supply the implicit base. Image edits supply their own.
const readVersionAllocation = async (
  transaction: Prisma.TransactionClient,
  {
    projectId,
    sessionId,
    normalizedFilename,
    usage,
    sourceId,
    baseRunId
  }: {
    projectId: string
    sessionId: string
    normalizedFilename: string
    usage: Prisma.Sql
    sourceId?: string
    baseRunId?: string
  }
): Promise<VersionAllocation> => {
  const source = sourceId
    ? await transaction.artifactLineage.findFirst({
        where: { id: sourceId, projectId },
        select: { sessionId: true }
      })
    : undefined
  // Cross-session outputs belong to the task session. The input edge records their origin.
  const exactFilenameLineage =
    source?.sessionId === sessionId
      ? undefined
      : await transaction.artifactLineage.findUnique({
          where: {
            projectId_sessionId_normalizedFilename: {
              projectId,
              sessionId,
              normalizedFilename
            }
          },
          select: { id: true, filename: true, normalizedFilename: true }
        })
  const equivalentFilenameLineages =
    source?.sessionId === sessionId || exactFilenameLineage
      ? []
      : await transaction.artifactLineage.findMany({
          where: { projectId, sessionId },
          select: { id: true, filename: true, normalizedFilename: true }
        })
  const equivalentFilenameMatches = equivalentFilenameLineages.filter(
    (lineage) => normalizeArtifactFilename(lineage.filename) === normalizedFilename
  )
  if (!exactFilenameLineage && equivalentFilenameMatches.length > 1) {
    throw new Error(`Artifact filename matches multiple lineages: ${normalizedFilename}`)
  }
  const filenameLineage = exactFilenameLineage ?? equivalentFilenameMatches[0]
  const target =
    source?.sessionId === sessionId
      ? Prisma.sql`a.id = ${sourceId}`
      : filenameLineage
        ? Prisma.sql`a.id = ${filenameLineage.id}`
        : Prisma.sql`a.normalizedFilename = ${normalizedFilename}`
  // A null SUM means no counted versions, even though a zero SUM can
  // include empty files. Only the former can skip the same-run search.
  const base =
    baseRunId === undefined
      ? Prisma.sql`NULL`
      : Prisma.sql`
          CASE WHEN usage.turnBytes IS NULL THEN
            (SELECT id FROM ArtifactVersion WHERE artifactId = a.id AND id = a.currentVersionId)
          ELSE
            (SELECT id FROM ArtifactVersion WHERE artifactId = a.id
               AND (id = a.currentVersionId OR
                    (artifactRunId = ${baseRunId} AND state IN ('pending', 'finalized')))
             ORDER BY versionNumber DESC LIMIT 1)
          END`
  const [allocation] = await transaction.$queryRaw<VersionAllocation[]>`
    SELECT o.state AS originState, a.id AS lineageId, a.filename AS lineageFilename,
           usage.turnBytes, usage.sessionBytes,
           (SELECT versionNumber FROM ArtifactVersion WHERE artifactId = a.id
            ORDER BY versionNumber DESC LIMIT 1) AS versionNumber,
           ${base} AS basedOnVersionId
    FROM (${usage}) AS usage
    LEFT JOIN FileOriginSession AS o
      ON o.projectId = ${projectId} AND o.sessionId = ${sessionId}
    LEFT JOIN ArtifactLineage AS a
      ON a.projectId = ${projectId} AND a.sessionId = ${sessionId} AND ${target}
  `
  if (allocation.originState !== null && allocation.originState !== 'active') {
    throw new Error('Artifact origin Session is being deleted and cannot accept a Version.')
  }
  if (sourceId && !source) throw new Error('Source artifact lineage is unavailable.')
  return allocation
}

type CompatibilityRoutingPublicationOptions = {
  pendingDigest?: PendingFileDigest
  allowRoutingReplacement?: boolean
  replaceUnroutedBytes?: boolean
  signal?: AbortSignal
}
type PersistedVersionFileRecord = {
  state: string
  originKind: string
  managedVisibleAt: Date | null
  id: string
  artifactId: string
  versionNumber: number
  filename: string
  artifactRunId: string
  contentStorageKey: string
  contentType: string | null
  sizeBytes: bigint
  checksum: string
  contentBlobId: string | null
  createdAt: Date
  producerRunId: string | null
  executionSnapshotJson: string | null
}
type StagingArtifactVersionRecord = PersistedVersionFileRecord & {
  state: string
  evidenceStorageKey: string
  evidenceJson: string
  evidenceChecksum: string
  executionSnapshotChecksum: string | null
  executionSnapshotStorageKey: string | null
}
type CompatibilityRoutingVersion = Pick<
  PersistedVersionFileRecord,
  | 'id'
  | 'artifactId'
  | 'artifactRunId'
  | 'versionNumber'
  | 'contentStorageKey'
  | 'contentType'
  | 'sizeBytes'
  | 'checksum'
>
type ReplayRoute = Omit<CompatibilityRoutingVersion, 'artifactRunId'> &
  Omit<ArtifactVersionWithNullableAgentProvenance, 'evidenceJson'> & {
    filename: string
    evidenceBytes: bigint | null
  }

type ReplayVersion = ReplayRoute &
  Omit<PersistedVersionFileRecord, 'artifactRunId' | 'originKind'> &
  Pick<
    ArtifactVersion,
    | 'writeRequestChecksum'
    | 'evidenceJson'
    | 'executionSnapshotChecksum'
    | 'executionSnapshotStorageKey'
  > & {
    projectId: string | null
    sessionId: string | null
    normalizedFilename: string | null
    isLatestPending: bigint | null
    snapshot?: { environmentName?: string }
  }

const replayRouteColumns = Prisma.sql`
  v.id, v.artifactId, v.versionNumber, v.filename, v.artifactRunId, v.contentStorageKey,
  v.contentType, v.sizeBytes, v.checksum, v.originKind, v.rootFrameId, v.agentFrameId,
  v.messageBranchId, v.runtimeSegmentId, v.promptMessageId, v.evidenceStorageKey,
  v.evidenceChecksum, v.evidenceSchemaVersion, octet_length(v.evidenceJson) AS evidenceBytes
`

export async function readReplayVersion(
  client: PrismaClient,
  writeOperationId: string,
  inferProducer = false
): Promise<ReplayVersion | undefined> {
  // Keep the owner and version in one SQLite read. Recovery, standalone
  // image tasks and producer inference still need the full evidence body.
  // Only the latest pending version can skip the same-run lookup. Check
  // for any higher number using the covering (artifactId, versionNumber) index.
  // A bounded snapshot can omit earlier runs. Match by ID in array order, as
  // Array.find does. Keep the original parser for missing matches, non-arrays
  // and a null element before the producer (which must still fail on access).
  const [existing] = await client.$queryRaw<(ReplayVersion & { environmentJson: string | null })[]>`
    SELECT ${replayRouteColumns}, v.state, v.managedVisibleAt, v.createdAt, v.contentBlobId,
           v.writeRequestChecksum, v.producerRunId, v.executionSnapshotChecksum,
           v.executionSnapshotStorageKey,
           CASE WHEN v.state = 'pending' THEN NOT EXISTS (
             SELECT 1 FROM ArtifactVersion AS newer
             WHERE newer.artifactId = v.artifactId AND newer.versionNumber > v.versionNumber
           ) END AS isLatestPending,
           CASE WHEN v.state = 'staging' OR (v.producerRunId IS NOT NULL AND
                     (typeof(r.key) <> 'integer' OR r.type <> 'object'))
                THEN v.executionSnapshotJson END AS executionSnapshotJson,
           CASE WHEN r.type = 'object' THEN r.value -> '$.environmentName' END AS environmentJson,
           CASE WHEN v.state = 'staging' OR COALESCE(v.promptMessageId, '') = ''
                  OR (${inferProducer} AND v.producerRunId IS NOT NULL)
                THEN v.evidenceJson END AS evidenceJson,
           a.projectId, a.sessionId, a.normalizedFilename
    FROM ArtifactVersion AS v LEFT JOIN ArtifactLineage AS a ON a.id = v.artifactId
    LEFT JOIN json_each(
      CASE WHEN v.state IN ('pending', 'finalized') AND v.producerRunId <> ''
                AND json_valid(v.executionSnapshotJson) THEN v.executionSnapshotJson END,
      '$.runs'
    ) AS r ON CASE r.type
      WHEN 'null' THEN 1
      WHEN 'object' THEN json_type(r.value, '$.runId') = 'text'
                         AND json_extract(r.value, '$.runId') = v.producerRunId
    END
    WHERE v.writeOperationId = ${writeOperationId}
    ORDER BY r.key LIMIT 1
  `
  if (existing?.environmentJson && !existing.executionSnapshotJson) {
    existing.snapshot = { environmentName: JSON.parse(existing.environmentJson) as string }
  }
  return existing
}

export async function readReplaySuccessor(
  client: PrismaClient,
  version: CompatibilityRoutingVersion
): Promise<ReplayRoute | undefined> {
  const [successor] = await client.$queryRaw<ReplayRoute[]>`
    SELECT ${replayRouteColumns} FROM ArtifactVersion AS v
    WHERE v.artifactId = ${version.artifactId} AND v.artifactRunId = ${version.artifactRunId}
      AND v.versionNumber > ${version.versionNumber} AND v.state IN ('pending', 'finalized')
    ORDER BY v.versionNumber DESC LIMIT 1
  `
  return successor
}

type PublishCompatibilityRouting = (
  version: CompatibilityRoutingVersion,
  options?: CompatibilityRoutingPublicationOptions
) => Promise<void>
type VersionWriteContext = {
  inlineReplay?: ReplayVersion
  replayChecked?: boolean
  appGeneratedProducer?: AppGeneratedArtifactWriteProducer
  pendingFile?: PendingFileReference
  deferNotebookMirrors?: boolean
}
type WriteVersionWithinSession = (
  request: CreateArtifactVersionRequest,
  publishCompatibilityRouting: PublishCompatibilityRouting,
  signal?: AbortSignal,
  context?: VersionWriteContext
) => Promise<ArtifactVersionFile>

type ArtifactProvenanceVersionWriterOptions = {
  storageRoot: string
  getClient: () => Promise<PrismaClient>
  compatibilityRepository: Pick<ArtifactRepository, 'listPendingRunFiles'>
  createId: () => string
  now: () => Date
  durability: FileDurability
  resourceBudgets?: LocalResourceBudgetOverrides
  mirrors: Pick<ArtifactVersionMirrors, 'stage'>
  writeBudgetOwner: Pick<
    ArtifactWriteBudgetOwner,
    'assertReserved' | 'assertAllocation' | 'release'
  >
  captureProducer: (
    request: CreateArtifactVersionRequest,
    createdAt: Date,
    target: { versionId: string; filename: string; checksum: string; sizeBytes: number },
    appGeneratedProducer?: AppGeneratedArtifactWriteProducer
  ) => Promise<ArtifactVersionProducerCapture>
  prepareVersionPersistence: (input: {
    request: CreateArtifactVersionRequest
    producer: ArtifactVersionProducerCapture
    artifactId: string
    versionId: string
    versionNumber: number
    checksum: string
    sizeBytes: number
    createdAt: Date
  }) => PreparedArtifactVersionPersistence
  prepareLiteratureManifest: (
    request: CreateArtifactVersionRequest['literature'],
    context: Pick<CreateArtifactVersionRequest, 'projectId' | 'appSessionId' | 'promptMessageId'>
  ) => Promise<PreparedArtifactLiteratureManifest | undefined>
  recoverStagingVersion: (
    version: StagingArtifactVersionRecord,
    projectId: string,
    appSessionId: string,
    requestedFilename: string,
    publishCompatibilityRouting: PublishCompatibilityRouting
  ) => Promise<ArtifactVersionFile>
  projectVersionFile: (
    version: PersistedVersionFileRecord,
    projectId: string,
    appSessionId: string,
    snapshot?: { environmentName?: string }
  ) => Promise<ArtifactVersionFile>
}

class ArtifactProvenanceVersionWriter {
  // Repository instances can coexist over separate Prisma clients for the same database. Serialize
  // writes per app Session process-wide so lineage allocation and aggregate byte budgets cannot race.
  private static readonly sessionWrites = new Map<string, Promise<void>>()

  constructor(private readonly options: ArtifactProvenanceVersionWriterOptions) {}

  async writeVersion(
    request: CreateArtifactVersionRequest,
    publishCompatibilityRouting: PublishCompatibilityRouting,
    signal?: AbortSignal,
    appGeneratedProducer?: AppGeneratedArtifactWriteProducer
  ): Promise<ArtifactVersionFile> {
    return this.withSessionWrite(request, (writeVersion) =>
      writeVersion(request, publishCompatibilityRouting, signal, { appGeneratedProducer })
    )
  }

  async tryWithSessionWrite<Result>(
    request: Pick<CreateArtifactVersionRequest, 'projectId' | 'appSessionId'>,
    operation: () => Promise<Result>
  ): Promise<{ acquired: false } | { acquired: true; result: Result }> {
    const sessionKey = `${this.options.storageRoot}\0${request.projectId}\0${request.appSessionId}`
    if (ArtifactProvenanceVersionWriter.sessionWrites.has(sessionKey)) return { acquired: false }
    // withSessionWrite reserves synchronously before its first await, so another caller cannot
    // enter between this availability check and reservation. Busy recovery never joins the queue.
    const result = await this.withSessionWrite(request, operation)
    return { acquired: true, result }
  }

  async withSessionWrite<Result>(
    request: Pick<CreateArtifactVersionRequest, 'projectId' | 'appSessionId'>,
    operation: (writeVersion: WriteVersionWithinSession) => Promise<Result>,
    signal?: AbortSignal
  ): Promise<Result> {
    const sessionKey = `${this.options.storageRoot}\0${request.projectId}\0${request.appSessionId}`
    const previous =
      ArtifactProvenanceVersionWriter.sessionWrites.get(sessionKey) ?? Promise.resolve()
    let release = (): void => undefined
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent
    })
    const tail = previous.then(() => current)
    ArtifactProvenanceVersionWriter.sessionWrites.set(sessionKey, tail)
    let queuedOperation: typeof operation | undefined = operation
    // Cancellation drops the queued payload immediately, but its place in the chain remains
    // behind the running writer. Never release a predecessor's transaction early.
    return new Promise<Result>((resolve, reject) => {
      const abort = (): void => {
        queuedOperation = undefined
        reject(signal!.reason)
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      void previous.then(async () => {
        const execute = queuedOperation
        queuedOperation = undefined
        signal?.removeEventListener('abort', abort)
        try {
          if (execute) {
            signal?.throwIfAborted()
            resolve(await execute((...args) => this.writeVersionWithinSession(...args)))
          }
        } catch (error) {
          reject(error)
        } finally {
          release()
          if (ArtifactProvenanceVersionWriter.sessionWrites.get(sessionKey) === tail) {
            ArtifactProvenanceVersionWriter.sessionWrites.delete(sessionKey)
          }
        }
      })
    })
  }

  private async writeVersionWithinSession(
    request: CreateArtifactVersionRequest,
    publishCompatibilityRouting: PublishCompatibilityRouting,
    signal?: AbortSignal,
    context?: VersionWriteContext
  ): Promise<ArtifactVersionFile> {
    if (request.resourceReservationId) {
      if (
        request.resourceSizeBytes === undefined ||
        !Number.isSafeInteger(request.resourceSizeBytes) ||
        request.resourceSizeBytes < 0
      ) {
        throw new Error('Artifact write reservation requires a valid streamed byte count.')
      }
      if (!request.resourceChecksum || !SHA256_PATTERN.test(request.resourceChecksum)) {
        throw new Error('Artifact write reservation requires a valid streamed checksum.')
      }
      await this.options.writeBudgetOwner.assertReserved({
        reservationId: request.resourceReservationId,
        projectId: request.projectId,
        appSessionId: request.appSessionId,
        artifactStorageSessionId: request.artifactStorageSessionId,
        artifactRunId: request.artifactRunId,
        writeOperationId: request.writeOperationId,
        filename: request.filename,
        actualBytes: request.resourceSizeBytes
      })
    }

    let version: ArtifactVersionFile
    try {
      version = await this.writeVersionSerialized(
        request,
        publishCompatibilityRouting,
        signal,
        context
      )
    } catch (error) {
      if (request.resourceReservationId) {
        try {
          await this.options.writeBudgetOwner.release({
            projectId: request.projectId,
            appSessionId: request.appSessionId,
            artifactStorageSessionId: request.artifactStorageSessionId,
            artifactRunId: request.artifactRunId,
            reservationId: request.resourceReservationId
          })
        } catch {
          // Preserve the write failure; run/session cleanup can retry reservation release.
        }
      }
      throw error
    }

    if (request.resourceReservationId) {
      await this.options.writeBudgetOwner.release({
        projectId: request.projectId,
        appSessionId: request.appSessionId,
        artifactStorageSessionId: request.artifactStorageSessionId,
        artifactRunId: request.artifactRunId,
        reservationId: request.resourceReservationId
      })
    }
    return version
  }

  private async writeVersionSerialized(
    request: CreateArtifactVersionRequest,
    publishCompatibilityRouting: PublishCompatibilityRouting,
    signal?: AbortSignal,
    {
      appGeneratedProducer,
      inlineReplay,
      replayChecked,
      pendingFile: writtenFile,
      deferNotebookMirrors
    }: VersionWriteContext = {}
  ): Promise<ArtifactVersionFile> {
    const projectId = assertSafeSegment(request.projectId, 'project id')
    const appSessionId = assertSafeSegment(request.appSessionId, 'session id')
    const artifactStorageSessionId = assertSafeSegment(
      request.artifactStorageSessionId,
      'artifact storage session id'
    )
    const artifactRunId = assertSafeSegment(request.artifactRunId, 'artifact run id')
    const writeOperationId = assertSafeSegment(request.writeOperationId, 'write operation id')
    const writeRequestChecksum = assertChecksum(
      request.writeRequestChecksum,
      'write request checksum'
    )
    const normalizedFilename = normalizeArtifactFilename(request.filename)
    const client = await this.options.getClient()
    // Inline hits go straight from lookup to request validation under this session lock.
    // A miss still needs a fresh lookup after preparing the pending file.
    const existing =
      inlineReplay ??
      (replayChecked ? undefined : await readReplayVersion(client, writeOperationId))

    if (existing) {
      const agentVersion =
        existing.promptMessageId || existing.runtimeSegmentId
          ? requireAgentArtifactMetadata(existing, !!existing.evidenceBytes)
          : requireGeneratedArtifactVersion(existing)
      if (
        agentVersion.writeRequestChecksum !== writeRequestChecksum ||
        agentVersion.projectId !== projectId ||
        agentVersion.sessionId !== appSessionId
      ) {
        throw new Error(
          `Artifact write operation was reused for a different request: ${writeOperationId}`
        )
      }
      if (agentVersion.state === 'staging') {
        return this.options.recoverStagingVersion(
          requireGeneratedArtifactVersion(agentVersion),
          projectId,
          appSessionId,
          request.filename,
          publishCompatibilityRouting
        )
      }
      if (agentVersion.state !== 'pending' && agentVersion.state !== 'finalized') {
        throw new Error(`Artifact write has an invalid lifecycle state: ${writeOperationId}`)
      }

      if (agentVersion.state === 'pending') {
        await publishCompatibilityRouting(agentVersion, { replaceUnroutedBytes: true, signal })
      }
      return this.options.projectVersionFile(
        agentVersion,
        projectId,
        appSessionId,
        agentVersion.snapshot
      )
    }

    // A live transaction already resolved the exact file under the pending write lock.
    // Keep the alias and ambiguity checks for standalone writes and alternate spellings.
    const matchingPendingFiles =
      writtenFile?.name === request.filename
        ? [writtenFile]
        : await this.options.compatibilityRepository.listPendingRunFiles(
            { projectId, sessionId: artifactStorageSessionId, runId: artifactRunId },
            (name) => normalizeArtifactFilename(name) === normalizedFilename
          )
    const pendingFile =
      matchingPendingFiles.find((file) => file.name === request.filename) ??
      (matchingPendingFiles.length === 1 ? matchingPendingFiles[0] : undefined)

    if (!pendingFile) {
      if (matchingPendingFiles.length > 1) {
        throw new Error(`Pending artifact filename is ambiguous: ${request.filename}`)
      }
      throw new Error(`Pending artifact file not found: ${request.filename}`)
    }

    const versionId = this.options.createId()
    const stagingStorageKey = storageKey(
      'artifacts',
      projectId,
      appSessionId,
      '.provenance',
      '.staging',
      'versions',
      versionId
    )
    const stagingDirectory = join(this.options.storageRoot, ...stagingStorageKey.split('/'))
    const stagingContentPath = join(stagingDirectory, 'content')

    let stagingRowPersisted = false
    let versionCommitted = false
    try {
      await mkdir(stagingDirectory, { recursive: true })
      const freeBytes = await availableBytes(stagingDirectory)
      const pendingStat = await lstat(pendingFile.path, { bigint: true })
      if (!pendingStat.isFile())
        throw new Error(`Pending artifact file not found: ${request.filename}`)
      assertDiskReserve(
        freeBytes,
        Number(pendingStat.size),
        this.options.resourceBudgets?.diskReserveBytes ?? LOCAL_RESOURCE_BUDGETS.diskReserveBytes
      )
      // A standalone reservation supplies an expectation, not a verified file identity.
      const digest = writtenFile?.path === pendingFile.path ? writtenFile.digest : undefined
      const contentDigest = await copyFileWithinBudget(
        pendingFile.path,
        stagingContentPath,
        this.options.resourceBudgets?.artifactFileBytes ?? LOCAL_RESOURCE_BUDGETS.artifactFileBytes,
        signal,
        undefined,
        undefined,
        pendingStat,
        this.options.durability,
        digest && canReuseFileDigest(digest.stats, pendingStat)
          ? { sizeBytes: Number(pendingStat.size), checksum: digest.checksum }
          : undefined
      )
      const { checksum, sizeBytes } = contentDigest
      if (request.resourceChecksum && request.resourceChecksum !== checksum) {
        throw new Error('Artifact write reservation checksum does not match staged content.')
      }
      const createdAt = this.options.now()
      const producer = await this.options.captureProducer(
        request,
        createdAt,
        { versionId, filename: request.filename, checksum, sizeBytes },
        appGeneratedProducer
      )
      const literatureManifest = await this.options.prepareLiteratureManifest(request.literature, {
        projectId,
        appSessionId,
        promptMessageId: request.promptMessageId
      })
      const imageEdit =
        request.imageTaskId ||
        (appGeneratedProducer?.kind === 'connector' &&
          appGeneratedProducer.connectorId === 'image-model' &&
          appGeneratedProducer.toolId === 'edit_image')
      const {
        persisted,
        prepared,
        lineageFilename: previousLineageFilename
      } = await withVersionAllocationRetry(() =>
        client.$transaction(async (transaction) => {
          const originKey = { projectId, sessionId: appSessionId }
          // Only the origin and an empty lineage can be written before the
          // budget check. Neither changes the version totals in this transaction.
          const allocation = await readVersionAllocation(transaction, {
            ...originKey,
            normalizedFilename,
            usage: usageQuery({ projectId, appSessionId, artifactRunId }),
            sourceId: request.lineageId,
            baseRunId: imageEdit ? undefined : artifactRunId
          })
          if (allocation.originState === null) {
            await transaction.fileOriginSession.create({
              data: { ...originKey, titleSnapshot: request.titleSnapshot },
              select: { state: true }
            })
          } else if (request.titleSnapshot) {
            await transaction.fileOriginSession.update({
              where: { projectId_sessionId: originKey },
              data: { titleSnapshot: request.titleSnapshot },
              select: { state: true }
            })
          }

          const lineageId = allocation.lineageId ?? this.options.createId()
          if (allocation.lineageId === null) {
            await transaction.artifactLineage.create({
              data: {
                id: lineageId,
                ...originKey,
                normalizedFilename,
                filename: request.filename
              },
              select: { id: true }
            })
          }

          const versionNumber = Number(allocation.versionNumber ?? 0) + 1
          const basedOnVersionId = imageEdit
            ? appGeneratedProducer?.inputFiles?.find(
                (input) =>
                  input.sourceKind === 'artifact-version' && input.sourceFileId === lineageId
              )?.inputFileVersionId
            : (allocation.basedOnVersionId ?? undefined)
          const contentStorageKey = storageKey(
            'artifacts',
            projectId,
            appSessionId,
            '.provenance',
            lineageId,
            'versions',
            versionId,
            'content'
          )
          const evidenceStorageKey = storageKey(
            'artifacts',
            projectId,
            appSessionId,
            '.provenance',
            lineageId,
            'versions',
            versionId,
            'evidence.json'
          )
          const prepared = this.options.prepareVersionPersistence({
            request,
            producer,
            artifactId: lineageId,
            versionId,
            versionNumber,
            checksum,
            sizeBytes,
            createdAt
          })
          const executionSnapshotStorageKey = prepared.execution?.json
            ? storageKey(
                'artifacts',
                projectId,
                appSessionId,
                '.provenance',
                lineageId,
                'versions',
                versionId,
                'execution.json'
              )
            : undefined
          const contentBlobId = contentBlobIdForVersion('artifact-version', versionId)

          this.options.writeBudgetOwner.assertAllocation(allocation, sizeBytes)

          // Reuse the scalar values from this insert only. Keep nested writes out
          // of the version passed to routing and mirror publication.
          const version = {
            id: versionId,
            artifactId: lineageId,
            versionNumber,
            filename: request.filename,
            basedOnVersionId,
            artifactRunId,
            writeOperationId,
            writeRequestChecksum,
            rootFrameId: assertSafeSegment(request.rootFrameId, 'root frame id'),
            agentFrameId: assertSafeSegment(request.agentFrameId, 'agent frame id'),
            messageBranchId: assertSafeSegment(request.messageBranchId, 'message branch id'),
            runtimeSegmentId:
              request.runtimeSegmentId === null
                ? null
                : assertSafeSegment(request.runtimeSegmentId, 'runtime segment id'),
            promptMessageId:
              request.promptMessageId === null
                ? null
                : assertSafeSegment(request.promptMessageId, 'prompt message id'),
            notebookSessionId: prepared.notebookSessionId,
            producerRunId: prepared.producerRunId,
            producerRunIndex: prepared.producerRunIndex,
            state: 'staging',
            contentBlobId,
            contentStorageKey,
            evidenceStorageKey,
            contentType: request.contentType,
            sizeBytes: BigInt(sizeBytes),
            checksum,
            evidenceJson: prepared.evidence.json,
            evidenceChecksum: prepared.evidence.checksum,
            evidenceSchemaVersion: 1,
            executionSnapshotJson: prepared.execution?.json,
            executionSnapshotChecksum: prepared.execution?.checksum,
            executionSnapshotStorageKey,
            executionSnapshotSchemaVersion: prepared.execution?.json ? 2 : undefined,
            createdAt
          }
          const stored = await transaction.artifactVersion.create({
            data: {
              ...version,
              ...(prepared.inputs ? { inputs: prepared.inputs } : {}),
              ...(literatureManifest
                ? {
                    literatureManifest: {
                      create: {
                        schemaVersion: literatureManifest.schemaVersion,
                        styleId: literatureManifest.styleId,
                        locale: literatureManifest.locale,
                        manifestJson: literatureManifest.manifestJson,
                        checksum: literatureManifest.checksum,
                        createdAt
                      }
                    }
                  }
                : {})
            },
            // Read database defaults and nullable values, and independently
            // check the stored checksums against the freshly prepared mirrors.
            select: {
              originKind: true,
              managedVisibleAt: true,
              updatedAt: true,
              producerRunId: true,
              contentType: true,
              executionSnapshotStorageKey: true,
              evidenceChecksum: true,
              executionSnapshotChecksum: true
            }
          })
          const persisted = requireGeneratedArtifactVersion({
            ...version,
            ...stored,
            executionSnapshotJson: version.executionSnapshotJson ?? null
          })
          return {
            persisted,
            prepared,
            lineageFilename: allocation.lineageFilename ?? request.filename
          }
        })
      )
      stagingRowPersisted = true

      checkMirrorCancellation(signal)
      const registerMirrors = await this.options.mirrors.stage(
        persisted,
        prepared,
        stagingDirectory,
        !!deferNotebookMirrors,
        signal
      )
      const finalContentPath = join(
        this.options.storageRoot,
        ...persisted.contentStorageKey.split('/')
      )
      const finalDirectory = dirname(finalContentPath)
      const versionsDirectory = dirname(finalDirectory)
      const firstVersion = persisted.versionNumber === 1
      if (firstVersion) await mkdir(versionsDirectory, { recursive: true })
      await this.options.durability.syncDirectory(stagingDirectory)
      checkMirrorCancellation(signal)
      try {
        await rename(stagingDirectory, finalDirectory)
      } catch (error) {
        // Later versions normally share an existing directory. An earlier
        // allocation may still be staging, or its directory may be missing.
        if (firstVersion || (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        if (!(await lstat(stagingDirectory)).isDirectory()) throw error
        await mkdir(versionsDirectory, { recursive: true })
        checkMirrorCancellation(signal)
        await rename(stagingDirectory, finalDirectory)
      }
      await this.options.durability.syncDirectory(versionsDirectory)

      await publishCompatibilityRouting(persisted, {
        allowRoutingReplacement: true,
        signal,
        pendingDigest:
          writtenFile && pendingStat.size === BigInt(sizeBytes)
            ? { stats: pendingStat, checksum }
            : undefined
      })
      const commit = client.$transaction(async (transaction) => {
        const contentBlobId =
          persisted.contentBlobId ?? contentBlobIdForVersion('artifact-version', persisted.id)
        const { hasPdfDocument } = await publishVerifiedContentBlob(transaction, {
          id: contentBlobId,
          storageKey: persisted.contentStorageKey,
          checksum: persisted.checksum,
          sizeBytes: persisted.sizeBytes,
          contentType: persisted.contentType,
          createdAt: persisted.createdAt
        })
        if (hasPdfDocument)
          await bindManagedPdfVersion(transaction, 'artifact-version', persisted.id)
        if (previousLineageFilename !== request.filename) {
          await transaction.artifactLineage.update({
            where: { id: persisted.artifactId },
            data: { filename: request.filename },
            select: { id: true }
          })
        }
        // The staging payloads have already been validated for the mirrors.
        // Skip returning them from SQLite only for the same Notebook revision.
        if (producer.state === 'available' && producer.kind === 'notebook') {
          const updated = await transaction.artifactVersion.updateMany({
            where: {
              id: persisted.id,
              state: 'staging',
              updatedAt: persisted.updatedAt,
              evidenceChecksum: persisted.evidenceChecksum,
              executionSnapshotChecksum: persisted.executionSnapshotChecksum
            },
            data: { state: 'pending' }
          })
          if (updated.count === 1) {
            return {
              version: { ...persisted, state: 'pending' },
              snapshot: { environmentName: producer.environmentName }
            }
          }
        }
        return {
          version: requireGeneratedArtifactVersion(
            await transaction.artifactVersion.update({
              where: { id: persisted.id },
              data: { state: 'pending' }
            })
          )
        }
      })
      registerMirrors?.(finalDirectory, commit)
      const finalized = await commit
      versionCommitted = true
      return await this.options.projectVersionFile(
        finalized.version,
        projectId,
        appSessionId,
        finalized.snapshot
      )
    } catch (error) {
      // Once SQLite owns the staging row, its copied bytes are recovery state for an idempotent
      // transport retry. Removing them here would force a retry to reread a mutable pending source.
      if (!stagingRowPersisted) {
        await rm(stagingDirectory, { recursive: true, force: true })
        throw error
      }
      throw new Error(
        `Artifact Version ${versionId}: ${artifactFailureDiagnostic(error)}. ` +
          (versionCommitted
            ? 'The Version was committed as pending before the response failed. It is not yet a finalized Artifact available through Host discovery; do not assume the write was rolled back or repeat it to recover this response.'
            : 'A staging record and recovery copy were saved, but this write did not confirm a readable Version. Do not treat it as a completed Artifact or edit provenance metadata.'),
        { cause: error }
      )
    }
  }
}

export { ArtifactProvenanceVersionWriter, normalizeArtifactFilename }
export type {
  CompatibilityRoutingPublicationOptions,
  CompatibilityRoutingVersion,
  PersistedVersionFileRecord,
  PublishCompatibilityRouting,
  StagingArtifactVersionRecord
}
