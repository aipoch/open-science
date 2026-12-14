import {
  getPackageIntroduction,
  getPackageIntroductionFormat,
  isPackageIntroductionFilename,
  packageAttachmentPreviewPath,
  packageResourceKey,
  type PackageAttachmentGroup,
  type PackageResource
} from '../../../../shared/package-attachment'
import type { ResourceCenterIntent } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { createPreviewFileItem } from '@/pages/workspace/preview-file-item'

export function openPackageAttachment(
  group: PackageAttachmentGroup,
  file: PackageAttachmentGroup['index']['files'][number]
): void {
  const { projectId, sessionId } = group.index
  const workbench = usePreviewWorkbenchStore.getState()
  const isPackageNote = getPackageIntroduction(group.index)?.id === file.id
  if (!isPackageNote && isPackageIntroductionFilename(file.name)) return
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
    attachmentResource: file.resource
      ? { kind: file.resource.kind, importedSession: group.readOnly }
      : null,
    isPackageNote,
    ...(isPackageNote
      ? { format: getPackageIntroductionFormat(group.index) === 'html' ? 'html' : 'markdown' }
      : {})
  })
  workbench.openPanel()
}

export async function resolvePackageResourceIntent({
  kind,
  id
}: PackageResource): Promise<ResourceCenterIntent | undefined> {
  if (kind === 'skill') return { resource: 'skills', skillId: id }
  if (kind === 'connector') return { resource: 'connectors', view: { kind: 'detail', id } }

  const catalog = useSpecialistStore.getState()
  try {
    await catalog.load()
  } catch {
    return undefined
  }
  const specialist = useSpecialistStore.getState().items.find((item) => item.id === id)
  if (!specialist) return undefined
  if (specialist.kind === 'reviewer') return { resource: 'specialists' }
  return {
    resource: 'specialists',
    specialistId: id,
    specialistKind: specialist.kind === 'builtin' ? 'builtin' : 'edit'
  }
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
