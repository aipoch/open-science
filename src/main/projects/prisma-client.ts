import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { PrismaClient } from '@prisma/client'

import { migrationSqlExecutor } from '../database/migration-sql-executor.js'
import type { SchemaMigrationOptions } from '../database/migration-service.js'
import type { ApplicationDatabaseOpenOptions } from '../database/storage-maintenance.js'

const PROJECT_DB_FILE = 'open-science.db'
// SQLite PRAGMAs used by migrations and runtime tuning are connection-scoped. Keeping a single
// connection also avoids unnecessary SQLITE_BUSY contention for the local application database.
const PROJECT_DB_CONNECTION_LIMIT = 1
const PROJECT_DB_CACHE_SIZE_KIB = -65_536
const PROJECT_DB_MMAP_SIZE_BYTES = 268_435_456
const projectDatabasePath = (configRoot: string): string =>
  join(configRoot, PROJECT_DB_FILE).replace(/\\/g, '/')

// Builds a client bound to the SQLite file under the given config root. Not a singleton, so tests can
// point separate clients at temp directories. Backslashes are normalized so the file: URL is valid on
// Windows (Prisma's SQLite connector expects forward slashes).
const createProjectDbClient = (configRoot: string): PrismaClient => {
  const dbPath = projectDatabasePath(configRoot)

  return new PrismaClient({
    datasources: {
      db: { url: `file:${dbPath}?connection_limit=${PROJECT_DB_CONNECTION_LIMIT}` }
    }
  })
}

type ProjectDbConfigurationOptions = {
  platform?: NodeJS.Platform
}

// Enables WAL journaling and connection-scoped cache/sync tuning on the single application
// database connection. mmap_size stays disabled on Windows so active file mappings cannot block
// incremental_vacuum/VACUUM file truncation, conflict with external/antivirus file locks, or turn
// external I/O faults into uncatchable structured exceptions.
const configureProjectDbClient = async (
  client: PrismaClient,
  options: ProjectDbConfigurationOptions = {}
): Promise<void> => {
  const platform = options.platform ?? process.platform
  const [journalRow] = await migrationSqlExecutor.query<Array<{ journal_mode?: string }>>(
    client,
    'PRAGMA journal_mode = WAL'
  )
  if (journalRow?.journal_mode?.toLowerCase() === 'wal') {
    await migrationSqlExecutor.query(client, 'PRAGMA synchronous = NORMAL')
  }
  await migrationSqlExecutor.query(client, `PRAGMA cache_size = ${PROJECT_DB_CACHE_SIZE_KIB}`)
  await migrationSqlExecutor.query(client, 'PRAGMA temp_store = MEMORY')
  await migrationSqlExecutor.query(
    client,
    `PRAGMA mmap_size = ${platform === 'win32' ? 0 : PROJECT_DB_MMAP_SIZE_BYTES}`
  )
}

let clientPromise: Promise<PrismaClient> | undefined

// The migration manifest is evaluated only when a client is opened, not when this module loads.
const loadMigrationService = (): Promise<typeof import('../database/migration-service.js')> =>
  import('../database/migration-service.js')
const loadStorageMaintenance = (): Promise<typeof import('../database/storage-maintenance.js')> =>
  import('../database/storage-maintenance.js')

// Production singleton: ensures the storage directory exists and resolves only after schema
// verification and best-effort space reclamation, while no other runtime work holds the connection.
const getProjectDbClient = (
  configRoot: string,
  migrationOptions: ApplicationDatabaseOpenOptions = {}
): Promise<PrismaClient> => {
  if (!clientPromise) {
    const pending = (async () => {
      let client: PrismaClient | undefined
      let migrationService: Awaited<ReturnType<typeof loadMigrationService>> | undefined

      try {
        migrationService = await loadMigrationService()
        await mkdir(configRoot, { recursive: true })
        client = createProjectDbClient(configRoot)
        await configureProjectDbClient(client)
        await migrationService.migrateApplicationDatabase(client, {
          verificationMode: 'fast',
          ...migrationOptions,
          databasePath: projectDatabasePath(configRoot)
        })
      } catch (error) {
        await client?.$disconnect().catch(() => undefined)
        throw migrationService?.classifyDatabaseFailure(error, 'open') ?? error
      }

      // Startup awaits this pass. Maintenance failures are non-fatal and retried on later opens.
      try {
        const { maintainApplicationDatabaseStorage } = await loadStorageMaintenance()
        const report = await maintainApplicationDatabaseStorage(client, {
          databasePath: projectDatabasePath(configRoot)
        })
        try {
          migrationOptions.onStorageMaintenance?.(report)
        } catch {
          // A diagnostic sink failure must not invalidate a verified database.
        }
      } catch (error) {
        try {
          migrationOptions.onStorageMaintenanceFailed?.(error)
        } catch {
          // A diagnostic sink failure must not invalidate a verified database.
        }
      }

      return client
    })()

    clientPromise = pending
    pending.catch(() => {
      if (clientPromise === pending) clientPromise = undefined
    })
  }

  return clientPromise
}

// Releases the process-wide authority-store connection before operations that require an exclusive
// SQLite checkpoint. The next repository read lazily creates a fresh client.
const disconnectProjectDbClient = async (): Promise<void> => {
  const pending = clientPromise
  if (!pending) return

  clientPromise = undefined
  const client = await pending.catch(() => undefined)
  await client?.$disconnect()
}

const migrateApplicationDatabase = (
  client: PrismaClient,
  options?: SchemaMigrationOptions
): ReturnType<(typeof import('../database/migration-service.js'))['migrateApplicationDatabase']> =>
  loadMigrationService().then(({ migrateApplicationDatabase }) =>
    migrateApplicationDatabase(client, options)
  )

export {
  PROJECT_DB_CACHE_SIZE_KIB,
  PROJECT_DB_MMAP_SIZE_BYTES,
  configureProjectDbClient,
  createProjectDbClient,
  disconnectProjectDbClient,
  getProjectDbClient,
  migrateApplicationDatabase
}
export type { ProjectDbConfigurationOptions }
