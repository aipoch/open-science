import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { DEFAULT_BUNDLE_VERSION, DEFAULT_ENV_VERSION, pkgsCache } from './runtime-paths'
import { md5File } from './provisioner-runtime'
import { micromambaCacheLockKey, type MicromambaCache } from './micromamba-cache'
import { withExclusiveCacheLock } from './pkgs-cache-lock'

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

export const validateAndSeedPackIntoCache = async (
  packDir: string,
  lockPath: string,
  cache: MicromambaCache,
  onProgress?: (completed: number, total: number) => void
): Promise<LockPackage[]> => {
  const entries = lockPackages(await readFile(lockPath, 'utf8'))
  const present = new Set(await readdir(packDir))
  await mkdir(cache.path, { recursive: true })

  await withExclusiveCacheLock(cache.lockKey, async () => {
    await removeInterruptedSeedCopies(cache.path)
    for (const [index, entry] of entries.entries()) {
      if (!present.has(entry.file)) {
        throw new Error(`runtime pack is missing lock tarball ${entry.file}`)
      }
      const source = join(packDir, entry.file)
      const sourceStat = await stat(source)
      if (
        !sourceStat.isFile() ||
        (await md5File(source)).toLowerCase() !== entry.md5.toLowerCase()
      ) {
        throw new Error(`runtime pack tarball failed md5 verification: ${entry.file}`)
      }

      const destination = join(cache.path, entry.file)
      let destinationValid = false
      try {
        const destinationStat = await stat(destination)
        destinationValid =
          destinationStat.isFile() &&
          (await md5File(destination)).toLowerCase() === entry.md5.toLowerCase()
      } catch {
        destinationValid = false
      }
      if (!destinationValid) await seedArchive(source, cache.path, entry.file)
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

// A pack's archives are only needed until runtime/pkgs holds verified copies: offline relocation
// restore re-seeds from pkgs, and repair re-fetches its bundle. Delete a pack archive only when a
// byte-identical pkgs copy is proven present, so pruning can never shrink the local repair source.
// The lock and path-budget files stay in place (environment history and the move check read them).
export const pruneVerifiedPackArchives = async (
  packDir: string,
  lockPath: string,
  pkgsPath: string
): Promise<number> => {
  const entries = lockPackages(await readFile(lockPath, 'utf8'))
  let removed = 0
  for (const entry of entries) {
    const archive = join(packDir, entry.file)
    const archiveStat = await lstat(archive).catch(() => undefined)
    if (!archiveStat?.isFile()) continue
    const cached = join(pkgsPath, entry.file)
    const cachedStat = await lstat(cached).catch(() => undefined)
    if (!cachedStat?.isFile() || cachedStat.size !== archiveStat.size) continue
    if ((await md5File(archive)).toLowerCase() !== (await md5File(cached)).toLowerCase()) continue
    await rm(archive, { force: true })
    removed += archiveStat.size
  }
  return removed
}
