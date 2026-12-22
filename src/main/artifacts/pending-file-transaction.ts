import type {
  BindPendingArtifactVersionRouting,
  PendingFileBudgetReservation,
  PendingFileDigest,
  PendingFileOperation,
  PendingFileTransactionOptions,
  PendingFileTransactionRequest,
  PendingFileTransactionStorage
} from './pending-file-contract'
import { constants, type BigIntStats, type Dirent } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  type FileHandle,
  writeFile
} from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import type { ArtifactSourceFileObservation } from '../../shared/artifacts'
import { METADATA_DIR } from './storage-layout'
import { validateArtifactContentType } from './content-type'
import {
  assertDiskReserve,
  canReuseFileDigest,
  canTrackFileDigest,
  cloneFileExclusive,
  copyOpenFileWithinBudget,
  digestInlineContent,
  inlineDecodedSize,
  writeInlineWithinBudget
} from '../bounded-file-io'
import type { FileDigest } from '../bounded-file-io'
import { isFileIoPaced } from '../file-io-pacing'
import { LOCAL_RESOURCE_BUDGETS, assertWithinResourceBudget } from '../resource-budget'
import { availableBytes } from '../storage/usage'
import { redactSensitiveText } from '@aipoch/diagnostics'

// Bound dependency diagnostics before adding execution state and recovery identities.
export const artifactFailureDiagnostic = (error: unknown): string => {
  const text = redactSensitiveText(error instanceof Error ? error.message : String(error))
  return text.length <= 1_600
    ? text
    : `${text.slice(0, 800)}\n…[diagnostic truncated]…\n${text.slice(-800)}`
}

// Only entries inside the reserved metadata directory can be transaction debris.
const PENDING_STAGING_NAME_PATTERN =
  /^\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(tmp|content\.backup|backup|journal)$/i

type PendingStagingKind = 'tmp' | 'content.backup' | 'backup' | 'journal'

type PendingStagingClaim = {
  readonly suffix: string
  name: (kind: PendingStagingKind) => string
  release: () => void
}

// Artifact bytes are written only by the main process (the artifact MCP server forwards writes
// over RPC), so a suffix absent from this set has no live owner and its entries are crash debris.
const livePendingStagingSuffixes = new Set<string>()

const claimPendingStagingSuffix = (): PendingStagingClaim => {
  const suffix = randomUUID().toLowerCase()
  livePendingStagingSuffixes.add(suffix)
  return {
    suffix,
    name: (kind) => `.${suffix}.${kind}`,
    release: () => {
      livePendingStagingSuffixes.delete(suffix)
    }
  }
}

const parsePendingStagingName = (
  name: string
): { suffix: string; kind: PendingStagingKind } | undefined => {
  const match = PENDING_STAGING_NAME_PATTERN.exec(name)
  return match
    ? { suffix: match[1].toLowerCase(), kind: match[2].toLowerCase() as PendingStagingKind }
    : undefined
}

const isPendingStagingName = (name: string): boolean => PENDING_STAGING_NAME_PATTERN.test(name)

const isPendingStagingSuffixLive = (suffix: string): boolean =>
  livePendingStagingSuffixes.has(suffix.toLowerCase())

// A journal names the artifact whose original bytes and sidecar were moved into backups, so a
// backup left by a crash or a failed rollback can be restored instead of guessed at or deleted.
const encodePendingStagingJournal = (filename: string): string =>
  `${JSON.stringify({ version: 1, filename })}\n`

const decodePendingStagingJournal = (raw: string): string | undefined => {
  try {
    const value = JSON.parse(raw) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const { version, filename } = value as Record<string, unknown>
    if (
      version !== 1 ||
      typeof filename !== 'string' ||
      filename.length === 0 ||
      filename === '.' ||
      filename === '..' ||
      filename !== basename(filename) ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename === METADATA_DIR
    ) {
      return undefined
    }
    return filename
  } catch {
    return undefined
  }
}

const isMissingEntryError = (error: unknown, allowNonDirectory = true): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'ENOENT' || (allowNonDirectory && error.code === 'ENOTDIR'))

// Match numeric Stats.mtimeMs, including pre-epoch dates. Converting the
// entire nanosecond timestamp to Number first loses fractional milliseconds.
const modificationTimeMs = (ns: bigint): number => {
  const second = 1_000_000_000n
  const remainder = ns % second
  const nanos = remainder < 0n ? remainder + second : remainder
  return Number((ns - nanos) / second) * 1000 + Number(nanos) / 1_000_000
}

const entryExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isMissingEntryError(error)) return false
    throw error
  }
}

const readStagingNames = async (
  directory: string,
  requireDirectory: boolean
): Promise<
  { bySuffix: Map<string, Set<PendingStagingKind>>; hadMetadataFiles: boolean } | undefined
> => {
  const bySuffix = new Map<string, Set<PendingStagingKind>>()
  let hadMetadataFiles = false
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isMissingEntryError(error, !requireDirectory)) return undefined
    throw error
  }
  if (!entries.length) return undefined
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parsePendingStagingName(entry.name)
    if (!parsed) {
      hadMetadataFiles = true
      continue
    }
    // Only the canonical lowercase spelling is ever produced; leave anything else untouched.
    if (entry.name !== `.${parsed.suffix}.${parsed.kind}`) continue
    const kinds = bySuffix.get(parsed.suffix) ?? new Set<PendingStagingKind>()
    kinds.add(parsed.kind)
    bySuffix.set(parsed.suffix, kinds)
  }
  return { bySuffix, hadMetadataFiles }
}

type PendingStagingSweepResult = {
  // Even when there is no debris, the directory can contain published routes.
  hadMetadataEntries: boolean
  // Regular, non-staging files observed before any backup restoration.
  hadMetadataFiles: boolean
  // Staging entries still present in the metadata directory. They hold the
  // only copy of original bytes whose authority could not be proven, so a caller that moves or
  // deletes the directory must carry them along.
  retainedMetadataFiles: string[]
}

type PendingStagingSweepOptions = {
  directory: string
  metadataDirectory: string
  // Without payloads, run discovery relies on this listing and must surface ENOTDIR.
  requireMetadataDirectory?: boolean
  getArtifactMetadataPath: (directory: string, filename: string) => string
  // When omitted, journaled backups are retained untouched. Read-side scans use that mode because
  // they may run while the caller already holds a pending-file write lock.
  restore?: {
    withFileLock: <Result>(filename: string, operation: () => Promise<Result>) => Promise<Result>
    // A same-named file in any of these directories means the backup is not provably the newest
    // bytes for its name, so it is retained instead of restored.
    conflictDirectories?: string[]
  }
}

// Removes staging debris that no live transaction in this process owns. Temporary copies and
// journals without backups are deleted. A journaled backup is restored only when its artifact name
// is absent (the replacement never became visible or was rolled back); otherwise it is retained,
// because the visible replacement may already be owned by a durable Artifact Version.
const sweepPendingStagingDebris = async (
  options: PendingStagingSweepOptions
): Promise<PendingStagingSweepResult> => {
  const { directory, metadataDirectory } = options
  const files = await readStagingNames(metadataDirectory, !!options.requireMetadataDirectory)
  const retainedMetadataFiles: string[] = []
  if (!files) return { retainedMetadataFiles, hadMetadataEntries: false, hadMetadataFiles: false }
  for (const [suffix, kinds] of files.bySuffix) {
    if (isPendingStagingSuffixLive(suffix)) continue
    const name = (kind: PendingStagingKind): string => `.${suffix}.${kind}`
    const backupPath = join(metadataDirectory, name('content.backup'))
    const journalPath = join(metadataDirectory, name('journal'))
    const metadataBackupPath = join(metadataDirectory, name('backup'))
    // Deleting dead debris is best effort: a locked file is retried by the next sweep.
    const discard = (path: string): Promise<void> =>
      rm(path, { force: true }).catch(() => undefined)
    if (kinds.has('tmp')) await discard(join(metadataDirectory, name('tmp')))
    if (!kinds.has('content.backup') && !kinds.has('backup')) {
      if (kinds.has('journal')) await discard(journalPath)
      continue
    }
    const restore = options.restore
    const filename =
      restore && kinds.has('journal')
        ? decodePendingStagingJournal(await readFile(journalPath, 'utf8').catch(() => ''))
        : undefined
    if (filename && restore) {
      await restore.withFileLock(filename, async () => {
        for (const candidate of [directory, ...(restore.conflictDirectories ?? [])]) {
          if (await entryExists(join(candidate, filename))) return
        }
        // A visible payload ends recovery. Publish it last and leave the run pending
        // on a sharing violation so the next finalization can resume the same journal.
        if (kinds.has('backup')) {
          await rename(metadataBackupPath, options.getArtifactMetadataPath(directory, filename))
          kinds.delete('backup')
        }
        if (kinds.has('content.backup')) {
          await rename(backupPath, join(directory, filename))
          kinds.delete('content.backup')
        }
        await rm(journalPath, { force: true }).then(
          () => kinds.delete('journal'),
          () => undefined
        )
      })
    }
    for (const kind of ['content.backup', 'journal', 'backup'] as const) {
      if (kinds.has(kind)) retainedMetadataFiles.push(name(kind))
    }
  }
  return {
    retainedMetadataFiles,
    hadMetadataEntries: true,
    hadMetadataFiles: files.hadMetadataFiles
  }
}

// Only this transaction can attest to bytes read from an open handle. Keep the proof
// out of serialized requests and discard it even if the caller retains the observation.
const importedSources = new WeakMap<
  ArtifactSourceFileObservation,
  PendingFileDigest & ArtifactSourceFileObservation
>()

// Small imports are read in one pass so their verified digest can be compared
// with the published file before any temporary write.
const IMPORT_CHUNK_BYTES = 2 * 1024 * 1024
const MAX_RECENT_IMPORTS = 16
type PublishedImport = {
  source?: {
    path: string
    stats: BigIntStats
  }
  pending: PendingFileDigest
  mimeType?: string
  // Verified checksum of the bytes before the mutable tail window.
  prefix?: { size: number; checksum: string }
}

const prefixBoundary = (size: number): number => (size > 512 ? size - 512 : 0)

const recentImports = new WeakMap<PendingFileTransactionStorage, Map<string, PublishedImport>>()

// A lookup hint only. Never infer that the path still exists or the bytes are unchanged.
const hasRecentImport = (storage: PendingFileTransactionStorage, filePath: string): boolean =>
  recentImports.get(storage)?.has(filePath) ?? false

// This is only a candidate. The publication owner must recheck the file
// under its write lock and validate the current route independently.
const recentImportForReplay = (
  storage: PendingFileTransactionStorage,
  filePath: string,
  checksum: string
): PendingFileDigest | undefined => {
  const pending = recentImports.get(storage)?.get(filePath)?.pending
  return pending?.checksum === checksum && pending.stats.nlink === 1n && !isFileIoPaced()
    ? pending
    : undefined
}

// A new version can copy the existing payload while the previous route stays
// live. Pin the inode before refreshing the timestamp inherited by the version.
const reusePublishedImport = async (
  filePath: string,
  previous: PublishedImport
): Promise<{ handle: FileHandle; before: BigIntStats; refreshed: BigIntStats } | undefined> => {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(() => undefined)
  if (!handle) return undefined
  try {
    const before = await handle.stat({ bigint: true })
    if (before.nlink === 1n && canReuseFileDigest(previous.pending.stats, before)) {
      const timestamp = new Date()
      await handle.utimes(timestamp, timestamp)
      // The filesystem can round the requested time. Roll back only the exact
      // observation we made here, never an intervening edit.
      const refreshed = await handle.stat({ bigint: true })
      return { handle, before, refreshed }
    }
  } catch {
    // A filesystem without handle timestamp support still permits a fresh import.
  }
  await handle.close()
  return undefined
}

export const verifyImportedSource = async (
  observation: ArtifactSourceFileObservation,
  path: string,
  checksum: string
): Promise<ArtifactSourceFileObservation | undefined> => {
  const imported = importedSources.get(observation)
  if (
    !imported ||
    imported.checksum !== checksum ||
    imported.path !== path ||
    observation.path !== path ||
    imported.sizeBytes !== observation.sizeBytes ||
    imported.mtimeMs !== observation.mtimeMs
  )
    return undefined
  const current = await lstat(path, { bigint: true }).catch(() => undefined)
  if (!current || !canReuseFileDigest(imported.stats, current)) return undefined
  return { path, sizeBytes: imported.sizeBytes, mtimeMs: imported.mtimeMs }
}

const runPendingFileTransaction = async <Result, Routing>(options: {
  request: PendingFileTransactionRequest
  writeOptions: PendingFileTransactionOptions
  storage: PendingFileTransactionStorage
  publishRouting: (
    routing: Routing,
    sourcePath: string,
    pendingDigest: PendingFileDigest | undefined,
    reusePayload: boolean
  ) => Promise<void>
  operation: PendingFileOperation<Result, Routing>
}): Promise<Result> => {
  const { request, storage } = options
  const { projectId, sessionId, runId, filename } = request
  const directory = storage.getPendingRunDir(projectId, sessionId, runId)
  const filePath = join(directory, filename)
  // Staging names must not extend a caller's already-valid, potentially maximum-length name.
  const staging = claimPendingStagingSuffix()
  const metadataPath = storage.getArtifactMetadataPath(directory, filename)
  const metadataDirectory = dirname(metadataPath)
  const temporaryPath = join(metadataDirectory, staging.name('tmp'))
  const backupPath = join(metadataDirectory, staging.name('content.backup'))
  const journalPath = join(metadataDirectory, staging.name('journal'))
  const metadataBackupPath = join(metadataDirectory, staging.name('backup'))
  let journalStarted = false
  let copyStarted = false
  let fileBackedUp = false
  let metadataBackedUp = false
  let preserveFileBackup = false
  let preserveMetadataBackup = false
  let replacementPublished = false
  let versionRoutingPublished = false
  let sourceFileObservation: ArtifactSourceFileObservation | undefined
  const sample = Buffer.alloc(512)
  let sampled = 0
  const collectPrefix = (chunk: Buffer): void => {
    if (sampled < sample.length) sampled += chunk.copy(sample, sampled)
  }
  let fileDigest: FileDigest | undefined
  let prefixDigest: { size: number; checksum: string } | undefined
  let reservation: PendingFileBudgetReservation | undefined
  let publishedDigest: PendingFileDigest | undefined
  const versioned =
    options.writeOptions.deferMimeTypeToRouting && !request.kind && process.platform !== 'win32'
  const inline =
    versioned && request.source.kind === 'inline' && typeof request.source.content === 'string'
  const buffered = versioned && !isFileIoPaced()
  const imports = buffered ? recentImports.get(storage) : undefined
  const recentImport = imports?.get(filePath)
  const previous = recentImport?.mimeType === request.mimeType ? recentImport : undefined
  let reused: Awaited<ReturnType<typeof reusePublishedImport>>

  const prepareCopy = async (size: number): Promise<void> => {
    await mkdir(metadataDirectory, { recursive: true })
    assertDiskReserve(
      await availableBytes(directory),
      size,
      options.writeOptions.diskReserveBytes ?? LOCAL_RESOURCE_BUDGETS.diskReserveBytes
    )
    copyStarted = true
  }

  const writeStagedBytes = async (buffer: Buffer, signal?: AbortSignal): Promise<void> => {
    const file = await open(temporaryPath, 'wx')
    try {
      let offset = 0
      while (offset < buffer.length) {
        signal?.throwIfAborted()
        const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset, offset)
        if (!bytesWritten) throw new Error('Artifact staging write made no progress.')
        offset += bytesWritten
      }
    } finally {
      await file.close()
    }
  }

  type Sibling = { path: string; entry: PublishedImport }
  // Prefer a full match over a sibling that needs its tail replaced.
  const findSibling = (
    size: number,
    checksum?: string,
    prefix?: PublishedImport['prefix']
  ): Sibling | undefined => {
    if (!imports) return undefined
    let partial: Sibling | undefined
    for (const [path, entry] of imports) {
      if (path === filePath || dirname(path) !== directory) continue
      const { stats } = entry.pending
      if (stats.size !== BigInt(size) || stats.nlink !== 1n) continue
      if (checksum === undefined || entry.pending.checksum === checksum) return { path, entry }
      if (prefix && entry.prefix?.size === prefix.size && entry.prefix.checksum === prefix.checksum)
        partial ??= { path, entry }
    }
    return partial
  }

  const cloneVerifiedPending = async (
    sourcePath: string,
    expected: BigIntStats
  ): Promise<boolean> => {
    if (!canTrackFileDigest(expected)) return false
    const current = await lstat(sourcePath, { bigint: true }).catch(() => undefined)
    if (!current || !canReuseFileDigest(expected, current)) return false
    try {
      await cloneFileExclusive(
        sourcePath,
        temporaryPath,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE
      )
    } catch {
      return false
    }
    const cloned = await lstat(temporaryPath, { bigint: true }).catch(() => undefined)
    const after = await lstat(sourcePath, { bigint: true }).catch(() => undefined)
    if (
      after &&
      canReuseFileDigest(current, after) &&
      cloned?.isFile() &&
      cloned.nlink === 1n &&
      cloned.size === current.size &&
      cloned.ino !== current.ino
    )
      return true
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    return false
  }

  const appendTail = async (
    source: FileHandle | undefined,
    size: number,
    prefixSize: number,
    signal?: AbortSignal,
    tail?: Buffer
  ): Promise<void> => {
    const file = await open(temporaryPath, 'r+')
    try {
      let position = prefixSize
      const buffer = Buffer.allocUnsafe(Math.min(size - prefixSize, 16 * 1024 * 1024))
      while (position < size) {
        signal?.throwIfAborted()
        let bytesRead: number
        let bytes: Buffer
        if (tail) {
          bytes = buffer
          bytesRead = tail.copy(
            bytes,
            0,
            position - prefixSize,
            position - prefixSize + buffer.length
          )
        } else {
          const read = await source!.read(
            buffer,
            0,
            Math.min(buffer.length, size - position),
            position
          )
          bytesRead = read.bytesRead
          bytes = buffer.subarray(0, bytesRead)
        }
        if (!bytesRead)
          throw new Error('Artifact local source changed while it was being imported.')
        let written = 0
        while (written < bytesRead) {
          const { bytesWritten } = await file.write(
            bytes,
            written,
            bytesRead - written,
            position + written
          )
          if (!bytesWritten) throw new Error('Artifact staging write made no progress.')
          written += bytesWritten
        }
        position += bytesRead
      }
      await file.truncate(size)
    } finally {
      await file.close()
    }
  }

  // Read a bounded import once. Reuse the published payload when the digest is
  // unchanged; otherwise stage the same buffer in a single write.
  const stageBufferedImport = async (
    source: FileHandle,
    size: number,
    prior: PublishedImport | undefined
  ): Promise<FileDigest | undefined> => {
    const { signal } = options.writeOptions
    signal?.throwIfAborted()
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      signal?.throwIfAborted()
      const { bytesRead } = await source.read(buffer, offset, size - offset, offset)
      if (!bytesRead) throw new Error('Artifact local source changed while it was being imported.')
      offset += bytesRead
    }
    collectPrefix(buffer)
    const checksum = createHash('sha256').update(buffer).digest('hex')
    const boundary = prefixBoundary(size)
    if (boundary)
      prefixDigest = {
        size: boundary,
        checksum: createHash('sha256').update(buffer.subarray(0, boundary)).digest('hex')
      }
    if (prior && prior.pending.checksum === checksum) {
      reused = await reusePublishedImport(filePath, prior)
      if (reused) return undefined
    }
    signal?.throwIfAborted()
    await prepareCopy(size)
    await writeStagedBytes(buffer, signal)
    return { checksum, sizeBytes: size }
  }

  const digestOpenFile = async (
    source: FileHandle,
    size: number,
    signal?: AbortSignal,
    prefixSize?: number,
    captureFrom?: number
  ): Promise<{ checksum: string; prefixChecksum?: string; tail?: Buffer; whole?: Buffer }> => {
    const hash = createHash('sha256')
    const prefix = prefixSize ? createHash('sha256') : undefined
    const tailParts: Buffer[] = []
    const buffer = Buffer.allocUnsafe(Math.min(size, 16 * 1024 * 1024))
    let whole: Buffer | undefined
    let offset = 0
    while (offset < size) {
      signal?.throwIfAborted()
      const { bytesRead } = await source.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset
      )
      if (!bytesRead) throw new Error('Artifact local source changed while it was being imported.')
      if (bytesRead === size) whole = buffer
      if (offset === 0) collectPrefix(buffer.subarray(0, bytesRead))
      hash.update(buffer.subarray(0, bytesRead))
      if (prefix && offset < prefixSize!) {
        prefix.update(buffer.subarray(0, Math.min(bytesRead, prefixSize! - offset)))
      }
      if (captureFrom !== undefined && offset + bytesRead > captureFrom) {
        tailParts.push(Buffer.from(buffer.subarray(Math.max(0, captureFrom - offset), bytesRead)))
      }
      offset += bytesRead
    }
    return {
      checksum: hash.digest('hex'),
      whole,
      ...(prefix ? { prefixChecksum: prefix.digest('hex') } : {}),
      ...(captureFrom !== undefined ? { tail: Buffer.concat(tailParts) } : {})
    }
  }

  try {
    if (request.source.kind === 'localPath') {
      const { path: sourcePath, stats: preflight } = await storage.resolveAllowedImportFile(
        request.source.path,
        options.writeOptions.allowedImportRoots ?? [],
        options.writeOptions.relativeBaseDirs,
        'artifact',
        options.writeOptions.grantedImportRoots
      )
      const sourceHandle = await open(sourcePath, 'r')
      try {
        // A repeated import can use the path observation for admission. The
        // open handle must still match it before reading or accepting reuse.
        const reuseCandidate =
          options.writeOptions.reserveFile &&
          previous?.source?.path === sourcePath &&
          previous.pending.stats.size === preflight.size &&
          canReuseFileDigest(previous.source.stats, preflight)
        const beforeCopy = reuseCandidate ? preflight : await sourceHandle.stat({ bigint: true })
        const sourceBytes = Number(beforeCopy.size)
        if (!beforeCopy.isFile()) {
          throw new Error(`Artifact local source is not a regular file: "${sourcePath}".`)
        }
        const maxFileBytes =
          options.writeOptions.maxFileBytes ?? LOCAL_RESOURCE_BUDGETS.artifactFileBytes
        assertWithinResourceBudget('file', sourceBytes, maxFileBytes)
        reservation = await options.writeOptions.reserveFile?.(sourceBytes)
        if (reservation && reservation.fileBytes !== sourceBytes) {
          throw new Error('Artifact file reservation does not match the preflight source size.')
        }
        const { signal } = options.writeOptions
        const reusable = reservation && buffered && canTrackFileDigest(beforeCopy)
        // Clone a verified source snapshot into staging instead of copying its bytes.
        const cloneOpenSource = async (): Promise<boolean> => {
          if (
            !buffered ||
            !reservation ||
            sourceBytes <= 128 * 1024 ||
            !canTrackFileDigest(beforeCopy)
          )
            return false
          signal?.throwIfAborted()
          const beforePath = await lstat(sourcePath, { bigint: true }).catch(() => undefined)
          if (!beforePath || !canReuseFileDigest(beforeCopy, beforePath)) return false
          await prepareCopy(sourceBytes)
          try {
            await cloneFileExclusive(
              sourcePath,
              temporaryPath,
              constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE
            )
          } catch {
            return false
          }
          const [afterPath, afterHandle, cloned] = await Promise.all([
            lstat(sourcePath, { bigint: true }).catch(() => undefined),
            sourceHandle.stat({ bigint: true }).catch(() => undefined),
            lstat(temporaryPath, { bigint: true }).catch(() => undefined)
          ])
          if (
            !afterPath ||
            !afterHandle ||
            !cloned ||
            !cloned.isFile() ||
            cloned.size !== beforeCopy.size ||
            !canReuseFileDigest(beforeCopy, afterPath) ||
            !canReuseFileDigest(beforeCopy, afterHandle)
          ) {
            await rm(temporaryPath, { force: true }).catch(() => undefined)
            return false
          }
          const clonedHandle = await open(temporaryPath, 'r')
          try {
            const boundary = prefixBoundary(sourceBytes)
            const digest = await digestOpenFile(
              clonedHandle,
              sourceBytes,
              signal,
              boundary || undefined
            )
            fileDigest = { checksum: digest.checksum, sizeBytes: sourceBytes }
            if (boundary && digest.prefixChecksum)
              prefixDigest = { size: boundary, checksum: digest.prefixChecksum }
          } finally {
            await clonedHandle.close()
          }
          return true
        }
        // Clone a verified pending payload before writing a replacement.
        const clone = async (source: string, stats: BigIntStats): Promise<boolean> => {
          if (reused || fileDigest) return false
          await prepareCopy(sourceBytes)
          return cloneVerifiedPending(source, stats)
        }
        const appendReusedPrefix = async (
          prefix: NonNullable<PublishedImport['prefix']>,
          digest: Awaited<ReturnType<typeof digestOpenFile>>
        ): Promise<boolean> => {
          if (digest.prefixChecksum !== prefix.checksum) return false
          if (!(await clone(filePath, previous!.pending.stats))) return false
          await appendTail(sourceHandle, sourceBytes, prefix.size, signal, digest.tail)
          prefixDigest = { size: prefix.size, checksum: prefix.checksum }
          fileDigest = { checksum: digest.checksum, sizeBytes: sourceBytes }
          return true
        }
        if (reusable) signal?.throwIfAborted()
        if (reservation && previous && previous.pending.stats.size === beforeCopy.size) {
          if (reuseCandidate) {
            reused = await reusePublishedImport(filePath, previous)
          } else if (reusable) {
            if (sourceBytes <= IMPORT_CHUNK_BYTES) {
              fileDigest = await stageBufferedImport(sourceHandle, sourceBytes, previous)
            } else {
              const prefix = previous.prefix
              const digest = await digestOpenFile(
                sourceHandle,
                sourceBytes,
                signal,
                prefix && prefix.size < sourceBytes ? prefix.size : undefined,
                prefix?.size
              )
              if (digest.checksum === previous.pending.checksum) {
                reused = await reusePublishedImport(filePath, previous)
              } else if (prefix && (await appendReusedPrefix(prefix, digest))) {
                // The replacement kept a verified prefix and appended the rest.
              } else {
                const sibling = findSibling(sourceBytes, digest.checksum)
                if (sibling && (await clone(sibling.path, sibling.entry.pending.stats)))
                  fileDigest = { checksum: digest.checksum, sizeBytes: sourceBytes }
              }
            }
          }
        } else if (
          reusable &&
          previous?.prefix &&
          previous.prefix.size < sourceBytes &&
          sourceBytes > IMPORT_CHUNK_BYTES &&
          sourceBytes > Number(previous.pending.stats.size)
        ) {
          const prefix = previous.prefix
          const digest = await digestOpenFile(
            sourceHandle,
            sourceBytes,
            signal,
            prefix.size,
            prefix.size
          )
          if (
            !(await appendReusedPrefix(prefix, digest)) &&
            digest.checksum === previous.pending.checksum
          )
            reused = await reusePublishedImport(filePath, previous)
        } else if (reusable && findSibling(sourceBytes)) {
          const boundary = prefixBoundary(sourceBytes)
          const digest = await digestOpenFile(
            sourceHandle,
            sourceBytes,
            signal,
            boundary || undefined
          )
          if (boundary && digest.prefixChecksum)
            prefixDigest = { size: boundary, checksum: digest.prefixChecksum }
          const sibling = findSibling(sourceBytes, digest.checksum, digest.whole && prefixDigest)
          if (sibling && (await clone(sibling.path, sibling.entry.pending.stats))) {
            if (digest.whole && sibling.entry.pending.checksum !== digest.checksum)
              await appendTail(
                undefined,
                sourceBytes,
                boundary,
                signal,
                digest.whole.subarray(boundary)
              )
            fileDigest = { checksum: digest.checksum, sizeBytes: sourceBytes }
          } else if (digest.whole) {
            await prepareCopy(sourceBytes)
            // The digest pass already read the entire source into one buffer.
            await writeStagedBytes(digest.whole, signal)
            fileDigest = { checksum: digest.checksum, sizeBytes: sourceBytes }
          }
        }
        if (reused && previous) {
          fileDigest = { checksum: previous.pending.checksum, sizeBytes: sourceBytes }
        } else if (!fileDigest) {
          // Missing or modified pending bytes force a real copy. Check the
          // pinned source first in case the path changed before open.
          if (
            reuseCandidate &&
            !canReuseFileDigest(preflight, await sourceHandle.stat({ bigint: true }))
          ) {
            throw new Error(
              `Artifact local source changed while it was being imported: "${sourcePath}".`
            )
          }
          if (await cloneOpenSource()) {
            // Staging now holds a verified reflink snapshot of the source.
          } else {
            if (!copyStarted) await prepareCopy(sourceBytes)
            sampled = 0
            const boundary = prefixBoundary(sourceBytes)
            const prefixHash = boundary ? createHash('sha256') : undefined
            let prefixBytes = 0
            fileDigest = await copyOpenFileWithinBudget(
              sourceHandle,
              temporaryPath,
              reservation ? Math.min(maxFileBytes, reservation.fileBytes) : maxFileBytes,
              signal,
              (chunk) => {
                collectPrefix(chunk)
                if (prefixHash && prefixBytes < boundary) {
                  const take = Math.min(chunk.length, boundary - prefixBytes)
                  prefixHash.update(chunk.subarray(0, take))
                  prefixBytes += take
                }
              },
              { recheckedSizeBytes: sourceBytes }
            )
            if (prefixHash && prefixBytes === boundary)
              prefixDigest = { size: boundary, checksum: prefixHash.digest('hex') }
          }
        }
        if (!fileDigest) throw new Error('Artifact staging digest is unavailable.')
        const copied = await sourceHandle.stat({ bigint: true })
        if (
          (reused && !canReuseFileDigest(beforeCopy, copied)) ||
          copied.size !== beforeCopy.size ||
          copied.mtimeNs !== beforeCopy.mtimeNs ||
          fileDigest.sizeBytes !== sourceBytes
        ) {
          throw new Error(
            `Artifact local source changed while it was being imported: "${sourcePath}".`
          )
        }
        sourceFileObservation = {
          path: sourcePath,
          sizeBytes: sourceBytes,
          mtimeMs: modificationTimeMs(copied.mtimeNs)
        }
        importedSources.set(sourceFileObservation, {
          ...sourceFileObservation,
          stats: copied,
          checksum: fileDigest.checksum
        })
      } finally {
        await sourceHandle.close()
      }
    } else {
      const maxInlineBytes =
        options.writeOptions.maxInlineBytes ?? LOCAL_RESOURCE_BUDGETS.artifactInlineBytes
      const { content, encoding } = request.source
      // Hash the same decoded chunks we count for admission. Never retain inline
      // content or rely on a mutable Buffer across the reservation await.
      // The size estimate only rules out candidates. Use the exact count for quotas.
      const candidateDigest =
        inline &&
        previous &&
        previous.pending.stats.size === BigInt(Buffer.byteLength(content, encoding))
          ? digestInlineContent(content, encoding, collectPrefix)
          : undefined
      const decodedBytes = candidateDigest?.sizeBytes ?? inlineDecodedSize(content, encoding)
      assertWithinResourceBudget('file', decodedBytes, maxInlineBytes)
      reservation = await options.writeOptions.reserveFile?.(decodedBytes)
      if (
        reservation &&
        previous &&
        previous.pending.stats.size === BigInt(decodedBytes) &&
        candidateDigest?.checksum === previous.pending.checksum
      ) {
        options.writeOptions.signal?.throwIfAborted()
        reused = await reusePublishedImport(filePath, previous)
      }
      if (reused && previous) {
        options.writeOptions.signal?.throwIfAborted()
        fileDigest = { checksum: previous.pending.checksum, sizeBytes: decodedBytes }
      } else {
        const digest =
          candidateDigest ??
          (inline && buffered && decodedBytes > IMPORT_CHUNK_BYTES && findSibling(decodedBytes)
            ? digestInlineContent(content, encoding, collectPrefix)
            : undefined)
        await prepareCopy(decodedBytes)
        const sibling = digest && findSibling(decodedBytes, digest.checksum)
        if (sibling && (await cloneVerifiedPending(sibling.path, sibling.entry.pending.stats))) {
          fileDigest = { checksum: digest!.checksum, sizeBytes: decodedBytes }
        } else {
          sampled = 0
          fileDigest = await writeInlineWithinBudget(
            temporaryPath,
            content,
            encoding,
            maxInlineBytes,
            options.writeOptions.signal,
            collectPrefix
          )
        }
      }
    }

    if (!reused) {
      validateArtifactContentType({
        filename,
        declaredContentType: request.mimeType,
        sample: sample.subarray(0, sampled)
      })
      // Journal before any backup exists, so a crash can never leave an unattributable backup.
      if ((await entryExists(filePath)) || (await entryExists(metadataPath))) {
        journalStarted = true
        await writeFile(journalPath, encodePendingStagingJournal(filename), { flag: 'wx' })
        fileBackedUp = await storage.renameIfPresent(filePath, backupPath)
        metadataBackedUp = await storage.renameIfPresent(metadataPath, metadataBackupPath)
      }
      await rename(temporaryPath, filePath)
      replacementPublished = true
    }
    // Versioned saves include the validated type in the durable route. Standalone
    // files and plan markers still need the independent metadata publication.
    if (!options.writeOptions.deferMimeTypeToRouting || request.kind) {
      await storage.writeArtifactMetadata(directory, filename, {
        mimeType: request.mimeType,
        kind: request.kind
      })
    }

    const bindVersionRouting: BindPendingArtifactVersionRouting<Routing> = async (
      routing,
      sourcePath,
      pendingDigest
    ) => {
      await options.publishRouting(routing, sourcePath, pendingDigest, !!reused)
      versionRoutingPublished = true
      publishedDigest = pendingDigest
    }
    if (!fileDigest) throw new Error('Artifact pending write completed without a file digest.')
    // Bind the digest before the version writer awaits reservation and replay lookups.
    const stats =
      buffered && reservation
        ? (reused?.refreshed ?? (await lstat(filePath, { bigint: true })))
        : undefined
    const result = await options.operation(
      {
        name: filename,
        path: filePath,
        ...(stats && stats.size === BigInt(fileDigest.sizeBytes)
          ? { digest: { stats, checksum: fileDigest.checksum } }
          : {})
      },
      sourceFileObservation,
      bindVersionRouting,
      fileDigest,
      reservation
    )
    // Only keep a proof for the last successful publication at this path.
    let recent = recentImports.get(storage)
    recent?.delete(filePath)
    const imported = sourceFileObservation && importedSources.get(sourceFileObservation)
    const verified = imported ?? (inline ? fileDigest : undefined)
    if (
      verified &&
      publishedDigest &&
      BigInt(verified.sizeBytes) === publishedDigest.stats.size &&
      verified.checksum === publishedDigest.checksum
    ) {
      if (!recent) {
        recent = new Map()
        recentImports.set(storage, recent)
      }
      recent.set(filePath, {
        // Reusing the same bytes inline preserves the last local observation.
        // The next local import still checks its own open handle against it.
        source: imported
          ? { path: imported.path, stats: imported.stats }
          : reused && previous?.source,
        pending: publishedDigest,
        mimeType: request.mimeType,
        ...((prefixDigest ?? (reused ? previous?.prefix : undefined))
          ? { prefix: prefixDigest ?? previous?.prefix }
          : {})
      })
      if (recent.size > MAX_RECENT_IMPORTS) {
        const oldest = recent.keys().next()
        if (!oldest.done) recent.delete(oldest.value)
      }
    }
    return result
  } catch (error) {
    const recoveryErrors: unknown[] = []
    let preserveReplacement = versionRoutingPublished
    // Durable staging owns these pending bytes even if publishing its routing was interrupted.
    // A failed ownership lookup must also preserve the evidence for later recovery.
    try {
      if (
        !versionRoutingPublished &&
        (replacementPublished || reused) &&
        (await options.writeOptions.preserveRecoveryState?.())
      ) {
        preserveReplacement = true
      }
    } catch (ownershipError) {
      preserveReplacement = true
      preserveFileBackup = true
      preserveMetadataBackup = true
      recoveryErrors.push(ownershipError)
    }
    if (reservation && options.writeOptions.releaseFileReservation) {
      try {
        await options.writeOptions.releaseFileReservation(reservation.id)
      } catch (releaseError) {
        recoveryErrors.push(releaseError)
      }
    }
    if (reused && !preserveReplacement) {
      try {
        const { handle, before, refreshed } = reused
        const current = await handle.stat({ bigint: true })
        if (
          current.ctimeNs === refreshed.ctimeNs &&
          current.mtimeNs === refreshed.mtimeNs &&
          current.size === before.size &&
          current.nlink === 1n
        ) {
          await handle.utimes(Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9)
        }
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError)
      }
    }
    if (replacementPublished && !preserveReplacement) {
      await Promise.all([
        rm(filePath, { force: true }).catch(() => undefined),
        rm(metadataPath, { force: true }).catch(() => undefined)
      ])
    }
    if (metadataBackedUp && !preserveReplacement) {
      try {
        await mkdir(dirname(metadataPath), { recursive: true })
        await rename(metadataBackupPath, metadataPath)
      } catch (recoveryError) {
        preserveMetadataBackup = true
        preserveFileBackup = fileBackedUp
        recoveryErrors.push(recoveryError)
      }
    }
    if (fileBackedUp && !preserveReplacement && !preserveMetadataBackup) {
      try {
        await rename(backupPath, filePath)
      } catch (recoveryError) {
        preserveFileBackup = true
        recoveryErrors.push(recoveryError)
      }
    }
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        [error, ...recoveryErrors],
        `Artifact write failed: ${artifactFailureDiagnostic(error)}. ` +
          `Artifact pending-file rollback or reservation release failed: ${[
            ...new Set(recoveryErrors.map(artifactFailureDiagnostic))
          ].join('; ')}. ` +
          (versionRoutingPublished
            ? 'Version routing was already published; this failure does not establish that the Artifact Version was rolled back. '
            : 'Version routing publication was not confirmed; rollback or reservation cleanup is incomplete. ') +
          (preserveFileBackup ? `Original file backup retained at ${backupPath}. ` : '') +
          (preserveMetadataBackup
            ? `Original metadata backup retained at ${metadataBackupPath}. `
            : '') +
          'Do not edit provenance metadata to recover this write.'
      )
    }
    throw error
  } finally {
    await reused?.handle.close().catch(() => undefined)
    if (sourceFileObservation) importedSources.delete(sourceFileObservation)
    if (copyStarted && !replacementPublished)
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    const removed = await Promise.allSettled([
      fileBackedUp && !preserveFileBackup ? rm(backupPath, { force: true }) : undefined,
      metadataBackedUp && !preserveMetadataBackup
        ? rm(metadataBackupPath, { force: true })
        : undefined
    ])
    // Keep attribution when a locked backup survives even a successful transaction.
    if (
      journalStarted &&
      !preserveFileBackup &&
      !preserveMetadataBackup &&
      removed.every((r) => r.status === 'fulfilled')
    ) {
      await rm(journalPath, { force: true }).catch(() => undefined)
    }
    staging.release()
  }
}

export {
  claimPendingStagingSuffix,
  hasRecentImport,
  isPendingStagingName,
  isPendingStagingSuffixLive,
  parsePendingStagingName,
  recentImportForReplay,
  runPendingFileTransaction,
  sweepPendingStagingDebris
}
export type {
  PendingStagingClaim,
  PendingStagingKind,
  PendingStagingSweepOptions,
  PendingStagingSweepResult,
  PendingFileTransactionOptions,
  PendingFileTransactionStorage
}
