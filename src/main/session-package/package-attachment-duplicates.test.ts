import { expect, it } from 'vitest'
import {
  packageAttachmentDraftFromIndex,
  type PackageAttachmentIndex,
  type PackageResourceUpload
} from '../../shared/package-attachment'
import { findPackageAttachmentDuplicate } from './package-attachment-duplicates'

const attachmentIndex: PackageAttachmentIndex = {
  projectId: 'p',
  sessionId: 's',
  schemaVersion: 1,
  revision: 1,
  categories: [],
  files: [
    {
      id: 'att_file',
      originalName: 'original.txt',
      name: 'original.txt',
      categoryId: null,
      size: 1,
      sha256: 'a'.repeat(64),
      mimeType: 'text/plain',
      addedAt: '2026-12-01T00:00:00Z'
    }
  ]
}
const storedFile = attachmentIndex.files[0]

it.each([
  ['matched by name', 'ORIGINAL.txt', 'b', true],
  ['matched by content', 'renamed.txt', 'a', true],
  ['unique', 'new.txt', 'b', false]
] as const)(
  'identifies an ordinary upload %s',
  async (_label, originalName, checksum, duplicate) => {
    await expect(
      findPackageAttachmentDuplicate(
        'op',
        { file: { originalName, checksum: checksum.repeat(64) } },
        attachmentIndex
      )
    ).resolves.toBe(duplicate ? originalName : undefined)
  }
)

it.each(['skill', 'connector', 'specialist'] as const)(
  'checks %s archive identity within its kind',
  async (kind) => {
    const pendingId = 'd4f45196-6602-4358-ab3d-eb258ec85bcc'
    const resource: PackageResourceUpload = {
      id: `local-${pendingId}`,
      pendingId,
      kind,
      name: 'New name',
      size: 1,
      sha256: 'b'.repeat(64),
      contentSha256: 'c'.repeat(64)
    }
    const archive = {
      ...storedFile,
      resource: { kind, name: 'Existing name', id: 'old' },
      resourceContentSha256: resource.contentSha256
    }
    const index = { ...attachmentIndex, files: [archive] }
    for (const candidate of [
      { ...resource, contentSha256: undefined, name: 'EXISTING NAME' },
      { ...resource, contentSha256: undefined, sha256: archive.sha256 },
      resource
    ]) {
      await expect(
        findPackageAttachmentDuplicate('op', { resource: candidate }, index)
      ).resolves.toBe(candidate.name)
    }
    const otherKind = kind === 'skill' ? 'connector' : 'skill'
    await expect(
      findPackageAttachmentDuplicate('op', { resource: { ...resource, kind: otherKind } }, index)
    ).resolves.toBeUndefined()
    const draft = packageAttachmentDraftFromIndex(index)
    draft.files[0].deleted = true
    await expect(
      findPackageAttachmentDuplicate('op', { resource }, index, draft)
    ).resolves.toBeUndefined()
    draft.resourceUploads = [resource]
    await expect(findPackageAttachmentDuplicate('op', { resource }, index, draft)).resolves.toBe(
      resource.name
    )
  }
)

it('keeps different contents from same-named folder files while skipping identical bytes', async () => {
  const file = { originalName: storedFile.originalName, checksum: 'b'.repeat(64) }
  await expect(
    findPackageAttachmentDuplicate('op', { file, matchContentOnly: true }, attachmentIndex)
  ).resolves.toBeUndefined()
  await expect(
    findPackageAttachmentDuplicate(
      'op',
      { file: { ...file, checksum: storedFile.sha256 }, matchContentOnly: true },
      attachmentIndex
    )
  ).resolves.toBe(storedFile.originalName)
})
