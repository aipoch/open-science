import type {
  PackageAttachmentGroup,
  PackageAttachmentReference
} from '../../../../shared/package-attachment'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createPreviewFileItem } from './preview-file-item'

export const PACKAGE_ATTACHMENT_DRAG = 'application/x-science-package-attachment'
let receiver: ((ref: PackageAttachmentReference) => Promise<boolean>) | undefined
export function registerPackageAttachmentReceiver(next: NonNullable<typeof receiver>): () => void {
  receiver = next
  return () => {
    if (receiver === next) receiver = undefined
  }
}
export const addPackageAttachmentToChat = (ref: PackageAttachmentReference): Promise<boolean> =>
  receiver?.(ref) ?? Promise.resolve(false)
export function openPackageAttachment(
  group: PackageAttachmentGroup,
  file: PackageAttachmentGroup['index']['files'][number]
): void {
  const { projectId, sessionId } = group.index
  const workbench = usePreviewWorkbenchStore.getState()
  workbench.upsertAndActivateItem(
    createPreviewFileItem({
      projectId,
      sessionId,
      id: `packageAttachment:${projectId}:${sessionId}:${file.id}:${file.sha256}`,
      path: file.id,
      name: file.originalName,
      source: 'packageAttachment',
      mimeType: file.mimeType,
      size: file.size
    })
  )
  workbench.openPanel()
}
