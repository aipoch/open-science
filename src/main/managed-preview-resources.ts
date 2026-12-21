import {
  applicationFiles,
  applicationPath,
  encodedApplicationPath,
  type ApplicationFiles
} from './browser-resources'
import { htmlDraftFrameDocument } from './managed-preview-policy'
import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { open, stat, realpath } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import {
  PACKAGE_HTML_INTRODUCTION_FILENAME,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES
} from '../shared/package-attachment'
import type { OfficePreviewAdmissionError } from '../shared/office-preview'
import {
  VIDEO_PREVIEW_MIME_BY_EXTENSION,
  type AcquireManagedPreviewRequest,
  type ManagedPreviewRangeResult,
  type ManagedPreviewResource,
  type ReadManagedPreviewRangeRequest,
  type ReleaseManagedPreviewRequest
} from '../shared/preview-resources'
import {
  FileObservationMismatchError,
  observeFile,
  sameFileObservation,
  type FileObservation
} from './bounded-file-io'
import { waitForManagedFilePublication } from './managed-file-preview'
import type {
  LocalPreviewFile,
  ManagedPreviewResourcesOptions,
  ManagedPreviewTrustedLease,
  PreviewProtocolResource,
  RangeReader
} from './managed-preview-ports'
import {
  AnimatedImagePreviewError,
  IMAGE_THUMBNAIL_EDGE,
  MAX_PREVIEW_SOURCE_PIXELS,
  resizeImagePreview,
  type ResizedImagePreview
} from './image-preview-resize'
import {
  exceedsDecodedImagePixelLimit,
  isPixelLimitedRasterMimeType,
  MAX_DECODED_IMAGE_PIXELS,
  readRasterPreviewDimensions,
  type RasterImageDimensions
} from './raster-image-safety'

const MAX_PREVIEW_RANGE_BYTES = 1024 * 1024
const MAX_IMAGE_HEADER_BYTES = 1024 * 1024
const MAX_RELEASED_RESOURCE_TOMBSTONES = 1024
const PREVIEW_SCHEME = 'open-science-preview'
const MANAGED_PREVIEW_SCHEME = {
  scheme: PREVIEW_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true
  }
} as const

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp'
}

// Accept only a valid MIME essence before exposing it as a response header.
const normalizeMimeType = (value: string | undefined): string | undefined => {
  const essence = value?.split(';', 1)[0]?.trim().toLowerCase()
  if (!essence || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(essence)) return undefined

  return essence === 'text/html' ? 'text/html; charset=utf-8' : essence
}

const CASE_ATTACHMENT_PREVIEW_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  ...Object.values(MIME_TYPES_BY_EXTENSION),
  ...VIDEO_PREVIEW_MIME_BY_EXTENSION.values()
])

export function caseAttachmentPreviewMimeType(value: string): string | undefined {
  const mimeType = normalizeMimeType(value)
  if (mimeType === 'image/x-tiff') return 'image/tiff'
  return mimeType && CASE_ATTACHMENT_PREVIEW_MIME_TYPES.has(mimeType) ? mimeType : undefined
}

const inferMimeType = (
  filePath: string,
  fallback?: string,
  options?: { preferTrustedHtmlMime?: boolean }
): string => {
  const normalizedFallback = normalizeMimeType(fallback)
  if (options?.preferTrustedHtmlMime && normalizedFallback === 'text/html; charset=utf-8') {
    return normalizedFallback
  }
  const extension = extname(filePath).toLowerCase()
  return (
    MIME_TYPES_BY_EXTENSION[extension] ??
    VIDEO_PREVIEW_MIME_BY_EXTENSION.get(extension.slice(1)) ??
    normalizedFallback ??
    'application/octet-stream'
  )
}

type ManagedPreviewResourceSnapshot = {
  size: number
  version: number
  dev: bigint
  ino: bigint
  mtimeNs: bigint
}

type IntroductionAsset = { data: Buffer; mime: string }
type AcquireManagedPreviewOptions = {
  // Supplied exclusively by the validated Film command, never by the renderer.
  publishedFilm?: true
  snapshot: ManagedPreviewResourceSnapshot
  maxBytes: number
}

type ResourceEntry = ManagedPreviewResource & {
  files?: ApplicationFiles
  localFile?: LocalPreviewFile
  ownerId: number
  filePath?: string
  draftFrame?: true
  browserData?: Buffer
  browserMembers?: Map<string, IntroductionAsset>
  browserAssetScope?: string
  trustedLease?: ManagedPreviewTrustedLease
  detachRevocation?: () => void
  localOnly?: boolean
  introductionDownload?: boolean
  sandboxedAttachment?: boolean
  imagePreview?: ResizedImagePreview
  activeReaders?: number
  releasePath?: () => void
  strictSnapshot?: {
    dev: bigint
    ino: bigint
    mtimeNs: bigint
  }
  strictObservation?: FileObservation & { maxBytes: number }
}

const snapshotFileStat = (fileStat: BigIntStats): ManagedPreviewResourceSnapshot => {
  if (fileStat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Managed preview file size cannot be represented safely.')
  }

  return {
    size: Number(fileStat.size),
    version: Number(fileStat.mtimeNs) / 1_000_000,
    dev: fileStat.dev,
    ino: fileStat.ino,
    mtimeNs: fileStat.mtimeNs
  }
}

const readExactRange = async (
  reader: RangeReader,
  buffer: Uint8Array,
  position: number
): Promise<void> => {
  let totalBytesRead = 0

  // FileHandle.read may return a short read; EOF before the buffer is full means the file changed.
  while (totalBytesRead < buffer.byteLength) {
    const { bytesRead } = await reader.read(
      buffer,
      totalBytesRead,
      buffer.byteLength - totalBytesRead,
      position + totalBytesRead
    )
    if (bytesRead <= 0) throw new Error('Managed preview file changed during the range read.')
    totalBytesRead += bytesRead
  }
}

// Owns file capabilities and bounded, temporary display buffers for downsampled images.
class ManagedPreviewResources {
  private readonly resources = new Map<string, ResourceEntry>()
  private readonly releasedOwners = new Map<string, number>()
  private readonly createId: () => string
  private readonly pathUses = new Map<string, number>()
  private readonly removingPaths = new Set<string>()

  private retainPath(path: string): () => void {
    if (this.removingPaths.has(path)) throw new Error('Managed preview file is being removed.')
    this.pathUses.set(path, (this.pathUses.get(path) ?? 0) + 1)
    return () => {
      const count = this.pathUses.get(path)! - 1
      if (count) this.pathUses.set(path, count)
      else this.pathUses.delete(path)
    }
  }

  /** Reserve resolved local files against acquisition while their owner removes unused output. */
  async withUnusedFiles(paths: string[], remove: () => Promise<void>): Promise<boolean> {
    const canonical = await Promise.all(paths.map((path) => realpath(path)))
    if (canonical.some((path) => this.pathUses.has(path) || this.removingPaths.has(path)))
      return false
    for (const path of canonical) this.removingPaths.add(path)
    try {
      await remove()
      return true
    } finally {
      for (const path of canonical) this.removingPaths.delete(path)
    }
  }

  constructor(private readonly options: ManagedPreviewResourcesOptions) {
    this.createId = options.createId ?? randomUUID
  }

  async inspect(
    request: AcquireManagedPreviewRequest,
    ownerId?: number
  ): Promise<ManagedPreviewResourceSnapshot> {
    const trustedLease = await this.openTrustedLease(request, ownerId)
    if (trustedLease) {
      try {
        return {
          size: trustedLease.size,
          version: trustedLease.versionToken,
          dev: trustedLease.snapshot.dev,
          ino: trustedLease.snapshot.ino,
          mtimeNs: trustedLease.snapshot.mtimeNs
        }
      } finally {
        await trustedLease.close()
      }
    }
    if (request.source === 'artifact' || request.source === 'upload') {
      throw new Error('Managed preview Version lease is unavailable.')
    }
    if (
      request.source !== 'literature' &&
      request.source !== 'local' &&
      request.source !== 'packageAttachment'
    ) {
      throw new Error('Managed preview lease is unavailable.')
    }
    // Path-backed sources still resolve through their source-specific trust boundary.
    const filePath = await this.options.resolvePath(request.source, request)
    const fileStat = await stat(filePath, { bigint: true })
    if (!fileStat.isFile()) throw new Error('Managed preview path is not a file.')

    return snapshotFileStat(fileStat)
  }

  async acquire(
    ownerId: number,
    request: AcquireManagedPreviewRequest,
    options?: AcquireManagedPreviewOptions
  ): Promise<ManagedPreviewResource> {
    // Remote callers must prove access to the indexed
    // introduction through the normal project/session, digest and file checks.
    const draft = request.source === 'html-draft-frame'
    if (draft || (request.source === 'packageAttachment' && request.introductionFrame === true)) {
      if (request.purpose || request.imagePreview || (draft && request.path !== 'draft.html'))
        throw new Error('Invalid HTML draft frame request.')
      if (!draft) {
        const lease = await this.openTrustedLease(request, ownerId)
        if (!lease) throw new Error('Package introduction unavailable.')
        try {
          if (
            basename(lease.path) !== PACKAGE_HTML_INTRODUCTION_FILENAME ||
            lease.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES
          )
            throw new Error('Package introduction unavailable.')
        } finally {
          await lease.close()
        }
      }
      const id = this.createId()
      if (request.browserAsset || request.browserDocument) {
        const scope = JSON.stringify([
          request.source,
          request.projectId,
          request.sessionId,
          request.path
        ])
        const { browserAsset, browserDocument } = request
        const members = new Map<string, IntroductionAsset>()
        let data: Buffer
        let files: ApplicationFiles | undefined
        if (browserAsset) {
          if (
            browserDocument ||
            typeof browserAsset.data !== 'string' ||
            browserAsset.data.length > 12 * 1024 ** 2 ||
            typeof browserAsset.mime !== 'string' ||
            !/^image\/(png|jpeg|webp|avif|gif)$/.test(browserAsset.mime)
          )
            throw new Error('Invalid introduction image.')
          data = Buffer.from(browserAsset.data, 'base64')
          if (!data.length || data.length > 8 * 1024 ** 2)
            throw new Error('Invalid introduction image size.')
        } else {
          if (
            !browserDocument ||
            typeof browserDocument.html !== 'string' ||
            Buffer.byteLength(browserDocument.html) >
              PACKAGE_INTRODUCTION_HTML_MAX_BYTES + 2 * 1024 ** 2 ||
            !Array.isArray(browserDocument.assets) ||
            browserDocument.assets.length > 32
          )
            throw new Error('Invalid introduction document.')
          data = Buffer.from(browserDocument.html)
          let total = 0
          for (const { id, path } of browserDocument.assets) {
            const asset = this.resources.get(id)
            if (
              !asset?.browserData ||
              asset.ownerId !== ownerId ||
              asset.browserAssetScope !== scope ||
              typeof path !== 'string' ||
              !/^[a-zA-Z0-9_-]{1,128}\.(png|jpg|jpeg|webp|gif|avif)$/.test(path) ||
              members.has(path)
            )
              throw new Error('Invalid introduction image reference.')
            total += asset.size
            if (total > 64 * 1024 ** 2) throw new Error('Introduction images too large.')
            members.set(path, { data: asset.browserData, mime: asset.mimeType })
          }
          files = await applicationFiles(request, 'introduction.html', undefined, this.options)
        }
        const resource: ManagedPreviewResource = {
          id,
          url: `${PREVIEW_SCHEME}://${id}/${files?.application.path ?? 'image'}`,
          ...(files && { application: { ...files.application, introduction: true } }),
          size: data.byteLength,
          version: 1,
          mimeType: browserAsset?.mime ?? 'text/html; charset=utf-8'
        }
        this.resources.set(id, {
          ...resource,
          ownerId,
          sandboxedAttachment: true,
          localOnly: draft,
          files,
          browserData: data,
          browserMembers: members,
          browserAssetScope: browserAsset ? scope : undefined
        })
        return resource
      }
      const resource = {
        id,
        application: (await applicationFiles(request, 'draft.html', undefined, this.options))
          .application,
        url: `${PREVIEW_SCHEME}://${id}/draft.html`,
        size: htmlDraftFrameDocument.byteLength,
        mimeType: 'text/html; charset=utf-8',
        version: 1
      }
      this.resources.set(id, {
        ...resource,
        ownerId,
        sandboxedAttachment: true,
        localOnly: draft,
        draftFrame: true
      })
      return resource
    }
    const trustedLease = await this.openTrustedLease(request, ownerId)
    let imagePreview: ResizedImagePreview | undefined
    let admitted = false
    let releasePath: (() => void) | undefined
    try {
      // Resolve through the managed repository before minting an owner-scoped capability URL.
      const filePath = trustedLease
        ? trustedLease.path
        : request.source === 'artifact' || request.source === 'upload'
          ? (() => {
              throw new Error('Managed preview Version lease is unavailable.')
            })()
          : request.source === 'literature' ||
              request.source === 'local' ||
              request.source === 'packageAttachment'
            ? await this.options.resolvePath(request.source, request)
            : (() => {
                throw new Error('Managed preview lease is unavailable.')
              })()
      if (!trustedLease) releasePath = this.retainPath(await realpath(filePath))
      const fileSnapshot = trustedLease
        ? {
            size: trustedLease.size,
            version: trustedLease.versionToken,
            dev: trustedLease.snapshot.dev,
            ino: trustedLease.snapshot.ino,
            mtimeNs: trustedLease.snapshot.mtimeNs
          }
        : await stat(filePath, { bigint: true }).then((fileStat) => {
            if (!fileStat.isFile()) throw new Error('Managed preview path is not a file.')
            return snapshotFileStat(fileStat)
          })
      if (options && fileSnapshot.size > options.maxBytes) {
        const error: OfficePreviewAdmissionError = Object.assign(
          new Error('Managed preview file is too large.'),
          {
            code: 'FILE_TOO_LARGE' as const,
            size: fileSnapshot.size,
            limit: options.maxBytes
          }
        )
        throw error
      }
      if (
        options &&
        (fileSnapshot.size !== options.snapshot.size ||
          fileSnapshot.mtimeNs !== options.snapshot.mtimeNs ||
          fileSnapshot.dev !== options.snapshot.dev ||
          fileSnapshot.ino !== options.snapshot.ino)
      ) {
        throw new Error('Managed preview file changed after admission.')
      }

      const introductionDownload =
        (request.source === 'packageAttachment' || request.source === 'caseAttachment') &&
        request.purpose === 'download'
      if (
        introductionDownload &&
        (!trustedLease ||
          request.imagePreview ||
          basename(filePath) !== PACKAGE_HTML_INTRODUCTION_FILENAME ||
          fileSnapshot.size <= PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
      )
        throw new Error('Package introduction download unavailable.')
      let mimeType =
        request.purpose === 'download'
          ? 'application/octet-stream'
          : inferMimeType(
              filePath,
              request.source === 'caseAttachment' || request.source === 'packageAttachment'
                ? trustedLease?.mimeType
                : request.mimeType,
              {
                preferTrustedHtmlMime: request.source === 'artifact' || request.source === 'upload'
              }
            )
      // Reused below as the resource's width/height, so consumers learn the exact geometry from
      // the same header read that enforces the decoded-pixel limit.
      let imageDimensions: RasterImageDimensions | undefined
      if (isPixelLimitedRasterMimeType(mimeType)) {
        const readImageBytes = async (length: number, offset = 0): Promise<Buffer> => {
          if (trustedLease) {
            const bytes = await trustedLease.readRange(offset, offset + length)
            if (bytes.byteLength !== length) {
              throw new Error('Image preview changed while reading.')
            }
            await trustedLease.verifyUnchanged()
            return Buffer.from(bytes)
          } else {
            const fileHandle = await open(filePath, 'r')
            try {
              const before = snapshotFileStat(await fileHandle.stat({ bigint: true }))
              if (
                before.size !== fileSnapshot.size ||
                before.mtimeNs !== fileSnapshot.mtimeNs ||
                before.dev !== fileSnapshot.dev ||
                before.ino !== fileSnapshot.ino
              ) {
                throw new Error('Image preview changed before reading its dimensions.')
              }
              const bytes = Buffer.allocUnsafe(length)
              if (length > 0) await readExactRange(fileHandle, bytes, offset)
              const after = snapshotFileStat(await fileHandle.stat({ bigint: true }))
              if (
                after.size !== fileSnapshot.size ||
                after.mtimeNs !== fileSnapshot.mtimeNs ||
                after.dev !== fileSnapshot.dev ||
                after.ino !== fileSnapshot.ino
              ) {
                throw new Error('Image preview changed while reading its dimensions.')
              }
              return bytes
            } finally {
              await fileHandle.close()
            }
          }
        }
        const header = await readImageBytes(Math.min(fileSnapshot.size, MAX_IMAGE_HEADER_BYTES))
        const dimensions = await readRasterPreviewDimensions(
          header,
          mimeType,
          fileSnapshot.size,
          readImageBytes
        )
        if (!dimensions) throw new Error('Could not read image preview dimensions safely.')
        const maxPixels = request.imagePreview
          ? MAX_PREVIEW_SOURCE_PIXELS
          : MAX_DECODED_IMAGE_PIXELS
        if (exceedsDecodedImagePixelLimit(dimensions, maxPixels)) {
          throw new Error(
            `Image preview exceeds the ${maxPixels.toLocaleString('en-US')}-pixel limit.`
          )
        }
        imageDimensions = dimensions
        const thumbnail = request.imagePreview === 'thumbnail'
        if (
          request.imagePreview &&
          (dimensions.requiresOrientation ||
            exceedsDecodedImagePixelLimit(dimensions) ||
            (thumbnail && Math.max(dimensions.width, dimensions.height) > IMAGE_THUMBNAIL_EDGE))
        ) {
          try {
            imagePreview = await resizeImagePreview(
              fileSnapshot.size,
              () => readImageBytes(fileSnapshot.size),
              thumbnail
            )
          } catch (error) {
            // Tiles can still stream a safe animation without extracting a still frame.
            if (
              !thumbnail ||
              !(error instanceof AnimatedImagePreviewError) ||
              exceedsDecodedImagePixelLimit(dimensions)
            )
              throw error
          }
          if (imagePreview) {
            if (thumbnail)
              imageDimensions = { width: imagePreview.width, height: imagePreview.height }
            mimeType = 'image/png'
          }
        }
      }

      const localFile =
        request.source === 'local' && request.projectId && request.sessionId
          ? { projectId: request.projectId, sessionId: request.sessionId, path: filePath }
          : undefined
      const sceneFilmPlayer =
        localFile &&
        mimeType === 'text/html; charset=utf-8' &&
        (await this.options.isSceneVideoFile?.(localFile))
      const files =
        mimeType === 'text/html; charset=utf-8'
          ? await applicationFiles(request, filePath, trustedLease, this.options)
          : undefined
      const sourceChecksum = trustedLease?.version?.checksum ?? trustedLease?.checksum
      const id = this.createId()
      const resource: ManagedPreviewResource = {
        id,
        url: `${PREVIEW_SCHEME}://${id}/${files ? encodedApplicationPath(files.application.path) : encodeURIComponent(basename(filePath))}`,
        ...(files ? { application: files.application } : {}),
        ...(sceneFilmPlayer && { sceneFilmPlayer: true as const }),
        size: imagePreview?.data.byteLength ?? fileSnapshot.size,
        mimeType,
        version: fileSnapshot.version,
        ...(trustedLease?.version?.filename ? { filename: trustedLease.version.filename } : {}),
        ...(typeof sourceChecksum === 'string' && /^[a-f0-9]{64}$/.test(sourceChecksum)
          ? { sourceChecksum }
          : {}),
        ...(imageDimensions ? { width: imageDimensions.width, height: imageDimensions.height } : {})
      }

      const signal = trustedLease?.signal
      signal?.throwIfAborted()
      const revoke = (): void => this.revokeResource(id, ownerId)
      signal?.addEventListener('abort', revoke, { once: true })
      this.releasedOwners.delete(id)
      this.resources.set(id, {
        ...resource,
        ownerId,
        localFile,
        files,
        filePath,
        releasePath,
        ...(trustedLease ? { trustedLease } : {}),
        ...(signal ? { detachRevocation: () => signal.removeEventListener('abort', revoke) } : {}),
        ...(introductionDownload && { introductionDownload: true }),
        ...(request.source === 'caseAttachment' ||
        (request.source === 'local' && files && !options?.publishedFilm)
          ? { localOnly: true }
          : {}),
        ...(request.source === 'caseAttachment' || request.source === 'packageAttachment'
          ? { sandboxedAttachment: true }
          : {}),
        ...(imagePreview ? { imagePreview } : {}),
        // Capability identity is independent of an optional whole-file admission limit.
        ...(!trustedLease
          ? {
              strictSnapshot: {
                dev: fileSnapshot.dev,
                ino: fileSnapshot.ino,
                mtimeNs: fileSnapshot.mtimeNs
              }
            }
          : {})
      })
      admitted = true
      return resource
    } finally {
      if (!admitted) releasePath?.()
      if (imagePreview && !admitted) imagePreview.release()
      if (trustedLease && !admitted) await trustedLease.close()
    }
  }

  // This main-process-only seam accepts a path already resolved and scope-checked by Reviewer.
  async acquireResolvedFile(
    ownerId: number,
    request: {
      path: string
      mimeType?: string
      verifiedObservation: FileObservation
      verifiedChecksum: string
    },
    maxBytes: number
  ): Promise<ManagedPreviewResource> {
    const releasePath = this.retainPath(await realpath(request.path))
    try {
      const observedStat = await stat(request.path, { bigint: true })
      const expected = request.verifiedObservation
      if (!sameFileObservation(observeFile(observedStat), expected)) {
        throw new FileObservationMismatchError(
          `Verified Reviewer artifact changed before preview admission (${request.verifiedChecksum}).`
        )
      }
      if (!observedStat.isFile()) throw new Error('Managed preview path is not a file.')
      if (expected.sizeBytes > maxBytes) {
        const error: OfficePreviewAdmissionError = Object.assign(
          new Error('Managed preview file is too large.'),
          { code: 'FILE_TOO_LARGE' as const, size: expected.sizeBytes, limit: maxBytes }
        )
        throw error
      }

      const id = this.createId()
      const resource: ManagedPreviewResource = {
        id,
        url: `${PREVIEW_SCHEME}://${id}/${encodeURIComponent(basename(request.path))}`,
        size: expected.sizeBytes,
        mimeType: inferMimeType(request.path, request.mimeType),
        version: expected.modifiedAtMs
      }
      this.releasedOwners.delete(id)
      this.resources.set(id, {
        ...resource,
        ownerId,
        filePath: request.path,
        releasePath,
        strictObservation: { ...expected, maxBytes }
      })
      return resource
    } catch (error) {
      releasePath()
      throw error
    }
  }

  getLocalFile(ownerId: number, resourceId: string): LocalPreviewFile | undefined {
    return this.getOwnedResource(ownerId, resourceId).localFile
  }

  async readRange(
    ownerId: number,
    request: ReadManagedPreviewRangeRequest
  ): Promise<ManagedPreviewRangeResult> {
    // IPC reads are intentionally bounded so PDF.js cannot transfer an entire large file at once.
    const resource = this.getOwnedResource(ownerId, request.resourceId)
    const { begin, end } = request

    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin) {
      throw new Error('Invalid managed preview range.')
    }
    if (end > resource.size) {
      throw new Error('Managed preview range is outside the file.')
    }
    if (end - begin > MAX_PREVIEW_RANGE_BYTES) {
      throw new Error('Managed preview range exceeds the maximum size.')
    }

    if (resource.trustedLease && !resource.imagePreview) {
      const releaseRead = this.retainResourceRead(resource)
      try {
        const data = await resource.trustedLease.readRange(begin, end)
        return { begin, end, total: resource.size, data: new Uint8Array(data) }
      } finally {
        await releaseRead()
      }
    }

    const buffer = Buffer.allocUnsafe(end - begin)
    const verified = await this.resolveProtocolResource(resource.id)
    if (!('fileHandle' in verified)) {
      throw new Error('Managed preview resource has no verified file handle.')
    }
    const { fileHandle } = verified
    try {
      await readExactRange(fileHandle, buffer, begin)
      await verified.verifyUnchanged()

      return {
        begin,
        end,
        total: resource.size,
        data: new Uint8Array(buffer)
      }
    } finally {
      await fileHandle.close()
    }
  }

  release(ownerId: number, request: ReleaseManagedPreviewRequest): void {
    const resource = this.resources.get(request.resourceId)
    if (!resource) {
      if (this.releasedOwners.get(request.resourceId) === ownerId) return
      throw new Error('Managed preview resource is not available.')
    }
    if (resource.ownerId !== ownerId) {
      throw new Error('Managed preview resource is not available.')
    }
    this.revokeResource(request.resourceId, resource.ownerId)
  }

  releaseOwner(ownerId: number): void {
    // Renderer teardown is the final backstop for resources not released by React cleanup.
    for (const [resourceId, resource] of this.resources) {
      if (resource.ownerId === ownerId) this.revokeResource(resourceId, ownerId)
    }
    for (const [resourceId, releasedOwnerId] of this.releasedOwners) {
      if (releasedOwnerId === ownerId) this.releasedOwners.delete(resourceId)
    }
  }

  async resolveProtocolResource(
    resourceId: string,
    remote = false,
    pathname?: string
  ): Promise<PreviewProtocolResource> {
    // Resolve members only within the scope already bound to this capability.
    const resource = this.resources.get(resourceId)

    if (!resource || (remote && resource.localOnly)) {
      throw new Error('Managed preview resource is not available.')
    }

    let member: IntroductionAsset | undefined
    if (resource.files && pathname !== undefined) {
      const path = applicationPath(pathname)
      await resource.files.check?.()
      if (this.resources.get(resourceId) !== resource) throw new Error('Expired resource.')
      member = resource.browserMembers?.get(path)
      if (!member && path !== resource.files.application.path) {
        if (!resource.files.open) throw new Error('No such member.')
        const result = await resource.files.open(path)
        if (this.resources.get(resourceId) !== resource) {
          await result.fileHandle.close()
          throw new Error('Expired resource.')
        }
        return { ...result, application: resource.files.application }
      }
    }
    const previewScope = {
      application: resource.files?.application,
      sandboxedAttachment: resource.sandboxedAttachment,
      introductionDownload: resource.introductionDownload,
      signal: resource.trustedLease?.signal
    }

    const memory =
      member?.data ??
      resource.browserData ??
      (resource.draftFrame ? htmlDraftFrameDocument : resource.imagePreview?.data)
    if (memory) {
      let data: Buffer | undefined = memory
      const size = data.byteLength
      const releaseRead = this.retainResourceRead(resource)
      return {
        ...previewScope,
        fileHandle: {
          read: async (buffer, offset, length, position) => {
            previewScope.signal?.throwIfAborted()
            if (!data) throw new Error('Managed preview reader is closed.')
            const bytes = data.subarray(position, position + length)
            buffer.set(bytes, offset)
            return { bytesRead: bytes.byteLength }
          },
          close: async () => {
            data = undefined
            await releaseRead()
          }
        },
        mimeType: member?.mime ?? resource.mimeType,
        size,
        verifyUnchanged: async () => previewScope.signal?.throwIfAborted()
      }
    }
    if (resource.trustedLease) {
      const releaseRead = this.retainResourceRead(resource)
      return {
        ...previewScope,
        fileHandle: {
          read: (buffer, offset, length, position) =>
            resource.trustedLease!.read(buffer, offset, length, position),
          // Each admitted response pins the shared lease until completion or cancellation.
          close: releaseRead
        },
        mimeType: resource.mimeType,
        size: resource.size,
        verifyUnchanged: () => resource.trustedLease!.verifyUnchanged()
      }
    }

    if (!resource.filePath) throw new Error('Managed preview file is unavailable.')
    if (!resource.strictSnapshot && !resource.strictObservation) {
      return { filePath: resource.filePath, mimeType: resource.mimeType }
    }

    // Open first and fstat the same handle that will be streamed. Holding the handle pins the
    // admitted inode while the protocol caps the response to the approved byte count.
    const releaseRead = this.retainResourceRead(resource)
    let fileHandle: Awaited<ReturnType<typeof open>>
    try {
      fileHandle = await open(resource.filePath, 'r')
    } catch (error) {
      await releaseRead()
      throw error
    }
    const pinnedHandle = {
      read: fileHandle.read.bind(fileHandle),
      close: async (): Promise<void> => {
        try {
          await fileHandle.close()
        } finally {
          await releaseRead()
        }
      }
    }
    try {
      const observation = resource.strictObservation
      if (observation) {
        const fileStat = await fileHandle.stat({ bigint: true })
        if (
          !fileStat.isFile() ||
          fileStat.size > observation.maxBytes ||
          !sameFileObservation(observeFile(fileStat), observation)
        ) {
          this.revokeResource(resourceId, resource.ownerId)
          throw new FileObservationMismatchError(
            'Verified Reviewer artifact changed after preview admission.'
          )
        }
        const verifyUnchanged = async (): Promise<void> => {
          const finalStat = await fileHandle.stat({ bigint: true })
          if (
            !finalStat.isFile() ||
            finalStat.size > observation.maxBytes ||
            !sameFileObservation(observeFile(finalStat), observation)
          ) {
            this.revokeResource(resourceId, resource.ownerId)
            throw new FileObservationMismatchError(
              'Verified Reviewer artifact changed during protocol streaming.'
            )
          }
        }
        return {
          fileHandle: pinnedHandle,
          mimeType: resource.mimeType,
          size: resource.size,
          verifyUnchanged
        }
      }

      const strictSnapshot = resource.strictSnapshot!
      const fileStat = await fileHandle.stat({ bigint: true })
      if (
        !fileStat.isFile() ||
        fileStat.size !== BigInt(resource.size) ||
        fileStat.mtimeNs !== strictSnapshot.mtimeNs ||
        fileStat.dev !== strictSnapshot.dev ||
        fileStat.ino !== strictSnapshot.ino
      ) {
        this.revokeResource(resourceId, resource.ownerId)
        throw new Error('Managed preview file changed after capability creation.')
      }

      const verifyUnchanged = async (): Promise<void> => {
        const finalStat = await fileHandle.stat({ bigint: true })
        if (
          !finalStat.isFile() ||
          finalStat.size !== BigInt(resource.size) ||
          finalStat.mtimeNs !== strictSnapshot.mtimeNs ||
          finalStat.dev !== strictSnapshot.dev ||
          finalStat.ino !== strictSnapshot.ino
        ) {
          this.revokeResource(resourceId, resource.ownerId)
          throw new Error('Managed preview file changed during protocol streaming.')
        }
      }

      return {
        ...previewScope,
        ...(resource.sceneFilmPlayer && { sceneFilmPlayer: true as const }),
        fileHandle: pinnedHandle,
        mimeType: resource.mimeType,
        size: resource.size,
        verifyUnchanged
      }
    } catch (error) {
      await pinnedHandle.close()
      throw error
    }
  }

  private revokeResource(resourceId: string, ownerId: number): void {
    const resource = this.resources.get(resourceId)
    this.resources.delete(resourceId)
    resource?.detachRevocation?.()
    if (resource && !resource.activeReaders) {
      resource.releasePath?.()
      resource.releasePath = undefined
      resource.imagePreview?.release()
      resource.imagePreview = undefined
      void resource.trustedLease?.close().catch(() => undefined)
    }
    this.releasedOwners.set(resourceId, ownerId)
    while (this.releasedOwners.size > MAX_RELEASED_RESOURCE_TOMBSTONES) {
      const oldestResourceId = this.releasedOwners.keys().next().value
      if (oldestResourceId === undefined) break
      this.releasedOwners.delete(oldestResourceId)
    }
  }

  private retainResourceRead(resource: ResourceEntry): () => Promise<void> {
    resource.activeReaders = (resource.activeReaders ?? 0) + 1
    let released = false
    return async () => {
      if (released) return
      released = true
      resource.activeReaders! -= 1
      // Revocation removes access immediately; only already-admitted reads may finish.
      if (!resource.activeReaders && this.resources.get(resource.id) !== resource) {
        resource.releasePath?.()
        resource.releasePath = undefined
        resource.imagePreview?.release()
        resource.imagePreview = undefined
        await resource.trustedLease?.close().catch(() => undefined)
      }
    }
  }

  private getOwnedResource(ownerId: number, resourceId: string): ResourceEntry {
    const resource = this.resources.get(resourceId)

    if (!resource || resource.ownerId !== ownerId) {
      throw new Error('Managed preview resource is not available.')
    }

    return resource
  }

  private openTrustedLease(
    request: AcquireManagedPreviewRequest,
    ownerId?: number
  ): Promise<ManagedPreviewTrustedLease | undefined> {
    if (request.source === 'packageAttachment') {
      if (!this.options.openPackageAttachment)
        return Promise.reject(new Error('Package attachment preview is unavailable.'))
      return this.options.openPackageAttachment(request)
    }
    if (request.source === 'caseAttachment') {
      if (
        ownerId === undefined ||
        !this.options.openCaseAttachment ||
        request.projectId !== undefined ||
        request.sessionId !== undefined
      )
        return Promise.reject(new Error('Case attachment preview is unavailable.'))
      return this.options.openCaseAttachment(ownerId, request.path)
    }
    if (request.source === 'literature') {
      if (!this.options.openLiterature)
        return Promise.reject(new Error('Literature preview lease is not configured.'))
      return this.options.openLiterature(request.path)
    }
    if (request.source === 'staged-edit') {
      if (!this.options.openStagedEdit) {
        return Promise.reject(new Error('Staged edit preview lease is not configured.'))
      }
      return this.options.openStagedEdit(request.path)
    }
    if (request.source === 'compute-output') {
      if (!this.options.openComputeOutput)
        return Promise.reject(new Error('Compute output preview is unavailable.'))
      return this.options.openComputeOutput(request)
    }
    if (request.source === 'notebook-input') {
      if (!this.options.openNotebookInput) {
        return Promise.reject(new Error('Notebook input preview lease is not configured.'))
      }
      return this.options.openNotebookInput(request)
    }
    if (request.source !== 'artifact' && request.source !== 'upload') {
      return Promise.resolve(undefined)
    }
    const projectId = request.projectId
    const fileId = request.fileId
    if (!projectId?.trim() || !fileId?.trim()) {
      return Promise.reject(new Error('Managed preview requires a logical identity.'))
    }
    if (request.versionId) {
      const versionId = request.versionId
      const openManagedFileVersion = this.options.openManagedFileVersion
      if (!openManagedFileVersion) {
        return Promise.reject(new Error('Managed preview Version lease is not configured.'))
      }
      return waitForManagedFilePublication(() =>
        openManagedFileVersion(request.source, {
          projectId,
          fileId,
          versionId,
          ...(request.source === 'artifact' &&
          request.purpose !== 'download' &&
          request.imagePreview &&
          request.imageGenerationSessionId
            ? { imageGenerationSessionId: request.imageGenerationSessionId }
            : {})
        })
      )
    }
    const openLatestManagedFile = this.options.openLatestManagedFile
    if (!openLatestManagedFile) {
      return Promise.reject(new Error('Managed preview Version lease is not configured.'))
    }
    return waitForManagedFilePublication(() =>
      openLatestManagedFile(request.source, {
        projectId,
        fileId
      })
    )
  }
}

export {
  MANAGED_PREVIEW_SCHEME,
  ManagedPreviewResources,
  MAX_PREVIEW_RANGE_BYTES,
  PREVIEW_SCHEME,
  readExactRange
}
export type {
  AcquireManagedPreviewOptions,
  LocalPreviewFile,
  ManagedPreviewResourceSnapshot,
  ManagedPreviewResourcesOptions,
  ManagedPreviewTrustedLease,
  PreviewProtocolResource
}
