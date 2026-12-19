import { archivedAttachmentIndex, attachmentMembers } from './attachment-archive-index'
import { constants } from 'node:fs'
import { copyFile, link, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readFileWithinLimit } from '@aipoch/durable-files'
import {
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  packageAttachmentKey,
  PACKAGE_HTML_INTRODUCTION_FILENAME,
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

export { assetStorageName, attachmentMembers } from './attachment-archive-index'

export async function copyPackageAttachmentContents(
  source: string,
  destination: string,
  index: PackageAttachmentIndex,
  exporting?: { stagedIds?: ReadonlySet<string> }
): Promise<void> {
  await mkdir(destination, { recursive: true, mode: 0o700 })
  for (const member of attachmentMembers(index)) {
    const path = exporting
      ? exporting.stagedIds?.has(member.id)
        ? '.incoming/' + member.id
        : member.local
      : member.archive
    await assertRegularStoragePath(source, path)
    const to = join(destination, exporting ? member.archive : member.local)
    if (exporting && member.archive.includes('/')) {
      await mkdir(dirname(to), { recursive: true, mode: 0o700 })
      await assertRegularStoragePath(
        destination,
        member.archive.slice(0, member.archive.lastIndexOf('/'))
      )
    }
    await linkOrCopyPackageAttachment(join(source, path), to)
  }
  const serialized = exporting ? archivedAttachmentIndex(index) : index
  await writeFile(join(destination, 'attachment.json'), JSON.stringify(serialized), {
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
  prepared?: PreparedAttachmentSnapshot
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
  // Legacy HTML can contain inert external dependencies which the v2 preprocessor
  // would reject. Only edited HTML is opted into v2 by the store.
  const entry = getPackageIntroduction(index)
  if (
    entry?.size &&
    entry.name !== PACKAGE_HTML_INTRODUCTION_FILENAME &&
    !index.introductionAssets &&
    !index.files.some((file) => packageAttachmentKey(file.name) === 'introduction')
  )
    index.introductionAssets = []
  await copyPackageAttachmentContents(source, join(destination, 'attachment'), index, {
    stagedIds: prepared?.stagedIds
  })
  return index
}
