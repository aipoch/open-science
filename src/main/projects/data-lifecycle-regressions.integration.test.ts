import { persistentContentReferences } from '../storage/prisma-content-references'
import { createComputeExecution } from '@aipoch/compute/node'
// Public lifecycle regressions derived from interrupted deletion and publication scenarios.
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { LiteratureCatalog } from '../literature/catalog'
import {
  ProjectDeletionCoordinator,
  ProjectDeletionRecoveryLoop
} from '../projects/deletion-coordinator'
import {
  configureProjectDbClient,
  createProjectDbClient,
  migrateApplicationDatabase
} from '../projects/prisma-client'
import { ProjectRepository } from '../projects/repository'
import { ContentRepository } from '../storage/content-repository'

it('removes deleted projects from literature membership and counts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lifecycle-audit-links-'))
  const client = createProjectDbClient(root)
  try {
    await migrateApplicationDatabase(client)
    const projects = new ProjectRepository(async () => client)
    const project = await projects.create({ name: 'Audit Project' })
    const catalog = new LiteratureCatalog(async () => client)
    const item = await catalog.transact({
      kind: 'create-item',
      item: literatureItemInputSchema.parse({
        title: 'Audit Reference',
        itemType: 'journalArticle'
      })
    })
    await client.projectLiterature.create({
      data: { projectId: project.id, itemId: item.id, source: 'user' }
    })
    const coordinator = new ProjectDeletionCoordinator(projects, {
      deleteProjectSessions: async () => ({ status: 'completed' }),
      getProjectSessionDeletionState: async () => 'absent',
      completeProjectSessionDeletion: async () => undefined,
      listLegacyProjectSessionTombstones: async () => []
    })
    expect(await coordinator.deleteProject(project.id)).toEqual({ status: 'deleted' })
    expect(await projects.get(project.id)).toBeNull()
    expect(await client.projectDeletionIntent.count()).toBe(0)
    expect((await catalog.get(item.id))?.projectIds).not.toContain(project.id)
    expect((await catalog.search({ scope: 'project-counts' })).entries).not.toContainEqual({
      projectId: project.id,
      itemCount: 1
    })
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})

it('removes abandoned publication bytes when sweeping interrupted staging content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lifecycle-audit-temp-'))
  const client = createProjectDbClient(root)
  try {
    await migrateApplicationDatabase(client)
    const bytes = Buffer.from('simulated interrupted content publication')
    const checksum = createHash('sha256').update(bytes).digest('hex')
    const id = `sha256:${checksum}:${bytes.length}`
    const storageKey = `content/blobs/${checksum.slice(0, 2)}/${checksum}`
    const orphanPath = join(root, `${storageKey}.01234567-89ab-4def-8123-456789abcdef.tmp`)
    await mkdir(dirname(orphanPath), { recursive: true })
    await writeFile(orphanPath, bytes)
    await client.contentBlob.create({
      data: {
        id,
        storageKey,
        checksum,
        sizeBytes: BigInt(bytes.length),
        state: 'staging',
        createdAt: new Date(1)
      }
    })
    const content = new ContentRepository({
      references: persistentContentReferences,
      storageRoot: root,
      getClient: async () => client
    })
    expect((await content.sweep({ createdBefore: new Date() })).removedIds).toContain(id)
    expect(await client.contentBlob.count()).toBe(0)
    await expect(readFile(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await content.sweep({ createdBefore: new Date() })).toEqual({
      removedIds: [],
      retainedIds: [],
      failedIds: []
    })
    await expect(readFile(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})

it('allows unrelated session deletion after another owner fails remote cleanup', async () => {
  const job = {
    job_id: 'audit-job',
    provider_id: 'audit-host',
    project_id: 'project-a',
    session_id: 'session-a',
    status: 'success',
    execution_mode: 'direct_ssh',
    harvested_at: 1,
    remote_workdir: '/scratch/.openscience/jobs/audit-job'
  }
  const findByOwner = vi.fn(async (owner: { projectId: string; sessionId?: string }) =>
    owner.projectId === 'project-a' ? [job] : []
  )
  const get = vi.fn(async (jobId: string) => (jobId === job.job_id ? job : null))
  const begin = vi.fn(async () => undefined)
  const deleteRows = vi.fn(async () => undefined)
  const owner = createComputeExecution().createDeletionOwner({
    jobRepository: {
      findByOwner,
      listOwners: async () => [],
      get,
      settleRemoteCleanup: vi.fn(),
      beginOwnerDeletion: begin,
      deleteByOwner: deleteRows,
      abortOwnerDeletion: async () => undefined
    },
    hostRepository: { get: async () => ({ scratchRoot: '/scratch' }) },
    connectionBroker: {
      acquire: async () => ({
        run: async () => {
          throw new Error('host-a offline')
        }
      })
    },
    queueManager: { pauseOwner: async () => undefined, resumeOwner: () => undefined }
  } as never)
  await owner.prepareSessionJobDeletion('project-a', 'session-a')
  await expect(owner.commitSessionJobDeletion('project-a', 'session-a')).rejects.toThrow(
    'host-a offline'
  )
  expect(get).toHaveBeenCalledExactlyOnceWith(job.job_id)
  await expect(owner.prepareSessionJobDeletion('project-b', 'session-b')).resolves.toBeUndefined()
  expect(begin).toHaveBeenCalledTimes(2)
  expect(findByOwner).toHaveBeenCalledWith({ projectId: 'project-b', sessionId: 'session-b' })
  expect(deleteRows).not.toHaveBeenCalled()
})

it('automatically retries a durable deletion after transient failure before metadata commit', async () => {
  vi.useFakeTimers()
  let projectExists = true
  const intents = new Set<string>()
  const deleteSessions = vi
    .fn()
    .mockRejectedValueOnce(new Error('transient session cleanup failure'))
    .mockResolvedValue({ status: 'completed' })
  const coordinator = new ProjectDeletionCoordinator(
    {
      exists: async () => projectExists,
      delete: async () => {
        projectExists = false
        return undefined
      },
      createDeletionIntent: async (id: string) => {
        intents.add(id)
      },
      deleteDeletionIntent: async (id: string) => {
        intents.delete(id)
      },
      listDeletionIntents: async () => [...intents],
      listDeletionCleanupProjects: async () => [...intents].map((projectId) => ({ projectId }))
    },
    {
      deleteProjectSessions: deleteSessions,
      getProjectSessionDeletionState: async () => 'absent',
      completeProjectSessionDeletion: async () => undefined,
      listLegacyProjectSessionTombstones: async () => []
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      publish: (channel: string, payload: { status?: string }) => {
        // Production wakes recovery on the post-commit cleanup-pending event.
        if (channel === 'project:deleted' && payload.status === 'cleanup-pending') loop.wake()
      }
    } as never
  )
  const loop = new ProjectDeletionRecoveryLoop(() => coordinator.recoverPendingDeletions())
  coordinator.setRecoveryLoop(loop)
  try {
    loop.start()
    await vi.advanceTimersByTimeAsync(0)
    await expect(coordinator.deleteProject('project-a')).rejects.toThrow(
      'transient session cleanup failure'
    )
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deleteSessions).toHaveBeenCalledTimes(2)
    expect(intents.size).toBe(0)
    expect(await coordinator.listDeletionCleanup()).toEqual([])
  } finally {
    await loop.stop()
    vi.useRealTimers()
  }
})

it('zeroes deleted project memory plaintext in WAL mode and restores PRAGMA secure_delete = OFF', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lifecycle-audit-secure-delete-'))
  const client = createProjectDbClient(root)
  try {
    await configureProjectDbClient(client)
    await migrateApplicationDatabase(client)
    const projects = new ProjectRepository(async () => client)
    const project = await projects.create({ name: 'Secret Project' })
    const secretMemory = 'PROJECT_DELETE_SECRET_TOKEN_884422'
    await client.memoryEntry.create({
      data: {
        projectId: project.id,
        content: secretMemory,
        contentKey: secretMemory.toLowerCase(),
        origin: 'user'
      }
    })
    await client.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)')

    const dbPath = join(root, 'open-science.db')
    expect((await readFile(dbPath)).includes(secretMemory)).toBe(true)

    // Hold a brief cross-process read-only WAL snapshot so withSecureDelete must retry
    // wal_checkpoint(TRUNCATE) until the reader releases the older snapshot, then verify immediate
    // plaintext erasure on disk.
    const reader = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
db.exec('BEGIN');
db.prepare('SELECT count(*) FROM "MemoryEntry"').all();
process.stdout.write('ready');
process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(0); });`,
        dbPath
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

    await new Promise<void>((resolve, reject) => {
      reader.once('error', reject)
      reader.stdout.once('data', () => resolve())
    })
    const releaseTimer = setTimeout(() => {
      void releaseReader()
    }, 80)

    try {
      await expect(projects.delete(project.id)).resolves.toEqual({ memoryRevision: 1 })
    } finally {
      clearTimeout(releaseTimer)
      await releaseReader()
    }
    await expect(
      client.$queryRawUnsafe<Array<{ secure_delete: bigint }>>('PRAGMA secure_delete')
    ).resolves.toEqual([{ secure_delete: 0n }])

    const dbBytes = await readFile(dbPath)
    const walBytes = await readFile(`${dbPath}-wal`).catch(() => Buffer.alloc(0))
    expect(walBytes.byteLength).toBe(0)
    expect(dbBytes.includes(secretMemory)).toBe(false)
    expect(dbBytes.includes(secretMemory.toLowerCase())).toBe(false)
    expect(walBytes.includes(secretMemory)).toBe(false)
    expect(walBytes.includes(secretMemory.toLowerCase())).toBe(false)

    // Simulated transaction failure inside delete() also restores secure_delete = OFF.
    const secondProject = await projects.create({ name: 'Rollback Project' })
    await client.$executeRawUnsafe(`
      CREATE TRIGGER fail_project_memory_delete
      BEFORE DELETE ON "MemoryEntry"
      WHEN OLD."projectId" = '${secondProject.id}'
      BEGIN
        SELECT RAISE(ABORT, 'forced delete rollback');
      END
    `)
    await client.memoryEntry.create({
      data: {
        projectId: secondProject.id,
        content: 'Retained on rollback',
        contentKey: 'retained on rollback',
        origin: 'user'
      }
    })
    await expect(projects.delete(secondProject.id)).rejects.toThrow()
    expect(await client.memoryEntry.count({ where: { projectId: secondProject.id } })).toBe(1)
    await expect(
      client.$queryRawUnsafe<Array<{ secure_delete: bigint }>>('PRAGMA secure_delete')
    ).resolves.toEqual([{ secure_delete: 0n }])
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})
