import { useEffect, useState } from 'react'
import { IMAGE_PREVIEW_BUSY_MESSAGE } from '../../../../../shared/preview-resources'

import type { PreviewFileItem } from '@/stores/preview-workbench-contract'

import { createManagedPreviewRequest } from '@/lib/preview-file-reader'
import { isManagedFilePublicationPendingError } from './preview-errors'
import { createPreviewResourceKey } from './preview-resource-key'
import { usePreviewResourceGeneration } from './usePreviewResourceGeneration'

const MAX_CACHED_IMAGE_BYTES = 64 * 1024 * 1024
const MAX_CACHED_IMAGE_COUNT = 32
const PUBLICATION_RETRY_DELAY_MS = 200
const PUBLICATION_RETRY_LIMIT = 4

type ImageDimensions = { width?: number; height?: number }
type CachedImage = ImageDimensions & { url: string; size: number; managedResourceId?: string }
type CachedImageEntry = {
  key: string
  promise: Promise<CachedImage>
  refs: number
  retained: boolean
  disposed: boolean
  value?: CachedImage
}

type CachedPreviewImageState =
  | { status: 'idle'; url?: undefined; error?: undefined }
  | { status: 'loading'; url?: undefined; error?: undefined }
  | ({ status: 'ready'; url: string; error?: undefined } & ImageDimensions)
  | { status: 'error'; url?: undefined; error: Error }

type PreviewImageItem = { imageGenerationSessionId?: string } & Pick<
  PreviewFileItem,
  'path' | 'source' | 'mimeType' | 'size' | 'mtimeMs'
> &
  Partial<Pick<PreviewFileItem, 'projectId' | 'sessionId' | 'managedFileId' | 'selectedVersionId'>>

const entries = new Map<string, CachedImageEntry>()
let cachedImageBytes = 0

const dispose = (entry: CachedImageEntry): void => {
  if (entry.disposed || entry.refs > 0 || entry.retained) return
  entry.disposed = true
  void entry.promise
    .then(({ url, managedResourceId }) =>
      managedResourceId
        ? window.api.previewResources.release({ resourceId: managedResourceId })
        : URL.revokeObjectURL(url)
    )
    .catch(() => undefined)
}

const evict = (entry: CachedImageEntry): void => {
  if (entries.get(entry.key) === entry) entries.delete(entry.key)
  if (entry.retained && entry.value) cachedImageBytes -= entry.value.size
  entry.retained = false
  dispose(entry)
}

const prune = (): void => {
  while (entries.size > MAX_CACHED_IMAGE_COUNT || cachedImageBytes > MAX_CACHED_IMAGE_BYTES) {
    const candidate = Array.from(entries.values()).find((entry) => entry.refs === 0)
    if (!candidate) return
    evict(candidate)
  }
}

const acquirePreviewResource = async (
  item: PreviewImageItem,
  thumbnail: boolean,
  isNeeded: () => boolean,
  publicationRetries = PUBLICATION_RETRY_LIMIT,
  capacityAttempt = 0
): ReturnType<Window['api']['previewResources']['acquire']> => {
  try {
    return await window.api.previewResources.acquire({
      ...createManagedPreviewRequest(item),
      imagePreview: thumbnail ? 'thumbnail' : true
    })
  } catch (error) {
    if (publicationRetries > 0 && isManagedFilePublicationPendingError(error)) {
      await new Promise<void>((resolve) => setTimeout(resolve, PUBLICATION_RETRY_DELAY_MS))
      if (isNeeded())
        return acquirePreviewResource(
          item,
          thumbnail,
          isNeeded,
          publicationRetries - 1,
          capacityAttempt
        )
    }
    if (
      capacityAttempt < (thumbnail ? 6 : 3) &&
      String(error).includes(IMAGE_PREVIEW_BUSY_MESSAGE)
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, 250 * 2 ** capacityAttempt))
      if (isNeeded())
        return acquirePreviewResource(
          item,
          thumbnail,
          isNeeded,
          publicationRetries,
          capacityAttempt + 1
        )
    }
    throw error
  }
}

const loadImage = async (
  item: PreviewImageItem,
  thumbnail: boolean,
  isNeeded: () => boolean
): Promise<CachedImage> => {
  const resource = await acquirePreviewResource(item, thumbnail, isNeeded)

  const decodedBytes = (resource.width ?? 0) * (resource.height ?? 0) * 4
  const estimatedSize = Math.max(resource.size, decodedBytes)
  const dimensions = { width: resource.width, height: resource.height }
  // Case images belong to the dialog lease and must be revocable when it closes.
  if (item.source === 'caseAttachment' || estimatedSize > MAX_CACHED_IMAGE_BYTES) {
    return { url: resource.url, size: estimatedSize, managedResourceId: resource.id, ...dimensions }
  }

  try {
    // The managed protocol intentionally disables HTTP caching. Copy the decoded source bytes into
    // a renderer-owned Blob URL so Session switches can reuse them without retaining a path-bearing
    // main-process capability.
    const response = await fetch(resource.url, { cache: 'no-store' })
    if (!response.ok)
      throw new Error(`Image preview request failed with status ${response.status}.`)
    const blob = await response.blob()
    return {
      url: URL.createObjectURL(blob),
      size: Math.max(blob.size, decodedBytes),
      ...dimensions
    }
  } finally {
    void window.api.previewResources.release({ resourceId: resource.id }).catch(() => undefined)
  }
}

const acquire = (item: PreviewImageItem, key: string, thumbnail: boolean): CachedImageEntry => {
  const existing = entries.get(key)
  if (existing) {
    existing.refs += 1
    entries.delete(key)
    entries.set(key, existing)
    return existing
  }

  // isNeeded is checked after retry backoff, when the cache entry is already installed.
  const pending = loadImage(item, thumbnail, () => entry.refs > 0)
  const entry: CachedImageEntry = {
    key,
    promise: pending,
    refs: 1,
    retained: true,
    disposed: false
  }
  entry.promise = pending.then(
    (value) => {
      entry.value = value
      if (value.managedResourceId) {
        entry.retained = false
        if (entry.refs === 0) evict(entry)
      } else if (entry.retained) {
        cachedImageBytes += value.size
        prune()
      } else {
        dispose(entry)
      }
      return value
    },
    (error: unknown) => {
      evict(entry)
      throw error
    }
  )
  entries.set(key, entry)
  prune()
  return entry
}

const release = (entry: CachedImageEntry): void => {
  entry.refs = Math.max(0, entry.refs - 1)
  if (entry.refs === 0 && !entry.retained) evict(entry)
  else dispose(entry)
  prune()
}

const invalidate = (key: string): void => {
  const entry = entries.get(key)
  if (entry) evict(entry)
}

const useCachedPreviewImage = (
  item: PreviewImageItem,
  enabled = true,
  invalidateWhenDisabled = false,
  thumbnail = false
): CachedPreviewImageState => {
  const generation = usePreviewResourceGeneration()
  const suffix = thumbnail ? `${generation}:thumbnail` : generation
  const requestKey = `${createPreviewResourceKey(item)}:${suffix}`
  const previewKey =
    item.imageGenerationSessionId && item.selectedVersionId
      ? `${createPreviewResourceKey({ ...item, imageGenerationSessionId: undefined })}:${suffix}`
      : requestKey
  const [result, setResult] = useState<
    | ({ requestKey: string; status: 'ready'; url: string } & ImageDimensions)
    | { requestKey: string; status: 'error'; error: Error }
    | null
  >(null)

  useEffect(() => {
    if (!enabled) {
      if (invalidateWhenDisabled) invalidate(requestKey)
      return
    }

    let disposed = false
    const preview = entries.get(previewKey)?.value
    // A producer-scoped read can reuse an ordinary preview Blob for the same version.
    // Producer-only Blobs stay scoped and live resource handles keep their own lifetime.
    const cacheKey = preview && !preview.managedResourceId ? previewKey : requestKey
    const entry = acquire(
      {
        path: item.path,
        source: item.source,
        mimeType: item.mimeType,
        size: item.size,
        mtimeMs: item.mtimeMs,
        projectId: item.projectId,
        sessionId: item.sessionId,
        managedFileId: item.managedFileId,
        selectedVersionId: item.selectedVersionId,
        imageGenerationSessionId: item.imageGenerationSessionId
      },
      cacheKey,
      thumbnail
    )
    void entry.promise.then(
      ({ url, width, height }) => {
        if (!disposed) setResult({ requestKey, status: 'ready', url, width, height })
      },
      (error: unknown) => {
        if (!disposed) {
          setResult({
            requestKey,
            status: 'error',
            error: error instanceof Error ? error : new Error(String(error))
          })
        }
      }
    )

    return () => {
      disposed = true
      release(entry)
      queueMicrotask(() => {
        setResult((current) => (current?.requestKey === requestKey ? null : current))
      })
    }
  }, [
    enabled,
    invalidateWhenDisabled,
    thumbnail,
    item.mimeType,
    item.managedFileId,
    item.mtimeMs,
    item.path,
    item.projectId,
    item.sessionId,
    item.selectedVersionId,
    item.imageGenerationSessionId,
    item.size,
    item.source,
    previewKey,
    requestKey
  ])

  if (!enabled) return { status: 'idle' }
  if (result?.requestKey !== requestKey) return { status: 'loading' }
  return result
}

export { useCachedPreviewImage }
export type { CachedPreviewImageState }
