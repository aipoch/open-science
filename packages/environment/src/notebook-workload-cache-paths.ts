import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const MARKER_FILE = '.open-science-notebook-cache.json'
const MARKER_KIND = 'notebook-workload-cache'

type WorkloadCacheMarker = {
  schema?: number
  kind?: string
  canonicalRoot?: string
}

const pathKey = (path: string, platform: NodeJS.Platform = process.platform): string => {
  const normalized = resolve(path)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

const expectedMarker = (cacheRoot: string): Required<WorkloadCacheMarker> => ({
  schema: 1,
  kind: MARKER_KIND,
  canonicalRoot: realpathSync.native(cacheRoot)
})

const markerMatches = (
  marker: WorkloadCacheMarker,
  expected: Required<WorkloadCacheMarker>,
  platform: NodeJS.Platform = process.platform
): boolean =>
  marker.schema === expected.schema &&
  marker.kind === expected.kind &&
  typeof marker.canonicalRoot === 'string' &&
  pathKey(marker.canonicalRoot, platform) === pathKey(expected.canonicalRoot, platform)

const isExpectedPhysicalChild = (parent: string, child: string, name: string): boolean =>
  pathKey(realpathSync.native(child)) === pathKey(join(realpathSync.native(parent), name))

export const notebookWorkloadCacheRoot = (runtimeRoot: string): string =>
  join(runtimeRoot, 'cache', 'notebook')

export const NOTEBOOK_WORKLOAD_CACHE_MAINTENANCE = 'NOTEBOOK_WORKLOAD_CACHE_MAINTENANCE'

// Raised when a kernel, shell or package operation tries to prepare the cache while a user-initiated
// clear owns it. Admission fails fast instead of racing the recursive removal.
export class NotebookWorkloadCacheMaintenanceError extends Error {
  readonly code = NOTEBOOK_WORKLOAD_CACHE_MAINTENANCE
  constructor() {
    super(
      `${NOTEBOOK_WORKLOAD_CACHE_MAINTENANCE}: Notebook caches are being cleared. Try again when clearing finishes.`
    )
    this.name = 'NotebookWorkloadCacheMaintenanceError'
  }
}

// Process-wide admission fence keyed by cache root. Every workload spawn prepares the cache first,
// so holding this key keeps new kernels, shells and package operations out of the subtree.
const maintenanceRoots = new Set<string>()

// A clear can start before the runtime exists. Resolve the nearest existing ancestor so the
// fence has the same key before and after preparation, including through a data-folder alias.
const physicalRuntimePath = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    return join(physicalRuntimePath(parent), basename(path))
  }
}

export const isNotebookWorkloadCacheUnderMaintenance = (runtimeRoot: string): boolean =>
  maintenanceRoots.size > 0 &&
  maintenanceRoots.has(pathKey(physicalRuntimePath(resolve(runtimeRoot))))

// Returns a release callback, or undefined when another maintenance operation already holds the root.
export const beginNotebookWorkloadCacheMaintenance = (
  runtimeRoot: string
): (() => void) | undefined => {
  const key = pathKey(physicalRuntimePath(resolve(runtimeRoot)))
  if (maintenanceRoots.has(key)) return undefined
  maintenanceRoots.add(key)
  let released = false
  return () => {
    if (released) return
    released = true
    maintenanceRoots.delete(key)
  }
}

export const notebookWorkloadCacheEnv = (runtimeRoot: string): NodeJS.ProcessEnv => {
  const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
  return {
    OPEN_SCIENCE_NOTEBOOK_CACHE_DIR: cacheRoot,
    MPLCONFIGDIR: join(cacheRoot, 'matplotlib'),
    PIP_CACHE_DIR: join(cacheRoot, 'pip'),
    UV_CACHE_DIR: join(cacheRoot, 'uv'),
    HF_HUB_CACHE: join(cacheRoot, 'huggingface', 'hub'),
    HF_DATASETS_CACHE: join(cacheRoot, 'huggingface', 'datasets'),
    HF_XET_CACHE: join(cacheRoot, 'huggingface', 'xet'),
    HF_ASSETS_CACHE: join(cacheRoot, 'huggingface', 'assets'),
    TORCH_HOME: join(cacheRoot, 'torch'),
    TORCHINDUCTOR_CACHE_DIR: join(cacheRoot, 'torch', 'inductor'),
    TORCH_EXTENSIONS_DIR: join(cacheRoot, 'torch', 'extensions'),
    PYTORCH_KERNEL_CACHE_PATH: join(cacheRoot, 'torch', 'kernels'),
    TRITON_CACHE_DIR: join(cacheRoot, 'torch', 'triton'),
    NUMBA_CACHE_DIR: join(cacheRoot, 'numba'),
    R_USER_CACHE_DIR: join(cacheRoot, 'r')
  }
}

export const prepareNotebookWorkloadCache = (runtimeRoot: string): NodeJS.ProcessEnv => {
  if (!runtimeRoot || !isAbsolute(runtimeRoot)) {
    throw new Error('Notebook workload cache requires an absolute runtime root.')
  }
  if (isNotebookWorkloadCacheUnderMaintenance(runtimeRoot)) {
    throw new NotebookWorkloadCacheMaintenanceError()
  }
  const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
  const cacheParent = dirname(cacheRoot)
  let created = false

  try {
    // Validate the parent before creating the removable subtree. A linked runtime/cache directory could
    // otherwise redirect both cache writes and the later recursive cleanup outside the data root.
    mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 })
    try {
      const parentState = lstatSync(cacheParent)
      if (!parentState.isDirectory() || parentState.isSymbolicLink()) {
        throw new Error('Notebook workload cache parent is not a trusted directory.')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      mkdirSync(cacheParent, { mode: 0o700 })
    }
    if (!isExpectedPhysicalChild(runtimeRoot, cacheParent, 'cache')) {
      throw new Error('Notebook workload cache parent resolves to an unexpected physical path.')
    }

    let state
    try {
      state = lstatSync(cacheRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      mkdirSync(cacheRoot, { mode: 0o700 })
      created = true
      state = lstatSync(cacheRoot)
    }

    if (!state.isDirectory() || state.isSymbolicLink()) {
      throw new Error('Notebook workload cache path is not a trusted directory.')
    }
    if (!isExpectedPhysicalChild(cacheParent, cacheRoot, 'notebook')) {
      throw new Error('Notebook workload cache resolves to an unexpected physical path.')
    }
    const marker = expectedMarker(cacheRoot)

    // Keep ownership authority in the protected parent, outside the subtree exposed to kernels and
    // shells. Deleting the disposable cache root then leaves enough authority for the main process to
    // recreate it safely on the next operation.
    const markerPath = join(cacheParent, MARKER_FILE)
    let existing: WorkloadCacheMarker | undefined
    try {
      existing = JSON.parse(readFileSync(markerPath, 'utf8')) as WorkloadCacheMarker
    } catch (error) {
      if (!created || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Notebook workload cache ownership marker is missing or unreadable.')
      }
      writeFileSync(markerPath, `${JSON.stringify(marker)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      })
    }
    if (existing && !markerMatches(existing, marker)) {
      throw new Error('Notebook workload cache ownership marker does not match this location.')
    }
  } catch (error) {
    if (created) {
      try {
        rmSync(cacheRoot, { recursive: true, force: true })
      } catch {
        // Preserve the preparation failure; later startup can inspect any residue.
      }
    }
    throw error
  }

  return notebookWorkloadCacheEnv(runtimeRoot)
}

export const removeNotebookWorkloadCache = (runtimeRoot: string): boolean => {
  const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
  const cacheParent = dirname(cacheRoot)
  try {
    let parentState: ReturnType<typeof lstatSync>
    try {
      parentState = lstatSync(cacheParent)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    if (!parentState.isDirectory() || parentState.isSymbolicLink()) return false
    if (!isExpectedPhysicalChild(runtimeRoot, cacheParent, 'cache')) return false
    const markerPath = join(cacheParent, MARKER_FILE)
    let state: ReturnType<typeof lstatSync>
    try {
      state = lstatSync(cacheRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      try {
        const existing = JSON.parse(readFileSync(markerPath, 'utf8')) as WorkloadCacheMarker
        if (
          !markerMatches(existing, {
            schema: 1,
            kind: MARKER_KIND,
            canonicalRoot: join(realpathSync.native(cacheParent), 'notebook')
          })
        )
          return false
        rmSync(markerPath, { force: true })
        return true
      } catch (markerError) {
        return (markerError as NodeJS.ErrnoException).code === 'ENOENT'
      }
    }
    if (!state.isDirectory() || state.isSymbolicLink()) return false
    if (!isExpectedPhysicalChild(cacheParent, cacheRoot, 'notebook')) return false
    const marker = expectedMarker(cacheRoot)
    const existing = JSON.parse(readFileSync(markerPath, 'utf8')) as WorkloadCacheMarker
    if (!markerMatches(existing, marker)) return false
    rmSync(cacheRoot, { recursive: true, force: true })
    rmSync(markerPath, { force: true })
    return true
  } catch {
    return false
  }
}

export type NotebookWorkloadCacheClearResult = {
  // Bytes released by unlinking files whose last hard link lived in the cache. Hard-linked package
  // files still referenced by an environment do not free space and are not counted.
  removedBytes: number
  // Entries that could not be removed (for example, files another process still holds open).
  retainedEntries: number
}

type ClearTally = { removedBytes: number; retainedEntries: number }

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

// Removes one cache entry without following links. `expectedPhysical` is the canonical path the entry
// must resolve to; a directory that resolves elsewhere is a redirect (a junction, mount or link the
// platform does not report as such), so only the link entry itself is removed.
const removeCacheEntry = async (
  path: string,
  expectedPhysical: string,
  tally: ClearTally
): Promise<boolean> => {
  let state: Awaited<ReturnType<typeof lstat>>
  try {
    state = await lstat(path)
  } catch (error) {
    if (isMissing(error)) return true
    tally.retainedEntries++
    return false
  }
  try {
    if (state.isSymbolicLink()) {
      await removeLinkEntry(path)
      return true
    }
    if (state.isDirectory()) {
      const physical = await realpath(path)
      if (pathKey(physical) !== pathKey(expectedPhysical)) {
        await removeLinkEntry(path)
        return true
      }
      const names = await readdir(path)
      let allRemoved = true
      for (const name of names) {
        if (!(await removeCacheEntry(join(path, name), join(expectedPhysical, name), tally))) {
          allRemoved = false
        }
      }
      // Retained children are already counted; their non-empty parent is not a separate entry.
      if (!allRemoved) return false
      await rmdir(path)
      return true
    }
    await unlink(path)
    if (state.nlink <= 1) tally.removedBytes += state.size
    return true
  } catch (error) {
    if (isMissing(error)) return true
    tally.retainedEntries++
    return false
  }
}

// Mirrors prepare/remove validation: the parent and root must be real directories at their expected
// physical locations, and the protected ownership marker must name this root.
const trustedCacheRoot = (runtimeRoot: string): string | undefined => {
  const cacheRoot = notebookWorkloadCacheRoot(runtimeRoot)
  const cacheParent = dirname(cacheRoot)
  let parentState: ReturnType<typeof lstatSync>
  try {
    parentState = lstatSync(cacheParent)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
  if (!parentState.isDirectory() || parentState.isSymbolicLink()) {
    throw new Error('Notebook workload cache parent is not a trusted directory.')
  }
  if (!isExpectedPhysicalChild(runtimeRoot, cacheParent, 'cache')) {
    throw new Error('Notebook workload cache parent resolves to an unexpected physical path.')
  }
  let state: ReturnType<typeof lstatSync>
  try {
    state = lstatSync(cacheRoot)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
  if (!state.isDirectory() || state.isSymbolicLink()) {
    throw new Error('Notebook workload cache path is not a trusted directory.')
  }
  if (!isExpectedPhysicalChild(cacheParent, cacheRoot, 'notebook')) {
    throw new Error('Notebook workload cache resolves to an unexpected physical path.')
  }
  const marker = expectedMarker(cacheRoot)
  let existing: WorkloadCacheMarker
  try {
    existing = JSON.parse(
      readFileSync(join(cacheParent, MARKER_FILE), 'utf8')
    ) as WorkloadCacheMarker
  } catch {
    throw new Error('Notebook workload cache ownership marker is missing or unreadable.')
  }
  if (!markerMatches(existing, marker)) {
    throw new Error('Notebook workload cache ownership marker does not match this location.')
  }
  return marker.canonicalRoot
}

// Empties the marker-owned cache root in place. The root directory and its ownership marker survive,
// so later preparation, sandbox write grants and tools that only create their own leaf directories
// keep working. The caller owns admission (beginNotebookWorkloadCacheMaintenance) and must ensure
// no workload is using the cache.
export const clearNotebookWorkloadCacheContents = async (
  runtimeRoot: string
): Promise<NotebookWorkloadCacheClearResult> => {
  if (!runtimeRoot || !isAbsolute(runtimeRoot)) {
    throw new Error('Notebook workload cache requires an absolute runtime root.')
  }
  const tally: ClearTally = { removedBytes: 0, retainedEntries: 0 }
  const canonicalRoot = trustedCacheRoot(runtimeRoot)
  if (!canonicalRoot) return tally
  // Serialize unlinks across the tree so the final in-cache hard link observes nlink === 1.
  for (const name of await readdir(canonicalRoot)) {
    const entry = join(canonicalRoot, name)
    await removeCacheEntry(entry, entry, tally)
  }
  return tally
}
