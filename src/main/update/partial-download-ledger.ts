import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { isNewer } from '../../shared/update'

// Manifest installers are saved where the user chose (usually Downloads). A cancelled or failed
// transfer leaves `<target>.part` and its `<target>.part.meta` validator for same-session resume.
// The ledger records every target this application started, so a later session can remove exactly
// those two names once the recorded version is installed or superseded. The directory itself is
// never listed. The resume metadata's crash-only `<target>.part.meta.<uuid>.tmp` cannot be found
// without listing the user's directory and is therefore left alone.

export type PartialDownloadRecord = { targetPath: string; version: string }
export type PartialDownloadLedger = {
  read(): Promise<PartialDownloadRecord[]>
  write(records: PartialDownloadRecord[]): Promise<void>
}

export const PARTIAL_DOWNLOAD_SUFFIXES = ['.part', '.part.meta'] as const
const MAX_RECORDS = 32

const validRecord = (value: unknown): value is PartialDownloadRecord => {
  const record = value as PartialDownloadRecord
  return (
    !!record &&
    typeof record.targetPath === 'string' &&
    isAbsolute(record.targetPath) &&
    typeof record.version === 'string' &&
    /^\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/.test(record.version)
  )
}

/** `resolvePath` returning undefined (or throwing) disables the ledger, e.g. outside Electron. */
export function createFilePartialDownloadLedger(
  resolvePath: () => string | undefined
): PartialDownloadLedger {
  const path = (): string | undefined => {
    try {
      return resolvePath()
    } catch {
      return undefined
    }
  }
  return {
    async read() {
      const file = path()
      if (!file) return []
      try {
        const value = JSON.parse(await readFile(file, 'utf8'))
        return value?.schema === 1 && Array.isArray(value.records)
          ? (value.records as unknown[]).filter(validRecord)
          : []
      } catch {
        return []
      }
    },
    async write(records) {
      const file = path()
      if (!file) return
      if (!records.length) {
        await rm(file, { force: true })
        return
      }
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify({ schema: 1, records }), {
          flag: 'wx',
          mode: 0o600
        })
        await rename(temporary, file)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
    }
  }
}

export async function recordPartialDownload(
  ledger: PartialDownloadLedger,
  record: PartialDownloadRecord
): Promise<void> {
  if (!validRecord(record)) return
  const records = (await ledger.read()).filter((entry) => entry.targetPath !== record.targetPath)
  await ledger.write([...records, record].slice(-MAX_RECORDS))
}

export async function forgetPartialDownload(
  ledger: PartialDownloadLedger,
  targetPath: string
): Promise<void> {
  const records = await ledger.read()
  const remaining = records.filter((entry) => entry.targetPath !== targetPath)
  if (remaining.length !== records.length) await ledger.write(remaining)
}

export type PartialDownloadReclaimDeps = {
  currentVersion: string
  latestVersion?: string
  /** Targets with an in-flight or resumable download in this session. */
  activeTargets?: ReadonlySet<string>
  lstat?: (path: string) => Promise<{ isFile(): boolean }>
  removeFile?: (path: string) => Promise<void>
}

/** Removes recorded partials whose version is installed or superseded. Never lists a directory. */
export async function reclaimPartialDownloads(
  ledger: PartialDownloadLedger,
  deps: PartialDownloadReclaimDeps
): Promise<string[]> {
  const inspect = deps.lstat ?? lstat
  const remove = deps.removeFile ?? ((path: string) => rm(path, { force: true }))
  const records = await ledger.read()
  const remaining: PartialDownloadRecord[] = []
  const removed: string[] = []
  for (const record of records) {
    const obsolete =
      !isNewer(record.version, deps.currentVersion) ||
      (!!deps.latestVersion && isNewer(deps.latestVersion, record.version))
    if (!obsolete || deps.activeTargets?.has(record.targetPath)) {
      remaining.push(record)
      continue
    }
    let settled = true
    for (const suffix of PARTIAL_DOWNLOAD_SUFFIXES) {
      const path = `${record.targetPath}${suffix}`
      try {
        // Only a regular file at the exact recorded name; never a directory or symlink.
        if (!(await inspect(path)).isFile()) continue
        await remove(path)
        removed.push(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') settled = false
      }
    }
    if (!settled) remaining.push(record)
  }
  if (remaining.length !== records.length) await ledger.write(remaining)
  return removed
}
