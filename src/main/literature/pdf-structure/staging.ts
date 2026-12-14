import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { readFileWithinLimit } from '@aipoch/durable-files'
import { inspectPdfStructureJobScratch } from '@aipoch/pdf-structure'
import { z } from 'zod'

import { isRuntimeProcessAlive } from '../../runtime-stop-confirmation'

/*
 * Staging ownership receipt (persisted format, `<dataRoot>/pdf-structure/v1/staging/<dir>/.owner.json`).
 *
 * Every `job-XXXXXX` and `publish-<uuid>` staging directory receives this receipt before any other
 * file. It is created with `wx` and mode 0600 and replaced atomically (write `.owner.json.next`,
 * then rename) whenever the worker changes:
 *
 *   {
 *     "schemaVersion": 1,
 *     "kind": "job" | "publish",
 *     "instanceId": "<uuid>",       // random per host process; never reused across restarts
 *     "hostPid": <int>,             // pid of the host process that created the directory
 *     "worker": null                // no worker spawned yet (publish dirs never have one)
 *             | "starting"          // a spawn is in flight; its liveness cannot be proven
 *             | { "pid": <int> | null }, // last spawned supervisor; null means no process existed
 *     "createdAt": "<ISO-8601>"
 *   }
 *
 * Recovery removes a directory only when the receipt is valid, its instance is not this process,
 * the host pid and any recorded worker pid are both gone (ESRCH), and every entry is a known name.
 * Directories without a valid receipt (legacy or interrupted creation) are reported, never removed.
 */
export const PDF_STAGING_RECEIPT = '.owner.json'
const RECEIPT_NEXT = '.owner.json.next'
const MAX_RECEIPT_BYTES = 4096
const JOB = /^job-[A-Za-z0-9]{6}$/
const PUBLISH = /^publish-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const THUMBNAIL = /^[a-z0-9-]{1,80}\.png$/
const pid = z.number().int().positive().max(0x7fff_ffff)
const receiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.enum(['job', 'publish']),
    instanceId: z.string().uuid(),
    hostPid: pid,
    worker: z.union([z.null(), z.literal('starting'), z.object({ pid: pid.nullable() }).strict()]),
    createdAt: z.string().datetime()
  })
  .strict()
type Receipt = z.infer<typeof receiptSchema>
export type PdfStagingWorker = Receipt['worker']

/** The identity this process writes into receipts and the liveness rule recovery applies. */
export type PdfStagingIdentity = Readonly<{
  instanceId: string
  hostPid: number
  isAlive(pid: number): boolean
}>
const processInstanceId = randomUUID()
export const currentPdfStagingIdentity = (
  overrides: Partial<PdfStagingIdentity> = {}
): PdfStagingIdentity => ({
  instanceId: processInstanceId,
  hostPid: process.pid,
  // ESRCH proves exit; EPERM and every other failure are treated as alive.
  isAlive: isRuntimeProcessAlive,
  ...overrides
})

export type PdfStagingRecoveryReport = {
  removedBytes: number
  retained: Array<{ entry: string; reason: string }>
}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const unlinkIfPresent = (path: string): Promise<void> =>
  unlink(path).catch((error) => {
    if (!missing(error)) throw error
  })

const writeReceipt = async (directory: string, receipt: Receipt): Promise<void> => {
  const next = join(directory, RECEIPT_NEXT)
  await unlinkIfPresent(next)
  await writeFile(next, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
  await rename(next, join(directory, PDF_STAGING_RECEIPT))
}

export type PdfStagingDirectory = Readonly<{
  path: string
  /** Atomically records worker liveness evidence before/after each spawn. */
  recordWorker(worker: PdfStagingWorker): Promise<void>
  /** Removes the receipt. Call only once the directory holds nothing else. */
  release(): Promise<void>
}>

/**
 * Creates a staging directory under an existing, verified staging root and writes its receipt
 * before returning. A failed receipt write removes the (still empty) directory.
 */
export const createPdfStagingDirectory = async (
  stagingRoot: string,
  kind: 'job' | 'publish',
  identity: PdfStagingIdentity
): Promise<PdfStagingDirectory> => {
  const path =
    kind === 'job'
      ? await mkdtemp(join(stagingRoot, 'job-'))
      : join(stagingRoot, `publish-${randomUUID()}`)
  if (kind === 'publish') await mkdir(path)
  const receipt: Receipt = {
    schemaVersion: 1,
    kind,
    instanceId: identity.instanceId,
    hostPid: identity.hostPid,
    worker: null,
    createdAt: new Date().toISOString()
  }
  try {
    await writeFile(join(path, PDF_STAGING_RECEIPT), JSON.stringify(receipt), {
      flag: 'wx',
      mode: 0o600
    })
  } catch (error) {
    await unlinkIfPresent(join(path, PDF_STAGING_RECEIPT)).catch(() => undefined)
    await rmdir(path).catch(() => undefined)
    throw error
  }
  return {
    path,
    recordWorker: (worker) => writeReceipt(path, { ...receipt, worker }),
    release: async () => {
      await unlinkIfPresent(join(path, RECEIPT_NEXT))
      await unlinkIfPresent(join(path, PDF_STAGING_RECEIPT))
    }
  }
}

const readReceipt = async (directory: string): Promise<Receipt | undefined> => {
  const path = join(directory, PDF_STAGING_RECEIPT)
  const info = await lstat(path).catch((error) => {
    if (missing(error)) return undefined
    throw error
  })
  if (!info) return undefined
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_RECEIPT_BYTES)
    throw new Error('PDF staging receipt is unsafe.')
  const parsed = receiptSchema.safeParse(
    JSON.parse(await readFileWithinLimit(path, MAX_RECEIPT_BYTES))
  )
  if (!parsed.success) throw new Error('PDF staging receipt is invalid.')
  return parsed.data
}

type Owned = { file: string; size: number }
// Bounded, non-recursive inventory of the files a staging directory of this kind may own.
const inventory = async (directory: string, kind: Receipt['kind']): Promise<Owned[]> => {
  const files: Owned[] = []
  const file = async (path: string): Promise<void> => {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error('PDF staging contains an unexpected entry.')
    files.push({ file: path, size: info.size })
  }
  const names = await readdir(directory)
  if (names.length > 8) throw new Error('PDF staging contains unexpected entries.')
  for (const name of names) {
    const path = join(directory, name)
    if (name === PDF_STAGING_RECEIPT || name === RECEIPT_NEXT) continue
    if (kind === 'job' && name === 'input.pdf') await file(path)
    else if (kind === 'job' && name === 'extractor') {
      // Throws on any entry the extractor does not produce.
      await inspectPdfStructureJobScratch(directory, false)
    } else if (kind === 'publish' && name === 'structure.json') await file(path)
    else if (kind === 'publish' && name === 'thumbnails') {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('PDF staging contains an unexpected entry.')
      const thumbnails = await readdir(path)
      if (thumbnails.length > 4096) throw new Error('PDF staging contains unexpected entries.')
      for (const thumbnail of thumbnails) {
        if (!THUMBNAIL.test(thumbnail)) throw new Error('PDF staging contains an unexpected entry.')
        await file(join(path, thumbnail))
      }
    } else throw new Error('PDF staging contains an unexpected entry.')
  }
  return files
}

/**
 * Removes one staging directory through its known inventory only. Validation completes before
 * any deletion; the receipt is removed last so an interrupted removal stays recoverable.
 */
export const removePdfStagingDirectory = async (
  directory: string,
  kind: Receipt['kind']
): Promise<number> => {
  const files = await inventory(directory, kind)
  let bytes = 0
  if (kind === 'job') bytes += await inspectPdfStructureJobScratch(directory, true)
  for (const { file, size } of files) {
    await unlink(file)
    bytes += size
  }
  if (kind === 'publish')
    await rmdir(join(directory, 'thumbnails')).catch((error) => {
      if (!missing(error)) throw error
    })
  await unlinkIfPresent(join(directory, RECEIPT_NEXT))
  await unlinkIfPresent(join(directory, PDF_STAGING_RECEIPT))
  await rmdir(directory)
  return bytes
}

/**
 * Removes staging directories whose owners are proven dead. Everything else (this process's
 * directories, live or unproven owners, missing/invalid receipts, unexpected entries) is kept;
 * all but this process's own directories are reported.
 */
export const recoverPdfStaging = async (
  stagingRoot: string,
  identity: PdfStagingIdentity,
  report: PdfStagingRecoveryReport,
  options: { reportOwn?: boolean } = {}
): Promise<void> => {
  const names = await readdir(stagingRoot).catch((error) => {
    if (missing(error)) return [] as string[]
    throw error
  })
  for (const name of names.slice(0, 1024)) {
    const path = join(stagingRoot, name)
    const retain = (reason: string): void => {
      report.retained.push({ entry: path, reason })
    }
    try {
      const kind = JOB.test(name) ? 'job' : PUBLISH.test(name) ? 'publish' : undefined
      const info = await lstat(path)
      if (!kind || !info.isDirectory() || info.isSymbolicLink()) {
        retain('Unrecognized PDF staging entry.')
        continue
      }
      const receipt = await readReceipt(path)
      if (!receipt) {
        retain('Staging has no ownership receipt; its owner cannot be proven dead.')
        continue
      }
      if (receipt.kind !== kind) throw new Error('PDF staging receipt does not match its name.')
      if (receipt.instanceId === identity.instanceId) {
        if (options.reportOwn) retain('Staging belongs to this application instance.')
        continue
      }
      if (identity.isAlive(receipt.hostPid)) {
        retain('Staging owner process is still running.')
        continue
      }
      if (receipt.worker === 'starting') {
        retain('Staging worker liveness cannot be proven.')
        continue
      }
      if (receipt.worker?.pid && identity.isAlive(receipt.worker.pid)) {
        retain('Staging worker process is still running.')
        continue
      }
      report.removedBytes += await removePdfStagingDirectory(path, kind)
    } catch (error) {
      if (missing(error)) continue
      retain(error instanceof Error ? error.message : String(error))
    }
  }
  if (names.length > 1024) report.retained.push({ entry: stagingRoot, reason: 'Too many entries.' })
}
