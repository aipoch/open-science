import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { packageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { caseAttachmentPreviewPath } from '../../../../shared/case-attachments'
import {
  INTRODUCTION_IMAGE_SAFE_SOURCE_BYTES,
  isPackageIntroductionRasterMime,
  readIntroductionRasterBlob
} from './package-introduction-content'

export type PackageIntroductionAttachment =
  | { source: 'packageAttachment'; path: string; projectId: string; sessionId: string }
  | { source: 'caseAttachment'; path: string }

export function introductionAttachment(
  index: PackageAttachmentIndex,
  file: PackageAttachmentIndex['files'][number],
  scope?: { requestId: string }
): PackageIntroductionAttachment {
  const { id, sha256 } = file
  if (scope)
    return {
      source: 'caseAttachment',
      path: caseAttachmentPreviewPath(scope.requestId, id, sha256)
    }
  return {
    source: 'packageAttachment',
    projectId: index.projectId,
    sessionId: index.sessionId,
    path: packageAttachmentPreviewPath(id, sha256)
  }
}

type IndexedImage = PackageIntroductionAttachment & {
  size: number
  mimeType: string
}
type DraftImage = { file: File; mimeType: string }
export type IntroductionImage = IndexedImage | DraftImage

export type ResolvePackageIntroductionImage = (destination: string) => IntroductionImage | undefined

type ImageIdentity = string | File
type ReadImage = (image: IntroductionImage, signal: AbortSignal) => Promise<Blob | undefined>

export function introductionImageIdentity(image: IntroductionImage): ImageIdentity {
  if ('file' in image) return image.file
  return JSON.stringify(
    image.source === 'packageAttachment'
      ? [image.source, image.projectId, image.sessionId, image.path]
      : [image.source, image.path]
  )
}

async function readImage(image: IntroductionImage, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  if ('file' in image) return image.file.slice(0, image.file.size, image.mimeType)

  const { size, mimeType, ...attachment } = image
  const api = window.api.previewResources
  const resource = await api.acquire({ ...attachment, mimeType, imagePreview: true })
  try {
    signal.throwIfAborted()
    if (resource.size !== size) throw new Error('Introduction image changed while reading.')
    return await readIntroductionRasterBlob(resource, signal)
  } finally {
    await api.release({ resourceId: resource.id }).catch(() => undefined)
  }
}

type ImageUse = {
  blob: Promise<Blob | undefined>
  objectUrl: (blob: Blob) => string | undefined
  release: () => void
}

type CachedImage = {
  blob: Promise<Blob | undefined>
  references: number
  controller: AbortController
  url?: string
}

// Each open introduction shares pending reads and URLs across its image references.
export class PackageIntroductionImages {
  private readonly entries = new Map<ImageIdentity, CachedImage>()

  constructor(private readonly read: ReadImage = readImage) {}

  retain(image: IntroductionImage): ImageUse | undefined {
    const size = 'file' in image ? image.file.size : image.size
    if (!Number.isSafeInteger(size) || size <= 0 || size > INTRODUCTION_IMAGE_SAFE_SOURCE_BYTES)
      return undefined
    if (!isPackageIntroductionRasterMime(image.mimeType)) return undefined

    const key = introductionImageIdentity(image)
    let entry = this.entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      const { signal } = controller
      const blob = Promise.resolve()
        .then(() => (signal.aborted ? undefined : this.read(image, signal)))
        .then((blob) =>
          !signal.aborted && blob && blob.size > 0 && blob.size <= size ? blob : undefined
        )
        .catch(() => undefined)
      entry = { blob, references: 0, controller }
      this.entries.set(key, entry)
    }

    const cached = entry
    cached.references++
    let released = false
    return {
      blob: cached.blob,
      objectUrl: (blob) => {
        if (!released) return (cached.url ??= URL.createObjectURL(blob))
        return undefined
      },
      release: () => {
        if (released) return
        released = true
        if (--cached.references > 0) return
        this.entries.delete(key)
        cached.controller.abort()
        if (cached.url) URL.revokeObjectURL(cached.url)
      }
    }
  }
}
