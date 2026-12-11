import { stat, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'

import type { PrismaClient } from '@prisma/client'

import { migrationSqlExecutor } from './migration-sql-executor.js'
import type { SchemaMigrationOptions } from './migration-service.js'

// Physical space reclamation for the application database. PRAGMAs here change page bookkeeping,
// not the schema, so they stay outside the migration manifest. The owner runs only while the
// database startup gate holds the process-wide connection and no runtime work has started.

const MIB_BYTES = 1024 * 1024
// A one-time `VACUUM` rewrites the file inside the blocking startup check. Above this size the
// conversion is deferred (and retried on each startup) rather than stalling the window for long.
const MAX_INCREMENTAL_CONVERSION_DATABASE_BYTES = 128 * MIB_BYTES
// Headroom left on each volume after the conversion's temporary copy and rollback journal.
const INCREMENTAL_CONVERSION_FREE_SPACE_RESERVE_BYTES = 64 * MIB_BYTES
// Free pages below this are cheaper to reuse in place than to return to the filesystem.
const MIN_INCREMENTAL_VACUUM_FREE_BYTES = 4 * MIB_BYTES
// Bounds one startup pass so a large backlog is returned over several launches, not one stall.
const MAX_INCREMENTAL_VACUUM_BYTES = 64 * MIB_BYTES

const AUTO_VACUUM_NONE = 0
const AUTO_VACUUM_INCREMENTAL = 2

type DatabaseStoragePages = {
  autoVacuum: number
  pageSize: number
  pageCount: number
  freePages: number
}

type IncrementalConversionSkipReason =
  'database-too-large' | 'insufficient-free-space' | 'free-space-unavailable'

type SkippedConversion = {
  status: 'skipped'
  reason: IncrementalConversionSkipReason
  requiredBytes?: number
  availableBytes?: number
}

type DatabaseStorageMaintenanceReport = {
  databaseBytes: number
  conversion:
    | { status: 'not-needed' }
    | { status: 'converted'; durationMs: number }
    | SkippedConversion
    | { status: 'failed'; error: unknown }
  reclaimedPages: number
  freePagesBefore: number
  durationMs: number
}

type DatabaseStorageMaintenanceOptions = {
  databasePath: string
  // Injectable for tests; production reads the volume through statfs.
  readAvailableBytes?: (directory: string) => Promise<number>
  // Where SQLite writes the temporary copy during `VACUUM`. Defaults to the OS temp directory.
  temporaryDirectory?: string
  // Defaults to MAX_INCREMENTAL_CONVERSION_DATABASE_BYTES; overridable for tests.
  maxConversionDatabaseBytes?: number
}

// The production open path accepts the migration options plus a storage-maintenance observer.
type ApplicationDatabaseOpenOptions = SchemaMigrationOptions & {
  onStorageMaintenance?: (report: DatabaseStorageMaintenanceReport) => void
  onStorageMaintenanceFailed?: (error: unknown) => void
}

const readAvailableBytesFromVolume = async (directory: string): Promise<number> => {
  const stats = await statfs(directory)
  return Number(stats.bavail) * Number(stats.bsize)
}

const readStoragePages = async (client: PrismaClient): Promise<DatabaseStoragePages> => {
  const [row] = await migrationSqlExecutor.query<
    Array<Record<keyof DatabaseStoragePages, bigint | number>>
  >(
    client,
    `SELECT (SELECT "auto_vacuum" FROM pragma_auto_vacuum) AS "autoVacuum", (SELECT "page_size" FROM pragma_page_size) AS "pageSize", (SELECT "page_count" FROM pragma_page_count) AS "pageCount", (SELECT "freelist_count" FROM pragma_freelist_count) AS "freePages"`
  )
  return {
    autoVacuum: Number(row?.autoVacuum ?? 0),
    pageSize: Number(row?.pageSize ?? 0),
    pageCount: Number(row?.pageCount ?? 0),
    freePages: Number(row?.freePages ?? 0)
  }
}

const sameDevice = async (left: string, right: string): Promise<boolean> => {
  try {
    const [leftStats, rightStats] = await Promise.all([stat(left), stat(right)])
    return leftStats.dev === rightStats.dev
  } catch {
    // Unknown placement is treated as one volume, which demands the larger total.
    return true
  }
}

// `VACUUM` writes a compact temporary copy (temp directory) and records original/rebuilt pages in
// the rollback journal or WAL beside the database. Budget live pages for the temporary copy and
// the full original file beside the database.
const checkConversionSpace = async (
  databaseBytes: number,
  liveBytes: number,
  options: DatabaseStorageMaintenanceOptions
): Promise<SkippedConversion | undefined> => {
  const maxDatabaseBytes =
    options.maxConversionDatabaseBytes ?? MAX_INCREMENTAL_CONVERSION_DATABASE_BYTES
  if (liveBytes > maxDatabaseBytes) {
    return { status: 'skipped', reason: 'database-too-large' }
  }
  const readAvailable = options.readAvailableBytes ?? readAvailableBytesFromVolume
  const databaseDirectory = dirname(options.databasePath)
  const temporaryDirectory = options.temporaryDirectory ?? tmpdir()
  const reserve = INCREMENTAL_CONVERSION_FREE_SPACE_RESERVE_BYTES
  const requirements = (await sameDevice(databaseDirectory, temporaryDirectory))
    ? [{ directory: databaseDirectory, bytes: databaseBytes + liveBytes + reserve }]
    : [
        { directory: databaseDirectory, bytes: databaseBytes + reserve },
        { directory: temporaryDirectory, bytes: liveBytes + reserve }
      ]
  for (const requirement of requirements) {
    let availableBytes: number
    try {
      availableBytes = await readAvailable(requirement.directory)
    } catch {
      return {
        status: 'skipped',
        reason: 'free-space-unavailable',
        requiredBytes: requirement.bytes
      }
    }
    if (!Number.isFinite(availableBytes) || availableBytes < requirement.bytes) {
      return {
        status: 'skipped',
        reason: 'insufficient-free-space',
        requiredBytes: requirement.bytes,
        availableBytes
      }
    }
  }
  return undefined
}

const truncateWalIfActive = async (client: PrismaClient): Promise<void> => {
  const [journalRow] = await migrationSqlExecutor.query<Array<{ journal_mode?: string }>>(
    client,
    'PRAGMA journal_mode'
  )
  if (journalRow?.journal_mode?.toLowerCase() === 'wal') {
    await migrationSqlExecutor.query(client, 'PRAGMA wal_checkpoint(TRUNCATE)')
  }
}

// Returns free pages to the filesystem when an incremental database has accumulated enough of them.
// Bounded in pages so a caller can run it opportunistically without stalling other queries.
const reclaimApplicationDatabaseFreePages = async (
  client: PrismaClient,
  storage?: DatabaseStoragePages
): Promise<{ freePagesBefore: number; reclaimedPages: number }> => {
  const current = storage ?? (await readStoragePages(client))
  if (current.autoVacuum !== AUTO_VACUUM_INCREMENTAL || current.pageSize <= 0) {
    return { freePagesBefore: current.freePages, reclaimedPages: 0 }
  }
  if (current.freePages * current.pageSize < MIN_INCREMENTAL_VACUUM_FREE_BYTES) {
    return { freePagesBefore: current.freePages, reclaimedPages: 0 }
  }
  const maxPages = Math.max(1, Math.floor(MAX_INCREMENTAL_VACUUM_BYTES / current.pageSize))
  await migrationSqlExecutor.query(client, `PRAGMA incremental_vacuum(${maxPages})`)
  const after = await readStoragePages(client)
  const reclaimedPages = Math.max(0, current.freePages - after.freePages)
  if (reclaimedPages > 0) {
    await truncateWalIfActive(client)
  }
  return {
    freePagesBefore: current.freePages,
    reclaimedPages
  }
}

// Converts a legacy (auto_vacuum=NONE) database to incremental mode once, when the volume has room
// and the rewrite is small enough for startup, then trims the freelist. Never throws for storage
// conditions: a skipped or failed conversion leaves the database intact and retries next startup.
const maintainApplicationDatabaseStorage = async (
  client: PrismaClient,
  options: DatabaseStorageMaintenanceOptions
): Promise<DatabaseStorageMaintenanceReport> => {
  const startedAt = Date.now()
  let storage = await readStoragePages(client)
  const databaseBytes = storage.pageSize * storage.pageCount
  let conversion: DatabaseStorageMaintenanceReport['conversion'] = { status: 'not-needed' }

  if (storage.autoVacuum === AUTO_VACUUM_NONE) {
    const liveBytes = databaseBytes - storage.pageSize * storage.freePages
    const skipped = await checkConversionSpace(databaseBytes, liveBytes, options)
    if (skipped) {
      conversion = skipped
    } else {
      const conversionStartedAt = Date.now()
      try {
        // On a non-empty database the mode is recorded only by the following full rewrite.
        await migrationSqlExecutor.execute(client, 'PRAGMA auto_vacuum = INCREMENTAL')
        await migrationSqlExecutor.execute(client, 'VACUUM')
        storage = await readStoragePages(client)
        conversion =
          storage.autoVacuum === AUTO_VACUUM_INCREMENTAL
            ? { status: 'converted', durationMs: Date.now() - conversionStartedAt }
            : {
                status: 'failed',
                error: new Error(`auto_vacuum remained ${storage.autoVacuum} after VACUUM.`)
              }
      } catch (error) {
        conversion = { status: 'failed', error }
        storage = await readStoragePages(client)
      }
    }
  }

  const { freePagesBefore, reclaimedPages } = await reclaimApplicationDatabaseFreePages(
    client,
    storage
  )
  if (conversion.status === 'converted' && reclaimedPages === 0) {
    await truncateWalIfActive(client)
  }
  return {
    databaseBytes,
    conversion,
    freePagesBefore,
    reclaimedPages,
    durationMs: Date.now() - startedAt
  }
}

export {
  INCREMENTAL_CONVERSION_FREE_SPACE_RESERVE_BYTES,
  MAX_INCREMENTAL_CONVERSION_DATABASE_BYTES,
  MAX_INCREMENTAL_VACUUM_BYTES,
  MIN_INCREMENTAL_VACUUM_FREE_BYTES,
  maintainApplicationDatabaseStorage,
  reclaimApplicationDatabaseFreePages
}
export type {
  ApplicationDatabaseOpenOptions,
  DatabaseStorageMaintenanceOptions,
  DatabaseStorageMaintenanceReport
}
