import { introductionQueue } from '../../../../shared/introduction-assets'
import { prepareIntroductionImage } from '../../../../shared/introduction-runtime'
import { readIntroductionAsset, type IntroductionAssetSource } from './package-introduction-assets'
import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { packageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { caseAttachmentPreviewPath } from '../../../../shared/case-attachments'
import {
  INTRODUCTION_IMAGE_COUNT_LIMIT,
  INTRODUCTION_IMAGE_MAX_BYTES,
  INTRODUCTION_IMAGE_TOTAL_BYTES,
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
type IntroductionImage = IndexedImage | DraftImage | { asset: IntroductionAssetSource }

export type ResolvePackageIntroductionImage = (destination: string) => IntroductionImage | undefined

type ImageIdentity = string | File
type ReadImage = (image: IntroductionImage, signal: AbortSignal) => Promise<Blob | undefined>

export function introductionImageIdentity(image: IntroductionImage): ImageIdentity {
  if ('asset' in image) {
    const { asset } = image
    return 'file' in asset
      ? asset.file
      : JSON.stringify([
          asset.scope,
          asset.attachmentId,
          asset.expectedSha256,
          asset.expectedRevision,
          asset.path
        ])
  }
  if ('file' in image) return image.file
  return JSON.stringify(
    image.source === 'packageAttachment'
      ? [image.source, image.projectId, image.sessionId, image.path]
      : [image.source, image.path]
  )
}

async function readImage(image: IntroductionImage, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  if ('asset' in image)
    return prepareIntroductionImage(
      await readIntroductionAsset(image.asset, signal, INTRODUCTION_IMAGE_MAX_BYTES)
    )
  if ('file' in image) return image.file.slice(0, image.file.size, image.mimeType)

  const { size, mimeType, ...attachment } = image
  const api = window.api.previewResources
  const resource = await api.acquire({ ...attachment, mimeType, maxBytes: size })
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
  size: number
  references: number
  controller: AbortController
  url?: string
}

// Each open introduction has its own budget and shares pending reads and URLs across its images.
export class PackageIntroductionImages {
  private readonly entries = new Map<ImageIdentity, CachedImage>()
  private totalBytes = 0
  private readonly enqueue = introductionQueue()

  constructor(
    private readonly read: ReadImage = readImage,
    private readonly limit = INTRODUCTION_IMAGE_COUNT_LIMIT
  ) {}

  retain(image: IntroductionImage): ImageUse | undefined {
    const unknownSize = 'asset' in image && image.asset.size === undefined
    const size =
      'asset' in image ? (image.asset.size ?? 0) : 'file' in image ? image.file.size : image.size
    if (
      !Number.isSafeInteger(size) ||
      (!unknownSize && size <= 0) ||
      size > INTRODUCTION_IMAGE_MAX_BYTES
    )
      return undefined
    if (!('asset' in image) && !isPackageIntroductionRasterMime(image.mimeType)) return undefined

    const key = introductionImageIdentity(image)
    let entry = this.entries.get(key)
    if (!entry) {
      if (
        this.entries.size >= this.limit ||
        this.totalBytes + size > INTRODUCTION_IMAGE_TOTAL_BYTES
      )
        return undefined

      const controller = new AbortController()
      const { signal } = controller
      const blob = Promise.resolve()
        .then(() =>
          signal.aborted
            ? undefined
            : 'asset' in image
              ? this.enqueue(signal, () => this.read(image, signal))
              : this.read(image, signal)
        )
        .then((blob) => {
          if (
            signal.aborted ||
            !blob ||
            blob.size <= 0 ||
            blob.size > (unknownSize ? INTRODUCTION_IMAGE_MAX_BYTES : size)
          )
            return
          if (unknownSize) {
            if (this.totalBytes + blob.size > INTRODUCTION_IMAGE_TOTAL_BYTES) return
            this.totalBytes += blob.size
            cached.size = blob.size
          }
          return blob
        })
        .catch(() => undefined)
      entry = { blob, size, references: 0, controller }
      this.entries.set(key, entry)
      this.totalBytes += size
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
        this.totalBytes -= cached.size
        cached.controller.abort()
        if (cached.url) URL.revokeObjectURL(cached.url)
      }
    }
  }
}
