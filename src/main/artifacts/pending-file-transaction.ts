import type {
  PendingFileTransactionOptions,
  PendingFileTransactionRequest,
  PendingFileTransactionStorage
} from './pending-file-contract'
import type { Dirent } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import type { ArtifactFile, ArtifactSourceFileObservation } from '../../shared/artifacts'
import { validateArtifactContentType } from './content-type'
import {
  assertDiskReserve,
  copyOpenFileWithinBudget,
  inlineDecodedSize,
  writeInlineWithinBudget
} from '../bounded-file-io'
import type { FileDigest } from '../bounded-file-io'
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

// Every staging entry written into a pending run, message or metadata directory uses this
// reserved namespace. Artifact filenames matching it are rejected, so enumeration can exclude
// staging entries without ever hiding a real artifact.
const PENDING_STAGING_NAME_PATTERN =
  /^\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(tmp|backup|journal)$/i

type PendingStagingKind = 'tmp' | 'backup' | 'journal'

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
      isPendingStagingName(filename)
    ) {
      return undefined
    }
    return filename
  } catch {
    return undefined
  }
}

const isMissingEntryError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  ((error as { code?: unknown }).code === 'ENOENT' ||
    (error as { code?: unknown }).code === 'ENOTDIR')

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
  directory: string
): Promise<Map<string, Set<PendingStagingKind>>> => {
  const bySuffix = new Map<string, Set<PendingStagingKind>>()
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isMissingEntryError(error)) return bySuffix
    throw error
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parsePendingStagingName(entry.name)
    // Only the canonical lowercase spelling is ever produced; leave anything else untouched.
    if (!parsed || entry.name !== `.${parsed.suffix}.${parsed.kind}`) continue
    const kinds = bySuffix.get(parsed.suffix) ?? new Set<PendingStagingKind>()
    kinds.add(parsed.kind)
    bySuffix.set(parsed.suffix, kinds)
  }
  return bySuffix
}

type PendingStagingSweepResult = {
  // Staging names still present in the swept directory and its metadata directory. They hold the
  // only copy of original bytes whose authority could not be proven, so a caller that moves or
  // deletes the directory must carry them along.
  retainedFiles: string[]
  retainedMetadataFiles: string[]
}

type PendingStagingSweepOptions = {
  directory: string
  metadataDirectory: string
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
  const [files, metadataFiles] = await Promise.all([
    readStagingNames(directory),
    readStagingNames(metadataDirectory)
  ])
  const retainedFiles: string[] = []
  const retainedMetadataFiles: string[] = []
  for (const suffix of new Set([...files.keys(), ...metadataFiles.keys()])) {
    if (isPendingStagingSuffixLive(suffix)) continue
    const name = (kind: PendingStagingKind): string => `.${suffix}.${kind}`
    const kinds = files.get(suffix) ?? new Set<PendingStagingKind>()
    const metadataKinds = metadataFiles.get(suffix) ?? new Set<PendingStagingKind>()
    const backupPath = join(directory, name('backup'))
    const journalPath = join(directory, name('journal'))
    const metadataBackupPath = join(metadataDirectory, name('backup'))
    // Deleting dead debris is best effort: a locked file is retried by the next sweep.
    const discard = (path: string): Promise<void> =>
      rm(path, { force: true }).catch(() => undefined)
    if (kinds.has('tmp')) await discard(join(directory, name('tmp')))
    if (metadataKinds.has('tmp')) await discard(join(metadataDirectory, name('tmp')))
    if (!kinds.has('backup') && !metadataKinds.has('backup')) {
      if (kinds.has('journal')) await discard(journalPath)
      continue
    }
    const filename = kinds.has('journal')
      ? decodePendingStagingJournal(await readFile(journalPath, 'utf8').catch(() => ''))
      : undefined
    const restore = options.restore
    if (filename && restore) {
      await restore.withFileLock(filename, async () => {
        for (const candidate of [directory, ...(restore.conflictDirectories ?? [])]) {
          if (await entryExists(join(candidate, filename))) return
        }
        try {
          if (kinds.has('backup')) await rename(backupPath, join(directory, filename))
          if (metadataKinds.has('backup')) {
            const metadataPath = options.getArtifactMetadataPath(directory, filename)
            await mkdir(dirname(metadataPath), { recursive: true })
            await rename(metadataBackupPath, metadataPath)
          }
        } catch {
          // Whatever is still staged stays retained; a later sweep retries or carries it along.
          return
        }
        await discard(journalPath)
      })
    }
    if (await entryExists(backupPath)) retainedFiles.push(name('backup'))
    if (await entryExists(journalPath)) retainedFiles.push(name('journal'))
    if (await entryExists(metadataBackupPath)) retainedMetadataFiles.push(name('backup'))
  }
  return { retainedFiles, retainedMetadataFiles }
}

type PendingFileBudgetReservation = {
  id: string
  fileBytes: number
}

type BindPendingArtifactVersionRouting<Routing> = (
  routing: Routing,
  sourcePath: string
) => Promise<void>

const runPendingFileTransaction = async <Result, Routing>(options: {
  request: PendingFileTransactionRequest
  writeOptions: PendingFileTransactionOptions
  storage: PendingFileTransactionStorage
  publishRouting: BindPendingArtifactVersionRouting<Routing>
  operation: (
    artifact: ArtifactFile,
    sourceFileObservation: ArtifactSourceFileObservation | undefined,
    bindVersionRouting: BindPendingArtifactVersionRouting<Routing>,
    fileDigest: FileDigest,
    reservation: PendingFileBudgetReservation | undefined
  ) => Promise<Result>
}): Promise<Result> => {
  const { request, storage } = options
  const { projectId, sessionId, runId, filename } = request
  const directory = storage.getPendingRunDir(projectId, sessionId, runId)
  const filePath = join(directory, filename)
  // Staging names must not extend a caller's already-valid, potentially maximum-length name.
  const staging = claimPendingStagingSuffix()
  const temporaryPath = join(directory, staging.name('tmp'))
  const backupPath = join(directory, staging.name('backup'))
  const journalPath = join(directory, staging.name('journal'))
  const metadataPath = storage.getArtifactMetadataPath(directory, filename)
  const metadataBackupPath = join(dirname(metadataPath), staging.name('backup'))
  let fileBackedUp = false
  let metadataBackedUp = false
  let preserveFileBackup = false
  let preserveMetadataBackup = false
  let replacementPublished = false
  let versionRoutingPublished = false
  let sourceFileObservation: ArtifactSourceFileObservation | undefined
  let fileDigest: FileDigest | undefined
  let reservation: PendingFileBudgetReservation | undefined

  try {
    await mkdir(directory, { recursive: true })
    if (request.source.kind === 'localPath') {
      const sourcePath = await storage.resolveAllowedImportFilePath(
        request.source.path,
        options.writeOptions.allowedImportRoots ?? [],
        options.writeOptions.relativeBaseDirs,
        'artifact',
        options.writeOptions.grantedImportRoots
      )
      const sourceHandle = await open(sourcePath, 'r')
      try {
        const beforeCopy = await sourceHandle.stat()
        if (!beforeCopy.isFile()) {
          throw new Error(`Artifact local source is not a regular file: "${sourcePath}".`)
        }
        const maxFileBytes =
          options.writeOptions.maxFileBytes ?? LOCAL_RESOURCE_BUDGETS.artifactFileBytes
        assertWithinResourceBudget('file', beforeCopy.size, maxFileBytes)
        reservation = await options.writeOptions.reserveFile?.(beforeCopy.size)
        if (reservation && reservation.fileBytes !== beforeCopy.size) {
          throw new Error('Artifact file reservation does not match the preflight source size.')
        }
        assertDiskReserve(
          await availableBytes(directory),
          beforeCopy.size,
          options.writeOptions.diskReserveBytes ?? LOCAL_RESOURCE_BUDGETS.diskReserveBytes
        )
        fileDigest = await copyOpenFileWithinBudget(
          sourceHandle,
          temporaryPath,
          reservation ? Math.min(maxFileBytes, reservation.fileBytes) : maxFileBytes,
          options.writeOptions.signal
        )
        const afterCopy = await sourceHandle.stat()
        if (afterCopy.size !== beforeCopy.size || afterCopy.mtimeMs !== beforeCopy.mtimeMs) {
          throw new Error(
            `Artifact local source changed while it was being imported: "${sourcePath}".`
          )
        }
        sourceFileObservation = {
          path: sourcePath,
          sizeBytes: afterCopy.size,
          mtimeMs: afterCopy.mtimeMs
        }
      } finally {
        await sourceHandle.close()
      }
    } else {
      const maxInlineBytes =
        options.writeOptions.maxInlineBytes ?? LOCAL_RESOURCE_BUDGETS.artifactInlineBytes
      const decodedBytes = inlineDecodedSize(request.source.content, request.source.encoding)
      assertWithinResourceBudget('file', decodedBytes, maxInlineBytes)
      reservation = await options.writeOptions.reserveFile?.(decodedBytes)
      assertDiskReserve(
        await availableBytes(directory),
        decodedBytes,
        options.writeOptions.diskReserveBytes ?? LOCAL_RESOURCE_BUDGETS.diskReserveBytes
      )
      fileDigest = await writeInlineWithinBudget(
        temporaryPath,
        request.source.content,
        request.source.encoding,
        maxInlineBytes,
        options.writeOptions.signal
      )
    }

    validateArtifactContentType({
      filename,
      declaredContentType: request.mimeType,
      sample: await storage.readFilePrefix(temporaryPath)
    })
    // Journal before any backup exists, so a crash can never leave an unattributable backup.
    if ((await entryExists(filePath)) || (await entryExists(metadataPath))) {
      await writeFile(journalPath, encodePendingStagingJournal(filename), { flag: 'wx' })
    }
    fileBackedUp = await storage.renameIfPresent(filePath, backupPath)
    metadataBackedUp = await storage.renameIfPresent(metadataPath, metadataBackupPath)
    await rename(temporaryPath, filePath)
    replacementPublished = true
    await storage.writeArtifactMetadata(directory, filename, {
      mimeType: request.mimeType,
      kind: request.kind
    })

    const artifact = await storage.createArtifactFile({
      projectId,
      sessionId,
      runId,
      filename,
      filePath,
      mimeType: request.mimeType,
      metadata: { kind: request.kind }
    })
    const bindVersionRouting: BindPendingArtifactVersionRouting<Routing> = async (
      routing,
      sourcePath
    ) => {
      await options.publishRouting(routing, sourcePath)
      versionRoutingPublished = true
    }
    if (!fileDigest) throw new Error('Artifact pending write completed without a file digest.')
    const result = await options.operation(
      artifact,
      sourceFileObservation,
      bindVersionRouting,
      fileDigest,
      reservation
    )
    await Promise.all([
      rm(backupPath, { force: true }).catch(() => undefined),
      rm(metadataBackupPath, { force: true }).catch(() => undefined)
    ])
    await rm(journalPath, { force: true }).catch(() => undefined)
    return result
  } catch (error) {
    const recoveryErrors: unknown[] = []
    let preserveReplacement = versionRoutingPublished
    // Durable staging owns these pending bytes even if publishing its routing was interrupted.
    // A failed ownership lookup must also preserve the evidence for later recovery.
    try {
      if (
        !versionRoutingPublished &&
        replacementPublished &&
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
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    if (replacementPublished && !preserveReplacement) {
      await Promise.all([
        rm(filePath, { force: true }).catch(() => undefined),
        rm(metadataPath, { force: true }).catch(() => undefined)
      ])
    }
    if (fileBackedUp && !preserveReplacement) {
      try {
        await rename(backupPath, filePath)
      } catch (recoveryError) {
        preserveFileBackup = true
        recoveryErrors.push(recoveryError)
      }
    }
    if (metadataBackedUp && !preserveReplacement) {
      try {
        await mkdir(dirname(metadataPath), { recursive: true })
        await rename(metadataBackupPath, metadataPath)
      } catch (recoveryError) {
        preserveMetadataBackup = true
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
    await Promise.all([
      rm(temporaryPath, { force: true }).catch(() => undefined),
      preserveFileBackup
        ? Promise.resolve()
        : rm(backupPath, { force: true }).catch(() => undefined),
      preserveMetadataBackup
        ? Promise.resolve()
        : rm(metadataBackupPath, { force: true }).catch(() => undefined)
    ])
    // A retained backup keeps its journal, so a later sweep can restore it under its own name.
    if (!preserveFileBackup && !preserveMetadataBackup) {
      await rm(journalPath, { force: true }).catch(() => undefined)
    }
    staging.release()
  }
}

export {
  claimPendingStagingSuffix,
  isPendingStagingName,
  isPendingStagingSuffixLive,
  parsePendingStagingName,
  runPendingFileTransaction,
  sweepPendingStagingDebris
}
export type {
  PendingFileBudgetReservation,
  PendingStagingClaim,
  PendingStagingKind,
  PendingStagingSweepOptions,
  PendingStagingSweepResult,
  PendingFileTransactionOptions,
  PendingFileTransactionStorage
}
