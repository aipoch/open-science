import { mkdir, realpath, rm } from 'node:fs/promises'
import {
  createOwnedTemporaryDirectory,
  LEGACY_TEMPORARY_MAX_AGE_MS,
  sweepOwnedTemporaryDirectories as sweepOwnedScratch
} from '../owned-temporary-directory'

// Case transfers keep ownership until the preview or import handoff releases the directory.
export async function createPackageTemporaryDirectory(
  root: string,
  prefix: string
): Promise<{ directory: string; release: () => Promise<void> }> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await createOwnedTemporaryDirectory(await realpath(root), prefix)
  return { directory, release: () => rm(directory, { recursive: true, force: true }) }
}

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

// Package staging folders use the shared PID-tagged scratch naming, so another host (for example
// the standalone Node host) can reap a crashed host's staging at startup and never reaps staging
// whose owner is still running.
export {
  classifyOwnedTemporary,
  createOwnedTemporaryDirectory,
  isOwnerProcessAlive,
  type OwnedTemporaryState
} from '../owned-temporary-directory'

export const LEGACY_PACKAGE_TEMPORARY_MAX_AGE_MS = LEGACY_TEMPORARY_MAX_AGE_MS

// Removes staging whose owner PID is dead regardless of age; legacy folders without a PID keep
// the age rule. Folders whose owner is alive (or unknown) are always preserved.
export async function sweepOwnedTemporaryDirectories(
  root: string,
  prefixes: readonly string[],
  options: { now?: number; retain?: (path: string) => boolean } = {}
): Promise<void> {
  await sweepOwnedScratch(root, prefixes, {
    ...options,
    legacyMaxAgeMs: LEGACY_PACKAGE_TEMPORARY_MAX_AGE_MS
  })
}
