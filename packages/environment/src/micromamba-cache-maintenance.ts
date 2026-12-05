import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { withExclusiveCacheLocks } from './pkgs-cache-lock'
import { isChildUnconfirmedError } from './provisioner-runtime'

const logger = createLogger('notebook:package-cache')

// `clean` does not accept --root-prefix. Callers bind MAMBA_ROOT_PREFIX and CONDA_PKGS_DIRS in the
// subprocess environment so cleanup cannot follow inherited host Conda settings outside app storage.
export const packageCacheCleanArgv = (micromamba: string): string[] => [
  micromamba,
  '--no-rc',
  'clean',
  '--packages',
  '--yes'
]

// Cache maintenance is opportunistic for ordinary failures: a cleanup bug must not turn a package or
// environment mutation that could otherwise succeed into a new hard failure. CHILD_UNCONFIRMED is the
// exception: the cleanup worker may still be deleting cache entries, so the journaled caller must retain
// its recovery evidence and refuse to start another cache writer.
export const maintainPackageCacheBestEffort = async (
  cacheLockKeys: string[],
  run: () => Promise<void>,
  onSettled?: () => Promise<void> | void
): Promise<void> => {
  try {
    await withExclusiveCacheLocks(cacheLockKeys, run)
  } catch (error) {
    if (isChildUnconfirmedError(error)) throw error
    logger.warn('package cache maintenance failed', diagnosticErrorFields(error))
  }
  await onSettled?.()
}

// Post-mutation variant: the mutation has already committed, so cancellation skips cleanup that has
// not started and a cancelled or failed cleanup never fails the operation (settlement bookkeeping
// included). CHILD_UNCONFIRMED still propagates so the journaled caller retains recovery evidence.
export const maintainPackageCacheAfterMutation = async (
  cacheLockKeys: string[],
  run: () => Promise<void>,
  onSettled?: () => Promise<void> | void,
  signal?: AbortSignal
): Promise<void> => {
  if (signal?.aborted) return
  try {
    await maintainPackageCacheBestEffort(cacheLockKeys, run, onSettled)
  } catch (error) {
    if (isChildUnconfirmedError(error)) throw error
    logger.warn('post-mutation package cache maintenance failed', diagnosticErrorFields(error))
  }
}
