import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  configureProjectDbClient,
  disconnectProjectDbClient,
  getProjectDbClient
} from '../projects/prisma-client'
import { registerDatabaseFixture } from './migrated-database.test-support'
import {
  MIN_INCREMENTAL_VACUUM_FREE_BYTES,
  maintainApplicationDatabaseStorage,
  reclaimApplicationDatabaseFreePages,
  type DatabaseStorageMaintenanceReport
} from './storage-maintenance'

const GIB_BYTES = 1024 * 1024 * 1024
const plentyOfSpace = (): Promise<number> => Promise.resolve(100 * GIB_BYTES)

const readPragma = async (client: PrismaClient, name: string): Promise<string | number> => {
  const [row] = await client.$queryRawUnsafe<Array<Record<string, bigint | number | string>>>(
    `PRAGMA ${name}`
  )
  const value = Object.values(row ?? {})[0]
  return typeof value === 'bigint' ? Number(value) : (value as string | number)
}

describe('application database storage maintenance', () => {
  const openLegacyDatabase = registerDatabaseFixture()
  let root: string | undefined
  let client: PrismaClient | undefined

  afterEach(async () => {
    await client?.$disconnect()
    client = undefined
    await disconnectProjectDbClient()
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    root = undefined
  })

  // Builds a database the way every release before this change did: auto_vacuum=NONE.
  const createLegacyModeDatabase = async (): Promise<{
    client: PrismaClient
    databasePath: string
  }> => {
    root = await mkdtemp(join(tmpdir(), 'open-science-storage-maintenance-'))
    client = await openLegacyDatabase(root)
    return { client, databasePath: join(root, 'open-science.db') }
  }

  const insertProjects = async (
    target: PrismaClient,
    count: number,
    bytes: number
  ): Promise<void> => {
    const description = 'x'.repeat(bytes)
    await target.project.createMany({
      data: Array.from({ length: count }, (_, index) => ({
        id: `bulk-${index}`,
        name: 'Bulk',
        description
      }))
    })
  }

  it('opens a fresh production database in incremental auto_vacuum mode with WAL journaling', async () => {
    root = await mkdtemp(join(tmpdir(), 'open-science-storage-maintenance-fresh-'))
    const onStorageMaintenance = vi.fn<(report: DatabaseStorageMaintenanceReport) => void>()

    const opened = await getProjectDbClient(root, { onStorageMaintenance })

    expect(await readPragma(opened, 'auto_vacuum')).toBe(2)
    expect(String(await readPragma(opened, 'journal_mode')).toLowerCase()).toBe('wal')
    expect(onStorageMaintenance).toHaveBeenCalledWith(
      expect.objectContaining({ conversion: expect.objectContaining({ status: 'converted' }) })
    )
    expect((await stat(join(root, 'open-science.db-wal'))).size).toBe(0)
    expect(await readPragma(opened, 'integrity_check')).toBe('ok')

    // The next startup has nothing to convert.
    await disconnectProjectDbClient()
    const reopened = await getProjectDbClient(root, { onStorageMaintenance })
    expect(onStorageMaintenance).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversion: { status: 'not-needed' } })
    )
    expect(await readPragma(reopened, 'auto_vacuum')).toBe(2)
    expect(String(await readPragma(reopened, 'journal_mode')).toLowerCase()).toBe('wal')
  })

  it('converts an existing non-incremental database when the volume has room', async () => {
    const { client: legacy, databasePath } = await createLegacyModeDatabase()
    await legacy.project.create({ data: { id: 'kept', name: 'Kept project' } })
    expect(await readPragma(legacy, 'auto_vacuum')).toBe(0)
    const readAvailableBytes = vi.fn(plentyOfSpace)

    const report = await maintainApplicationDatabaseStorage(legacy, {
      databasePath,
      readAvailableBytes
    })

    expect(report.conversion.status).toBe('converted')
    expect(readAvailableBytes).toHaveBeenCalled()
    expect(await readPragma(legacy, 'auto_vacuum')).toBe(2)
    expect(await readPragma(legacy, 'integrity_check')).toBe('ok')
    await expect(
      legacy.project.findUniqueOrThrow({ where: { id: 'kept' } })
    ).resolves.toMatchObject({ name: 'Kept project' })
  })

  it('defers conversion without touching the database when free space is insufficient', async () => {
    const { client: legacy, databasePath } = await createLegacyModeDatabase()

    const report = await maintainApplicationDatabaseStorage(legacy, {
      databasePath,
      readAvailableBytes: () => Promise.resolve(1024)
    })

    expect(report.conversion).toMatchObject({
      status: 'skipped',
      reason: 'insufficient-free-space',
      availableBytes: 1024
    })
    expect((report.conversion as { requiredBytes: number }).requiredBytes).toBeGreaterThan(
      report.databaseBytes
    )
    expect(await readPragma(legacy, 'auto_vacuum')).toBe(0)

    // A later startup with room retries and converts.
    const retried = await maintainApplicationDatabaseStorage(legacy, {
      databasePath,
      readAvailableBytes: plentyOfSpace
    })
    expect(retried.conversion.status).toBe('converted')
    expect(await readPragma(legacy, 'auto_vacuum')).toBe(2)
  })

  it('defers conversion when free space cannot be read or the database exceeds the startup limit', async () => {
    const { client: legacy, databasePath } = await createLegacyModeDatabase()

    await expect(
      maintainApplicationDatabaseStorage(legacy, {
        databasePath,
        readAvailableBytes: () => Promise.reject(new Error('statfs unavailable'))
      })
    ).resolves.toMatchObject({
      conversion: { status: 'skipped', reason: 'free-space-unavailable' }
    })
    const readAvailableBytes = vi.fn(plentyOfSpace)
    await expect(
      maintainApplicationDatabaseStorage(legacy, {
        databasePath,
        readAvailableBytes,
        maxConversionDatabaseBytes: 1024
      })
    ).resolves.toMatchObject({ conversion: { status: 'skipped', reason: 'database-too-large' } })
    expect(readAvailableBytes).not.toHaveBeenCalled()
    expect(await readPragma(legacy, 'auto_vacuum')).toBe(0)
  })

  it('returns freed pages to the filesystem after large deletions', async () => {
    const { client: legacy, databasePath } = await createLegacyModeDatabase()
    await maintainApplicationDatabaseStorage(legacy, {
      databasePath,
      readAvailableBytes: plentyOfSpace
    })
    await insertProjects(legacy, 160, 64 * 1024)
    const grownBytes = (await stat(databasePath)).size
    await legacy.project.deleteMany({ where: { name: 'Bulk' } })
    const pageSize = Number(await readPragma(legacy, 'page_size'))
    const freePages = Number(await readPragma(legacy, 'freelist_count'))
    expect(freePages * pageSize).toBeGreaterThanOrEqual(MIN_INCREMENTAL_VACUUM_FREE_BYTES)
    // Without reclamation the deleted pages stay inside the file.
    expect((await stat(databasePath)).size).toBe(grownBytes)

    const result = await reclaimApplicationDatabaseFreePages(legacy)

    expect(result.freePagesBefore).toBe(freePages)
    expect(result.reclaimedPages).toBe(freePages)
    expect(Number(await readPragma(legacy, 'freelist_count'))).toBe(0)
    expect((await stat(databasePath)).size).toBeLessThanOrEqual(grownBytes - freePages * pageSize)
    expect(await readPragma(legacy, 'integrity_check')).toBe('ok')
  })

  it('leaves small freelists and non-incremental databases alone', async () => {
    const { client: legacy, databasePath } = await createLegacyModeDatabase()
    await insertProjects(legacy, 160, 64 * 1024)
    await legacy.project.deleteMany({ where: { name: 'Bulk' } })
    const freePages = Number(await readPragma(legacy, 'freelist_count'))

    // auto_vacuum=NONE cannot shrink incrementally.
    await expect(reclaimApplicationDatabaseFreePages(legacy)).resolves.toEqual({
      freePagesBefore: freePages,
      reclaimedPages: 0
    })

    const physicalBytes = (await stat(databasePath)).size
    const converted = await maintainApplicationDatabaseStorage(legacy, {
      databasePath,
      maxConversionDatabaseBytes: physicalBytes - 1,
      readAvailableBytes: plentyOfSpace
    })
    expect(converted.conversion.status).toBe('converted')
    expect((await stat(databasePath)).size).toBeLessThan(physicalBytes)
    await insertProjects(legacy, 4, 64 * 1024)
    await legacy.project.deleteMany({ where: { name: 'Bulk' } })
    const smallFreelist = Number(await readPragma(legacy, 'freelist_count'))
    expect(smallFreelist).toBeGreaterThan(0)
    await expect(reclaimApplicationDatabaseFreePages(legacy)).resolves.toEqual({
      freePagesBefore: smallFreelist,
      reclaimedPages: 0
    })
  })

  it('converts and reclaims freed pages on disk in WAL mode while truncating the WAL', async () => {
    const { client: walClient, databasePath } = await createLegacyModeDatabase()
    await configureProjectDbClient(walClient)

    const report = await maintainApplicationDatabaseStorage(walClient, {
      databasePath,
      readAvailableBytes: plentyOfSpace
    })
    expect(report.conversion.status).toBe('converted')
    expect(await readPragma(walClient, 'auto_vacuum')).toBe(2)
    expect(String(await readPragma(walClient, 'journal_mode')).toLowerCase()).toBe('wal')
    expect((await stat(`${databasePath}-wal`)).size).toBe(0)

    await insertProjects(walClient, 160, 64 * 1024)
    await walClient.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)')
    const grownBytes = (await stat(databasePath)).size

    await walClient.project.deleteMany({ where: { name: 'Bulk' } })
    const pageSize = Number(await readPragma(walClient, 'page_size'))
    const freePages = Number(await readPragma(walClient, 'freelist_count'))
    expect(freePages * pageSize).toBeGreaterThanOrEqual(MIN_INCREMENTAL_VACUUM_FREE_BYTES)

    const result = await reclaimApplicationDatabaseFreePages(walClient)

    expect(result.freePagesBefore).toBe(freePages)
    expect(result.reclaimedPages).toBe(freePages)
    expect(Number(await readPragma(walClient, 'freelist_count'))).toBe(0)
    expect((await stat(databasePath)).size).toBeLessThanOrEqual(grownBytes - freePages * pageSize)
    expect((await stat(`${databasePath}-wal`)).size).toBe(0)
    expect(await readPragma(walClient, 'integrity_check')).toBe('ok')
  })

  it('reports zero reclaimed pages when an active WAL reader blocks truncation', async () => {
    const { client: walClient, databasePath } = await createLegacyModeDatabase()
    await configureProjectDbClient(walClient)
    await maintainApplicationDatabaseStorage(walClient, {
      databasePath,
      readAvailableBytes: plentyOfSpace
    })

    await insertProjects(walClient, 160, 64 * 1024)
    await walClient.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)')

    const reader = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
db.exec('BEGIN');
db.prepare('SELECT count(*) FROM "Project"').all();
process.stdout.write('ready');
process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(0); });`,
        databasePath
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    )
    const releaseReader = async (): Promise<void> => {
      if (reader.exitCode !== null || reader.killed) return
      await new Promise<void>((resolve) => {
        reader.once('exit', () => resolve())
        reader.stdin.end('release\n')
      })
    }

    try {
      await new Promise<void>((resolve, reject) => {
        reader.once('error', reject)
        reader.stdout.once('data', () => resolve())
      })

      await walClient.project.deleteMany({ where: { name: 'Bulk' } })
      const freePages = Number(await readPragma(walClient, 'freelist_count'))
      expect(freePages).toBeGreaterThan(0)

      const blockedResult = await reclaimApplicationDatabaseFreePages(walClient, undefined, {
        maxAttempts: 1,
        retryDelayMs: 0
      })
      expect(blockedResult).toEqual({
        freePagesBefore: freePages,
        reclaimedPages: 0
      })
      expect((await stat(`${databasePath}-wal`)).size).toBeGreaterThan(0)
    } finally {
      await releaseReader()
    }
  })
})
