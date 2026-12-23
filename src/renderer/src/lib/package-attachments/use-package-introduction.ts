import { useMemo } from 'react'
import type { IntroductionSources } from './package-introduction-assets'
import {
  getPackageIntroduction,
  isPackageIntroductionFilename,
  packageAttachmentPreviewPath,
  parsePackageNoteDestination,
  resolvePackageNoteLink,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import {
  introductionAttachment,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'
import { introductionImageMimeType } from './package-introduction-content'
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
        if (file.resource) continue
        const mimeType = introductionImageMimeType(name, size, file.mimeType)
        if (!mimeType) continue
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
  assets?: IntroductionSources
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

function useDirectorySource(index?: PackageAttachmentIndex): IntroductionSources | undefined {
  // Attachment list refreshes recreate the same rows on focus. Keep the running page until
  // the session or indexed entry changes.
  const { projectId, sessionId, revision } = index ?? {}
  const entry = getPackageIntroduction(index)
  const attachmentId = entry?.id
  const expectedSha256 = entry?.sha256
  return useMemo<IntroductionSources | undefined>(
    () =>
      attachmentId && expectedSha256 && projectId && sessionId
        ? {
            attachmentId,
            expectedSha256,
            expectedRevision: revision,
            scope: { projectId, sessionId }
          }
        : undefined,
    [attachmentId, expectedSha256, projectId, sessionId, revision]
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
  const group = groups.find(
    ({ index }) => index.projectId === item.projectId && index.sessionId === item.sessionId
  )
  const assets = useDirectorySource(group?.hasIntroductionDirectory ? group.index : undefined)
  if (!candidate) return
  if (item.source === 'caseAttachment') return caseReader ?? 'unavailable'
  if (pending) return 'loading'
  const file = group?.index.files.find(
    (file) => packageAttachmentPreviewPath(file.id, file.sha256) === item.path
  )
  // Restored preview items can outlive a change of format or a replacement of the introduction.
  if (!group || !file || error) return 'unavailable'
  if (!item.isPackageNote && !isPackageIntroductionFilename(file.name)) return
  if (file !== getPackageIntroduction(group.index)) return 'unavailable'

  return {
    revision: group.index.revision,
    assets,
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
