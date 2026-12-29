import {
  isPackageAttachmentZip,
  packageAttachmentPreviewPath,
  type PackageAttachmentGroup
} from '../../../../shared/package-attachment'
import { LITERATURE_PREVIEW_SESSION_ID } from '../../../../shared/literature-attachment-reference'
import type { PreviewFileItem, PreviewFileSource } from '@/stores/preview-workbench-contract'
import type { ChatSession } from '@/stores/session-store-contract'
import type { ArtifactFile } from '../../../../shared/artifacts'
import type { ProjectFileItem, ResolveProjectFileRequest } from '../../../../shared/project-files'
import type { MessagePart, SessionPdfBinding } from '../../../../shared/session-persistence'
import { sessionPdfBindingToFileReference } from '../../../../shared/session-pdf-context'
import {
  createArtifactVersionLocator,
  parseArtifactVersionLocator
} from '../../../../shared/artifact-version-locator'
import {
  type ArtifactLineageProvenance,
  type ArtifactVersionDescriptor
} from '../../../../shared/artifact-provenance'
import {
  createUploadVersionReference,
  getUploadedAttachmentName,
  getUploadedAttachmentPath,
  parseUploadVersionReference
} from '../../../../shared/uploads'
import type { ManagedFileVersionDescriptor } from '../../../../shared/managed-file-versions'

import { getArtifactName } from './artifact-preview-utils'
import { getPreviewFormatForFile } from './preview-support'

export type MessageArtifact = NonNullable<ChatSession['artifacts']>[number]
export type MessageUploadAttachment = NonNullable<
  ChatSession['messages'][number]['uploads']
>[number]
type ArtifactMentionPart = Extract<MessagePart, { type: 'artifact' }>
type ManagedArtifactMentionPart = Exclude<ArtifactMentionPart, { source: 'linked-folder' }>

// Builds the common preview workbench file item for generated artifacts and user uploads.
export const createPreviewFileItem = ({
  id,
  projectId,
  sessionId,
  path,
  name,
  mimeType,
  source,
  size,
  checksum,
  mtimeMs,
  artifactId,
  managedFileId,
  selectedVersionId,
  versionNumber,
  originSession
}: {
  id: string
  projectId?: string
  sessionId: string
  path: string
  name: string
  mimeType?: string
  source?: PreviewFileSource
  size?: number
  checksum?: string
  mtimeMs?: number
  artifactId?: string
  managedFileId?: string
  selectedVersionId?: string
  versionNumber?: number
  originSession?: PreviewFileItem['originSession']
}): PreviewFileItem => {
  const item: PreviewFileItem = {
    id,
    ...(projectId ? { projectId } : {}),
    sessionId,
    title: name,
    type: 'file',
    path,
    name,
    format: getPreviewFormatForFile({ name, mimeType })
  }

  // Only uploads need an explicit source because artifacts are the historical default.
  if (source) item.source = source
  if (mimeType) item.mimeType = mimeType
  if (typeof size === 'number') item.size = size
  if (checksum) item.checksum = checksum
  if (typeof mtimeMs === 'number') item.mtimeMs = mtimeMs
  if (artifactId) item.artifactId = artifactId
  if (managedFileId) item.managedFileId = managedFileId
  if (selectedVersionId) item.selectedVersionId = selectedVersionId
  if (typeof versionNumber === 'number') item.versionNumber = versionNumber
  if (originSession) item.originSession = originSession

  return item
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

export function createPackageAttachmentPreview(
  session: PreviewSession,
  file: PreviewAttachment,
  readOnly: boolean,
  isPackageNote = false
): PreviewFileItem {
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

// Builds the metadata-only lookup used before a managed preview retry. A restored upload keeps its
// stable `upload:` tab id, while Artifact ids may need the main process's scoped filename fallback.
export const createProjectFileResolveRequest = (
  item: PreviewFileItem,
  projectId: string | undefined
): ResolveProjectFileRequest | undefined => {
  const source = item.source ?? 'artifact'
  if (!projectId || (source !== 'artifact' && source !== 'upload')) return undefined

  const artifactLocator = source === 'artifact' ? parseArtifactVersionLocator(item.path) : undefined
  const uploadLocator = source === 'upload' ? parseUploadVersionReference(item.path) : undefined
  const uploadTabId = source === 'upload' && item.id.startsWith('upload:') ? item.id.slice(7) : ''
  const logicalFileId =
    source === 'artifact'
      ? (item.managedFileId ?? item.artifactId ?? artifactLocator?.artifactId)
      : (item.managedFileId ?? uploadLocator?.fileId ?? uploadTabId)
  const fileIdHint = logicalFileId || item.id
  // Old persisted Artifacts may have used their physical path as the display name. The database
  // compatibility lookup is scoped by filename, so strip either POSIX or Windows directories.
  const name =
    source === 'artifact' && !logicalFileId
      ? item.name.split(/[\\/]/u).at(-1) || item.name
      : item.name

  return {
    projectId,
    sessionId: item.sessionId,
    source,
    ...(fileIdHint ? { fileIdHint } : {}),
    identityHint: logicalFileId ? 'logical' : 'legacy',
    name
  }
}

// Replaces a stale physical projection with the catalog's logical identity. Explicit history
// selections stay pinned; an ordinary tab continues following the database head returned here.
export const refreshPreviewFileItemFromProjectFile = (
  item: PreviewFileItem,
  file: ProjectFileItem
): PreviewFileItem => {
  const selectedVersionId = item.selectedVersionId
  const path = selectedVersionId
    ? file.source === 'artifact'
      ? createArtifactVersionLocator({
          projectId: file.projectId,
          appSessionId: file.sessionId,
          artifactId: file.sourceFileId,
          versionId: selectedVersionId
        })
      : createUploadVersionReference(selectedVersionId, {
          projectId: file.projectId,
          sessionId: file.sessionId,
          fileId: file.sourceFileId
        })
    : file.path

  return createPreviewFileItem({
    id: item.id,
    projectId: file.projectId,
    sessionId: file.sessionId,
    path,
    name: file.name,
    mimeType: file.mimeType,
    source: file.source === 'upload' ? 'upload' : undefined,
    size: file.size,
    checksum: file.checksum,
    mtimeMs: file.mtimeMs,
    artifactId: file.source === 'artifact' ? file.sourceFileId : undefined,
    managedFileId: file.sourceFileId,
    selectedVersionId,
    versionNumber: selectedVersionId ? item.versionNumber : undefined,
    originSession: file.originSession
  })
}

// Converts app-managed generated files into preview tabs and ignores unmanaged artifacts.
export const createPreviewFileItemFromArtifact = (
  artifact: MessageArtifact | ArtifactFile,
  sessionId: string,
  projectId?: string
): PreviewFileItem | undefined => {
  if ('kind' in artifact && artifact.kind !== 'managed-file') return undefined

  const artifactName = 'kind' in artifact ? getArtifactName(artifact) : artifact.name
  const nativeVersionPath =
    projectId && artifact.artifactId && artifact.versionId
      ? createArtifactVersionLocator({
          projectId,
          appSessionId: sessionId,
          artifactId: artifact.artifactId,
          versionId: artifact.versionId
        })
      : artifact.path

  const item = createPreviewFileItem({
    id: artifact.artifactId ?? artifact.id,
    projectId,
    sessionId,
    path: nativeVersionPath,
    name: artifactName,
    mimeType: artifact.mimeType,
    size: artifact.size,
    checksum:
      (artifact as { checksum?: string; sha256?: string }).checksum ??
      (artifact as { checksum?: string; sha256?: string }).sha256,
    mtimeMs: artifact.mtimeMs,
    artifactId: artifact.artifactId,
    managedFileId: artifact.artifactId,
    versionNumber: artifact.versionNumber
  })
  // A message image represents this result, not the mutable head of the Artifact.
  if (item.format === 'image' && artifact.versionId) item.selectedVersionId = artifact.versionId
  return item
}

// Applies one immutable Artifact Version to the stable preview tab identity. Both image preview
// and Provenance use this projection so switching Versions never creates a second tab.
export const createPreviewFileItemForArtifactVersion = ({
  item,
  version,
  projectId
}: {
  item: PreviewFileItem
  version: ArtifactVersionDescriptor
  projectId: string
}): PreviewFileItem => ({
  ...item,
  projectId,
  managedFileId: version.artifactId,
  selectedVersionId: version.versionId,
  versionNumber: version.versionNumber,
  path: createArtifactVersionLocator({
    projectId,
    appSessionId: item.sessionId,
    artifactId: version.artifactId,
    versionId: version.versionId
  }),
  name: version.name,
  title: version.name,
  mimeType: version.mimeType,
  size: version.size,
  checksum: version.checksum,
  mtimeMs: version.mtimeMs
})

export const createPreviewFileItemForManagedVersion = ({
  item,
  version,
  projectId,
  sessionId
}: {
  item: PreviewFileItem
  version: ManagedFileVersionDescriptor
  projectId: string
  sessionId: string
}): PreviewFileItem => ({
  ...item,
  projectId,
  managedFileId: version.fileId,
  artifactId: version.source === 'artifact' ? version.fileId : undefined,
  selectedVersionId: version.id,
  versionNumber: version.versionNumber,
  path:
    version.source === 'artifact'
      ? createArtifactVersionLocator({
          projectId,
          appSessionId: sessionId,
          artifactId: version.fileId,
          versionId: version.id
        })
      : createUploadVersionReference(version.id, {
          projectId,
          sessionId,
          fileId: version.fileId
        }),
  name: version.displayName,
  title: version.displayName,
  mimeType: version.contentType ?? undefined,
  size: version.sizeBytes,
  checksum: version.checksum
})

// An omitted selection opens the newest finalized Version. An explicit selection is immutable
// evidence: if it no longer resolves, callers must show it as unavailable rather than substitute bytes.
export const resolveArtifactVersionDescriptor = (
  lineage: ArtifactLineageProvenance,
  selectedVersionId: string | undefined
): ArtifactVersionDescriptor | undefined =>
  selectedVersionId === undefined
    ? (lineage.headVersion ?? lineage.versions.at(-1))
    : [
        lineage.selectedVersion,
        lineage.headVersion,
        lineage.basedOnVersion,
        lineage.previousVersion,
        lineage.nextVersion,
        ...lineage.versions
      ].find((version) => version?.versionId === selectedVersionId)

// Converts a sent user upload into the same preview shape used by message attachment clicks.
export const createPreviewFileItemFromUpload = (
  attachment: MessageUploadAttachment,
  sessionId: string,
  projectId?: string
): PreviewFileItem => {
  const attachmentName = getUploadedAttachmentName(attachment)

  return createPreviewFileItem({
    id: `upload:${attachment.id}`,
    projectId,
    sessionId: attachment.taskInput ? attachment.sessionId : sessionId,
    source: 'upload',
    managedFileId: attachment.id,
    path: getUploadedAttachmentPath(attachment, projectId),
    name: attachmentName,
    mimeType: attachment.mimeType,
    size: attachment.size,
    checksum: attachment.sha256 ?? attachment.checksum,
    selectedVersionId: attachment.taskInput ? attachment.versionId : undefined,
    versionNumber: attachment.versionNumber
  })
}

// Reopens the exact immutable Version captured by a Session PDF binding.
export const createPreviewFileItemFromPdfContext = (
  context: SessionPdfBinding,
  projectId: string
): PreviewFileItem => {
  const reference = sessionPdfBindingToFileReference(projectId, context)
  if (reference.source === 'linked-folder') {
    throw new Error('Session PDF context must resolve to a managed file Version.')
  }
  const isArtifact = context.sourceKind === 'artifact-version'
  const isLiterature = context.sourceKind === 'literature-attachment-version'

  return createPreviewFileItem({
    id: isArtifact
      ? context.sourceFileId
      : `${isLiterature ? 'literature' : 'upload'}:${
          isLiterature ? context.sourceVersionId : context.sourceFileId
        }`,
    projectId,
    sessionId: context.sourceSessionId ?? LITERATURE_PREVIEW_SESSION_ID,
    path: reference.path,
    name: context.name,
    mimeType: context.mimeType,
    size: context.sizeBytes,
    checksum: context.checksum,
    source: isArtifact ? undefined : isLiterature ? 'literature' : 'upload',
    artifactId: isArtifact ? context.sourceFileId : undefined,
    managedFileId: context.sourceFileId,
    selectedVersionId: context.sourceVersionId
  })
}

// Sentinel session id for local ("This computer") preview tabs. Local files belong to no chat
// session, so they use a stable non-session key (mirrors the project-files tool's sentinel) — this
// keeps them out of removeSessionItems cleanup when a real session is deleted.
export const LOCAL_PREVIEW_SESSION_ID = '__local_files__'
export { LITERATURE_PREVIEW_SESSION_ID } from '../../../../shared/literature-attachment-reference'

// Builds a preview tab for a local ("This computer") file. The path is an absolute filesystem
// path; the id is namespaced by path so re-opening the same file re-activates its tab. sessionId
// scopes the tab to the active session like every other preview item.
export const createPreviewFileItemFromLocal = ({
  sessionId,
  path,
  name,
  size,
  mtimeMs
}: {
  sessionId: string
  path: string
  name: string
  size?: number
  mtimeMs?: number
}): PreviewFileItem =>
  createPreviewFileItem({
    id: `local:${path}`,
    sessionId,
    source: 'local',
    path,
    name,
    size,
    mtimeMs
  })

// Converts a sent-message artifact mention into the same preview shape used by its source panel.
export const createPreviewFileItemFromMention = (
  part: ManagedArtifactMentionPart,
  sessionId: string,
  projectId?: string
): PreviewFileItem => {
  const artifactIdentity =
    part.source === 'artifact' ? parseArtifactVersionLocator(part.path) : undefined
  const uploadIdentity =
    part.source === 'upload' ? parseUploadVersionReference(part.path) : undefined
  const artifactId =
    part.source === 'artifact'
      ? (artifactIdentity?.artifactId ?? (part.versionId ? part.id : undefined))
      : undefined
  const managedFileId =
    part.source === 'artifact'
      ? (part.sourceFileId ?? artifactId)
      : (part.sourceFileId ??
        (part.id.startsWith('upload:') ? part.id.slice('upload:'.length) || undefined : undefined))
  return createPreviewFileItem({
    id: artifactId ?? part.id,
    projectId: artifactIdentity?.projectId ?? uploadIdentity?.projectId ?? projectId,
    sessionId: artifactIdentity?.appSessionId ?? uploadIdentity?.sessionId ?? sessionId,
    path: part.path,
    name: part.name,
    mimeType: part.mimeType,
    source:
      part.source === 'upload' ? 'upload' : part.source === 'literature' ? 'literature' : undefined,
    artifactId,
    managedFileId,
    checksum: part.checksum
  })
}
