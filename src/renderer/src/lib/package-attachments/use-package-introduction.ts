import {
  getPackageIntroduction,
  isPackageIntroductionFilename,
  packageAttachmentPreviewPath,
  resolvePackageNoteLink,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import { caseAttachmentPreviewPath } from '../../../../shared/case-attachments'
import { imageAttachmentMimeType } from '../../../../shared/uploads'
import type { ResolvePackageIntroductionImage } from '@/pages/workspace/previews/PackageIntroductionImage'
import {
  INTRODUCTION_IMAGE_MAX_BYTES,
  isPackageIntroductionRasterMime
} from './package-introduction-content'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { usePackageAttachments } from './use-package-attachments'
import { openPackageAttachment, openPackageResourceReference } from './package-attachment-actions'

type ImageScope = { requestId: string } | Pick<PackageAttachmentIndex, 'projectId' | 'sessionId'>

export function resolveIntroductionImage(
  index: PackageAttachmentIndex,
  scope: ImageScope
): ResolvePackageIntroductionImage {
  return (destination) => {
    const target = resolvePackageNoteLink(index, destination)
    if (!target || !('file' in target) || target.file.resource) return undefined
    const { file } = target
    const mimeType = imageAttachmentMimeType(file.name, file.mimeType)
    if (
      !file.size ||
      file.size > INTRODUCTION_IMAGE_MAX_BYTES ||
      !mimeType ||
      !isPackageIntroductionRasterMime(mimeType)
    )
      return undefined
    const image = { mimeType, size: file.size, maxBytes: INTRODUCTION_IMAGE_MAX_BYTES }
    return 'requestId' in scope
      ? {
          ...image,
          source: 'caseAttachment',
          path: caseAttachmentPreviewPath(scope.requestId, file.id, file.sha256)
        }
      : {
          ...image,
          source: 'packageAttachment',
          projectId: scope.projectId,
          sessionId: scope.sessionId,
          path: packageAttachmentPreviewPath(file.id, file.sha256)
        }
  }
}

export type PackageIntroductionReader = {
  importedRevision?: number
  onOpenLink: (destination: string) => boolean
  resolveImage?: ResolvePackageIntroductionImage
}

export function isPackageIntroductionCandidate(item: PreviewFileItem): boolean {
  if (item.source === 'caseAttachment') return item.isPackageNote === true
  return (
    item.source === 'packageAttachment' &&
    (item.isPackageNote ?? isPackageIntroductionFilename(item.name))
  )
}

export function usePackageIntroduction(
  item: PreviewFileItem,
  caseReader?: PackageIntroductionReader
): PackageIntroductionReader | 'loading' | 'unavailable' | undefined {
  const candidate = isPackageIntroductionCandidate(item)
  const { groups, error, pending } = usePackageAttachments(
    candidate && item.source === 'packageAttachment' ? item.projectId : undefined
  )
  if (!candidate) return
  if (item.source === 'caseAttachment') return caseReader ?? 'unavailable'
  if (pending) return 'loading'
  const group = groups.find(
    ({ index }) => index.projectId === item.projectId && index.sessionId === item.sessionId
  )
  const file = group?.index.files.find(
    (file) => packageAttachmentPreviewPath(file.id, file.sha256) === item.path
  )
  // Restored preview items can outlive a change of format or a replacement of the introduction.
  if (!group || !file || error) return 'unavailable'
  if (!item.isPackageNote && !isPackageIntroductionFilename(file.name)) return
  if (file !== getPackageIntroduction(group.index)) return 'unavailable'

  return {
    ...(group.readOnly && { importedRevision: group.index.revision }),
    onOpenLink(destination) {
      const target = resolvePackageNoteLink(group.index, destination)
      if (!target) return false
      if ('file' in target) openPackageAttachment(group, target.file)
      else openPackageResourceReference(group, target.resource)
      return true
    },
    resolveImage: resolveIntroductionImage(group.index, group.index)
  }
}
