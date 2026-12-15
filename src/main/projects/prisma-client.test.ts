import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it } from 'vitest'

import {
  PROJECT_DB_CACHE_SIZE_KIB,
  PROJECT_DB_MMAP_SIZE_BYTES,
  configureProjectDbClient,
  createProjectDbClient,
  disconnectProjectDbClient,
  getProjectDbClient
} from './prisma-client'

const readPragma = async (
  client: PrismaClient,
  name: string
): Promise<string | number | bigint> => {
  const [row] = await client.$queryRawUnsafe<Array<Record<string, bigint | number | string>>>(
    `PRAGMA ${name}`
  )
  const value = Object.values(row ?? {})[0]
  return value as string | number | bigint
}

describe('project database client', () => {
  let root: string | undefined

  afterEach(async () => {
    await disconnectProjectDbClient()
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      root = undefined
    }
  })

  it('opens a fresh database with WAL journaling and tuned SQLite PRAGMAs', async () => {
    root = await mkdtemp(join(tmpdir(), 'open-science-prisma-client-'))

    const client = await getProjectDbClient(root)

    expect(String(await readPragma(client, 'journal_mode')).toLowerCase()).toBe('wal')
    expect(Number(await readPragma(client, 'synchronous'))).toBe(1)
    expect(Number(await readPragma(client, 'cache_size'))).toBe(PROJECT_DB_CACHE_SIZE_KIB)
    expect(Number(await readPragma(client, 'temp_store'))).toBe(2)
    expect(Number(await readPragma(client, 'mmap_size'))).toBe(
      process.platform === 'win32' ? 0 : PROJECT_DB_MMAP_SIZE_BYTES
    )
    expect(Number(await readPragma(client, 'auto_vacuum'))).toBe(2)
    expect(Number(await readPragma(client, 'secure_delete'))).toBe(0)
    expect(await readPragma(client, 'integrity_check')).toBe('ok')
    await expect(client.$queryRawUnsafe('PRAGMA foreign_key_check')).resolves.toEqual([])
  })

  it('guards mmap_size on Windows while keeping memory-mapped I/O on POSIX platforms', async () => {
    root = await mkdtemp(join(tmpdir(), 'open-science-prisma-client-platform-'))
    const client = createProjectDbClient(root)

    try {
      await configureProjectDbClient(client, { platform: 'win32' })
      expect(String(await readPragma(client, 'journal_mode')).toLowerCase()).toBe('wal')
      expect(Number(await readPragma(client, 'synchronous'))).toBe(1)
      expect(Number(await readPragma(client, 'cache_size'))).toBe(PROJECT_DB_CACHE_SIZE_KIB)
      expect(Number(await readPragma(client, 'temp_store'))).toBe(2)
      expect(Number(await readPragma(client, 'mmap_size'))).toBe(0)

      await configureProjectDbClient(client, { platform: 'darwin' })
      expect(Number(await readPragma(client, 'mmap_size'))).toBe(PROJECT_DB_MMAP_SIZE_BYTES)
    } finally {
      await client.$disconnect()
    }
  })

  it('upgrades a legacy DELETE-mode database to WAL while preserving backups and maintenance', async () => {
    root = await mkdtemp(join(tmpdir(), 'open-science-prisma-client-legacy-'))
    const seedClient = createProjectDbClient(root)
    try {
      await seedClient.$executeRawUnsafe(`CREATE TABLE "Project" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "description" TEXT NOT NULL DEFAULT '',
        "isExample" BOOLEAN NOT NULL DEFAULT false,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      )`)
      await seedClient.$executeRaw`
        INSERT INTO "Project" ("id", "name", "updatedAt")
        VALUES (${'legacy-wal-project'}, ${'Preserved legacy project'}, ${new Date('2026-01-02T03:04:05Z')})
      `
      expect(String(await readPragma(seedClient, 'journal_mode')).toLowerCase()).toBe('delete')
    } finally {
      await seedClient.$disconnect()
    }

    const client = await getProjectDbClient(root)

    expect(String(await readPragma(client, 'journal_mode')).toLowerCase()).toBe('wal')
    expect(Number(await readPragma(client, 'synchronous'))).toBe(1)
    expect(Number(await readPragma(client, 'cache_size'))).toBe(PROJECT_DB_CACHE_SIZE_KIB)
    expect(Number(await readPragma(client, 'temp_store'))).toBe(2)
    expect(Number(await readPragma(client, 'auto_vacuum'))).toBe(2)
    expect(await readPragma(client, 'integrity_check')).toBe('ok')
    await expect(
      client.project.findUniqueOrThrow({ where: { id: 'legacy-wal-project' } })
    ).resolves.toMatchObject({ name: 'Preserved legacy project' })

    const backupPath = join(root, 'open-science.db.before-0001_runtime_schema_baseline.backup')
    const backupStats = await stat(backupPath)
    expect(backupStats.size).toBeGreaterThan(0)
    const backupClient = new PrismaClient({
      datasources: { db: { url: `file:${backupPath.replaceAll('\\', '/')}` } }
    })
    try {
      await expect(
        backupClient.$queryRaw<Array<{ id: string; name: string }>>`
          SELECT "id", "name" FROM "Project"
        `
      ).resolves.toEqual([{ id: 'legacy-wal-project', name: 'Preserved legacy project' }])
    } finally {
      await backupClient.$disconnect()
    }
  })

  it('checkpoints WAL sidecars on disconnect and reapplies connection tuning on reopen', async () => {
    root = await mkdtemp(join(tmpdir(), 'open-science-prisma-client-reopen-'))

    const first = await getProjectDbClient(root)
    await first.project.create({ data: { id: 'persisted-project', name: 'Persisted' } })

    const readOnly = new DatabaseSync(join(root, 'open-science.db'), { readOnly: true })
    try {
      readOnly.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=25; PRAGMA temp_store=MEMORY')
      expect(
        readOnly.prepare('SELECT "name" FROM "Project" WHERE "id" = ?').get('persisted-project')
      ).toEqual({ name: 'Persisted' })
    } finally {
      readOnly.close()
    }

    await disconnectProjectDbClient()
    expect(await readdir(root)).toEqual(['open-science.db'])

    const second = await getProjectDbClient(root)
    expect(second).not.toBe(first)
    expect(String(await readPragma(second, 'journal_mode')).toLowerCase()).toBe('wal')
    expect(Number(await readPragma(second, 'synchronous'))).toBe(1)
    expect(Number(await readPragma(second, 'cache_size'))).toBe(PROJECT_DB_CACHE_SIZE_KIB)
    expect(Number(await readPragma(second, 'temp_store'))).toBe(2)
    expect(Number(await readPragma(second, 'mmap_size'))).toBe(
      process.platform === 'win32' ? 0 : PROJECT_DB_MMAP_SIZE_BYTES
    )
    await expect(
      second.project.findUniqueOrThrow({ where: { id: 'persisted-project' } })
    ).resolves.toMatchObject({ name: 'Persisted' })
  })
})
