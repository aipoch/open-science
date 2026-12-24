import { prepareIntroductionImage } from '../../../../shared/introduction-runtime'
import { readIntroductionAsset, type IntroductionAssetSource } from './package-introduction-assets'
import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { packageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { caseAttachmentPreviewPath } from '../../../../shared/case-attachments'
import {
  INTRODUCTION_PREVIEW_ACTIVE_BYTES,
  INTRODUCTION_IMAGE_MAX_CONCURRENT_READS,
  canPreviewIntroductionImage,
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
// Presentation images are read directly from the directory, without a managed raster preview.
const MAX_DIRECTORY_IMAGE_BYTES = 8 * 1024 ** 2
export type IntroductionImage = IndexedImage | DraftImage | { asset: IntroductionAssetSource }

export type ResolvePackageIntroductionImage = (destination: string) => IntroductionImage | undefined

type ImageIdentity = string | File
type ReadImage = (
  image: IntroductionImage,
  signal: AbortSignal,
  reserve: (bytes: number) => boolean
) => Promise<Blob | 'wait'>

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

const readImage: ReadImage = async (image, signal, reserve) => {
  if ('asset' in image) {
    const asset = await readIntroductionAsset(image.asset, signal, MAX_DIRECTORY_IMAGE_BYTES)
    const blob = await prepareIntroductionImage(asset)
    signal.throwIfAborted()
    return reserve(blob.size) ? blob : 'wait'
  }
  if ('file' in image) {
    if (reserve(image.file.size)) return image.file.slice(0, image.file.size, image.mimeType)
    return 'wait'
  }
  const { source, path, mimeType } = image
  const attachment =
    source === 'caseAttachment'
      ? { source, path }
      : { source, path, projectId: image.projectId, sessionId: image.sessionId }
  const api = window.api.previewResources
  const resource = await api.acquire({ ...attachment, mimeType, imagePreview: true })
  try {
    signal.throwIfAborted()
    return await readIntroductionRasterBlob(resource, signal, reserve)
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
  activeBytes: number
  url?: string
}

// Each open introduction shares pending reads and URLs across its image references.
export class PackageIntroductionImages {
  private readonly entries = new Map<ImageIdentity, CachedImage>()
  private activeBytes = 0
  private activeReads = 0
  private readonly waiting = new Set<() => void>()

  private wakeReaders(): void {
    if (this.activeBytes === INTRODUCTION_PREVIEW_ACTIVE_BYTES) return
    for (const start of this.waiting) {
      if (this.activeReads >= INTRODUCTION_IMAGE_MAX_CONCURRENT_READS) break
      start()
    }
  }

  private freeBytes(entry: CachedImage): void {
    this.activeBytes -= entry.activeBytes
    entry.activeBytes = 0
  }

  private acquireReadSlot(signal: AbortSignal, needed: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const start = (): void => {
        if (
          this.activeReads >= INTRODUCTION_IMAGE_MAX_CONCURRENT_READS ||
          this.activeBytes + needed > INTRODUCTION_PREVIEW_ACTIVE_BYTES
        )
          return
        this.waiting.delete(start)
        signal.removeEventListener('abort', cancel)
        this.activeReads++
        resolve(true)
      }
      const cancel = (): void => {
        this.waiting.delete(start)
        resolve(false)
      }
      this.waiting.add(start)
      signal.addEventListener('abort', cancel, { once: true })
      start()
    })
  }

  private async readWithBudget(
    image: IntroductionImage,
    entry: CachedImage
  ): Promise<Blob | undefined> {
    const { signal } = entry.controller
    // Only the acquired preview knows its encoded size. Return its handle immediately
    // when full, then retry the same shared promise once enough bytes are free.
    let needed = 1
    const reserve = (bytes: number): boolean => {
      if (this.activeBytes + bytes > INTRODUCTION_PREVIEW_ACTIVE_BYTES) {
        needed = bytes
        return false
      }
      this.activeBytes += bytes
      entry.activeBytes = bytes
      return true
    }
    while (!signal.aborted) {
      const admitted = await this.acquireReadSlot(signal, needed)
      if (!admitted) return
      try {
        if (signal.aborted) return
        const blob = await readImage(image, signal, reserve)
        if (blob !== 'wait') return signal.aborted ? undefined : blob
      } catch {
        this.freeBytes(entry)
        return
      } finally {
        this.activeReads--
        this.wakeReaders()
      }
    }
    return undefined
  }

  retain(image: IntroductionImage): ImageUse | undefined {
    if ('asset' in image) {
      const { size } = image.asset
      if (size !== undefined && (size <= 0 || size > MAX_DIRECTORY_IMAGE_BYTES)) return
    } else if (
      !canPreviewIntroductionImage(image.mimeType, 'file' in image ? image.file.size : image.size)
    )
      return

    const key = introductionImageIdentity(image)
    let entry = this.entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      entry = { blob: Promise.resolve(undefined), references: 0, controller, activeBytes: 0 }
      entry.blob = this.readWithBudget(image, entry)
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
        if (cached.activeBytes) {
          this.freeBytes(cached)
          this.wakeReaders()
        }
        if (cached.url) URL.revokeObjectURL(cached.url)
      }
    }
  }
}
