// 'local' streams a file from an arbitrary absolute filesystem path (the "This computer" browser).
// Unlike artifact/upload it is not confined to a storage root; the resolver validates + realpaths it.
export type ManagedPreviewSource =
  | 'artifact'
  | 'upload'
  | 'compute-output'
  | 'notebook-input'
  | 'literature'
  | 'local'
  | 'packageAttachment'
  | 'caseAttachment'

export const MANAGED_PREVIEW_LOAD_ERROR = 'open-science-preview-load-error'
export const IMAGE_PREVIEW_BUSY_MESSAGE = 'Image preview capacity is busy.'
export const VIDEO_PREVIEW_MIME_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['webm', 'video/webm']
])

type ManagedPreviewPresentation = {
  // User-supplied, transient resources. Never stored in preview history.
  browserZip?: string
  mimeType?: string
  maxBytes?: number
  // Owner-authorized original bytes, served as an opaque download.
  purpose?: 'download'
  // Opt into a bounded image preview, with an optional thumbnail scale.
  imagePreview?: boolean | 'thumbnail'
}

export type BrowserFiles = {
  entry: string
  versionId: string
  files: { path: string; fileId: string; versionId: string }[]
}

type AcquireManagedVersionPreviewRequest = ManagedPreviewPresentation & {
  browserFiles?: BrowserFiles
  projectId: string
  fileId: string
  versionId?: string
  // Live image-tool output only; the Host must resolve an exact owned generation receipt.
  imageGenerationSessionId?: string
} & ({ source: 'artifact' } | { source: 'upload' })

export type IntroductionInput = {
  browserAsset?: { mime: string; data: string }
  browserDocument?: { html: string; assets: { id: string; path: string }[] }
}

type AcquirePathPreviewRequest = ManagedPreviewPresentation & {
  path: string
  projectId?: string
  sessionId?: string
} & (
    | { source: 'compute-output' }
    | { source: 'notebook-input' }
    | { source: 'literature' }
    | { source: 'local'; browserRootId?: string }
    | ({ source: 'packageAttachment'; introductionFrame?: true } & IntroductionInput)
    | { source: 'caseAttachment'; projectId?: never; sessionId?: never }
    | { source: 'staged-edit' }
    | ({ source: 'html-draft-frame'; path: 'draft.html' } & IntroductionInput)
  )

export type AcquireManagedPreviewRequest =
  AcquireManagedVersionPreviewRequest | AcquirePathPreviewRequest

export type ManagedPreviewResource = {
  application?: { id: string; path: string; introduction?: true; launch?: string }
  sceneFilmPlayer?: true
  id: string
  url: string
  size: number
  mimeType: string
  version: number
  // Original name from the authorized immutable Version, when one was acquired.
  filename?: string
  // Optional SHA-256 from the main-owned immutable content lease, never a PDF.js fingerprint.
  // Transient evidence for this acquired resource; older responses may omit it.
  sourceChecksum?: string
  // Original, oriented pixel dimensions for image previews, even when downsampled.
  // Thumbnail requests report the thumbnail dimensions for renderer cache accounting.
  // Absent for non-images and for images whose header could not be parsed.
  width?: number
  height?: number
}

export type ReadManagedPreviewRangeRequest = {
  resourceId: string
  begin: number
  end: number
}

export type ManagedPreviewRangeResult = {
  begin: number
  end: number
  total: number
  data: Uint8Array
}

// Desktop supplies a Uint8Array. The Web bridge can serialize its numeric indices as JSON.
export const previewRangeBytes = (
  value: unknown,
  expectedLength: number
): Uint8Array | undefined => {
  if (value instanceof Uint8Array) return value
  if (typeof value !== 'object' || value === null) return undefined

  const serialized = value as Record<number, unknown>
  const bytes = new Uint8Array(expectedLength)
  for (let index = 0; index < expectedLength; index += 1) {
    const byte = serialized[index]
    if (!Number.isInteger(byte) || (byte as number) < 0 || (byte as number) > 255) return undefined
    bytes[index] = byte as number
  }
  return Object.keys(serialized).length === expectedLength ? bytes : undefined
}

export type ReleaseManagedPreviewRequest = {
  resourceId: string
}
