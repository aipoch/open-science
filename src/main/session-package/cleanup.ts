import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Only exact private staging paths belong to cleanup; retry never repeats the transfer.
export class PackageCleanupPendingError<T = unknown> extends Error {
  constructor(
    readonly outcome: { value: T } | { error: unknown },
    readonly retryCleanup: () => Promise<void>,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : 'Session package cleanup failed.', { cause })
  }
}

export async function withPackageCleanup<T>(
  work: () => Promise<T>,
  cleanup: () => Promise<void>
): Promise<T> {
  const outcome = await Promise.resolve()
    .then(work)
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
  try {
    await cleanup()
  } catch (error) {
    throw new PackageCleanupPendingError(outcome, cleanup, error)
  }
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

// Package staging folders embed the creating host's PID: `<prefix><pid>-XXXXXX`. Another host
// (for example the standalone Node host) can then reap a crashed host's staging at startup
// without waiting for the age rule, and never reaps staging whose owner is still running.
const ownedSuffix = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/
// Folders created before PIDs were embedded end in mkdtemp's six random characters only.
const legacySuffix = /^[A-Za-z0-9]{6}$/

export const LEGACY_PACKAGE_TEMPORARY_MAX_AGE_MS = 24 * 60 * 60 * 1000

export const createOwnedTemporaryDirectory = (parent: string, prefix: string): Promise<string> =>
  mkdtemp(join(parent, `${prefix}${process.pid}-`))

// ESRCH is the only conclusive "dead" answer. EPERM and any other failure mean the PID exists or
// cannot be checked, so the folder is preserved.
export const isOwnerProcessAlive = (pid: number): boolean => {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export type OwnedTemporaryState =
  { kind: 'owned'; pid: number; alive: boolean } | { kind: 'legacy' } | { kind: 'foreign' }

// Longest prefix wins so `validation-seed-` is never parsed as a `validation-` suffix.
export const classifyOwnedTemporary = (
  name: string,
  prefixes: readonly string[]
): OwnedTemporaryState => {
  const prefix = [...prefixes]
    .sort((left, right) => right.length - left.length)
    .find((candidate) => name.startsWith(candidate))
  if (!prefix) return { kind: 'foreign' }
  const suffix = name.slice(prefix.length)
  const owned = ownedSuffix.exec(suffix)
  if (owned) {
    const pid = Number(owned[1])
    if (pid > 0x7fff_ffff) return { kind: 'foreign' }
    return { kind: 'owned', pid, alive: isOwnerProcessAlive(pid) }
  }
  return legacySuffix.test(suffix) ? { kind: 'legacy' } : { kind: 'foreign' }
}

// Removes staging whose owner PID is dead regardless of age; legacy folders without a PID keep
// the age rule. Folders whose owner is alive (or unknown) are always preserved.
export async function sweepOwnedTemporaryDirectories(
  root: string,
  prefixes: readonly string[],
  options: { now?: number; retain?: (path: string) => boolean } = {}
): Promise<void> {
  const cutoff = (options.now ?? Date.now()) - LEGACY_PACKAGE_TEMPORARY_MAX_AGE_MS
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const state = classifyOwnedTemporary(entry.name, prefixes)
    if (state.kind === 'foreign' || (state.kind === 'owned' && state.alive)) continue
    const path = join(root, entry.name)
    if (options.retain?.(path)) continue
    try {
      if (state.kind === 'legacy' && (await stat(path)).mtimeMs >= cutoff) continue
      await rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
    } catch {
      // A racing operation or unreadable entry must not block the package operation.
    }
  }
}
