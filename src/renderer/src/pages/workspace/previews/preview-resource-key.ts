import type { ManagedPreviewSource, BrowserFiles } from '../../../../../shared/preview-resources'

type PreviewResourceIdentity = {
  imageGenerationSessionId?: string
  projectId?: string
  sessionId?: string
  source?: ManagedPreviewSource
  path: string
  browserRootId?: string
  browserFiles?: BrowserFiles
  managedFileId?: string
  selectedVersionId?: string
  mimeType?: string
  size?: number
  mtimeMs?: number
}

// Keeps managed-resource invalidation identical across panels, images, PDFs, and thumbnails.
const createPreviewResourceKey = (identity: PreviewResourceIdentity): string =>
  JSON.stringify([
    identity.projectId ?? null,
    identity.sessionId ?? null,
    identity.source ?? 'artifact',
    identity.path,
    identity.managedFileId ?? null,
    identity.selectedVersionId ?? null,
    identity.mimeType ?? null,
    identity.size ?? null,
    identity.mtimeMs ?? null,
    identity.imageGenerationSessionId ?? null,
    ...(identity.browserRootId || identity.browserFiles
      ? [identity.browserRootId, identity.browserFiles]
      : [])
  ])

export { createPreviewResourceKey }
export type { PreviewResourceIdentity }
