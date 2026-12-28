import { lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import type {
  ArtifactFile,
  ListPendingRunArtifactsRequest,
  MovePendingRunArtifactsRequest,
  WritePendingArtifactFileRequest
} from '../../shared/artifacts'
import {
  claimPendingStagingSuffix,
  hasRecentImport,
  recentImportForReplay,
  runPendingFileTransaction,
  sweepPendingStagingDebris
} from './pending-file-transaction'
import { parseArtifactRunFinalizationMarker } from './run-marker-codec'
import {
  METADATA_DIR,
  PENDING_DIR,
  RUNS_DIR,
  SAFE_SEGMENT_PATTERN,
  normalizeArtifactFilename
} from './storage-layout'
import type {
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
} from './publication-types'
import type {
  PendingFileDigest,
  PendingFileOperation,
  PendingFileTransactionRequest,
  VerifiedPendingPublication
} from './pending-file-contract'
import {
  assertDiskReserve,
  canReuseFileDigest,
  copyFileWithinBudget,
  digestFileWithinBudget
} from '../bounded-file-io'
import { LOCAL_RESOURCE_BUDGETS } from '../resource-budget'
import { availableBytes } from '../storage/usage'

class ArtifactCompatibilityScanIncompleteError extends Error {
  constructor(cause: unknown) {
    super('Artifact compatibility storage could not be scanned completely.', { cause })
    this.name = 'ArtifactCompatibilityScanIncompleteError'
  }
}

class ArtifactPublicationOwner {
  private readonly pendingFileWrites = new Map<string, Promise<void>>()

  constructor(private readonly storage: ArtifactPublicationStorage) {}

  async writePendingFile(
    request: WritePendingArtifactFileRequest,
    options: PendingFileTransactionOptions = {}
  ): Promise<ArtifactFile> {
    const { projectId, sessionId, runId, mimeType, kind } = request
    // Only standalone writes need a full file projection. Keep its stat inside rollback scope.
    return this.withPendingFileTransaction(request, options, (file) =>
      this.storage.createArtifactFile({
        projectId,
        sessionId,
        runId,
        filename: file.name,
        filePath: file.path,
        mimeType,
        metadata: { kind }
      })
    )
  }

  async ensurePendingVersionRouting(request: PendingArtifactVersionRoutingRequest): Promise<void> {
    const normalized = this.normalizeRoutingRequest(request)
    await this.withPendingFileWriteLock(this.writeKey(normalized), () =>
      this.publishPendingVersionRoutingLocked(normalized)
    )
  }

  private normalizeRoutingRequest(
    request: PendingArtifactVersionRoutingRequest
  ): PendingArtifactVersionRoutingRequest {
    const runId = this.storage.assertSafePathSegment(request.runId)
    const artifactRunId = this.storage.assertSafePathSegment(request.routing.artifactRunId)
    if (artifactRunId !== runId) throw new Error('Artifact routing run identity mismatch.')
    if (!Number.isSafeInteger(request.routing.versionNumber) || request.routing.versionNumber < 1) {
      throw new Error('Artifact routing version number is invalid.')
    }
    if (!/^[a-f0-9]{64}$/.test(request.routing.checksum)) {
      throw new Error('Artifact routing checksum is invalid.')
    }
    return {
      ...request,
      projectId: this.storage.assertSafePathSegment(request.projectId),
      sessionId: this.storage.assertSafePathSegment(request.sessionId),
      runId,
      filename: this.storage.assertSafeFilename(request.filename),
      routing: {
        ...request.routing,
        artifactId: this.storage.assertSafePathSegment(request.routing.artifactId),
        versionId: this.storage.assertSafePathSegment(request.routing.versionId),
        artifactRunId
      }
    }
  }

  private async publishPendingVersionRoutingLocked(
    input: PendingArtifactVersionRoutingRequest,
    pendingDigest?: PendingFileDigest
  ): Promise<void> {
    const request = this.normalizeRoutingRequest(input)
    const { projectId, sessionId, runId, routing } = request
    const directory = this.storage.getPendingRunDir(projectId, sessionId, runId)
    const limit = LOCAL_RESOURCE_BUDGETS.artifactFileBytes
    let parentStats: VerifiedPendingPublication['parentStats']
    const filename = await this.storage.resolveArtifactFilename(
      directory,
      request.filename,
      !!pendingDigest || hasRecentImport(this.storage, join(directory, request.filename)),
      pendingDigest && !request.allowRoutingReplacement
        ? (stats) => {
            parentStats = stats
          }
        : undefined
    )
    const filePath = join(directory, filename)
    const metadataDirectory = join(directory, METADATA_DIR)
    // A retry can spend a long time verifying a large file. Read the route
    // after that pass so a repair decision uses the current metadata.
    const replay = request.replaceUnroutedBytes && !request.allowRoutingReplacement
    const readRoute = async (
      observed?: ArtifactMetadata
    ): Promise<{
      existing: ArtifactMetadata
      existingRouting: PendingArtifactVersionRouting | undefined
    }> => {
      // An unchanged payload keeps its old route until the fresh version replaces
      // it atomically. As with a full import, inherit no metadata from that route.
      if (pendingDigest && request.allowRoutingReplacement) {
        return { existing: {}, existingRouting: undefined }
      }
      const existing = observed ?? (await this.storage.readArtifactMetadata(directory, filename))
      const existingRouting = this.storage.toPendingRouting(existing)
      if (
        existingRouting &&
        !request.allowRoutingReplacement &&
        (existingRouting.artifactId !== routing.artifactId ||
          existingRouting.versionId !== routing.versionId ||
          existingRouting.versionNumber !== routing.versionNumber ||
          existingRouting.artifactRunId !== routing.artifactRunId ||
          existingRouting.checksum !== routing.checksum)
      ) {
        throw new Error('Artifact pending routing conflicts with an existing Version.')
      }
      return { existing, existingRouting }
    }
    const prior = replay ? undefined : await readRoute()
    let checksum: string | undefined
    let publication: VerifiedPendingPublication | undefined
    try {
      request.signal?.throwIfAborted()
      const candidate =
        pendingDigest ??
        (replay ? recentImportForReplay(this.storage, filePath, routing.checksum) : undefined)
      if (
        candidate &&
        candidate.stats.size <= limit &&
        canReuseFileDigest(candidate.stats, await lstat(filePath, { bigint: true }))
      ) {
        checksum = candidate.checksum
        if (pendingDigest)
          publication = { reusedPayload: !!request.allowRoutingReplacement, parentStats }
      } else {
        const sizeHint = pendingDigest ? Number(pendingDigest.stats.size) : request.sizeHint
        checksum = (await digestFileWithinBudget(filePath, limit, request.signal, sizeHint))
          .checksum
      }
    } catch (error) {
      if (!this.storage.isMissingFileError(error)) throw error
    }
    const verifiedReplay =
      replay && checksum === routing.checksum
        ? await this.storage.readReplayMetadata(directory, filename)
        : undefined
    const { existing, existingRouting } = prior ?? (await readRoute(verifiedReplay?.metadata))
    const mimeType = routing.mimeType ?? existing.mimeType
    if (checksum !== routing.checksum) {
      // Missing bytes can be restored even for a routed version. Conflicting
      // bytes may only be replaced when no version already owns them.
      if (checksum !== undefined && (existingRouting || !request.replaceUnroutedBytes)) {
        throw new Error('Artifact pending bytes conflict with Version routing.')
      }
      await mkdir(metadataDirectory, { recursive: true })
      const staging = claimPendingStagingSuffix()
      const temporaryPath = join(metadataDirectory, staging.name('tmp'))
      let published = false
      try {
        const freeBytes = await availableBytes(directory)
        const source = await stat(request.sourcePath)
        assertDiskReserve(freeBytes, source.size, LOCAL_RESOURCE_BUDGETS.diskReserveBytes)
        const copied = await copyFileWithinBudget(
          request.sourcePath,
          temporaryPath,
          LOCAL_RESOURCE_BUDGETS.artifactFileBytes,
          request.signal,
          undefined,
          undefined,
          source
        )
        if (copied.checksum !== routing.checksum) {
          throw new Error('Artifact routing source checksum mismatch.')
        }
        await this.storage.durability.syncFile(temporaryPath)
        await rename(temporaryPath, filePath)
        published = true
        // The route writer syncs the restored entry before publishing its metadata.
        publication = undefined
      } finally {
        if (!published) await rm(temporaryPath, { force: true }).catch(() => undefined)
        staging.release()
      }
    } else if (verifiedReplay?.regularFile && existingRouting && existing.mimeType === mimeType) {
      // Finish a possibly interrupted directory sync without replacing the sidecar.
      await this.storage.syncReplayedMetadataDirectory(metadataDirectory)
      return
    }
    await this.storage.writeArtifactMetadata(
      directory,
      filename,
      { ...routing, mimeType, kind: existing.kind },
      publication
    )
  }

  async findPendingVersionRouting(request: {
    projectId: string
    artifactId: string
    versionId: string
  }): Promise<PendingArtifactVersionRoute | undefined> {
    const projectId = this.storage.assertSafePathSegment(request.projectId)
    const artifactId = this.storage.assertSafePathSegment(request.artifactId)
    const versionId = this.storage.assertSafePathSegment(request.versionId)
    const matches: PendingArtifactVersionRoute[] = []
    try {
      const projectDirectory = this.storage.getProjectArtifactDir(projectId)
      for (const storageSessionId of await this.storage.readSubdirectoryNames(projectDirectory)) {
        if (!SAFE_SEGMENT_PATTERN.test(storageSessionId)) continue
        const pendingRoot = join(projectDirectory, storageSessionId, PENDING_DIR)
        for (const runId of await this.storage.readSubdirectoryNames(pendingRoot)) {
          if (!this.storage.isPendingArtifactRunDirectory(runId)) continue
          const runDirectory = join(pendingRoot, runId)
          for (const entry of await this.storage.readFileEntries(runDirectory)) {
            const routing = this.storage.toPendingRouting(
              await this.storage.readArtifactMetadata(runDirectory, entry.name)
            )
            if (
              !routing ||
              routing.artifactId !== artifactId ||
              routing.versionId !== versionId ||
              routing.artifactRunId !== runId
            ) {
              continue
            }
            const path = join(runDirectory, entry.name)
            if (
              (await digestFileWithinBudget(path, LOCAL_RESOURCE_BUDGETS.artifactFileBytes))
                .checksum !== routing.checksum
            ) {
              continue
            }
            matches.push({ ...routing, storageSessionId, filename: entry.name, path })
          }
        }
      }
    } catch (error) {
      throw new ArtifactCompatibilityScanIncompleteError(error)
    }
    if (matches.length > 1) {
      throw new Error('Artifact pending routing is ambiguous across compatibility storage.')
    }
    return matches[0]
  }

  async findPendingFileForRun(request: {
    projectId: string
    runId: string
    filename: string
    checksum: string
  }): Promise<{ storageSessionId: string; path: string } | undefined> {
    const projectId = this.storage.assertSafePathSegment(request.projectId)
    const runId = this.storage.assertSafePathSegment(request.runId)
    const filename = this.storage.assertSafeFilename(request.filename)
    const projectDirectory = this.storage.getProjectArtifactDir(projectId)
    const matches: Array<{ storageSessionId: string; path: string }> = []
    try {
      for (const storageSessionId of await this.storage.readSubdirectoryNames(projectDirectory)) {
        if (!SAFE_SEGMENT_PATTERN.test(storageSessionId)) continue
        const path = join(projectDirectory, storageSessionId, PENDING_DIR, runId, filename)
        try {
          if (
            (await digestFileWithinBudget(path, LOCAL_RESOURCE_BUDGETS.artifactFileBytes))
              .checksum === request.checksum
          ) {
            matches.push({ storageSessionId, path })
          }
        } catch (error) {
          if (!this.storage.isMissingFileError(error)) throw error
        }
      }
    } catch (error) {
      throw new ArtifactCompatibilityScanIncompleteError(error)
    }
    if (matches.length > 1) {
      throw new Error('Artifact pending file owner is ambiguous across compatibility storage.')
    }
    return matches[0]
  }

  async withPendingFileTransaction<Result>(
    request: PendingFileTransactionRequest,
    options: PendingFileTransactionOptions,
    operation: PendingFileOperation<Result, PendingArtifactVersionRouting>
  ): Promise<Result> {
    const normalized = {
      ...request,
      projectId: this.storage.assertSafePathSegment(request.projectId),
      sessionId: this.storage.assertSafePathSegment(request.sessionId),
      runId: this.storage.assertSafePathSegment(request.runId),
      filename: this.storage.assertSafeFilename(request.filename)
    }
    return this.withPendingFileWriteLock(this.writeKey(normalized), async () => {
      // Resolve after acquiring the alias lock: an earlier writer may have created the entry.
      const directory = this.storage.getPendingRunDir(
        normalized.projectId,
        normalized.sessionId,
        normalized.runId
      )
      const filename = await this.storage.resolveArtifactFilename(
        directory,
        normalized.filename,
        hasRecentImport(this.storage, join(directory, normalized.filename))
      )
      const storedRequest = { ...normalized, filename }
      return runPendingFileTransaction<Result, PendingArtifactVersionRouting>({
        request: storedRequest,
        writeOptions: options,
        storage: this.storage,
        publishRouting: (routing, sourcePath, pendingDigest, reusePayload) =>
          this.publishPendingVersionRoutingLocked(
            {
              ...storedRequest,
              sourcePath,
              routing,
              allowRoutingReplacement: reusePayload && !!pendingDigest,
              signal: options.signal
            },
            pendingDigest
          ),
        operation
      })
    })
  }

  private writeKey(request: {
    projectId: string
    sessionId: string
    runId: string
    filename: string
  }): string {
    // Windows native aliases can differ beyond case folding. Serialize the run so an alias
    // cannot look absent while another transaction has moved its body into a backup.
    // Storage keys continue to use their physical spelling on every platform.
    const filename = process.platform === 'win32' ? '' : normalizeArtifactFilename(request.filename)
    return `${request.projectId}\0${request.sessionId}\0${request.runId}\0${filename}`
  }

  private async withPendingFileWriteLock<Result>(
    key: string,
    operation: () => Promise<Result>
  ): Promise<Result> {
    const previous = this.pendingFileWrites.get(key) ?? Promise.resolve()
    let release = (): void => undefined
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent
    })
    const tail = previous.then(() => current)
    this.pendingFileWrites.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.pendingFileWrites.get(key) === tail) this.pendingFileWrites.delete(key)
    }
  }

  async finalizeRunArtifacts(request: MovePendingRunArtifactsRequest): Promise<ArtifactFile[]> {
    const projectId = this.storage.assertSafePathSegment(request.projectId)
    const sessionId = this.storage.assertSafePathSegment(request.sessionId)
    const sourceSessionId = this.storage.assertSafePathSegment(
      request.sourceSessionId ?? request.sessionId
    )
    const runId = this.storage.assertSafePathSegment(request.runId)
    const messageId = this.storage.assertSafePathSegment(request.messageId)
    const artifactVersionIds = request.artifactVersionIds
      ? this.storage.normalizeArtifactVersionIds(request.artifactVersionIds)
      : undefined
    const pendingDir = this.storage.getPendingRunDir(projectId, sourceSessionId, runId)
    const messageDir = this.storage.getMessageDir(projectId, sessionId, messageId)
    // Finalization runs under the Session mutation barrier, so dead staging debris can be resolved
    // here: restorable backups return under their artifact name before entries are read.
    const debris = await sweepPendingStagingDebris({
      directory: pendingDir,
      metadataDirectory: join(pendingDir, METADATA_DIR),
      getArtifactMetadataPath: this.storage.getArtifactMetadataPath,
      restore: {
        withFileLock: (filename, operation) =>
          this.withPendingFileWriteLock(
            this.writeKey({ projectId, sessionId: sourceSessionId, runId, filename }),
            operation
          ),
        conflictDirectories: [messageDir]
      }
    })
    const entries = await this.storage.readFileEntries(pendingDir)
    await this.writeRunMarker(projectId, sourceSessionId, runId, {
      sessionId,
      messageId,
      ...(artifactVersionIds ? { artifactVersionIds } : {}),
      ...(request.provenanceContext ? { provenanceContext: request.provenanceContext } : {})
    })
    const created = entries.length ? await mkdir(messageDir, { recursive: true }) : undefined
    if (entries.length || debris.retainedMetadataFiles.length) {
      await mkdir(join(messageDir, METADATA_DIR), { recursive: true })
    }
    // Carry unresolved backups before any artifact moves. A replay must never see a backup whose
    // artifact name looks absent only because an earlier attempt already moved the replacement.
    for (const name of debris.retainedMetadataFiles) {
      await rename(join(pendingDir, METADATA_DIR, name), join(messageDir, METADATA_DIR, name))
    }
    for (const entry of entries) {
      await rename(join(pendingDir, entry.name), join(messageDir, entry.name))
      await this.storage.moveArtifactMetadata(pendingDir, messageDir, entry.name)
    }
    // Recovery requires both previously moved bytes and a possible sidecar.
    // The sweep observed the pending metadata under the same mutation barrier.
    if (!created && debris.hadMetadataEntries) {
      await this.storage.recoverMovedArtifactMetadata(
        pendingDir,
        messageDir,
        new Set(entries.map(({ name }) => name))
      )
    }
    await rm(pendingDir, { recursive: true, force: true })
    return this.storage.listMessageFiles({ projectId, sessionId, messageId })
  }

  async prepareRunFinalization(request: PrepareArtifactRunFinalizationRequest): Promise<void> {
    const safe = this.storage.assertSafePathSegment
    const artifactVersionIds = request.artifactVersionIds
      ? this.storage.normalizeArtifactVersionIds(request.artifactVersionIds)
      : undefined
    await this.writeRunMarker(
      safe(request.projectId),
      safe(request.sourceSessionId),
      safe(request.runId),
      {
        sessionId: safe(request.sessionId),
        ...(artifactVersionIds ? { artifactVersionIds } : {}),
        provenanceContext: {
          rootFrameId: safe(request.provenanceContext.rootFrameId),
          agentFrameId: safe(request.provenanceContext.agentFrameId),
          messageBranchId: safe(request.provenanceContext.messageBranchId),
          runtimeSegmentId: safe(request.provenanceContext.runtimeSegmentId),
          promptMessageId: safe(request.provenanceContext.promptMessageId)
        }
      }
    )
  }

  async listPendingRunFiles(
    request: ListPendingRunArtifactsRequest,
    include?: (name: string) => boolean
  ): Promise<ArtifactFile[]> {
    const projectId = this.storage.assertSafePathSegment(request.projectId)
    const sessionId = this.storage.assertSafePathSegment(request.sessionId)
    const runId = this.storage.assertSafePathSegment(request.runId)
    const pendingDir = this.storage.getPendingRunDir(projectId, sessionId, runId)
    return Promise.all(
      (await this.storage.readFileEntries(pendingDir, include)).map(async (entry) =>
        this.storage.createArtifactFile({
          projectId,
          sessionId,
          runId,
          filename: entry.name,
          filePath: join(pendingDir, entry.name),
          metadata: await this.storage.readArtifactMetadata(pendingDir, entry.name)
        })
      )
    )
  }

  // Quota checks only need sizes and whether a route already owns each file.
  async listPendingRunBudgetFiles(request: {
    projectId: string
    sessionId: string
    runId: string
  }): Promise<
    Array<{ name: string; size: () => Promise<number>; isVersioned: () => Promise<boolean> }>
  > {
    const projectId = this.storage.assertSafePathSegment(request.projectId)
    const sessionId = this.storage.assertSafePathSegment(request.sessionId)
    const runId = this.storage.assertSafePathSegment(request.runId)
    const directory = this.storage.getPendingRunDir(projectId, sessionId, runId)
    const isVersioned = this.storage.createBudgetRouteReader()
    return (await this.storage.readFileEntries(directory)).map(({ name }) => ({
      name,
      size: async () => (await stat(join(directory, name))).size,
      isVersioned: () => isVersioned(directory, name)
    }))
  }

  async reconcilePendingArtifactPaths(request: {
    projectId: string
    sessionId: string
    messageId: string
    pendingPaths: string[]
  }): Promise<ArtifactFile[]> {
    const runs = new Map<string, { artifactSessionId: string; runId: string }>()
    for (const pendingPath of request.pendingPaths) {
      const parsed = this.parsePendingPath(pendingPath)
      if (parsed) runs.set(`${parsed.artifactSessionId}/${parsed.runId}`, parsed)
    }
    for (const { artifactSessionId, runId } of runs.values()) {
      await this.finalizeRunArtifacts({
        projectId: request.projectId,
        sessionId: request.sessionId,
        sourceSessionId: artifactSessionId,
        runId,
        messageId: request.messageId
      })
    }
    return this.storage.listMessageFiles(request)
  }

  private parsePendingPath(path: string): { artifactSessionId: string; runId: string } | undefined {
    if (typeof path !== 'string' || path.length === 0) return undefined
    const runDir = dirname(path)
    const runId = basename(runDir)
    const pendingDir = dirname(runDir)
    const artifactSessionId = basename(dirname(pendingDir))
    return basename(pendingDir) === PENDING_DIR &&
      SAFE_SEGMENT_PATTERN.test(runId) &&
      SAFE_SEGMENT_PATTERN.test(artifactSessionId)
      ? { artifactSessionId, runId }
      : undefined
  }

  async listPendingRunPublications(
    projectIdValue: string
  ): Promise<PendingArtifactRunPublication[]> {
    const projectId = this.storage.assertSafePathSegment(projectIdValue)
    const projectDirectory = this.storage.getProjectArtifactDir(projectId)
    const publications: PendingArtifactRunPublication[] = []
    const observedRunIds = new Set<string>()
    try {
      for (const sourceSessionId of await this.storage.readSubdirectoryNames(projectDirectory)) {
        if (!SAFE_SEGMENT_PATTERN.test(sourceSessionId)) continue
        const pendingDirectory = join(projectDirectory, sourceSessionId, PENDING_DIR)
        for (const runId of await this.storage.readSubdirectoryNames(pendingDirectory)) {
          if (!this.storage.isPendingArtifactRunDirectory(runId)) {
            if (runId === 'executions') {
              await this.storage.cleanupLegacyExecutionHandoffs(join(pendingDirectory, runId))
            }
            continue
          }
          if (!SAFE_SEGMENT_PATTERN.test(runId)) continue
          const runDirectory = join(pendingDirectory, runId)
          const files = await this.storage.readFileEntries(runDirectory)
          // Drop dead temporary copies so crashed writes do not leak disk. Backups are left for
          // finalization: this scan can run while the caller holds a pending-file write lock.
          const debris = await sweepPendingStagingDebris({
            directory: runDirectory,
            metadataDirectory: join(runDirectory, METADATA_DIR),
            requireMetadataDirectory: files.length === 0,
            getArtifactMetadataPath: this.storage.getArtifactMetadataPath
          })
          if (
            files.length === 0 &&
            !debris.hadMetadataFiles &&
            !debris.retainedMetadataFiles.some((name) => name.endsWith('.journal'))
          )
            continue
          if (observedRunIds.has(runId)) {
            throw new Error(
              `Artifact pending publication run is ambiguous across compatibility storage: ${runId}`
            )
          }
          observedRunIds.add(runId)
          const markerResult = await this.readRunMarker(
            this.getRunMarkerPath(projectId, sourceSessionId, runId)
          )
          if (markerResult.present && !markerResult.marker) {
            throw new Error(`Artifact pending publication marker is corrupt: ${runId}`)
          }
          publications.push({
            sourceSessionId,
            runId,
            ...(markerResult.marker ? { marker: markerResult.marker } : {})
          })
        }
      }
    } catch (error) {
      throw new ArtifactCompatibilityScanIncompleteError(error)
    }
    return publications
  }

  async readRunMarkerForRecovery(markerPath: string): Promise<ArtifactRunMarkerReadResult> {
    return this.readRunMarker(markerPath)
  }

  async findRunFinalizationMarker(
    projectIdValue: string,
    runIdValue: string
  ): Promise<(ArtifactRunFinalizationMarker & { sourceSessionId: string }) | undefined> {
    const projectId = this.storage.assertSafePathSegment(projectIdValue)
    const runId = this.storage.assertSafePathSegment(runIdValue)
    const projectDirectory = this.storage.getProjectArtifactDir(projectId)
    const sessions = await readdir(projectDirectory, { withFileTypes: true }).catch((error) => {
      if (this.storage.isMissingFileError(error)) return []
      throw error
    })
    const matches: Array<ArtifactRunFinalizationMarker & { sourceSessionId: string }> = []
    for (const session of sessions) {
      if (!session.isDirectory() || !SAFE_SEGMENT_PATTERN.test(session.name)) continue
      const result = await this.readRunMarker(this.getRunMarkerPath(projectId, session.name, runId))
      if (!result.present) continue
      if (!result.marker) return undefined
      matches.push({ ...result.marker, sourceSessionId: session.name })
    }
    return matches.length === 1 ? matches[0] : undefined
  }

  private getRunMarkerPath(projectId: string, sourceSessionId: string, runId: string): string {
    return join(
      this.storage.getProjectArtifactDir(projectId),
      sourceSessionId,
      RUNS_DIR,
      `${runId}.json`
    )
  }

  private async writeRunMarker(
    projectId: string,
    sourceSessionId: string,
    runId: string,
    marker: ArtifactRunFinalizationMarker
  ): Promise<void> {
    const markerPath = this.getRunMarkerPath(projectId, sourceSessionId, runId)
    const temporaryPath = `${markerPath}.${Date.now()}-${randomUUID()}.tmp`
    let markerToWrite = marker
    try {
      const markerDirectory = dirname(markerPath)
      await mkdir(markerDirectory, { recursive: true })
      await this.storage.durability.syncDirectory(dirname(markerDirectory))
      const existing = await this.readRunMarker(markerPath)
      if (existing.present) {
        if (!existing.marker) throw new Error('Existing Artifact run marker is corrupt.')
        if (existing.marker.sessionId !== marker.sessionId) {
          throw new Error('Artifact run marker is already owned by a different message.')
        }
        if (
          existing.marker.messageId &&
          marker.messageId &&
          existing.marker.messageId !== marker.messageId
        ) {
          throw new Error('Artifact run marker is already owned by a different message.')
        }
        if (
          existing.marker.provenanceContext &&
          marker.provenanceContext &&
          JSON.stringify(existing.marker.provenanceContext) !==
            JSON.stringify(marker.provenanceContext)
        ) {
          throw new Error(
            'Artifact run marker Provenance context conflicts with an existing commit.'
          )
        }
        if (
          existing.marker.artifactVersionIds &&
          marker.artifactVersionIds &&
          JSON.stringify(existing.marker.artifactVersionIds) !==
            JSON.stringify(marker.artifactVersionIds)
        ) {
          throw new Error('Artifact run marker Version ids conflict with an existing commit.')
        }
        markerToWrite = {
          sessionId: marker.sessionId,
          ...(marker.messageId || existing.marker.messageId
            ? { messageId: marker.messageId ?? existing.marker.messageId }
            : {}),
          ...(marker.provenanceContext || existing.marker.provenanceContext
            ? { provenanceContext: marker.provenanceContext ?? existing.marker.provenanceContext }
            : {}),
          ...(marker.artifactVersionIds || existing.marker.artifactVersionIds
            ? {
                artifactVersionIds: marker.artifactVersionIds ?? existing.marker.artifactVersionIds
              }
            : {})
        }
        if (JSON.stringify(existing.marker) === JSON.stringify(markerToWrite)) {
          await this.storage.durability.syncFile(markerPath)
          await this.storage.durability.syncDirectory(markerDirectory)
          return
        }
      }
      const file = await open(temporaryPath, 'w')
      try {
        await file.writeFile(`${JSON.stringify(markerToWrite)}\n`, 'utf8')
        await this.storage.durability.syncFile(temporaryPath, file)
      } finally {
        await file.close()
      }
      await rename(temporaryPath, markerPath)
      await this.storage.durability.syncDirectory(markerDirectory)
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async readRunMarker(markerPath: string): Promise<ArtifactRunMarkerReadResult> {
    let raw: string
    try {
      raw = this.storage.durability.readMarkerFile
        ? await this.storage.durability.readMarkerFile(markerPath)
        : await readFile(markerPath, 'utf8')
    } catch (error) {
      if (this.storage.isMissingFileError(error)) return { present: false }
      throw error
    }
    try {
      return parseArtifactRunFinalizationMarker(
        JSON.parse(raw) as unknown,
        this.storage.normalizeArtifactVersionIds
      )
    } catch {
      return { present: true }
    }
  }
}

export { ArtifactCompatibilityScanIncompleteError, ArtifactPublicationOwner }
export type {
  ArtifactRunFinalizationMarker,
  PendingArtifactRunPublication,
  PendingArtifactVersionRoute,
  PendingArtifactVersionRouting,
  PendingArtifactVersionRoutingRequest,
  PendingFileTransactionOptions,
  PrepareArtifactRunFinalizationRequest
}
