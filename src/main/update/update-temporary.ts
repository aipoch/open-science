import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { classifyOwnedTemporary } from '../owned-temporary-directory'
import { installationFs } from './installation-filesystem'

// Verification scratch directories embed the creating Desktop's PID (`<prefix><pid>-XXXXXX`), the
// same convention as session-package staging. A directory is retained while it is in use by this
// process or by an unsettled verification tree (verificationDirectoryIsSettled), and after a crash
// its owner PID no longer exists, so a later update can reclaim it without an age heuristic.
// Directories without a PID (created by older versions) and foreign names are never removed.

export const UPDATE_VERIFICATION_PREFIXES = [
  'open-science-update-',
  'open-science-deb-',
  'open-science-appimage-'
] as const

export function createOwnedUpdateDirectory(
  parent: string,
  prefix: string,
  fs: Pick<typeof installationFs.promises, 'mkdtemp'> = installationFs.promises
): Promise<string> {
  return fs.mkdtemp(join(parent, `${prefix}${process.pid}-`))
}

export type OwnedUpdateSweepDeps = {
  fs?: Pick<typeof installationFs.promises, 'readdir' | 'rm'>
  classify?: typeof classifyOwnedTemporary
  /** Paths that must survive even when their owner is gone (e.g. still unsettled in-process). */
  retain?: (path: string) => boolean
}

/** Removes only PID-tagged directories whose owner process is conclusively gone. Never throws. */
export async function sweepOwnedUpdateDirectories(
  root: string,
  prefixes: readonly string[],
  deps: OwnedUpdateSweepDeps = {}
): Promise<string[]> {
  const fs = deps.fs ?? installationFs.promises
  const classify = deps.classify ?? classifyOwnedTemporary
  const removed: string[] = []
  let entries: Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const entry of entries) {
    // Symlinks and files are never followed or removed.
    if (!entry.isDirectory()) continue
    const state = classify(entry.name, prefixes)
    if (state.kind !== 'owned' || state.alive) continue
    const path = join(root, entry.name)
    if (deps.retain?.(path)) continue
    try {
      await fs.rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      removed.push(path)
    } catch {
      // A file still held by an orphaned verifier is retried by the next sweep.
    }
  }
  return removed
}
