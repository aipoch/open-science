import {
  getPackageIntroduction,
  isPackageIntroductionFilename,
  isPackageAttachmentZip,
  packageAttachmentPreviewPath,
  packageResourceKey,
  type PackageAttachmentGroup,
  type PackageResource
} from '../../../../shared/package-attachment'
import {
  previewTab,
  tabPane,
  useWorkspaceTabs,
  type WorkspacePane
} from '@/stores/workspace-tabs-store'
import type { PreviewItem } from '@/stores/preview-workbench-contract'
import type { ResourceCenterIntent } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { createPreviewFileItem } from '@/pages/workspace/preview-file-item'

export function openPackageGuide(
  projectId: string,
  sessionId: string,
  onPackageGuideReady?: (group?: PackageAttachmentGroup) => void
): void {
  usePreviewWorkbenchStore.getState().upsertAndActivateItem({
    type: 'tool',
    toolKind: 'package-guide',
    id: JSON.stringify(['packageGuide', projectId, sessionId]),
    projectId,
    sessionId,
    title: 'Session package guide',
    onPackageGuideReady
  })
}

type AttachmentFile = PackageAttachmentGroup['index']['files'][number]

export const packagePreviewId = (
  { projectId, sessionId }: PackageAttachmentGroup['index'],
  file: AttachmentFile
): string => `packageAttachment:${projectId}:${sessionId}:${file.id}:${file.sha256}`

// A default only applies to new tabs. Passing a target for an existing tab would move it.
export function openPackageItem(
  projectId: string,
  item: PreviewItem,
  defaultPane: WorkspacePane
): void {
  const workbench = usePreviewWorkbenchStore.getState()
  if (workbench.activeProjectId && workbench.activeProjectId !== projectId) return
  const layout = useWorkspaceTabs.getState().projects[projectId]
  const existing = layout && tabPane(layout, previewTab(item.id))
  if (existing && item.type === 'file' && workbench.items.some((entry) => entry.id === item.id)) {
    workbench.activateItem(item.id, undefined, () => {
      if (existing === 'preview' && usePreviewWorkbenchStore.getState().panelState === 'collapsed')
        workbench.openPanel()
    })
    return
  }
  workbench.upsertAndActivateItem(item, undefined, existing ? undefined : defaultPane)
}

export function openPackageAttachment(
  group: PackageAttachmentGroup,
  file: AttachmentFile,
  defaultPane: WorkspacePane = 'preview'
): void {
  const { projectId, sessionId } = group.index
  const isPackageNote = getPackageIntroduction(group.index)?.id === file.id
  if (!isPackageNote && isPackageIntroductionFilename(file.name)) return
  openPackageItem(
    projectId,
    {
      ...createPreviewFileItem({
        projectId,
        sessionId,
        id: packagePreviewId(group.index, file),
        path: packageAttachmentPreviewPath(file.id, file.sha256),
        name: isPackageNote ? file.name : file.originalName,
        source: 'packageAttachment',
        mimeType: file.mimeType,
        size: file.size
      }),
      attachmentIsZip: isPackageAttachmentZip(file),
      attachmentResource: file.resource
        ? { kind: file.resource.kind, importedSession: group.readOnly }
        : null,
      isPackageNote
    },
    defaultPane
  )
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
  resource: PackageResource,
  defaultPane: WorkspacePane = 'preview'
): void {
  const { projectId, sessionId } = group.index
  openPackageItem(
    projectId,
    {
      type: 'tool',
      toolKind: 'package-resource',
      id: JSON.stringify(['packageResource', projectId, sessionId, packageResourceKey(resource)]),
      projectId,
      sessionId,
      title: resource.name,
      packageResource: resource
    },
    defaultPane
  )
}
