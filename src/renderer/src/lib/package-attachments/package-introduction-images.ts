import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { packageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { caseAttachmentPreviewPath } from '../../../../shared/case-attachments'
import {
  INTRODUCTION_IMAGE_ACTIVE_BYTES,
  INTRODUCTION_IMAGE_MAX_CONCURRENT_READS,
  INTRODUCTION_IMAGE_SAFE_PREVIEW_BYTES,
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

  const { size: sourceSize, mimeType, ...attachment } = image
  if (!Number.isSafeInteger(sourceSize) || sourceSize <= 0)
    throw new Error('Invalid introduction image source.')
  const api = window.api.previewResources
  const resource = await api.acquire({ ...attachment, mimeType, imagePreview: true })
  try {
    signal.throwIfAborted()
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
  activeBytes: number
  url?: string
}

type WaitingRead = {
  signal: AbortSignal
  resolve: (admitted: boolean) => void
  onAbort: () => void
}

// Each open introduction shares pending reads and URLs across its image references.
export class PackageIntroductionImages {
  private readonly entries = new Map<ImageIdentity, CachedImage>()
  private activeBytes = 0
  private activeReads = 0
  private readonly waitingReads: WaitingRead[] = []

  constructor(private readonly read: ReadImage = readImage) {}

  private acquireReadSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    if (this.activeReads < INTRODUCTION_IMAGE_MAX_CONCURRENT_READS) {
      this.activeReads++
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      const waiting: WaitingRead = {
        signal,
        resolve,
        onAbort: () => {
          const index = this.waitingReads.indexOf(waiting)
          if (index >= 0) this.waitingReads.splice(index, 1)
          resolve(false)
        }
      }
      signal.addEventListener('abort', waiting.onAbort, { once: true })
      this.waitingReads.push(waiting)
    })
  }

  private releaseReadSlot(): void {
    this.activeReads--
    while (this.waitingReads.length) {
      const waiting = this.waitingReads.shift()!
      waiting.signal.removeEventListener('abort', waiting.onAbort)
      if (waiting.signal.aborted) continue
      this.activeReads++
      waiting.resolve(true)
      return
    }
  }

  private async readWithBudget(
    image: IntroductionImage,
    signal: AbortSignal,
    entry: CachedImage
  ): Promise<Blob | undefined> {
    if (!(await this.acquireReadSlot(signal))) return undefined
    try {
      if (signal.aborted) return undefined
      const blob = await this.read(image, signal)
      if (
        signal.aborted ||
        !blob ||
        blob.size <= 0 ||
        blob.size > INTRODUCTION_IMAGE_SAFE_PREVIEW_BYTES ||
        this.activeBytes + blob.size > INTRODUCTION_IMAGE_ACTIVE_BYTES
      )
        return undefined
      entry.activeBytes = blob.size
      this.activeBytes += blob.size
      return blob
    } finally {
      this.releaseReadSlot()
    }
  }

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
      entry = { blob: Promise.resolve(undefined), references: 0, controller, activeBytes: 0 }
      entry.blob = this.readWithBudget(image, signal, entry).catch(() => undefined)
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
        this.activeBytes -= cached.activeBytes
        cached.activeBytes = 0
        if (cached.url) URL.revokeObjectURL(cached.url)
      }
    }
  }
}
