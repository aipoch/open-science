import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getPackageIntroduction,
  getPackageIntroductionFormat,
  packageAttachmentKey,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import {
  introductionAssetMime,
  validIntroductionAssets,
  validIntroductionAsset,
  validIntroductionPath
} from '../../shared/introduction-assets'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { digestFileWithinBudget } from '../bounded-file-io'

export type AttachmentMember = {
  archive: string
  size: number
  sha256: string
  mimeType: string
  id?: string
}

type Entry = PackageAttachmentIndex['files'][number]

async function verifyEntry(path: string, entry: Entry, signal?: AbortSignal): Promise<void> {
  const { checksum, sizeBytes } = await digestFileWithinBudget(path, MAX_UPLOAD_FILE_BYTES, signal)
  if (checksum !== entry.sha256 || sizeBytes !== entry.size)
    throw new Error('Introduction entry checksum or size mismatch.')
}

async function exists(root: string, path: string): Promise<boolean> {
  try {
    await assertRegularStoragePath(root, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

export async function indexedFilePath(
  root: string,
  name: string,
  selected?: Entry
): Promise<string> {
  if (
    name === selected?.name &&
    (await hasIntroductionDirectory(root)) &&
    (await exists(root, 'introduction/' + name))
  ) {
    const nested = join(root, 'introduction', name)
    if (await exists(root, name)) {
      await verifyEntry(join(root, name), selected)
      await verifyEntry(nested, selected)
    }
    return nested
  }
  await assertRegularStoragePath(root, name)
  return join(root, name)
}

export async function introductionFilePath(root: string, path: string): Promise<string> {
  if (!validIntroductionAsset(path)) throw new Error('Invalid introduction path.')
  let parent = 'introduction'
  for (const segment of path.split('/')) {
    await assertRegularStoragePath(root, parent)
    const names = (await readdir(join(root, parent))).filter(
      (name) => packageAttachmentKey(name) === packageAttachmentKey(segment)
    )
    if (names.length !== 1 || names[0].normalize('NFC') !== segment)
      throw new Error('Missing or ambiguous introduction resource: ' + path)
    parent += '/' + segment
  }
  await assertRegularStoragePath(root, parent)
  return join(root, parent)
}

export async function hasIntroductionDirectory(root: string): Promise<boolean> {
  const info = await lstat(join(root, 'introduction')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  return info?.isDirectory() ?? false
}

// Resolve the files from the actual tree. No directory inventory travels in the index.
export async function readIntroductionDirectory(
  root: string,
  index: PackageAttachmentIndex,
  signal?: AbortSignal
): Promise<{ files: { path: string; size: number }[]; layout?: 'nested' | 'root' | 'both' }> {
  const entry = getPackageIntroduction(index)
  const files: { path: string; size: number }[] = []
  const directory = join(root, 'introduction')
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (
    !info ||
    (info.isFile() &&
      index.files.some((file) => packageAttachmentKey(file.name) === 'introduction'))
  )
    return { files }
  if (
    !entry ||
    !info.isDirectory() ||
    index.files.some((file) => packageAttachmentKey(file.name) === 'introduction')
  )
    throw new Error('Invalid introduction directory.')
  let nested = false
  const visit = async (parent: string): Promise<void> => {
    signal?.throwIfAborted()
    await assertRegularStoragePath(root, parent ? 'introduction/' + parent : 'introduction')
    const children = await readdir(join(directory, parent), { withFileTypes: true })
    if (!children.length && parent) throw new Error('Empty introduction subdirectory.')
    for (const child of children) {
      signal?.throwIfAborted()
      const name = process.platform === 'darwin' ? child.name.normalize('NFC') : child.name
      const path = parent ? parent + '/' + name : name
      if (path === entry.name && child.isFile()) {
        nested = true
        await verifyEntry(join(directory, path), entry, signal)
        continue
      }
      if (!validIntroductionPath(path)) throw new Error('Invalid introduction path: ' + path)
      if (child.isDirectory()) await visit(path)
      else if (child.isFile()) files.push({ path, size: (await lstat(join(directory, path))).size })
      else throw new Error('Invalid introduction member: ' + path)
    }
  }
  await visit('')
  if (!validIntroductionAssets(files, getPackageIntroductionFormat(index)))
    throw new Error('Invalid introduction assets.')
  // Legacy directories may contain only assets or a second copy of the root entry.
  if (await exists(root, entry.name)) {
    await verifyEntry(join(root, entry.name), entry, signal)
    return { files, layout: nested ? 'both' : 'root' }
  }
  if (!nested) throw new Error('Missing introduction entry.')
  return { files, layout: 'nested' }
}

export async function attachmentMembers(
  root: string,
  index: PackageAttachmentIndex,
  signal?: AbortSignal
): Promise<AttachmentMember[]> {
  const { files, layout } = await readIntroductionDirectory(root, index, signal)
  const entry = getPackageIntroduction(index)
  const members: AttachmentMember[] = index.files.map((file) => ({ ...file, archive: file.name }))
  if (entry && layout && layout !== 'root') {
    const member = members.find((file) => file.id === entry.id)!
    member.archive = 'introduction/' + entry.name
    if (layout === 'both') {
      // The extra physical member must be verified but has no second logical ID.
      members.push({
        archive: entry.name,
        size: entry.size,
        sha256: entry.sha256,
        mimeType: entry.mimeType
      })
    }
  }
  for (const { path, size } of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    signal?.throwIfAborted()
    const archive = 'introduction/' + path
    await assertRegularStoragePath(root, archive)
    const { checksum } = await digestFileWithinBudget(
      join(root, archive),
      MAX_UPLOAD_FILE_BYTES,
      signal
    )
    members.push({ archive, size, sha256: checksum, mimeType: introductionAssetMime(path)! })
  }
  return members
}
