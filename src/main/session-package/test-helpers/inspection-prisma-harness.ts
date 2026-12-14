/* c8 ignore file */
// inspection-worker.integration.test.ts bundles this fixture into disposable Node processes
// so a native Prisma crash fails the test without taking down Vitest or its coverage collector.
import assert from 'node:assert/strict'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { paceFileIo } from '../../file-io-pacing'
import { createProjectDbClient, migrateApplicationDatabase } from '../../projects/prisma-client'
import { createPackageInspector, type InspectionWorkerInput } from '../inspection-worker'
import { withPackageTransfer } from '../transfer'

type PrismaStage = 'seed' | 'transaction'

// Injected only in the test's copy of the Worker bundle, immediately after a real Prisma write.
export async function pauseInspectionAt(stage: PrismaStage): Promise<void> {
  if (workerData.pauseAt !== stage) return
  const port = parentPort!
  if (stage === 'seed') {
    await new Promise<void>((resolve) => {
      const resume = (command: { kind: string }): void => {
        if (command.kind !== 'cancel') return
        port.off('message', resume)
        resolve()
      }
      port.on('message', resume)
      port.postMessage({ kind: 'test-native-active' })
    })
    return
  }
  port.postMessage({ kind: 'test-native-active' })
  const pending = await Promise.allSettled([paceFileIo(1_000_000), paceFileIo(1_000_000)])
  assert(pending.every(({ status }) => status === 'rejected'))
  await assert.rejects(async () => paceFileIo(1))
  port.postMessage({ kind: 'test-pace-drained' })
}

async function run(): Promise<void> {
  const [workerFile, archive, root] = process.argv.slice(2)
  const database = join(root, 'parent')
  const temporaryRoot = join(root, 'inspection')
  await mkdir(database)
  const client = createProjectDbClient(database)
  try {
    await migrateApplicationDatabase(client)
    for (const [index, stage] of (
      ['seed', 'transaction', 'transaction', undefined] as const
    ).entries()) {
      const controller = new AbortController()
      const reason = new Error('cancel inspection in native validation')
      const exited = Promise.withResolvers<number>()
      let path = ''
      let reachedPrisma = false
      let drainedPace = false
      let pendingGrants = 0
      let verified = 0
      let parentWrite: Promise<{ id: string }> | undefined
      const cancel = (): void => {
        parentWrite = client.project
          .create({
            data: { id: String(index), name: 'Parent probe' },
            select: { id: true }
          })
          .then()
        controller.abort(reason)
      }
      const inspect = createPackageInspector((options) => {
        path = (options.workerData as InspectionWorkerInput).temporaryRoot
        const worker = new Worker(workerFile, {
          ...options,
          workerData: { ...options.workerData, pauseAt: stage }
        })
        worker.on('message', (message) => {
          if (message.kind === 'test-native-active') {
            reachedPrisma = true
            if (stage === 'seed') cancel()
          } else if (reachedPrisma && message.kind === 'pace') {
            if (++pendingGrants === 2) queueMicrotask(cancel)
          } else if (message.kind === 'test-pace-drained') {
            drainedPace = true
          }
        })
        worker.once('exit', exited.resolve)
        return worker
      })
      const inspection = withPackageTransfer(
        () =>
          inspect(
            archive,
            join(root, `source-${index}`),
            controller.signal,
            temporaryRoot,
            undefined,
            () => verified++
          ),
        () => (reachedPrisma && stage === 'transaction' ? 1 : 64 * 1024 ** 2)
      )
      if (stage) {
        await assert.rejects(inspection, (error) => error === reason)
        assert(reachedPrisma)
        assert.deepEqual(await parentWrite, { id: String(index) })
        assert.equal(verified, 0)
        if (stage === 'transaction') {
          assert.equal(pendingGrants, 2)
          assert(drainedPace)
        }
      } else {
        assert.equal((await inspection).title, 'Inspection')
        assert.equal(verified, 1)
      }
      assert.equal(await exited.promise, 0)
      await assert.rejects(stat(path), { code: 'ENOENT' })
      assert.deepEqual(await readdir(temporaryRoot), [])
    }
    assert.deepEqual(
      await client.project.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
      [{ id: '0' }, { id: '1' }, { id: '2' }]
    )
  } finally {
    await client.$disconnect()
  }
}

if (isMainThread) await run()
