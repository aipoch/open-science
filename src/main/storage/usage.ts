import type { Dirent } from 'node:fs'
import { lstat, readdir, stat, statfs } from 'node:fs/promises'
import { join, sep } from 'node:path'

import {
  ARTIFACT_QUARANTINE_USAGE_CHILD,
  ARTIFACT_SAVED_USAGE_CHILD,
  STORAGE_USAGE_CATEGORY_KEYS,
  type StorageUsage,
  type UsageChild
} from '../../shared/storage'
import { logicalEnvNameFromDirectory } from '@aipoch/environment'
import { DATA_ROOT_MIGRATION_PATHS } from './data-directories'
import { MANAGED_WORKSPACE_OWNERSHIP_DIR } from './managed-workspace-ownership-dir'

// Ownership enrichment is injected by the electron-side wrapper (usage-ownership.ts) so this module
// stays importable from the artifact MCP server's plain-Node bundle.
export type StorageUsageOwnership = Readonly<{
  workspaceId: string
  projectId: string
  sessionId?: string
  createdAt: number
  lastUsedAt: number
  retainedAfterDelete: boolean
}>
export type StorageUsageOwnershipReader = (
  workspacePath: string,
  dataRoot: string
) => Promise<StorageUsageOwnership | undefined>

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

// Unique bytes across EVERY category: one (dev, ino) set for the whole scan. Per-category numbers keep
// their own dedup sets, but hard links do cross category boundaries — execution-evidence pool blobs
// under execution-file-evidence/<project>/blobs are hard-linked to files in uploads/<project>/ and
// artifacts/<project>/ — so summing the rows would double-count those bytes. `totalBytes` comes from
// this tracker instead and can therefore be smaller than the sum of the category rows.
type UniqueBytes = { seen: Set<string>; bytes: number }
// Scan-wide trackers. `migratable` mirrors the storage move's copy set (DATA_ROOT_MIGRATION_PATHS):
// copyAndVerify recreates repeated file identities as hard links, so the move copies each identity
// once and its free-space precheck counts it once. Files outside those paths (runtime envs,
// micromamba, other runtime plumbing) are not copied and never reach this tracker.
type UsageTotals = {
  all: UniqueBytes
  migratable: UniqueBytes
  migratableRoots: readonly string[]
}

const addUnique = (tracker: UniqueBytes, key: string | undefined, size: number): void => {
  if (key === undefined) {
    tracker.bytes += size
    return
  }
  if (tracker.seen.has(key)) return
  tracker.seen.add(key)
  tracker.bytes += size
}

const isMigratablePath = (path: string, roots: readonly string[]): boolean =>
  roots.some((root) => path === root || path.startsWith(`${root}${sep}`))

// Recursively sums UNIQUE file sizes under `dir`, deduping hard links by (dev, ino) through `seen`
// (like `du`): a file whose inode was already counted contributes 0. This is essential for the runtime
// dir — conda envs are hard-linked from the shared pkgs cache, so without dedup the same bytes get
// counted in both `conda` and each env, roughly doubling the reported total. Callers that want
// independent buckets pass their own fresh `seen`; the runtime breakdown shares ONE `seen` across
// conda+envs so the shared inodes are attributed to conda (counted first) and not re-counted per env.
// Every file is also offered to the scan-wide `unique` tracker that produces the overall total.
// Missing dirs contribute 0; symlinks are skipped (not followed) to avoid cycles and double-counting.
const dirSize = async (
  dir: string,
  seen: Set<string>,
  unique: UsageTotals,
  excludedDirectories?: ReadonlySet<string>
): Promise<number> => {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) return 0
    throw error
  }
  let total = 0
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!excludedDirectories?.has(path))
        total += await dirSize(path, seen, unique, excludedDirectories)
    } else if (entry.isFile()) {
      total += await fileSize(path, seen, unique)
    }
  }
  return total
}

// Size of one file, or 0 if its inode was already counted via `seen` (hard-link dedup). BigInt stats
// keep 64-bit file IDs (e.g. NTFS) exact. A zero inode means the filesystem has no stable file
// identity (e.g. FAT/exFAT), so such files are never treated as links of each other.
const fileSize = async (path: string, seen: Set<string>, unique: UsageTotals): Promise<number> => {
  let info
  try {
    info = await stat(path, { bigint: true })
  } catch (error) {
    if (isMissingPathError(error)) return 0
    throw error
  }
  const size = Number(info.size)
  const key = info.ino === 0n ? undefined : `${info.dev}:${info.ino}`
  addUnique(unique.all, key, size)
  if (isMigratablePath(path, unique.migratableRoots)) addUnique(unique.migratable, key, size)
  if (key === undefined) return size
  if (seen.has(key)) return 0
  seen.add(key)
  return size
}

// Session workspaces are intentionally retained after Session/Project deletion. Report each
// top-level directory so Settings can make those opaque UUID folders reachable without inventing
// a Project/Session association that no longer exists. Empty directories remain visible; symlinks
// are skipped rather than followed or offered as workspace roots.
const workspaceUsage = async (
  dir: string,
  unique: UsageTotals,
  readOwnership?: StorageUsageOwnershipReader
): Promise<{ bytes: number; children: UsageChild[] }> => {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) return { bytes: 0, children: [] }
    throw error
  }

  const seen = new Set<string>()
  const children: UsageChild[] = []
  let looseBytes = 0
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === MANAGED_WORKSPACE_OWNERSHIP_DIR) {
        continue
      }
      const ownership = readOwnership ? await readOwnership(path, join(dir, '..')) : undefined
      children.push({
        name: entry.name,
        bytes: await dirSize(path, seen, unique),
        ...(ownership
          ? {
              workspaceId: ownership.workspaceId,
              projectId: ownership.projectId,
              ...(ownership.sessionId ? { sessionId: ownership.sessionId } : {}),
              createdAt: ownership.createdAt,
              lastUsedAt: ownership.lastUsedAt,
              retainedAfterDelete: ownership.retainedAfterDelete
            }
          : {})
      })
    } else if (entry.isFile()) {
      looseBytes += await fileSize(path, seen, unique)
    }
  }
  children.sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name))
  return {
    bytes: looseBytes + children.reduce((sum, child) => sum + child.bytes, 0),
    children
  }
}

// Breaks the runtime dir into meaningful buckets for the Storage panel: `conda` (the shared package
// cache + micromamba root) and one child per conda env under envs/ — with default-python/default-r
// surfaced as `python`/`r` and named envs shown by their name. Sorted descending by bytes; each
// subtree is recursed once. This is why the panel shows conda | python | r rather than one opaque lump.
const RUNTIME_INFRA_DIRS = ['pkgs', 'micromamba']
const ENV_LABELS: Record<string, string> = { 'default-python': 'python', 'default-r': 'r' }
// Transient relocation staging (exported @EXPLICIT locks, consumed by the startup restore). Counted
// toward the runtime total for accuracy, but not surfaced as its own row — it's app plumbing, not
// user data, and is usually 0 B after restore.
const RUNTIME_HIDDEN_DIRS = ['envs.lock']

const runtimeUsage = async (
  dir: string,
  unique: UsageTotals
): Promise<{ bytes: number; children: UsageChild[] }> => {
  const children: UsageChild[] = []
  let looseBytes = 0
  // ONE dedup set across conda + every env: conda is scanned first, so the shared package inodes are
  // attributed to conda and the envs (hard-linked from it) report only their own unique bytes — the
  // sum then matches `du` of the runtime dir instead of double-counting the cache.
  const seen = new Set<string>()

  // conda infrastructure: shared package cache (pkgs) + any downloaded micromamba root.
  let condaBytes = 0
  for (const infra of RUNTIME_INFRA_DIRS)
    condaBytes += await dirSize(join(dir, infra), seen, unique)
  if (condaBytes > 0) children.push({ name: 'conda', bytes: condaBytes })

  // one child per environment under envs/ (default-python/-r -> python/r, others by name).
  let envEntries: Dirent[]
  try {
    envEntries = await readdir(join(dir, 'envs'), { withFileTypes: true })
  } catch (error) {
    if (!isMissingPathError(error)) throw error
    envEntries = []
  }
  const envBytes = new Map<string, number>()
  for (const entry of envEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    const logicalName = logicalEnvNameFromDirectory(entry.name)
    const label = ENV_LABELS[logicalName] ?? logicalName
    const bytes = await dirSize(join(dir, 'envs', entry.name), seen, unique)
    envBytes.set(label, (envBytes.get(label) ?? 0) + bytes)
  }
  for (const [name, bytes] of envBytes) children.push({ name, bytes })

  // loose top-level files (e.g. .env-ready) and any other top-level dirs, so the total stays exact.
  let topEntries
  try {
    topEntries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) return { bytes: 0, children: [] }
    throw error
  }
  for (const entry of topEntries) {
    if (entry.isSymbolicLink()) continue
    if (entry.isFile()) {
      looseBytes += await fileSize(join(dir, entry.name), seen, unique)
    } else if (
      entry.isDirectory() &&
      entry.name !== 'envs' &&
      !RUNTIME_INFRA_DIRS.includes(entry.name)
    ) {
      const bytes = await dirSize(join(dir, entry.name), seen, unique)
      // Hidden plumbing (e.g. envs.lock) counts toward the total but is not shown as its own row.
      if (RUNTIME_HIDDEN_DIRS.includes(entry.name)) looseBytes += bytes
      else children.push({ name: entry.name, bytes })
    }
  }

  children.sort((a, b) => b.bytes - a.bytes)
  const bytes = looseBytes + children.reduce((sum, child) => sum + child.bytes, 0)
  return { bytes, children }
}

// Artifact recovery quarantine: staging/unindexed recovery moves bytes it cannot adopt under
// artifacts/<project>/<session>/.provenance/.quarantine for diagnosis. It is surfaced as a child of
// the Artifacts row (visibility only; nothing here deletes it). Quarantine is scanned first with the
// category's dedup set, so the remaining artifact bytes are reported without it and the two children
// sum to the category.
const subdirectories = async (dir: string): Promise<string[]> => {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) return []
    throw error
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
}

const artifactsUsage = async (
  dir: string,
  unique: UsageTotals
): Promise<{ bytes: number; children?: UsageChild[] }> => {
  const seen = new Set<string>()
  const quarantineDirectories = new Set<string>()
  let quarantineBytes = 0
  for (const project of await subdirectories(dir)) {
    for (const session of await subdirectories(join(dir, project))) {
      const provenance = join(dir, project, session, '.provenance')
      const quarantine = join(provenance, '.quarantine')
      try {
        if (!(await lstat(provenance)).isDirectory() || !(await lstat(quarantine)).isDirectory())
          continue
      } catch (error) {
        if (isMissingPathError(error)) continue
        throw error
      }
      quarantineDirectories.add(quarantine)
      quarantineBytes += await dirSize(quarantine, seen, unique)
    }
  }
  const remainingBytes = await dirSize(dir, seen, unique, quarantineDirectories)
  const bytes = quarantineBytes + remainingBytes
  if (quarantineBytes === 0) return { bytes }
  return {
    bytes,
    children: [
      { name: ARTIFACT_SAVED_USAGE_CHILD, bytes: remainingBytes },
      { name: ARTIFACT_QUARANTINE_USAGE_CHILD, bytes: quarantineBytes }
    ].sort((left, right) => right.bytes - left.bytes)
  }
}

export const computeStorageUsage = async (
  dataRoot: string,
  readOwnership?: StorageUsageOwnershipReader
): Promise<StorageUsage> => {
  const categories: StorageUsage['categories'] = []
  const unique: UsageTotals = {
    all: { seen: new Set(), bytes: 0 },
    migratable: { seen: new Set(), bytes: 0 },
    migratableRoots: DATA_ROOT_MIGRATION_PATHS.map((path) => join(dataRoot, path))
  }
  for (const key of STORAGE_USAGE_CATEGORY_KEYS) {
    const dir = join(dataRoot, key)
    if (key === 'runtime') {
      const { bytes, children } = await runtimeUsage(dir, unique)
      categories.push({ key, bytes, children })
    } else if (key === 'workspaces') {
      const { bytes, children } = await workspaceUsage(dir, unique, readOwnership)
      categories.push(children.length > 0 ? { key, bytes, children } : { key, bytes })
    } else if (key === 'artifacts') {
      const { bytes, children } = await artifactsUsage(dir, unique)
      categories.push(children ? { key, bytes, children } : { key, bytes })
    } else if (key === 'execution-file-evidence') {
      // Project pools, the legacy Notebook lane, and the no-project fallback blob pool
      // (<dataRoot>/execution-file-evidence-blobs) are one evidence store: share one dedup set.
      const seen = new Set<string>()
      let bytes = 0
      for (const evidenceDir of [
        dir,
        join(dataRoot, 'notebook-file-evidence'),
        join(dataRoot, 'execution-file-evidence-blobs')
      ]) {
        bytes += await dirSize(evidenceDir, seen, unique)
      }
      categories.push({ key, bytes })
    } else if (key === 'notebooks') {
      // Immutable execution input copies (notebook-inputs/<project>/<session>) belong to Notebook
      // runs, so they are folded into the Notebooks row rather than a separate category.
      const seen = new Set<string>()
      const bytes =
        (await dirSize(dir, seen, unique)) +
        (await dirSize(join(dataRoot, 'notebook-inputs'), seen, unique))
      categories.push({ key, bytes })
    } else {
      // Independent row: its own dedup set. Links shared with other rows still count once in the
      // total through `unique`.
      categories.push({ key, bytes: await dirSize(dir, new Set(), unique) })
    }
  }
  return { categories, totalBytes: unique.all.bytes, migratableBytes: unique.migratable.bytes }
}

export const availableBytes = async (targetPath: string): Promise<number> => {
  const stats = await statfs(targetPath)
  return stats.bavail * stats.bsize
}
