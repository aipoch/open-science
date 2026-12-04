import {
  packageAttachmentPreviewPath,
  packageResourceKey,
  type PackageAttachmentGroup,
  type PackageResource
} from '../../../../shared/package-attachment'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createPreviewFileItem } from '@/pages/workspace/preview-file-item'

export function openPackageAttachment(
  group: PackageAttachmentGroup,
  file: PackageAttachmentGroup['index']['files'][number]
): void {
  const { projectId, sessionId } = group.index
  const workbench = usePreviewWorkbenchStore.getState()
  const isPackageNote = file.name === 'attachment.md'
  workbench.upsertAndActivateItem({
    ...createPreviewFileItem({
      projectId,
      sessionId,
      id: `packageAttachment:${projectId}:${sessionId}:${file.id}:${file.sha256}`,
      path: packageAttachmentPreviewPath(file.id, file.sha256),
      name: isPackageNote ? file.name : file.originalName,
      source: 'packageAttachment',
      mimeType: file.mimeType,
      size: file.size
    }),
    isPackageNote
  })
  workbench.openPanel()
}

export function openPackageResourceReference(
  group: PackageAttachmentGroup,
  resource: PackageResource
): void {
  const { projectId, sessionId } = group.index
  const workbench = usePreviewWorkbenchStore.getState()
  workbench.upsertAndActivateItem({
    type: 'tool',
    toolKind: 'package-resource',
    id: JSON.stringify(['packageResource', projectId, sessionId, packageResourceKey(resource)]),
    projectId,
    sessionId,
    title: resource.name,
    packageResource: resource
  })
  workbench.openPanel()
}
