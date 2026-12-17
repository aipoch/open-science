import {
  getPackageIntroduction,
  isPackageIntroductionFilename,
  packageAttachmentPreviewPath,
  parsePackageNoteDestination,
  resolvePackageNoteLink,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import { imageAttachmentMimeType } from '../../../../shared/uploads'
import {
  introductionAttachment,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'
import {
  INTRODUCTION_IMAGE_MAX_BYTES,
  isPackageIntroductionRasterMime
} from './package-introduction-content'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { usePackageAttachments } from './use-package-attachments'
import { openPackageAttachment, openPackageResourceReference } from './package-attachment-actions'

export function resolveIntroductionImage(
  index: PackageAttachmentIndex,
  scope?: { requestId: string }
): ResolvePackageIntroductionImage {
  let images: Map<string, NonNullable<ReturnType<ResolvePackageIntroductionImage>>> | undefined
  return (destination) => {
    const target = parsePackageNoteDestination(destination)
    if (!target || !('name' in target)) return undefined
    // An introduction without package images never needs an image lookup table.
    if (!images) {
      images = new Map()
      for (const file of index.files) {
        const { name, size } = file
        if (file.resource || !size || size > INTRODUCTION_IMAGE_MAX_BYTES) continue
        const mimeType = imageAttachmentMimeType(name, file.mimeType)
        if (!mimeType || !isPackageIntroductionRasterMime(mimeType)) continue
        images.set(name.normalize('NFC'), {
          ...introductionAttachment(index, file, scope),
          mimeType,
          size
        })
      }
    }
    return images.get(target.name)
  }
}

export type PackageIntroductionReader = {
  revision?: number
  size?: number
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
    revision: group.index.revision,
    size: file.size,
    onOpenLink(destination) {
      const target = resolvePackageNoteLink(group.index, destination)
      if (!target) return false
      const pane = group.readOnly ? 'conversation' : 'preview'
      if ('file' in target) openPackageAttachment(group, target.file, pane)
      else openPackageResourceReference(group, target.resource, pane)
      return true
    },
    resolveImage: resolveIntroductionImage(group.index)
  }
}
