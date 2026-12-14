import type { BigIntStats } from 'node:fs'
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  beginNotebookWorkloadCacheMaintenance,
  resolveNotebookWorkloadCacheForClear,
  type NotebookWorkloadCacheClearResult
} from '@aipoch/environment'
import { createLogger, diagnosticErrorFields, type Logger } from '@aipoch/diagnostics/node'

import type { NotebookCacheClearResult } from '../../shared/storage'

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

const removeLinkEntry = async (path: string): Promise<void> => {
  try {
    await unlink(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Windows directory symlinks and junctions are removed as directories; rmdir deletes only the
    // reparse point, never the target's contents.
    if (code !== 'EPERM' && code !== 'EISDIR') throw error
    await rmdir(path)
  }
}

type NativePublisher = typeof import('@aipoch/safe-file-publisher-native')

// Hold the existing no-delete-sharing lease across enumeration and every descendant operation.
// The caller still holds the parent lease when it removes the now-empty child directory.
const emptyWindowsCacheDirectory = async (
  path: string,
  state: Pick<BigIntStats, 'dev' | 'ino'>,
  tally: NotebookWorkloadCacheClearResult,
  native: NativePublisher
): Promise<boolean> => {
  const lease = native.openDirectoryLease(path, state.dev, state.ino)
  const before = tally.retainedEntries
  try {
    for (const name of await readdir(path)) {
      const child = join(path, name)
      try {
        const entry = await lstat(child, { bigint: true })
        if (entry.isSymbolicLink()) {
          await removeLinkEntry(child)
        } else if (entry.isDirectory()) {
          if (await emptyWindowsCacheDirectory(child, entry, tally, native)) {
            await rmdir(child)
          }
        } else {
          await unlink(child)
          if (entry.isFile() && entry.nlink === 1n) tally.removedBytes += Number(entry.size)
        }
      } catch (error) {
        if (!isMissing(error)) tally.retainedEntries++
      }
    }
    return tally.retainedEntries === before
  } finally {
    native.closeDirectoryLease(lease)
  }
}

// Empties the marker-owned cache root in place. The root directory and its ownership marker survive,
// so later preparation, sandbox write grants and tools that only create their own leaf directories
// keep working. The caller owns admission (beginNotebookWorkloadCacheMaintenance) and must ensure
// no workload is using the cache.
export const clearNotebookWorkloadCacheContents = async (
  runtimeRoot: string
): Promise<NotebookWorkloadCacheClearResult> => {
  const tally: NotebookWorkloadCacheClearResult = { removedBytes: 0, retainedEntries: 0 }
  const root = resolveNotebookWorkloadCacheForClear(runtimeRoot)
  if (!root) return tally
  const { default: native } = await import('@aipoch/safe-file-publisher-native')
  if (process.platform !== 'win32') {
    return native.clearDirectoryContents(root.path, root.dev, root.ino)
  }
  await emptyWindowsCacheDirectory(root.path, root, tally, native)
  return tally
}

type NotebookWorkloadCacheMaintenanceDeps = Readonly<{
  // Resolved per call so the action always targets the active data root's runtime directory.
  runtimeRoot: () => string
  // Live or pending kernels, shells, reproductions and tracked environment/package operations.
  hasNotebookWorkloadActivity: () => boolean
  // True while the data folder is moving, staged for a move, or unavailable.
  isDataRootBusy: () => boolean
  // Holds a data-root writer slot so a migration drains this clear instead of copying a half-empty
  // cache. Throws when writes are not currently admitted.
  acquireDataRootWriter: () => () => void
  beginMaintenance?: typeof beginNotebookWorkloadCacheMaintenance
  clearContents?: typeof clearNotebookWorkloadCacheContents
  logger?: Pick<Logger, 'info' | 'warn'>
}>

// User-initiated maintenance for `<dataRoot>/runtime/cache/notebook` (pip, uv, Hugging Face, torch,
// numba, matplotlib, R and npm caches injected into Notebook workloads). Active work is refused rather
// than stopped: an idle kernel still holds in-memory analysis state and possibly open cache files, so
// silently shutting it down would cost more than the reclaimed space.
const createNotebookWorkloadCacheMaintenance = (
  deps: NotebookWorkloadCacheMaintenanceDeps
): Readonly<{ clear: () => Promise<NotebookCacheClearResult> }> => {
  const begin = deps.beginMaintenance ?? beginNotebookWorkloadCacheMaintenance
  const clearContents = deps.clearContents ?? clearNotebookWorkloadCacheContents
  const logger = deps.logger ?? createLogger('notebook-workload-cache')

  const clear = async (): Promise<NotebookCacheClearResult> => {
    if (deps.isDataRootBusy()) return { ok: false, reason: 'data-root-busy' }
    const runtimeRoot = deps.runtimeRoot()
    // Raise the admission fence before inspecting activity: any workload admitted earlier is already
    // visible as activity, and every later kernel, shell or package spawn fails fast at preparation.
    const releaseMaintenance = begin(runtimeRoot)
    if (!releaseMaintenance) return { ok: false, reason: 'in-progress' }
    try {
      if (deps.hasNotebookWorkloadActivity()) return { ok: false, reason: 'notebook-active' }
      let releaseWriter: () => void
      try {
        releaseWriter = deps.acquireDataRootWriter()
      } catch {
        return { ok: false, reason: 'data-root-busy' }
      }
      try {
        const result = await clearContents(runtimeRoot)
        logger.info('notebook workload cache cleared', {
          removedBytes: result.removedBytes,
          retainedEntries: result.retainedEntries
        })
        return {
          ok: true,
          removedBytes: result.removedBytes,
          retainedEntries: result.retainedEntries
        }
      } catch (error) {
        logger.warn('notebook workload cache clear failed', diagnosticErrorFields(error))
        throw new Error('Could not clear Notebook caches.', { cause: error })
      } finally {
        releaseWriter()
      }
    } finally {
      releaseMaintenance()
    }
  }

  return Object.freeze({ clear })
}

type NotebookWorkloadCacheMaintenance = ReturnType<typeof createNotebookWorkloadCacheMaintenance>

export { createNotebookWorkloadCacheMaintenance }
export type { NotebookWorkloadCacheMaintenance, NotebookWorkloadCacheMaintenanceDeps }
