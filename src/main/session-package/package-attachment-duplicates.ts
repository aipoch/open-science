import {
  isPackageIntroductionFilename,
  packageAttachmentDraftFromIndex,
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentIndex,
  type PackageResourceUpload
} from '../../shared/package-attachment'
import type { UploadedAttachment } from '../../shared/uploads'
import { pendingPackageAttachment } from '../uploads/package-attachment-pending'

type DropFile = Pick<UploadedAttachment, 'originalName' | 'checksum'>
type Candidate = { file: DropFile; matchContentOnly?: true } | { resource: PackageResourceUpload }

export async function findPackageAttachmentDuplicate(
  operationId: string,
  candidate: Candidate,
  index: PackageAttachmentIndex | null | undefined,
  draft = packageAttachmentDraftFromIndex(index),
  readPending: (operationId: string, id: string) => Promise<DropFile> = pendingPackageAttachment
): Promise<string | undefined> {
  const inactive = new Set(
    draft.files.filter((row) => row.deleted || row.pendingId).map((row) => row.id)
  )
  const saved = (index?.files ?? []).filter((row) => !inactive.has(row.id))
  if ('file' in candidate) {
    const file = candidate.file
    const regularName = (name: string): string =>
      packageAttachmentKey(safePackageAttachmentName(name))
    const name = regularName(file.originalName)
    const matches = (originalName: string, checksum?: string): boolean => {
      const otherName = regularName(originalName)
      return (
        !isPackageIntroductionFilename(otherName) &&
        ((!candidate.matchContentOnly && otherName === name) ||
          (file.checksum !== undefined && file.checksum === checksum))
      )
    }
    if (saved.some((row) => !row.resource && matches(row.originalName, row.sha256)))
      return file.originalName
    const pending = await Promise.all(
      draft.files.flatMap((row) =>
        !row.deleted && row.pendingId
          ? [
              readPending(operationId, row.pendingId).catch((error: unknown) => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
                throw error
              })
            ]
          : []
      )
    )
    return pending.some((item) => item && matches(item.originalName, item.checksum))
      ? file.originalName
      : undefined
  }

  const { kind, name, sha256, contentSha256 } = candidate.resource
  const normalizedName = packageAttachmentKey(name)
  const matches = (otherName: string, digest?: string, contentDigest?: string): boolean =>
    packageAttachmentKey(otherName) === normalizedName ||
    (sha256 !== undefined && digest === sha256) ||
    (contentSha256 !== undefined && contentDigest === contentSha256)
  if (
    draft.resourceUploads?.some(
      (upload) => upload.kind === kind && matches(upload.name, upload.sha256, upload.contentSha256)
    ) ||
    saved.some(
      (row) =>
        row.resource?.kind === kind &&
        matches(row.resource.name, row.sha256, row.resourceContentSha256)
    )
  )
    return name
  return undefined
}
