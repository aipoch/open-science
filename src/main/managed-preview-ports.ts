import type {
  AcquireManagedPreviewRequest,
  ManagedPreviewResource
} from '../shared/preview-resources'
import type { ManagedFileReadLease } from './managed-file-versions/read-port'

export type LocalPreviewFile = { projectId: string; sessionId: string; path: string }

export type ManagedPreviewResourcesOptions = {
  extractBrowserZip?: typeof import('@aipoch/skills/sources').extractZipLenient
  generatedFiles?: (
    projectId: string,
    fileId: string,
    versionId: string
  ) => Promise<{ path: string; fileId: string; versionId: string }[]>
  browserIdentityRoot?: string
  resolveGrantedRoot?: (id: string) => Promise<string | undefined>
  isSceneVideoFile?: (file: LocalPreviewFile) => Promise<boolean>
  resolvePath: (
    source: 'literature' | 'local' | 'packageAttachment',
    request: Extract<
      AcquireManagedPreviewRequest,
      { source: 'literature' | 'local' | 'packageAttachment' }
    >
  ) => Promise<string>
  openLatestManagedFile?: (
    source: 'artifact' | 'upload',
    request: { projectId: string; fileId: string }
  ) => Promise<ManagedFileReadLease>
  openManagedFileVersion?: (
    source: 'artifact' | 'upload',
    request: {
      projectId: string
      fileId: string
      versionId: string
      imageGenerationSessionId?: string
    }
  ) => Promise<ManagedFileReadLease>
  openComputeOutput?: (
    request: Extract<AcquireManagedPreviewRequest, { source: 'compute-output' }>
  ) => Promise<ManagedPreviewTrustedLease>
  openNotebookInput?: (
    request: Extract<AcquireManagedPreviewRequest, { source: 'notebook-input' }>
  ) => Promise<ManagedPreviewTrustedLease>
  openLiterature?: (reference: string) => Promise<ManagedPreviewTrustedLease>
  openCaseAttachment?: (ownerId: number, path: string) => Promise<ManagedPreviewTrustedLease>
  openPackageAttachment?: (
    request: Extract<AcquireManagedPreviewRequest, { source: 'packageAttachment' }>
  ) => Promise<ManagedPreviewTrustedLease>
  openStagedEdit?: (key: string) => Promise<ManagedPreviewTrustedLease>
  createId?: () => string
}

export type ManagedPreviewTrustedLease = Pick<
  ManagedFileReadLease,
  'path' | 'size' | 'versionToken' | 'snapshot' | 'read' | 'readRange' | 'verifyUnchanged' | 'close'
> & {
  checksum?: string
  mimeType?: string
  signal?: AbortSignal
  logicalFile?: Pick<ManagedFileReadLease['logicalFile'], 'currentVersionId'>
  version?: Pick<ManagedFileReadLease['version'], 'checksum'> &
    Partial<Pick<ManagedFileReadLease['version'], 'filename' | 'id'>>
}

type PreviewProtocolFileHandle = RangeReader & { close: () => Promise<void> }

export type PreviewProtocolResource = Pick<
  ManagedPreviewResource,
  'sceneFilmPlayer' | 'application'
> &
  (
    | { filePath: string; mimeType: string }
    | {
        fileHandle: PreviewProtocolFileHandle
        mimeType: string
        size: number
        signal?: AbortSignal
        introductionDownload?: boolean
        sandboxedAttachment?: boolean
        verifyUnchanged: () => Promise<void>
      }
  )

export type RangeReader = {
  read: (
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number
  ) => Promise<{ bytesRead: number }>
}
