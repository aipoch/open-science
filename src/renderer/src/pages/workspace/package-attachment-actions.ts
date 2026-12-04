import {
  packageAttachmentPreviewPath,
  type PackageAttachmentGroup
} from '../../../../shared/package-attachment'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createPreviewFileItem } from './preview-file-item'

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
      path: packageAttachmentPreviewPath(file.id, file.sha256),
      name: file.originalName,
      source: 'packageAttachment',
      mimeType: file.mimeType,
      size: file.size
    })
  )
  workbench.openPanel()
}
