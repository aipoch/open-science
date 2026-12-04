import {
  beginNotebookWorkloadCacheMaintenance,
  clearNotebookWorkloadCacheContents
} from '@aipoch/environment'
import { createLogger, diagnosticErrorFields, type Logger } from '@aipoch/diagnostics/node'

import type { NotebookCacheClearResult } from '../../shared/storage'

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
