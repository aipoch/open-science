import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { installationFs } from './installation-filesystem'

// Supervised macOS/AppImage replacement keeps the displaced bundle beside the installation as the
// rollback copy, and keeps the executor materials in the installation state directory. Neither may
// be removed until the replacement has proved it can start. The ledger below records the exact
// paths this application created for one operation, bound to the executor request digest and the
// staging directory's identity and ownership marker. Schema 1 had no marker and cannot authorize deletion.

export const POST_UPDATE_RECLAIM_FILE = 'post-update-reclaim.json'
export const MAC_BUNDLE_IDENTIFIER = 'com.aipoch.open-science'

const stagingName = /^\.open-science-install-[A-Za-z0-9]{6}$/
const executorName = /^executor-[A-Za-z0-9]{6}$/
const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const markerName = (owner: string): string => `.open-science-owner-${owner}`

/** Issue the proof only while preparing a fresh staging directory, never during recovery. */
export function createStagingOwnershipMarker(directory: string): string {
  const owner = randomUUID()
  installationFs.writeFileSync(join(directory, markerName(owner)), '', { flag: 'wx', mode: 0o600 })
  return owner
}

export type PostUpdateReclaimChannel = 'supervised-mac' | 'supervised-appimage'
export type PostUpdateReclaimEntry = {
  operationId: string
  channel: PostUpdateReclaimChannel
  installationRoot: string
  stagingDirectory: string
  stagingIdentity: { dev: string; ino: string }
  stagingOwner: string
  executorDirectory: string
  executorRequestSha256: string
  proven: boolean
}
type Ledger = { schema: 2; entries: PostUpdateReclaimEntry[] }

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
    typeof entry.stagingOwner === 'string' &&
    ownerPattern.test(entry.stagingOwner) &&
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
    if (ledger?.schema !== 2 || !Array.isArray(ledger.entries)) return []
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
    installationFs.writeFileSync(fd, JSON.stringify({ schema: 2, entries } satisfies Ledger))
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
      typeof request.stagingOwner !== 'string' ||
      !ownerPattern.test(request.stagingOwner) ||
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
    const marker = installationFs.lstatSync(join(staging, markerName(request.stagingOwner)))
    if (!stats.isDirectory() || !marker.isFile() || marker.size !== 0) return undefined
    return {
      operationId: record.operationId,
      channel: executor.channel,
      installationRoot: record.installationRoot,
      stagingDirectory: staging,
      stagingIdentity: { dev: String(stats.dev), ino: String(stats.ino) },
      stagingOwner: request.stagingOwner,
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
  clearBundleContents?: ClearBundleContents
  /** True when the executor's lifetime lock is free and its terminal receipt exists. */
  executorSettled?: (directory: string) => boolean
}

type ClearBundleContents = (
  path: string,
  dev: bigint,
  ino: bigint
) => Promise<{ removedBytes: number; retainedEntries: number }>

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

async function isAppImageFile(file: FileHandle): Promise<boolean> {
  const header = Buffer.alloc(11)
  const { bytesRead } = await file.read(header, 0, 11, 0)
  // ELF magic followed by the AppImage type-2 magic at offset 8.
  return (
    bytesRead === 11 &&
    header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
    header.subarray(8, 11).equals(Buffer.from([0x41, 0x49, 0x02]))
  )
}

// Keep the checked directory open while inspecting its children. The native mutations bind to
// file identities so a replacement at the public staging path cannot redirect deletion.
async function reclaimStaging(
  entry: PostUpdateReclaimEntry,
  marker: string,
  running: string[],
  platform: NodeJS.Platform,
  deps: PostUpdateReclaimDeps
): Promise<PostUpdateReclaimOutcome> {
  const fs = deps.fs ?? installationFs.promises
  const staging = entry.stagingDirectory
  const directory = await fs.opendir(staging)
  try {
    const parent = await fs.lstat(staging, { bigint: true })
    if (
      !parent.isDirectory() ||
      String(parent.dev) !== entry.stagingIdentity.dev ||
      String(parent.ino) !== entry.stagingIdentity.ino
    )
      return 'abandoned'
    const markerPath = join(staging, marker)
    const ownsDirectory = async (): Promise<boolean> => {
      const current = await fs.lstat(staging, { bigint: true })
      const proof = await fs.lstat(markerPath)
      return (
        current.isDirectory() &&
        current.dev === parent.dev &&
        current.ino === parent.ino &&
        proof.isFile() &&
        proof.size === 0 &&
        (await fs.realpath(staging)) === staging
      )
    }
    if (!(await ownsDirectory())) return 'abandoned'
    const allowed = new Set([
      'previous.app',
      'interrupted.app',
      entry.channel === 'supervised-mac' ? 'replacement.app' : 'replacement.AppImage'
    ])
    let outcome: PostUpdateReclaimOutcome = 'reclaimed'
    for (const name of await fs.readdir(staging)) {
      if (name === marker) continue
      if (!allowed.has(name)) {
        if (outcome !== 'retained') outcome = 'abandoned'
        continue
      }
      const candidate = join(staging, name)
      if (running.some((exe) => isInside(candidate, exe))) {
        outcome = 'retained'
        continue
      }
      const result = await reclaimRollbackCandidate(
        entry.channel,
        staging,
        name,
        parent,
        ownsDirectory,
        platform,
        deps
      )
      if (result === 'retained' || outcome === 'reclaimed') outcome = result
    }
    if (outcome !== 'reclaimed') return outcome
    if (!(await ownsDirectory())) return 'abandoned'
    const remaining = await fs.readdir(staging)
    if (remaining.some((name) => name !== marker)) return 'retained'
    const proof = await fs.lstat(markerPath, { bigint: true })
    const native = await import('@aipoch/safe-file-publisher-native')
    native.default.removeAnchoredFile(
      dirname(staging),
      basename(staging),
      marker,
      parent.dev,
      parent.ino,
      proof.dev,
      proof.ino,
      proof.size,
      proof.mtimeNs,
      `.publication-recovery-${randomUUID()}`
    )
  } catch (error) {
    return code(error) === 'ENOENT' ? 'abandoned' : 'retained'
  } finally {
    await directory.close()
  }
  // Non-recursive. Any content appearing after marker removal is preserved.
  const current = await fs.lstat(staging, { bigint: true })
  if (
    String(current.dev) !== entry.stagingIdentity.dev ||
    String(current.ino) !== entry.stagingIdentity.ino
  )
    return 'abandoned'
  await fs.rmdir(staging)
  return 'reclaimed'
}

async function reclaimRollbackCandidate(
  channel: PostUpdateReclaimChannel,
  staging: string,
  name: string,
  parent: BigIntStats,
  ownsDirectory: () => Promise<boolean>,
  platform: NodeJS.Platform,
  deps: PostUpdateReclaimDeps
): Promise<PostUpdateReclaimOutcome> {
  const fs = deps.fs ?? installationFs.promises
  const candidate = join(staging, name)
  const bundle = channel === 'supervised-mac'
  const stats = await fs.lstat(candidate, { bigint: true })
  if (bundle ? !stats.isDirectory() : !stats.isFile()) return 'abandoned'
  // Holding the candidate through the native operation also prevents recycling its inode
  // between the asynchronous bundle/occupancy checks and the final identity-bound deletion.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = installationFs.constants
  const image = bundle ? undefined : await fs.open(candidate, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  const pin = image ?? (platform === 'win32' ? undefined : await fs.opendir(candidate))
  try {
    const current = await fs.lstat(candidate, { bigint: true })
    if (current.dev !== stats.dev || current.ino !== stats.ino || !(await ownsDirectory()))
      return 'abandoned'
    const ours = image
      ? await isAppImageFile(image)
      : (await (deps.readBundleIdentifier ?? defaultReadBundleIdentifier)(candidate)) ===
        MAC_BUNDLE_IDENTIFIER
    if (!ours) return 'abandoned'
    if ((await (deps.inspectProcesses ?? defaultInspectProcesses)(candidate)).length)
      return 'retained'
    if (!(await ownsDirectory())) return 'abandoned'
    if (bundle && platform === 'win32') {
      const native = await import('@aipoch/safe-file-publisher-native')
      const lease = native.default.openDirectoryLease(staging, parent.dev, parent.ino)
      try {
        const current = await fs.lstat(candidate, { bigint: true })
        if (current.dev !== stats.dev || current.ino !== stats.ino) return 'abandoned'
        await fs.rm(candidate, { recursive: true })
      } finally {
        native.default.closeDirectoryLease(lease)
      }
    } else if (bundle) {
      const clear =
        deps.clearBundleContents ??
        (
          (await import('@aipoch/safe-file-publisher-native')) as unknown as {
            default: { clearDirectoryContents: ClearBundleContents }
          }
        ).default.clearDirectoryContents
      const { retainedEntries } = await clear(candidate, stats.dev, stats.ino)
      if (retainedEntries) return 'retained'
      const visible = await fs.lstat(candidate, { bigint: true })
      if (visible.dev !== stats.dev || visible.ino !== stats.ino) return 'abandoned'
      await fs.rmdir(candidate)
    } else {
      const native = await import('@aipoch/safe-file-publisher-native')
      native.default.removeAnchoredFile(
        dirname(staging),
        basename(staging),
        name,
        parent.dev,
        parent.ino,
        stats.dev,
        stats.ino,
        stats.size,
        stats.mtimeNs,
        `.publication-recovery-${randomUUID()}`
      )
    }
    return 'reclaimed'
  } finally {
    await pin?.close()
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
  if (typeof entry.stagingOwner !== 'string' || !ownerPattern.test(entry.stagingOwner))
    return 'abandoned'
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
  try {
    downgrade(await reclaimStaging(entry, markerName(entry.stagingOwner), running, platform, deps))
  } catch (error) {
    if (code(error) !== 'ENOENT') downgrade('retained')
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
