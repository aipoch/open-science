import type {
  ArtifactPreviewResult,
  ReadArtifactPreviewRequest
} from '../../../../../shared/artifacts'
import type { PreviewFileSource } from '@/stores/preview-workbench-contract'
import type {
  BrowserFiles,
  AcquireManagedPreviewRequest
} from '../../../../../shared/preview-resources'
import { parseUploadVersionReference } from '../../../../../shared/uploads'
import { parsePackageAttachmentContentPath } from '../../../../../shared/package-attachment'
import { parseCaseAttachmentPreviewPath } from '../../../../../shared/case-attachments'

type PreviewFileReader = (request: ReadArtifactPreviewRequest) => Promise<ArtifactPreviewResult>

type PreviewRequestIdentity = {
  projectId?: string
  sessionId?: string
  source?: PreviewFileSource
  path: string
}

type ManagedPreviewRequestInput = PreviewRequestIdentity & {
  browserZip?: string
  browserRootId?: string
  browserFiles?: BrowserFiles
  imageGenerationSessionId?: string
  managedFileId?: string
  selectedVersionId?: string
  mimeType?: string
  maxBytes?: number
}

// Version locators carry their immutable source Session. Use that trusted locator scope instead of
// the Session currently displaying an @ mention, while legacy managed paths retain their owner scope.
const createPreviewRequestScope = ({
  projectId,
  sessionId,
  source,
  path
}: PreviewRequestIdentity): Pick<ReadArtifactPreviewRequest, 'projectId' | 'sessionId'> => {
  const uploadVersion = source === 'upload' ? parseUploadVersionReference(path) : undefined
  const sourceSessionId = uploadVersion?.sessionId ?? sessionId

  return {
    ...(projectId ? { projectId } : {}),
    ...(sourceSessionId ? { sessionId: sourceSessionId } : {})
  }
}

const createManagedPreviewRequest = (
  input: ManagedPreviewRequestInput
): AcquireManagedPreviewRequest => {
  const source = input.source ?? 'artifact'
  const scope = createPreviewRequestScope({ ...input, source })
  const presentation = {
    ...(input.browserZip ? { browserZip: input.browserZip } : {}),
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes })
  }

  if (source === 'caseAttachment') return { source, path: input.path, ...presentation }

  if (source === 'artifact' || source === 'upload') {
    if (!scope.projectId || !input.managedFileId) {
      throw new Error('Managed preview requires a logical identity.')
    }
    return {
      source,
      projectId: scope.projectId,
      fileId: input.managedFileId,
      ...(input.browserFiles ? { browserFiles: input.browserFiles } : {}),
      ...(input.imageGenerationSessionId
        ? { imageGenerationSessionId: input.imageGenerationSessionId }
        : {}),
      ...(input.selectedVersionId ? { versionId: input.selectedVersionId } : {}),
      ...presentation
    }
  }

  return {
    source,
    path: input.path,
    ...(source === 'local' && input.browserRootId ? { browserRootId: input.browserRootId } : {}),
    ...scope,
    ...presentation
  }
}

// Selects the managed IPC reader once so callers remain source-neutral.
const getPreviewFileReader = (source: PreviewFileSource = 'artifact'): PreviewFileReader => {
  if (source === 'caseAttachment')
    return async ({ path, encoding, maxBytes, offset }) =>
      window.api.caseAttachments.read({
        ...parseCaseAttachmentPreviewPath(path),
        ...(encoding ? { encoding } : {}),
        ...(maxBytes === undefined ? {} : { maxBytes }),
        ...(offset === undefined ? {} : { offset })
      })
  if (source === 'packageAttachment')
    return ({ projectId, sessionId, path, encoding, maxBytes, offset }) =>
      window.api.packageAttachments.read({
        projectId: projectId!,
        sessionId: sessionId!,
        ...parsePackageAttachmentContentPath(path),
        encoding,
        maxBytes,
        offset
      })
  if (source === 'upload') return window.api.uploads.readPreview
  if (source === 'compute-output') return window.api.compute.readOutputPreview
  if (source === 'notebook-input') return window.api.notebook.readInputPreview
  if (source === 'local') return window.api.localFs.readPreview
  return window.api.artifacts.readPreview
}

export { createManagedPreviewRequest, createPreviewRequestScope, getPreviewFileReader }
export type { PreviewFileReader }
