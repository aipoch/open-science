import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats, Dirent } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { createLogger } from '@aipoch/diagnostics/node'
import {
  DEFAULT_BUNDLE_VERSION,
  DEFAULT_ENV_VERSION,
  pkgsCache,
  runtimeSubdir
} from './runtime-paths'
import { md5File } from './provisioner-runtime'
import { micromambaCacheLockKey, type MicromambaCache } from './micromamba-cache'
import { withExclusiveCacheLock, withExclusiveCacheLocks } from './pkgs-cache-lock'

export type LockPackage = { file: string; md5: string }

// Parses the @EXPLICIT entries and rejects malformed lines before any file is copied into the shared
// micromamba cache. Package URLs are expected to end in a basename and a 32-char md5 digest.
export const lockPackages = (lockText: string): LockPackage[] => {
  const packages = lockText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//.test(line))
    .map((line) => {
      const [url, md5] = line.split('#')
      const file = url.slice(url.lastIndexOf('/') + 1)
      return { file, md5: md5 ?? '' }
    })

  if (packages.length === 0) throw new Error('runtime pack lock contains no package entries')
  for (const pkg of packages) {
    if (!pkg.file || pkg.file.includes('/') || !/^[0-9a-f]{32}$/i.test(pkg.md5)) {
      throw new Error(`runtime pack lock contains a malformed package entry: ${pkg.file}`)
    }
  }
  return packages
}

// Seeded archives are copied beside their final name and renamed into place, so an interrupted copy
// never leaves a truncated archive under a name micromamba would read. The suffix keeps the
// in-progress file out of every package-archive filename match.
const SEED_PARTIAL_PATTERN = /^\..+\.[0-9a-f-]{36}\.partial$/

const removeInterruptedSeedCopies = async (cachePath: string): Promise<void> => {
  for (const name of await readdir(cachePath)) {
    if (SEED_PARTIAL_PATTERN.test(name)) await rm(join(cachePath, name), { force: true })
  }
}

const seedArchive = async (source: string, cachePath: string, file: string): Promise<void> => {
  const partial = join(cachePath, `.${file}.${randomUUID()}.partial`)
  try {
    await copyFile(source, partial)
    await rename(partial, join(cachePath, file))
  } finally {
    await rm(partial, { force: true })
  }
}

const matchesLock = async (path: string, entry: LockPackage): Promise<boolean> => {
  try {
    return (
      (await stat(path)).isFile() && (await md5File(path)).toLowerCase() === entry.md5.toLowerCase()
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export const validateAndSeedPackIntoCache = async (
  packDir: string,
  lockPath: string,
  cache: MicromambaCache,
  onProgress?: (completed: number, total: number) => void,
  relocationCache?: MicromambaCache
): Promise<LockPackage[]> => {
  const entries = lockPackages(await readFile(lockPath, 'utf8'))
  await mkdir(cache.path, { recursive: true })

  const keys = relocationCache ? [cache.lockKey, relocationCache.lockKey] : [cache.lockKey]
  await withExclusiveCacheLocks(keys, async () => {
    await removeInterruptedSeedCopies(cache.path)
    // Match exact directory entries before joining a lock filename to either source.
    const readNames = async (directory: string): Promise<Set<string>> => {
      try {
        return new Set(await readdir(directory))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
        throw error
      }
    }
    const relocatedNames = relocationCache && (await readNames(relocationCache.path))
    let packNames: Set<string> | undefined
    for (const [index, entry] of entries.entries()) {
      const destination = join(cache.path, entry.file)
      const relocated = relocationCache && join(relocationCache.path, entry.file)
      let source: string
      if (relocated && relocatedNames?.has(entry.file) && (await matchesLock(relocated, entry))) {
        source = relocated
      } else {
        source = join(packDir, entry.file)
        packNames ??= await readNames(packDir)
        if (!packNames.has(entry.file) || !(await matchesLock(source, entry))) {
          throw new Error(
            `runtime pack tarball is missing or failed md5 verification: ${entry.file}`
          )
        }
      }
      if (source !== destination && !(await matchesLock(destination, entry))) {
        await seedArchive(source, cache.path, entry.file)
      }
      onProgress?.(index + 1, entries.length)
    }
  })
  return entries
}

export const validateAndSeedPack = async (
  root: string,
  packDir: string,
  lockPath: string,
  onProgress?: (completed: number, total: number) => void
): Promise<LockPackage[]> => {
  const path = pkgsCache(root)
  return validateAndSeedPackIntoCache(
    packDir,
    lockPath,
    { path, lockKey: micromambaCacheLockKey(path) },
    onProgress
  )
}

const PACK_ARCHIVE_PATTERN = /\.(conda|tar\.bz2)$/

const childDirectories = async (dir: string): Promise<string[]> => {
  let entries: Dirent[]
  try {
    if (!(await lstat(dir)).isDirectory()) return []
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

// Every fetch rebuilds its pack directory and seeds runtime/pkgs, so archives under a pack version
// no current code fetches are never read again. Keep each pack's lock (environment history refers to
// it) and path budget (the data-root move check takes the longest one an environment may contain).
// Returns the bytes removed.
export const pruneStalePackArchives = async (
  root: string,
  currentVersions: readonly number[] = [DEFAULT_ENV_VERSION, DEFAULT_BUNDLE_VERSION]
): Promise<number> => {
  const packsRoot = join(root, 'packs')
  let removed = 0
  for (const version of await childDirectories(packsRoot)) {
    if (!/^\d+$/.test(version) || currentVersions.includes(Number(version))) continue
    for (const subdir of await childDirectories(join(packsRoot, version))) {
      for (const id of await childDirectories(join(packsRoot, version, subdir))) {
        const packDir = join(packsRoot, version, subdir, id)
        for (const entry of await readdir(packDir, { withFileTypes: true })) {
          if (!entry.isFile() || !PACK_ARCHIVE_PATTERN.test(entry.name)) continue
          const archive = join(packDir, entry.name)
          const { size } = await lstat(archive)
          await rm(archive, { force: true })
          removed += size
        }
      }
    }
  }
  return removed
}

// Startup reclamation requires the host's identity-checked file publisher.
export type PackArchiveRemoval = {
  remove: (
    root: string,
    parent: string,
    name: string,
    dir: BigIntStats,
    file: BigIntStats,
    receipt: string
  ) => void
  recover: (root: string, parent: string, receipt: string, dir: BigIntStats, name: string) => void
}

const packRemovalReceipt = (name: string): string =>
  '.content-recovery-' +
  createHash('sha256')
    .update('runtime-pack/' + name)
    .digest('hex')

// A pack's archives are only needed until runtime/pkgs holds verified copies: offline relocation
// restore re-seeds from pkgs, and repair re-fetches its bundle. Delete a pack archive only when a
// byte-identical pkgs copy is proven present, so pruning can never shrink the local repair source.
// The lock and path-budget files stay in place (environment history and the move check read them).
export const pruneVerifiedPackArchives = async (
  packDir: string,
  lockPath: string,
  pkgsPath: string,
  anchored?: { root: string; removal: PackArchiveRemoval }
): Promise<number> => {
  // An already pruned pack contains just metadata. Only operate on regular archive names
  // enumerated in this directory, even when reading a lock left by an older installation.
  const parent = await lstat(packDir, { bigint: true })
  const cache = await lstat(pkgsPath, { bigint: true }).catch(() => undefined)
  if (
    !parent.isDirectory() ||
    !cache?.isDirectory() ||
    (cache.dev === parent.dev && cache.ino === parent.ino)
  )
    return 0
  const entries = await readdir(packDir, { withFileTypes: true })
  const archives = new Set(
    entries
      .filter((entry) => entry.isFile() && PACK_ARCHIVE_PATTERN.test(entry.name))
      .map((entry) => entry.name)
  )
  const receipts = new Set(
    entries
      .filter(
        (entry) =>
          anchored && entry.isDirectory() && /^\.content-recovery-[0-9a-f]{64}$/.test(entry.name)
      )
      .map((entry) => entry.name)
  )
  if ((!archives.size && !receipts.size) || !(await lstat(lockPath)).isFile()) return 0
  let removed = 0
  const relativeParent = anchored ? relative(anchored.root, packDir) : ''
  for (const { file: name, md5 } of lockPackages(await readFile(lockPath, 'utf8'))) {
    if (!PACK_ARCHIVE_PATTERN.test(name) || /[\\/:]/.test(name) || name.includes('\0')) continue
    const receipt = anchored ? packRemovalReceipt(name) : ''
    const recovering = receipts.has(receipt)
    if (!archives.has(name) && !recovering) continue
    const cached = join(pkgsPath, name)
    const cachedStat = await lstat(cached, { bigint: true }).catch(() => undefined)
    if (!cachedStat?.isFile()) continue
    const archive = join(packDir, name)
    const file = await lstat(archive, { bigint: true }).catch(() => undefined)
    if (!recovering && (!file?.isFile() || cachedStat.size !== file.size)) continue
    const checksum = md5.toLowerCase()
    if ((await md5File(cached)) !== checksum) continue
    if (anchored && recovering) {
      anchored.removal.recover(anchored.root, relativeParent, receipt, parent, name)
      continue
    }
    if (!file?.isFile() || (await md5File(archive)) !== checksum) continue
    if (anchored)
      anchored.removal.remove(anchored.root, relativeParent, name, parent, file, receipt)
    else await rm(archive, { force: true })
    if (file.nlink === 1n) removed += Number(file.size)
  }
  return removed
}

// Before new runtime operations are admitted, apply the post-install rule to packs that
// predate it. Ignore other platforms, staging directories and unrecognized pack layouts.
export const pruneCurrentPackArchives = async (
  root: string,
  removal: PackArchiveRemoval
): Promise<number> => {
  const packs = join(root, 'packs')
  const pkgs = pkgsCache(root)
  if (!(await lstat(pkgs).catch(() => undefined))?.isDirectory()) return 0
  const subdir = runtimeSubdir()
  let removed = 0
  for (const version of await childDirectories(packs)) {
    if (version !== String(DEFAULT_ENV_VERSION) && version !== String(DEFAULT_BUNDLE_VERSION))
      continue
    const platformDir = join(packs, version, subdir)
    for (const id of await childDirectories(platformDir)) {
      if (!/^(?:python|r)-\d+(?:\.\d+)+$/.test(id)) continue
      const pack = join(platformDir, id)
      try {
        removed += await withExclusiveCacheLock(micromambaCacheLockKey(pkgs), () =>
          pruneVerifiedPackArchives(pack, join(pack, id + '.lock'), pkgs, { root, removal })
        )
      } catch (error) {
        createLogger('notebook:recovery').warn('current runtime pack archives were not pruned', {
          version,
          subdir,
          id,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
  return removed
}
