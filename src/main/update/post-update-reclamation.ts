import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { installationFs } from './installation-filesystem'

// Supervised macOS/AppImage replacement keeps the displaced bundle beside the installation as the
// rollback copy, and keeps the executor materials in the installation state directory. Neither may
// be removed until the replacement has proved it can start. The ledger below records the exact
// paths this application created for one operation, bound to the executor request digest and the
// staging directory's file identity. Reclamation never globs the installation parent.

export const POST_UPDATE_RECLAIM_FILE = 'post-update-reclaim.json'
export const MAC_BUNDLE_IDENTIFIER = 'com.aipoch.open-science'

const stagingName = /^\.open-science-install-[A-Za-z0-9]{6}$/
const executorName = /^executor-[A-Za-z0-9]{6}$/

export type PostUpdateReclaimChannel = 'supervised-mac' | 'supervised-appimage'
export type PostUpdateReclaimEntry = {
  operationId: string
  channel: PostUpdateReclaimChannel
  installationRoot: string
  stagingDirectory: string
  stagingIdentity: { dev: string; ino: string }
  executorDirectory: string
  executorRequestSha256: string
  proven: boolean
}
type Ledger = { schema: 1; entries: PostUpdateReclaimEntry[] }

const ledgerPath = (stateDirectory: string): string =>
  join(stateDirectory, POST_UPDATE_RECLAIM_FILE)

function isInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

function validEntry(value: unknown): value is PostUpdateReclaimEntry {
  const entry = value as PostUpdateReclaimEntry
  return (
    !!entry &&
    typeof entry.operationId === 'string' &&
    !!entry.operationId &&
    (entry.channel === 'supervised-mac' || entry.channel === 'supervised-appimage') &&
    typeof entry.installationRoot === 'string' &&
    isAbsolute(entry.installationRoot) &&
    typeof entry.stagingDirectory === 'string' &&
    isAbsolute(entry.stagingDirectory) &&
    stagingName.test(basename(entry.stagingDirectory)) &&
    dirname(entry.stagingDirectory) === dirname(entry.installationRoot) &&
    typeof entry.stagingIdentity?.dev === 'string' &&
    typeof entry.stagingIdentity?.ino === 'string' &&
    typeof entry.executorDirectory === 'string' &&
    isAbsolute(entry.executorDirectory) &&
    executorName.test(basename(entry.executorDirectory)) &&
    typeof entry.executorRequestSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(entry.executorRequestSha256) &&
    typeof entry.proven === 'boolean'
  )
}

/** Unreadable or foreign ledger content is ignored: it can only cause retention, never removal. */
export function readPostUpdateReclaimLedger(stateDirectory: string): PostUpdateReclaimEntry[] {
  try {
    const ledger = JSON.parse(installationFs.readFileSync(ledgerPath(stateDirectory), 'utf8'))
    if (ledger?.schema !== 1 || !Array.isArray(ledger.entries)) return []
    return (ledger.entries as unknown[])
      .filter(validEntry)
      .filter((entry) => dirname(entry.executorDirectory) === stateDirectory)
  } catch {
    return []
  }
}

function writeLedger(stateDirectory: string, entries: PostUpdateReclaimEntry[]): void {
  const path = ledgerPath(stateDirectory)
  if (!entries.length) {
    installationFs.rmSync(path, { force: true })
    return
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = installationFs.openSync(temporary, 'wx', 0o600)
  try {
    installationFs.writeFileSync(fd, JSON.stringify({ schema: 1, entries } satisfies Ledger))
    installationFs.fsyncSync(fd)
  } finally {
    installationFs.closeSync(fd)
  }
  installationFs.renameSync(temporary, path)
}

/**
 * Derives the exact reclaimable paths from the hash-bound executor request. Returns undefined for
 * any shape this application did not create, so recovery is never blocked by reclamation.
 * Must run under the installation coordinator, before the update record is removed.
 */
export function capturePostUpdateReclaimEntry(
  stateDirectory: string,
  record: {
    operationId: string
    installationRoot: string
    executor?: { channel: string; directory: string; requestSha256: string }
  }
): PostUpdateReclaimEntry | undefined {
  try {
    const executor = record.executor
    if (
      !executor ||
      (executor.channel !== 'supervised-mac' && executor.channel !== 'supervised-appimage') ||
      dirname(executor.directory) !== stateDirectory ||
      !executorName.test(basename(executor.directory))
    )
      return undefined
    const bytes = installationFs.readFileSync(join(executor.directory, 'request.json'))
    if (createHash('sha256').update(bytes).digest('hex') !== executor.requestSha256)
      return undefined
    const request = JSON.parse(bytes.toString()) as Record<string, unknown>
    if (
      request.operationId !== record.operationId ||
      request.installationRoot !== record.installationRoot ||
      request.channel !== executor.channel ||
      typeof request.stagedBundle !== 'string'
    )
      return undefined
    const staging = dirname(request.stagedBundle)
    const replacement =
      executor.channel === 'supervised-mac' ? 'replacement.app' : 'replacement.AppImage'
    if (
      basename(request.stagedBundle) !== replacement ||
      request.backup !== join(staging, 'previous.app') ||
      request.discard !== join(staging, 'interrupted.app') ||
      !stagingName.test(basename(staging)) ||
      dirname(staging) !== dirname(record.installationRoot)
    )
      return undefined
    const stats = installationFs.lstatSync(staging, { bigint: true })
    if (!stats.isDirectory()) return undefined
    return {
      operationId: record.operationId,
      channel: executor.channel,
      installationRoot: record.installationRoot,
      stagingDirectory: staging,
      stagingIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
      executorDirectory: executor.directory,
      executorRequestSha256: executor.requestSha256,
      proven: false
    }
  } catch {
    return undefined
  }
}

/** Must run under the installation coordinator. Never throws: reclamation is best effort. */
export function recordPostUpdateReclaim(
  stateDirectory: string,
  entry: PostUpdateReclaimEntry | undefined
): void {
  if (!entry) return
  try {
    const entries = readPostUpdateReclaimLedger(stateDirectory).filter(
      (existing) => existing.operationId !== entry.operationId
    )
    writeLedger(stateDirectory, [...entries, entry])
  } catch {
    // Without a ledger entry the paths are simply retained, as before.
  }
}

/**
 * The verified startup of this operation reached Runtime readiness. That proves the installed
 * bundle launches, so this operation's and every earlier operation's rollback copies are obsolete.
 * Must run under the installation coordinator.
 */
export function provePostUpdateReclaim(stateDirectory: string, operationId: string): boolean {
  try {
    const entries = readPostUpdateReclaimLedger(stateDirectory)
    const index = entries.findIndex((entry) => entry.operationId === operationId)
    if (index < 0) return entries.some((entry) => entry.proven)
    writeLedger(
      stateDirectory,
      entries.map((entry, position) => (position <= index ? { ...entry, proven: true } : entry))
    )
    return true
  } catch {
    return false
  }
}

/** Must run under the installation coordinator. Keeps entries added after the snapshot. */
export function settlePostUpdateReclaim(stateDirectory: string, operationIds: string[]): void {
  if (!operationIds.length) return
  try {
    writeLedger(
      stateDirectory,
      readPostUpdateReclaimLedger(stateDirectory).filter(
        (entry) => !operationIds.includes(entry.operationId)
      )
    )
  } catch {
    // A retained entry is retried by a later verified startup.
  }
}

export type PostUpdateReclaimDeps = {
  platform?: NodeJS.Platform
  fs?: typeof installationFs.promises
  /** Executables of this process; a candidate containing one is never removed. */
  runningExecutables?: () => string[]
  /** PIDs executing or mapping files below a candidate. Throwing means unknown occupancy. */
  inspectProcesses?: (path: string) => Promise<number[]>
  /** CFBundleIdentifier of a macOS bundle. */
  readBundleIdentifier?: (bundle: string) => Promise<string>
  /** True when the executor's lifetime lock is free and its terminal receipt exists. */
  executorSettled?: (directory: string) => boolean
}

export type PostUpdateReclaimOutcome =
  // Every recorded path is gone.
  | 'reclaimed'
  // A recorded path no longer matches what this application created; it is left untouched forever.
  | 'abandoned'
  // A condition may change (occupied, platform, executor lock); retry at a later verified startup.
  | 'retained'

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code

async function defaultReadBundleIdentifier(bundle: string): Promise<string> {
  const { runVerificationProcess } = await import('./verification-process.js')
  const { stdout } = await runVerificationProcess(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(bundle, 'Contents', 'Info.plist')],
    { timeoutMs: 15_000 }
  )
  return stdout.trim()
}

async function defaultInspectProcesses(path: string): Promise<number[]> {
  const { inspectInstallationProcessesAsync } = await import('./installation-occupancy.js')
  return inspectInstallationProcessesAsync(path)
}

function defaultExecutorSettled(directory: string): boolean {
  if (!installationFs.existsSync(join(directory, 'result.json'))) return false
  const lock = join(directory, 'executor.sqlite')
  if (!installationFs.existsSync(lock)) return true
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(lock)
    database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    return true
  } catch {
    return false
  } finally {
    database?.close()
  }
}

async function isAppImageFile(fs: typeof installationFs.promises, path: string): Promise<boolean> {
  const file = await fs.open(path, 'r')
  try {
    const header = Buffer.alloc(11)
    const { bytesRead } = await file.read(header, 0, 11, 0)
    // ELF magic followed by the AppImage type-2 magic at offset 8.
    return (
      bytesRead === 11 &&
      header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      header.subarray(8, 11).equals(Buffer.from([0x41, 0x49, 0x02]))
    )
  } finally {
    await file.close()
  }
}

/**
 * Removes one proven operation's staging children and executor directory. The active installation,
 * this process's executable and any occupied or unverifiable path are always retained.
 */
export async function reclaimPostUpdateEntry(
  entry: PostUpdateReclaimEntry,
  context: { stateDirectory: string; installationRoot: string },
  deps: PostUpdateReclaimDeps = {}
): Promise<PostUpdateReclaimOutcome> {
  const fs = deps.fs ?? installationFs.promises
  const platform = deps.platform ?? process.platform
  if (!entry.proven) return 'retained'
  if ((entry.channel === 'supervised-mac') !== (platform === 'darwin')) return 'retained'
  if (entry.channel === 'supervised-appimage' && platform !== 'linux') return 'retained'
  if (dirname(entry.executorDirectory) !== context.stateDirectory) return 'abandoned'

  let activeRoot: string
  try {
    activeRoot = await fs.realpath(context.installationRoot)
  } catch {
    return 'retained'
  }
  // A moved installation means the recorded sibling may now belong to something else.
  if (activeRoot !== entry.installationRoot) return 'abandoned'
  const staging = entry.stagingDirectory
  if (isInside(staging, activeRoot) || isInside(activeRoot, staging)) return 'abandoned'
  const running = (
    deps.runningExecutables?.() ?? [process.execPath, process.env.APPIMAGE ?? '']
  ).filter(Boolean)

  let outcome: PostUpdateReclaimOutcome = 'reclaimed'
  const downgrade = (next: PostUpdateReclaimOutcome): void => {
    if (next === 'retained' || outcome === 'reclaimed') outcome = next
  }

  // 1. Staging directory beside the installation.
  let stagingPresent = true
  try {
    const stats = await fs.lstat(staging, { bigint: true })
    if (
      !stats.isDirectory() ||
      String(stats.dev) !== entry.stagingIdentity.dev ||
      String(stats.ino) !== entry.stagingIdentity.ino ||
      (await fs.realpath(staging)) !== staging
    ) {
      downgrade('abandoned')
      stagingPresent = false
    }
  } catch (error) {
    if (code(error) !== 'ENOENT') downgrade('retained')
    stagingPresent = false
  }
  if (stagingPresent) {
    const expected = new Set([
      'previous.app',
      'interrupted.app',
      entry.channel === 'supervised-mac' ? 'replacement.app' : 'replacement.AppImage'
    ])
    let unknown = false
    for (const name of await fs.readdir(staging)) {
      if (!expected.has(name)) {
        unknown = true
        continue
      }
      const candidate = join(staging, name)
      try {
        if (running.some((executable) => isInside(candidate, executable))) {
          downgrade('retained')
          continue
        }
        const stats = await fs.lstat(candidate)
        const ours =
          entry.channel === 'supervised-mac'
            ? stats.isDirectory() &&
              (await (deps.readBundleIdentifier ?? defaultReadBundleIdentifier)(candidate)) ===
                MAC_BUNDLE_IDENTIFIER
            : stats.isFile() && (await isAppImageFile(fs, candidate))
        if (!ours) {
          unknown = true
          continue
        }
        if ((await (deps.inspectProcesses ?? defaultInspectProcesses)(candidate)).length) {
          downgrade('retained')
          continue
        }
        await fs.rm(candidate, { recursive: true, force: true })
      } catch {
        downgrade('retained')
      }
    }
    if (unknown) downgrade('abandoned')
    else
      try {
        // Non-recursive: anything that appeared meanwhile keeps the directory.
        await fs.rmdir(staging)
      } catch (error) {
        if (code(error) !== 'ENOENT') downgrade('retained')
      }
  }

  // 2. Executor materials in the installation state directory.
  const executor = entry.executorDirectory
  let executorPresent = true
  try {
    if (!(await fs.lstat(executor)).isDirectory()) {
      downgrade('abandoned')
      executorPresent = false
    }
  } catch (error) {
    if (code(error) !== 'ENOENT') downgrade('retained')
    executorPresent = false
  }
  if (executorPresent)
    try {
      const bytes = await fs.readFile(join(executor, 'request.json'))
      if (createHash('sha256').update(bytes).digest('hex') !== entry.executorRequestSha256)
        downgrade('abandoned')
      else if (!(deps.executorSettled ?? defaultExecutorSettled)(executor)) downgrade('retained')
      else await fs.rm(executor, { recursive: true, force: true })
    } catch (error) {
      downgrade(code(error) === 'ENOENT' ? 'abandoned' : 'retained')
    }
  return outcome
}
