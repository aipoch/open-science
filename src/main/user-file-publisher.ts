import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdtemp,
  opendir,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { defaultFileDurability, type FileDurability } from '@aipoch/durable-files'
import { retryFileReplacement } from '@aipoch/durable-files'
import { publishNoReplace as publishAnchoredNoReplace } from './uploads/atomic-no-replace-publisher'

type PublishUserFileOptions = {
  exclusive?: boolean
  userSelectedDestination?: boolean
  signal?: AbortSignal
  validateDestination?: () => Promise<void>
  durability?: FileDurability
  copyFileExclusive?: (sourcePath: string, destinationPath: string) => Promise<void>
  linkFile?: (sourcePath: string, destinationPath: string) => Promise<void>
  publishNoReplace?: (sourcePath: string, destinationPath: string) => Promise<void>
  replace?: (sourcePath: string, destinationPath: string) => Promise<void>
  wait?: (delayMs: number) => Promise<void>
}

type LinkFile = NonNullable<PublishUserFileOptions['linkFile']>
type CopyFileExclusive = NonNullable<PublishUserFileOptions['copyFileExclusive']>
type PublishNoReplace = NonNullable<PublishUserFileOptions['publishNoReplace']>

const hardLinkUnsupportedCodes = new Set([
  'EACCES',
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM'
])

const isHardLinkUnsupported = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  typeof error.code === 'string' &&
  hardLinkUnsupportedCodes.has(error.code)

const defaultCopyFileExclusive: CopyFileExclusive = (sourcePath, destinationPath) =>
  copyFile(sourcePath, destinationPath, constants.COPYFILE_EXCL)

const defaultPublishNoReplace: PublishNoReplace = async (sourcePath, destinationPath) => {
  const directory = dirname(destinationPath)
  publishAnchoredNoReplace(directory, directory, basename(sourcePath), basename(destinationPath))
}

const publishExclusive = async (
  sourcePath: string,
  destinationPath: string,
  linkFile: LinkFile,
  copyFileExclusive: CopyFileExclusive,
  durability: FileDurability,
  publishNoReplace: PublishNoReplace,
  signal?: AbortSignal
): Promise<void> => {
  try {
    signal?.throwIfAborted()
    await linkFile(sourcePath, destinationPath)
    return
  } catch (error) {
    if (!isHardLinkUnsupported(error)) throw error
  }

  // Some user-selected volumes (notably FAT/exFAT) cannot create hard links. Keep the fallback
  // copy under a private random name, flush it, then atomically rename it without replacement.
  const stagingPath = join(dirname(destinationPath), `.open-science-publish-${randomUUID()}`)
  try {
    signal?.throwIfAborted()
    await copyFileExclusive(sourcePath, stagingPath)
    signal?.throwIfAborted()
    await durability.syncFile(stagingPath)
    signal?.throwIfAborted()
    await publishNoReplace(stagingPath, destinationPath)
  } finally {
    await rm(stagingPath, { force: true }).catch(() => undefined)
  }
}

const savePrefix = '.open-science-save-'
const ownedSaveName = /^\.open-science-save-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/

// Only ESRCH proves the owner is gone; EPERM or any other answer keeps the directory.
const isOwnerDead = (pid: number): boolean => {
  if (pid === process.pid || pid > 0x7fff_ffff) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

// A crashed save leaves `.open-science-save-<pid>-XXXXXX` beside the destination. Only that
// destination directory is inspected, never any other user directory. Removal is fail-closed:
// it needs POSIX ownership checks (no other account can rename entries in the parent, so the
// checked paths cannot be swapped for links), a dead owner PID, our private 0700 directory and
// at most one regular file inside it. Anything else, including Windows, is left untouched.
const removeAbandonedSaveDirectories = async (directory: string): Promise<void> => {
  const uid = process.getuid?.()
  if (uid === undefined) return
  try {
    const parent = await lstat(directory)
    if (!parent.isDirectory()) return
    const sharedWritable = (parent.mode & 0o022) !== 0
    if ((parent.uid !== uid && parent.uid !== 0) || (sharedWritable && !(parent.mode & 0o1000)))
      return
    for await (const entry of await opendir(directory)) {
      if (!entry.name.startsWith(savePrefix)) continue
      const match = ownedSaveName.exec(entry.name)
      if (!match || !isOwnerDead(Number(match[1]))) continue
      const candidate = join(directory, entry.name)
      try {
        const info = await lstat(candidate)
        if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700) continue
        const children = await readdir(candidate)
        if (children.length > 1) continue
        if (children.length === 1) {
          const file = join(candidate, children[0])
          const child = await lstat(file)
          if (!child.isFile() || child.uid !== uid) continue
          await unlink(file)
        }
        // rmdir, not recursive rm: anything that appeared meanwhile keeps the directory.
        await rmdir(candidate)
      } catch {
        // A racing host or an unexpected entry leaves the directory in place.
      }
    }
  } catch {
    // Listing the destination is best-effort and must not block the save.
  }
}

// Keeps incomplete bytes private and only changes the user-selected path after the writer and file
// durability barrier succeed. The private child directory also prevents a temp-path symlink race.
const publishUserFile = async (
  destinationPath: string,
  write: (temporaryPath: string) => Promise<unknown>,
  options: PublishUserFileOptions = {}
): Promise<void> => {
  const directory = dirname(destinationPath)
  await removeAbandonedSaveDirectories(directory)
  const temporaryDirectory = await mkdtemp(join(directory, `${savePrefix}${process.pid}-`))
  const temporaryPath = join(temporaryDirectory, basename(destinationPath))
  const durability = options.durability ?? defaultFileDurability

  try {
    await write(temporaryPath)
    await durability.syncFile(temporaryPath)
    if (!options.exclusive) {
      try {
        await chmod(temporaryPath, (await stat(destinationPath)).mode & 0o7777)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      }
    }
    await options.validateDestination?.()
    options.signal?.throwIfAborted()
    if (options.exclusive) {
      await publishExclusive(
        temporaryPath,
        destinationPath,
        options.linkFile ?? link,
        options.copyFileExclusive ?? defaultCopyFileExclusive,
        durability,
        options.publishNoReplace ?? defaultPublishNoReplace,
        options.signal
      )
    } else {
      await retryFileReplacement(() => {
        options.signal?.throwIfAborted()
        return (options.replace ?? rename)(temporaryPath, destinationPath)
      }, options.wait)
    }
    await durability.syncDirectory(directory, {
      allowPermissionDenied: options.userSelectedDestination
    })
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export { publishUserFile }
export type { PublishUserFileOptions }
