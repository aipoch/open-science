import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'

const activeTemporaryDirectories = new Set<string>()

// A package sweep may run during an independent case transfer. Keep the exact staging directory
// live until its download, import handoff, or preview readers release it.
export async function createPackageTemporaryDirectory(
  root: string,
  prefix: string
): Promise<{ directory: string; release: () => Promise<void> }> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(await realpath(root), prefix))
  activeTemporaryDirectories.add(directory)
  return {
    directory,
    release: async () => {
      try {
        await rm(directory, { recursive: true, force: true })
      } finally {
        activeTemporaryDirectories.delete(directory)
      }
    }
  }
}

export const isActivePackageTemporaryDirectory = (directory: string): boolean =>
  activeTemporaryDirectories.has(directory)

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
