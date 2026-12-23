import type { BigIntStats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat
} from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { ArtifactFile } from '../../shared/artifacts'
import type { FileDurability } from '@aipoch/durable-files'
import type { VerifiedPendingPublication } from './pending-file-contract'
import type {
  ArtifactMetadata,
  ArtifactPublicationStorage,
  PendingArtifactVersionRouting
} from './publication-types'
import {
  ARTIFACTS_DIR,
  normalizeArtifactFilename,
  CURRENT_RUN_FILE,
  METADATA_DIR,
  PENDING_DIR,
  SAFE_SEGMENT_PATTERN
} from './storage-layout'
import { canReuseFileDigest, canTrackFileDigest } from '../bounded-file-io'
import { claimPendingStagingSuffix, isPendingStagingName } from './pending-file-transaction'

type ArtifactStorageAccessDurability = FileDurability & {
  readMarkerFile?: (path: string) => Promise<string>
}

const MAX_BUDGET_ROUTES = 256
const LEGACY_EXECUTION_HANDOFF_DIR = 'executions'
const LEGACY_EXECUTION_HANDOFF_FILE_PATTERN = /^artifact-run-\d+-\d+\.json$/

const assertSafePathSegment = (segment: string): string => {
  if (typeof segment !== 'string') throw new Error('Invalid artifact path segment')
  if (!SAFE_SEGMENT_PATTERN.test(segment)) {
    throw new Error(`Invalid artifact path segment: ${segment}`)
  }
  return segment
}

const normalizeArtifactVersionIds = (versionIds: readonly string[]): string[] => {
  if (!Array.isArray(versionIds) || versionIds.length === 0) {
    throw new Error('Artifact run marker requires Artifact Version ids.')
  }
  const normalized = versionIds
    .map(assertSafePathSegment)
    .sort((left, right) => left.localeCompare(right))
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('Artifact run marker Artifact Version ids must be unique.')
  }
  return normalized
}

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127)
  })

const assertSafeFilename = (filename: string): string => {
  if (
    filename.length === 0 ||
    filename !== basename(filename) ||
    filename === '.' ||
    filename === '..' ||
    filename === METADATA_DIR ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes(':') ||
    hasControlCharacter(filename)
  ) {
    throw new Error(`Invalid artifact filename: ${filename}`)
  }
  return filename
}

const getArtifactMetadataPath = (directory: string, filename: string): string => {
  const encodedName = `${encodeURIComponent(filename)}.json`
  // Keep existing sidecars addressable. Percent encoding can make a valid Unicode filename
  // exceed the filesystem's 255-byte component limit. %sha256- cannot be produced by
  // encodeURIComponent, so hashed keys cannot alias legacy encoded filenames.
  const metadataName =
    encodedName.length <= 255
      ? encodedName
      : `%sha256-${createHash('sha256').update(filename).digest('hex')}.json`
  return join(directory, METADATA_DIR, metadataName)
}

const parseArtifactMetadata = (raw: string): ArtifactMetadata => {
  const metadata = JSON.parse(raw) as unknown
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return {}
  const value = metadata as Record<string, unknown>
  return {
    ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
    ...(typeof value.artifactId === 'string' ? { artifactId: value.artifactId } : {}),
    ...(typeof value.versionId === 'string' ? { versionId: value.versionId } : {}),
    ...(Number.isSafeInteger(value.versionNumber)
      ? { versionNumber: value.versionNumber as number }
      : {}),
    ...(typeof value.artifactRunId === 'string' ? { artifactRunId: value.artifactRunId } : {}),
    ...(typeof value.checksum === 'string' ? { checksum: value.checksum } : {}),
    ...(value.kind === 'plan' ? { kind: value.kind } : {})
  }
}

const getProjectArtifactDir = (storageRoot: string, projectId: string): string =>
  join(storageRoot, ARTIFACTS_DIR, assertSafePathSegment(projectId))

const getArtifactCurrentRunFilePath = (
  storageRoot: string,
  projectId: string,
  sessionId: string
): string =>
  join(
    getProjectArtifactDir(storageRoot, projectId),
    assertSafePathSegment(sessionId),
    PENDING_DIR,
    CURRENT_RUN_FILE
  )

const assertPathInsideArtifactRoot = (artifactRoot: string, filePath: string): void => {
  const relativePath = relative(artifactRoot, filePath)
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error('Artifact file is outside artifact storage.')
  }
  if (isAbsolute(relativePath)) throw new Error('Artifact file is outside artifact storage.')
}

const isPathInsideRoot = (root: string, filePath: string): boolean => {
  const relativePath = relative(root, filePath)
  return relativePath !== '' && relativePath !== '..' && !relativePath.startsWith(`..${sep}`)
    ? !isAbsolute(relativePath)
    : false
}

const importRootsError = (
  filePath: string,
  allowedImportRoots: string[],
  purpose: 'artifact' | 'literature' = 'artifact'
): Error => {
  if (purpose === 'literature') {
    return new Error(
      `Literature source file must be inside the current Notebook session or workspace. Allowed directories: ${allowedImportRoots.join(', ') || 'none configured'}. Select an existing file in an allowed directory.`
    )
  }
  const guidance =
    allowedImportRoots.length > 0
      ? ` Write the file under one of these directories and pass that path, or use inline content instead: ${allowedImportRoots.join(', ')}`
      : ' No import roots are configured; use inline content instead.'
  return new Error(
    `Artifact local source path is outside allowed artifact import roots (got "${filePath}").${guidance} For an external file, grant its folder access and pass an absolute path on this host.`
  )
}

const resolveOptionalAllowedImportFile = async (
  filePath: string,
  allowedImportRoots: string[],
  relativeBaseDirs: string[] = [],
  purpose: 'artifact' | 'literature' = 'artifact',
  grantedImportRoots: string[] = []
): Promise<{ path: string; stats: BigIntStats } | undefined> => {
  const externalRoots = purpose === 'artifact' && isAbsolute(filePath) ? grantedImportRoots : []
  if (allowedImportRoots.length === 0 && externalRoots.length === 0)
    throw importRootsError(filePath, allowedImportRoots, purpose)
  if (relativeBaseDirs.length === 0 && !isAbsolute(filePath)) {
    throw new Error(
      `Artifact local source path does not exist: "${filePath}". A relative path resolves against the notebook session data dir or the session workspace, but this turn carries neither — pass an absolute path to the already-saved file instead.`
    )
  }
  const candidates = isAbsolute(filePath)
    ? [resolve(filePath)]
    : relativeBaseDirs.map((baseDir) => resolve(baseDir, filePath))
  let resolvedFilePath: string | undefined
  for (const candidate of candidates) {
    try {
      resolvedFilePath = await realpath(candidate)
      break
    } catch (error) {
      if (!isMissingFileError(error)) throw error
    }
  }
  if (!resolvedFilePath) return undefined
  const resolvedRoots = (
    await Promise.all(
      allowedImportRoots.map(async (root) => {
        try {
          return await realpath(resolve(root))
        } catch (error) {
          if (isMissingFileError(error)) return undefined
          throw error
        }
      })
    )
  ).filter((root): root is string => typeof root === 'string')
  // Grants store the physical directory at grant time. Never rebind a grant whose directory
  // entry (or parent) has since become a symlink/junction to a different location.
  for (const root of externalRoots) {
    if (!isPathInsideRoot(resolve(root), resolvedFilePath)) continue
    try {
      const canonicalRoot = await realpath(root)
      if (relative(resolve(root), canonicalRoot) === '') resolvedRoots.push(canonicalRoot)
    } catch (error) {
      if (!isMissingFileError(error)) throw error
    }
  }
  if (!resolvedRoots.some((root) => isPathInsideRoot(root, resolvedFilePath))) {
    throw importRootsError(filePath, allowedImportRoots, purpose)
  }
  const stats = await stat(resolvedFilePath, { bigint: true })
  if (!stats.isFile()) {
    throw new Error(
      `${purpose === 'literature' ? 'Literature' : 'Artifact local'} source path is not a file.`
    )
  }
  return { path: resolvedFilePath, stats }
}

const resolveAllowedImportFile = async (
  ...args: Parameters<typeof resolveOptionalAllowedImportFile>
): Promise<{ path: string; stats: BigIntStats }> => {
  const file = await resolveOptionalAllowedImportFile(...args)
  if (!file) {
    const [filePath, , relativeBaseDirs = [], purpose] = args
    if (purpose === 'literature') {
      throw new Error(
        `Literature source file does not exist: "${filePath}". Select an existing file in the current Notebook session or workspace; relative paths resolve against: ${relativeBaseDirs.join(', ')}.`
      )
    }
    throw new Error(
      `Artifact local source path does not exist: "${filePath}". Save the file to disk (inside the notebook session workspace) before calling write_artifact_file, pass an absolute path to an already-saved file, or use inline content instead.`
    )
  }
  return file
}

const resolveAllowedImportFilePath = async (
  ...args: Parameters<typeof resolveAllowedImportFile>
): Promise<string> => (await resolveAllowedImportFile(...args)).path

type DirectoryObservation = { directory: string; stats: BigIntStats }

const observeDirectory = async (directory: string): Promise<DirectoryObservation | undefined> => {
  if (process.platform === 'win32') return undefined
  const stats = await lstat(directory, { bigint: true }).catch(() => undefined)
  return stats?.isDirectory() && stats.ino !== 0n && stats.ctimeNs % 1_000_000n !== 0n
    ? { directory, stats }
    : undefined
}

const sameDirectoryVersion = (
  before: DirectoryObservation,
  current: DirectoryObservation
): boolean =>
  before.directory === current.directory &&
  current.stats.dev === before.stats.dev &&
  current.stats.ino === before.stats.ino &&
  current.stats.nlink === before.stats.nlink &&
  current.stats.size === before.stats.size &&
  current.stats.mtimeNs === before.stats.mtimeNs &&
  current.stats.ctimeNs === before.stats.ctimeNs

async function syncDirectoryIfChanged(
  durability: FileDurability,
  directory: string,
  previous?: DirectoryObservation
): Promise<DirectoryObservation | undefined> {
  // Observe before the barrier so a later mutation cannot inherit it.
  const current = await observeDirectory(directory)
  if (current && previous && sameDirectoryVersion(previous, current)) return previous

  await durability.syncDirectory(directory)
  return current
}

class ArtifactStorageAccess {
  private readonly versionedRoutes = new Map<string, BigIntStats>()
  private syncedParent?: DirectoryObservation
  private syncedReplay?: DirectoryObservation
  private replayRoute?: { path: string; stats: BigIntStats; metadata: ArtifactMetadata }

  constructor(
    readonly storageRoot: string,
    readonly durability: ArtifactStorageAccessDurability
  ) {}

  getProjectArtifactDir(projectId: string): string {
    return getProjectArtifactDir(this.storageRoot, projectId)
  }

  getPendingRunDir(projectId: string, sessionId: string, runId: string): string {
    return join(this.getProjectArtifactDir(projectId), sessionId, PENDING_DIR, runId)
  }

  getMessageDir(projectId: string, sessionId: string, messageId: string): string {
    return join(this.getProjectArtifactDir(projectId), sessionId, messageId)
  }

  async resolveArtifactFilename(
    directory: string,
    filename: string,
    expectExisting = false,
    observeParent?: (stats: BigIntStats) => void
  ): Promise<string> {
    try {
      if (expectExisting && process.platform !== 'win32') {
        const current = await observeDirectory(directory)
        if (current) observeParent?.(current.stats)
        const files = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
          if (isMissingFileError(error)) return undefined
          throw error
        })
        const exact = files?.find((entry) => entry.name === filename)
        if (exact) {
          if (!exact.isFile()) throw new Error('Artifact filename alias is unsupported.')
          return filename
        }
        if (files)
          return this.resolveAlias(
            directory,
            filename,
            files.map((e) => e.name)
          )
      }
      return await this.resolveAlias(directory, filename, await readdir(directory))
    } catch (error) {
      if (isMissingFileError(error)) return filename
      throw error
    }
  }

  private async resolveAlias(
    directory: string,
    filename: string,
    entries: string[]
  ): Promise<string> {
    if (entries.includes(filename)) {
      const exact = await lstat(join(directory, filename), { bigint: true })
      if (!exact.isFile()) throw new Error('Artifact filename alias is unsupported.')
      return filename
    }
    const requested = await lstat(join(directory, filename), { bigint: true })
    // Do not retarget a symlink entry to the name of the file it references.
    if (!requested.isFile()) return filename
    const identity = normalizeArtifactFilename(filename)
    const matches: string[] = []
    for (const entry of entries) {
      if (normalizeArtifactFilename(entry) !== identity) continue
      const candidate = await lstat(join(directory, entry), { bigint: true })
      // Folding only selects candidates; the filesystem decides whether they are aliases.
      if (candidate.isFile() && candidate.dev === requested.dev && candidate.ino === requested.ino)
        matches.push(entry)
    }
    if (matches.length > 1) throw new Error('Artifact filename alias is ambiguous.')
    // An existing native alias (for example an 8.3 name) must not create a second sidecar.
    if (matches.length === 0) throw new Error('Artifact filename alias is unsupported.')
    return matches[0]
  }

  async renameIfPresent(sourcePath: string, targetPath: string): Promise<boolean> {
    try {
      await rename(sourcePath, targetPath)
      if (this.syncedParent?.directory === dirname(sourcePath)) this.syncedParent = undefined
      return true
    } catch (error) {
      if (isMissingFileError(error)) return false
      throw error
    }
  }

  async readSubdirectoryNames(directory: string): Promise<string[]> {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch (error) {
      if (isMissingFileError(error)) return []
      throw error
    }
  }

  async readFileEntries(
    directory: string,
    include?: (name: string) => boolean
  ): Promise<Array<{ name: string }>> {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      const isMetadataDirectory = basename(directory) === METADATA_DIR
      return entries
        .filter(
          (entry) =>
            entry.isFile() &&
            (!isMetadataDirectory || !isPendingStagingName(entry.name)) &&
            (!include || include(entry.name))
        )
        .map((entry) => ({ name: entry.name }))
        .sort((left, right) => left.name.localeCompare(right.name))
    } catch (error) {
      if (isMissingFileError(error)) return []
      throw error
    }
  }

  isPendingArtifactRunDirectory(name: string): boolean {
    return name !== LEGACY_EXECUTION_HANDOFF_DIR && SAFE_SEGMENT_PATTERN.test(name)
  }

  async cleanupLegacyExecutionHandoffs(directory: string): Promise<void> {
    for (const entry of await this.readFileEntries(directory)) {
      if (!LEGACY_EXECUTION_HANDOFF_FILE_PATTERN.test(entry.name)) continue
      const path = join(directory, entry.name)
      let value: unknown
      try {
        value = JSON.parse(await readFile(path, 'utf8'))
      } catch {
        continue
      }
      if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        Object.keys(value).length !== 0
      ) {
        continue
      }
      await rm(path, { force: true })
    }
    await rmdir(directory).catch((error: unknown) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        ((error as { code?: unknown }).code === 'ENOENT' ||
          (error as { code?: unknown }).code === 'ENOTEMPTY')
      ) {
        return
      }
      throw error
    })
  }

  private async syncPendingParent(
    directory: string,
    publication?: VerifiedPendingPublication
  ): Promise<void> {
    // Only an in-place, verified import can leave the parent untouched.
    const previous = publication?.reusedPayload ? this.syncedParent : undefined
    this.syncedParent = undefined
    if (!publication) return this.durability.syncDirectory(directory)
    // Fresh payloads always need the barrier. Only remember the observation
    // after success. A later reuse still has to match the live directory.
    if (!publication.reusedPayload && publication.parentStats) {
      await this.durability.syncDirectory(directory)
      this.syncedParent = { directory, stats: publication.parentStats }
      return
    }
    this.syncedParent = await syncDirectoryIfChanged(this.durability, directory, previous)
  }

  async syncReplayedMetadataDirectory(directory: string): Promise<void> {
    // A replay can finish an interrupted rename. Trust only a successful
    // barrier from a previous replay, never the presence of a valid route.
    const previous = this.syncedReplay
    this.syncedReplay = undefined
    this.syncedReplay = await syncDirectoryIfChanged(this.durability, directory, previous)
  }

  async writeArtifactMetadata(
    directory: string,
    filename: string,
    metadata: ArtifactMetadata,
    publication?: VerifiedPendingPublication
  ): Promise<void> {
    if (Object.values(metadata).every((value) => value === undefined)) return
    await this.syncPendingParent(directory, publication)
    await this.publishMetadata(directory, filename, metadata)
  }

  private async publishMetadata(
    directory: string,
    filename: string,
    metadata: ArtifactMetadata
  ): Promise<void> {
    const metadataDirectory = join(directory, METADATA_DIR)
    const path = getArtifactMetadataPath(directory, filename)
    const staging = claimPendingStagingSuffix()
    const temporaryPath = join(metadataDirectory, staging.name('tmp'))
    let published = false
    try {
      const content = `${JSON.stringify(metadata, null, 2)}\n`
      // A fresh payload was staged in this directory. Recovery can encounter
      // an older payload without a metadata directory.
      const file = await open(temporaryPath, 'w').catch(async (error: unknown) => {
        if (!isMissingFileError(error)) throw error
        await mkdir(metadataDirectory, { recursive: true })
        await this.syncPendingParent(directory)
        return open(temporaryPath, 'w')
      })
      try {
        await file.writeFile(content, 'utf8')
        await this.durability.syncFile(temporaryPath, file)
      } finally {
        await file.close()
      }
      await rename(temporaryPath, path)
      published = true
      this.syncedReplay = undefined
      if (this.replayRoute?.path === path) this.replayRoute = undefined
      await this.durability.syncDirectory(metadataDirectory)
    } finally {
      if (!published) await rm(temporaryPath, { force: true }).catch(() => undefined)
      staging.release()
    }
  }

  // Only quota checks need the presence of a version. Never use these
  // observations to authorize routing, recovery or publication.
  createBudgetRouteReader(): (directory: string, filename: string) => Promise<boolean> {
    // A longer scan must not evict every entry before the next reservation.
    let checked = 0
    return async (directory, filename) => {
      if (process.platform === 'win32' || checked++ >= MAX_BUDGET_ROUTES)
        return !!(await this.readArtifactMetadata(directory, filename)).versionId
      const path = getArtifactMetadataPath(directory, filename)
      const previous = this.versionedRoutes.get(path)
      try {
        if (previous) {
          if (canReuseFileDigest(previous, await lstat(path, { bigint: true }))) return true
          this.versionedRoutes.delete(path)
        }
        const { stats, metadata } = await this.readObservedMetadata(path)
        if (!metadata.versionId) return false
        if (canTrackFileDigest(stats)) {
          this.versionedRoutes.set(path, stats)
          if (this.versionedRoutes.size > MAX_BUDGET_ROUTES)
            this.versionedRoutes.delete(this.versionedRoutes.keys().next().value!)
        }
        return true
      } catch (error) {
        this.versionedRoutes.delete(path)
        if (isMissingFileError(error)) return false
        throw error
      }
    }
  }

  // Bind the observation to the handle supplying the JSON, even if the
  // pathname is replaced while the read is in progress.
  private async readObservedMetadata(
    path: string
  ): Promise<{ stats: BigIntStats; metadata: ArtifactMetadata }> {
    const file = await open(path, 'r')
    try {
      const stats = await file.stat({ bigint: true })
      return { stats, metadata: parseArtifactMetadata(await file.readFile('utf8')) }
    } finally {
      await file.close()
    }
  }

  async readReplayMetadata(
    directory: string,
    filename: string
  ): Promise<{ metadata: ArtifactMetadata; regularFile: boolean }> {
    const path = getArtifactMetadataPath(directory, filename)
    let metadata: ArtifactMetadata = {}
    try {
      const previous = this.replayRoute
      if (
        previous?.path === path &&
        canReuseFileDigest(previous.stats, await lstat(path, { bigint: true }))
      ) {
        return { metadata: { ...previous.metadata }, regularFile: true }
      }
      const observed =
        process.platform === 'win32' ? undefined : await this.readObservedMetadata(path)
      metadata = observed?.metadata ?? (await this.readArtifactMetadata(directory, filename))
      if (!metadata.versionId) return { metadata, regularFile: false }
      const current = await lstat(path, { bigint: true })
      if (observed && canReuseFileDigest(observed.stats, current)) {
        this.replayRoute = { path, stats: current, metadata: { ...metadata } }
      }
      return { metadata, regularFile: current.isFile() }
    } catch (error) {
      if (isMissingFileError(error)) return { metadata, regularFile: false }
      throw error
    }
  }

  async readArtifactMetadata(directory: string, filename: string): Promise<ArtifactMetadata> {
    try {
      return parseArtifactMetadata(
        await readFile(getArtifactMetadataPath(directory, filename), 'utf8')
      )
    } catch (error) {
      if (isMissingFileError(error)) return {}
      throw error
    }
  }

  toPendingRouting(metadata: ArtifactMetadata): PendingArtifactVersionRouting | undefined {
    if (
      !metadata.artifactId ||
      !SAFE_SEGMENT_PATTERN.test(metadata.artifactId) ||
      !metadata.versionId ||
      !SAFE_SEGMENT_PATTERN.test(metadata.versionId) ||
      !metadata.artifactRunId ||
      !SAFE_SEGMENT_PATTERN.test(metadata.artifactRunId) ||
      !Number.isSafeInteger(metadata.versionNumber) ||
      metadata.versionNumber! < 1 ||
      !metadata.checksum ||
      !/^[a-f0-9]{64}$/.test(metadata.checksum)
    ) {
      return undefined
    }
    return {
      artifactId: metadata.artifactId,
      versionId: metadata.versionId,
      versionNumber: metadata.versionNumber!,
      artifactRunId: metadata.artifactRunId,
      checksum: metadata.checksum,
      ...(metadata.mimeType ? { mimeType: metadata.mimeType } : {})
    }
  }

  async moveArtifactMetadata(
    sourceDirectory: string,
    targetDirectory: string,
    filename: string
  ): Promise<void> {
    try {
      await rename(
        getArtifactMetadataPath(sourceDirectory, filename),
        getArtifactMetadataPath(targetDirectory, filename)
      )
    } catch (error) {
      if (isMissingFileError(error)) return
      throw error
    }
  }

  async recoverMovedArtifactMetadata(
    sourceDirectory: string,
    targetDirectory: string,
    moved: ReadonlySet<string>
  ): Promise<void> {
    const entries = await this.readFileEntries(targetDirectory, (name) => !moved.has(name))
    // A metadata-only recovery has no batch of new files to prepare this directory.
    if (!moved.size && entries.length)
      await mkdir(join(targetDirectory, METADATA_DIR), { recursive: true })
    await Promise.all(
      entries.map((entry) =>
        this.moveArtifactMetadata(sourceDirectory, targetDirectory, entry.name)
      )
    )
  }

  async createArtifactFile(request: {
    projectId: string
    sessionId: string
    filename: string
    filePath: string
    mimeType?: string
    metadata?: ArtifactMetadata
    messageId?: string
    runId?: string
  }): Promise<ArtifactFile> {
    const fileStat = await stat(request.filePath)
    const ownerId = request.messageId ?? request.runId ?? 'artifact'
    return {
      id: `${request.sessionId}:${ownerId}:${request.filename}`,
      projectId: request.projectId,
      sessionId: request.sessionId,
      messageId: request.messageId,
      runId: request.runId,
      name: request.filename,
      path: request.filePath,
      fileUrl: pathToFileURL(request.filePath).href,
      mimeType: request.metadata?.mimeType ?? request.mimeType,
      artifactId: request.metadata?.artifactId,
      versionId: request.metadata?.versionId,
      versionNumber: request.metadata?.versionNumber,
      checksum: request.metadata?.checksum,
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs
    }
  }
}

const createArtifactPublicationStorage = (
  access: ArtifactStorageAccess,
  listMessageFiles: ArtifactPublicationStorage['listMessageFiles']
): ArtifactPublicationStorage => ({
  durability: access.durability,
  assertSafePathSegment,
  assertSafeFilename,
  normalizeArtifactVersionIds,
  getProjectArtifactDir: (projectId) => access.getProjectArtifactDir(projectId),
  getPendingRunDir: (projectId, sessionId, runId) =>
    access.getPendingRunDir(projectId, sessionId, runId),
  getMessageDir: (projectId, sessionId, messageId) =>
    access.getMessageDir(projectId, sessionId, messageId),
  getArtifactMetadataPath,
  resolveArtifactFilename: (...args) => access.resolveArtifactFilename(...args),
  resolveAllowedImportFile,
  renameIfPresent: (sourcePath, targetPath) => access.renameIfPresent(sourcePath, targetPath),
  readSubdirectoryNames: (directory) => access.readSubdirectoryNames(directory),
  readFileEntries: (directory, include) => access.readFileEntries(directory, include),
  isPendingArtifactRunDirectory: (name) => access.isPendingArtifactRunDirectory(name),
  cleanupLegacyExecutionHandoffs: (directory) => access.cleanupLegacyExecutionHandoffs(directory),
  createBudgetRouteReader: () => access.createBudgetRouteReader(),
  readArtifactMetadata: (directory, filename) => access.readArtifactMetadata(directory, filename),
  readReplayMetadata: (directory, filename) => access.readReplayMetadata(directory, filename),
  syncReplayedMetadataDirectory: (directory) => access.syncReplayedMetadataDirectory(directory),
  writeArtifactMetadata: (directory, filename, metadata, publication) =>
    access.writeArtifactMetadata(directory, filename, metadata, publication),
  toPendingRouting: (metadata) => access.toPendingRouting(metadata),
  moveArtifactMetadata: (sourceDirectory, targetDirectory, filename) =>
    access.moveArtifactMetadata(sourceDirectory, targetDirectory, filename),
  recoverMovedArtifactMetadata: (sourceDirectory, targetDirectory, moved) =>
    access.recoverMovedArtifactMetadata(sourceDirectory, targetDirectory, moved),
  createArtifactFile: (request) => access.createArtifactFile(request),
  listMessageFiles,
  sha256,
  isMissingFileError
})

const isMissingFileError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'ENOENT'

const sha256 = (value: Buffer): string => createHash('sha256').update(value).digest('hex')

export {
  ArtifactStorageAccess,
  assertPathInsideArtifactRoot,
  assertSafePathSegment,
  createArtifactPublicationStorage,
  getArtifactCurrentRunFilePath,
  getProjectArtifactDir,
  isMissingFileError,
  isPathInsideRoot,
  resolveAllowedImportFilePath,
  resolveOptionalAllowedImportFile,
  syncDirectoryIfChanged
}
export type { ArtifactStorageAccessDurability, DirectoryObservation }
