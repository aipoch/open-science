import { readIntroductionDirectory, indexedFilePath } from './attachment-archive-index'
import { pipeline } from 'node:stream/promises'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { copyFile, link, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readFileWithinLimit } from '@aipoch/durable-files'
import {
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  packageAttachmentIndexSchema,
  packageResourceKey,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import {
  sessionPackageRequestSchema,
  type SessionPackageRequest
} from '../../shared/session-package'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { PACKAGE_MAX_JSON_BYTES } from './archive'

export type PreparedAttachmentSnapshot = {
  index: PackageAttachmentIndex
  stagedDirectory?: boolean
  stagedIds: ReadonlySet<string>
}

export async function linkOrCopyPackageAttachment(from: string, to: string): Promise<void> {
  try {
    await link(from, to)
  } catch (error) {
    if (
      !['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EMLINK'].includes(
        (error as NodeJS.ErrnoException).code ?? ''
      )
    )
      throw error
    await copyFile(from, to, constants.COPYFILE_EXCL)
  }
}

export { attachmentMembers } from './attachment-archive-index'

export async function copyPackageAttachmentContents(
  source: string,
  destination: string,
  index: PackageAttachmentIndex,
  exporting?: { stagedIds?: ReadonlySet<string>; stagedDirectory?: boolean },
  signal?: AbortSignal
): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const entry = getPackageIntroduction(index)
  const staged = exporting?.stagedDirectory
  const sourceRoot = staged ? join(source, '.incoming') : source
  const directory =
    entry && (staged || !exporting?.stagedIds?.has(entry.id))
      ? await readIntroductionDirectory(sourceRoot, index, signal)
      : undefined
  if (directory?.layout) await mkdir(join(destination, 'introduction'), { mode: 0o700 })
  for (const file of index.files) {
    signal?.throwIfAborted()
    if (file === entry && directory?.layout) {
      const name = 'introduction/' + file.name
      const from = directory.layout === 'root' ? file.name : name
      await assertRegularStoragePath(sourceRoot, from)
      await linkOrCopyPackageAttachment(join(sourceRoot, from), join(destination, name))
    } else {
      const path = exporting?.stagedIds?.has(file.id) ? '.incoming/' + file.id : file.name
      await linkOrCopyPackageAttachment(
        await indexedFilePath(source, path),
        join(destination, file.name)
      )
    }
  }
  for (const { path } of directory?.files ?? []) {
    signal?.throwIfAborted()
    const name = 'introduction/' + path
    await assertRegularStoragePath(sourceRoot, name)
    const to = join(destination, name)
    await mkdir(dirname(to), { recursive: true, mode: 0o700 })
    await assertRegularStoragePath(destination, name.slice(0, name.lastIndexOf('/')))
    // Unindexed files have no persistent checksum. Freeze their bytes before sharing checks.
    if (exporting)
      await pipeline(
        createReadStream(join(sourceRoot, name)),
        createWriteStream(to, { flags: 'wx', mode: 0o600 }),
        { signal }
      )
    else await linkOrCopyPackageAttachment(join(sourceRoot, name), to)
  }
  signal?.throwIfAborted()
  await writeFile(join(destination, 'attachment.json'), JSON.stringify(index), {
    flag: 'wx',
    mode: 0o600
  })
}

export async function snapshotPackageAttachments(
  root: string,
  session: SessionPackageRequest,
  destination: string,
  excludedResourceKeys: readonly string[] = [],
  archiveIdentity: SessionPackageRequest = session,
  prepared?: PreparedAttachmentSnapshot,
  signal?: AbortSignal
): Promise<PackageAttachmentIndex | null> {
  sessionPackageRequestSchema.parse(session)
  const key = `uploads/attachment/${session.projectId}/${session.sessionId}`
  if (!prepared) {
    try {
      await assertRegularStoragePath(root, key + '/attachment.json')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  const source = join(root, key)
  const stored = filterInactivePackageIntroduction(
    prepared?.index ??
      packageAttachmentIndexSchema.parse(
        JSON.parse(
          await readFileWithinLimit(join(source, 'attachment.json'), PACKAGE_MAX_JSON_BYTES)
        )
      )
  )
  if (stored.projectId !== session.projectId || stored.sessionId !== session.sessionId)
    throw new Error('Session package attachment ownership mismatch.')
  const excluded = new Set(excludedResourceKeys)
  const index = {
    ...stored,
    projectId: archiveIdentity.projectId,
    sessionId: archiveIdentity.sessionId,
    files: stored.files.filter(
      ({ resource }) => !resource || !excluded.has(packageResourceKey(resource))
    ),
    resourceReferences: stored.resourceReferences?.filter(
      (resource) => !excluded.has(packageResourceKey(resource))
    )
  }
  if (!index.files.length && !index.resourceReferences?.length) return null
  await copyPackageAttachmentContents(
    source,
    join(destination, 'attachment'),
    index,
    {
      stagedIds: prepared?.stagedIds,
      stagedDirectory: prepared?.stagedDirectory
    },
    signal
  )
  return index
}
