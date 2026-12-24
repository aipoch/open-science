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

export const packageGuideId = (projectId: string, sessionId: string): string =>
  JSON.stringify(['packageGuide', projectId, sessionId])

export function openPackageGuide(
  projectId: string,
  sessionId: string,
  onPackageGuideReady?: (group?: PackageAttachmentGroup) => void
): void {
  usePreviewWorkbenchStore.getState().upsertAndActivateItem({
    type: 'tool',
    toolKind: 'package-guide',
    id: packageGuideId(projectId, sessionId),
    projectId,
    sessionId,
    title: 'Session package guide',
    onPackageGuideReady
  })
}

function activateInPlace(id: string, pane: WorkspacePane, onVisible?: () => void): void {
  const workbench = usePreviewWorkbenchStore.getState()
  workbench.activateItem(id, undefined, () => {
    if (pane === 'preview' && usePreviewWorkbenchStore.getState().panelState === 'collapsed')
      workbench.openPanel()
    onVisible?.()
  })
}

// A success receipt can outlive the initial navigation. Reveal the existing
// guide without re-opening the source or replacing the reader's chosen file.
export function revealPackageGuide(
  projectId: string,
  sessionId: string,
  onVisible: () => void
): boolean {
  const workbench = usePreviewWorkbenchStore.getState()
  const layout = useWorkspaceTabs.getState().projects[projectId]
  const id = packageGuideId(projectId, sessionId)
  const key = previewTab(id)
  const pane = layout && tabPane(layout, key)
  if (
    !pane ||
    workbench.activeProjectId !== projectId ||
    !workbench.items.some((item) => item.id === id)
  )
    return false
  const visible =
    pane === 'preview' ? workbench.panelState === 'open' : !layout.conversationCollapsed
  if (visible && layout[pane].active === key) onVisible()
  else activateInPlace(id, pane, onVisible)
  return true
}

type AttachmentFile = PackageAttachmentGroup['index']['files'][number]

type PreviewSession = Pick<PackageAttachmentGroup['index'], 'projectId' | 'sessionId'>
type PreviewAttachment = Pick<
  AttachmentFile,
  'id' | 'name' | 'originalName' | 'sha256' | 'size' | 'resource'
> & { mimeType?: string }

export const packagePreviewId = (
  { projectId, sessionId }: PreviewSession,
  file: Pick<AttachmentFile, 'id' | 'sha256'>
): string => `packageAttachment:${projectId}:${sessionId}:${file.id}:${file.sha256}`

export function packageAttachmentPreviewItem(
  group: Pick<PackageAttachmentGroup, 'index' | 'readOnly'>,
  file: AttachmentFile
): ReturnType<typeof createPreviewFileItem> | undefined {
  const isPackageNote = getPackageIntroduction(group.index)?.id === file.id
  if (!isPackageNote && isPackageIntroductionFilename(file.name)) return undefined
  return createPackageAttachmentPreview(group.index, file, group.readOnly, isPackageNote)
}

export function createPackageAttachmentPreview(
  session: PreviewSession,
  file: PreviewAttachment,
  readOnly: boolean,
  isPackageNote = false
): ReturnType<typeof createPreviewFileItem> {
  return {
    ...createPreviewFileItem({
      projectId: session.projectId,
      sessionId: session.sessionId,
      id: packagePreviewId(session, file),
      path: packageAttachmentPreviewPath(file.id, file.sha256),
      name: isPackageNote ? file.name : file.originalName,
      source: 'packageAttachment',
      mimeType: file.mimeType,
      size: file.size
    }),
    attachmentIsZip: isPackageAttachmentZip(file),
    attachmentResource: file.resource
      ? { kind: file.resource.kind, importedSession: readOnly }
      : null,
    isPackageNote
  }
}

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
    activateInPlace(item.id, existing)
    return
  }
  workbench.upsertAndActivateItem(item, undefined, existing ? undefined : defaultPane)
}

export function openPackageAttachment(
  group: PackageAttachmentGroup,
  file: AttachmentFile,
  defaultPane: WorkspacePane = 'preview'
): void {
  const { projectId } = group.index
  const item = packageAttachmentPreviewItem(group, file)
  if (item) openPackageItem(projectId, item, defaultPane)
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
