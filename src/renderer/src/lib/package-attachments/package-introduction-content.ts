import type {
  AcquireManagedPreviewRequest,
  ManagedPreviewResource
} from '../../../../shared/preview-resources'
import { imageAttachmentMimeType } from '../../../../shared/uploads'
import type { ArtifactPreviewResult } from '../../../../shared/artifacts'
import {
  formatPackageNoteLink,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  type PackageIntroductionFormat
} from '../../../../shared/package-attachment'

export { PACKAGE_INTRODUCTION_HTML_MAX_BYTES } from '../../../../shared/package-attachment'

// Runtime guards for renderer-owned image sources. They are deliberately separate from the
// product-facing introduction budget, which no longer limits image count or aggregate bytes.
const MAX_RASTER_BYTES = 64 * 1024 * 1024
export const INTRODUCTION_IMAGE_ACTIVE_BYTES = 128 * 1024 * 1024
export const INTRODUCTION_IMAGE_MAX_CONCURRENT_READS = 4
const imageByteLimits = new Map([
  ['image/png', MAX_RASTER_BYTES],
  ['image/jpeg', MAX_RASTER_BYTES],
  ['image/gif', MAX_RASTER_BYTES],
  ['image/webp', MAX_RASTER_BYTES],
  // Managed previews do not check AVIF pixel dimensions. Keep its previous inline limit.
  ['image/avif', 8 * 1024 * 1024]
])
export function canPreviewIntroductionImage(mime: string, size: number): boolean {
  return Number.isSafeInteger(size) && size > 0 && size <= (imageByteLimits.get(mime) ?? 0)
}

export function introductionImageMimeType(
  name: string,
  size: number,
  storedMime?: string
): string | undefined {
  const mime = imageAttachmentMimeType(name, storedMime)
  return mime && canPreviewIntroductionImage(mime, size) ? mime : undefined
}

// Keep the frame or download capability alive for its consumer, including late acquisitions.
export async function acquireIntroductionResource(
  request: AcquireManagedPreviewRequest,
  signal: AbortSignal
): Promise<ManagedPreviewResource> {
  const api = window.api.previewResources
  const resource = await api.acquire(request)
  const release = (): void => {
    void api.release({ resourceId: resource.id }).catch(() => undefined)
  }
  if (signal.aborted) release()
  else signal.addEventListener('abort', release, { once: true })
  signal.throwIfAborted()
  return resource
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function formatAttachmentInsertion(
  format: PackageIntroductionFormat,
  option: { name: string; kind: 'link' | 'image'; destination: string }
): string {
  if (format === 'md') {
    const link = formatPackageNoteLink(option.name, option.destination)
    return option.kind === 'image' ? '!' + link : link
  }
  const name = escapeHtml(option.name)
  const destination = escapeHtml(option.destination)
  return option.kind === 'image'
    ? `<img src="${destination}" alt="${name}">`
    : `<a href="${destination}">${name}</a>`
}

export function decodeIntroduction(preview?: ArtifactPreviewResult): string | undefined {
  if (
    !preview ||
    preview.encoding !== 'base64' ||
    preview.truncated ||
    !Number.isSafeInteger(preview.size) ||
    preview.size < 0 ||
    preview.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES ||
    preview.content.length !== Math.ceil(preview.size / 3) * 4
  )
    return undefined

  try {
    const binary = atob(preview.content)
    if (binary.length !== preview.size) return undefined
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}

export function openPackageIntroductionAnchor(link: HTMLElement, destination: string): void {
  let id: string
  try {
    id = decodeURIComponent(destination.slice(1))
  } catch {
    return
  }
  const introduction = link.closest('[data-package-introduction]')
  const target = Array.from(
    introduction?.querySelectorAll<HTMLElement>('[id],h1,h2,h3,h4,h5,h6') ?? []
  ).find((element) => {
    if (element.id) return element.id === id || element.id === 'user-content-' + id
    return (
      element.textContent
        ?.trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '')
        .replace(/\s+/g, '-') === id
    )
  })
  target?.scrollIntoView?.({ block: 'nearest' })
  if (target) {
    target.tabIndex = -1
    target.focus({ preventScroll: true })
  }
}

export async function readIntroductionRasterBlob(
  { id, size, mimeType }: { id: string; size: number; mimeType: string },
  signal: AbortSignal,
  reserve: (bytes: number) => boolean
): Promise<Blob | 'wait'> {
  if (!canPreviewIntroductionImage(mimeType, size))
    throw new Error('Invalid introduction image preview.')
  if (!reserve(size)) return 'wait'
  const PREVIEW_READ_CHUNK_BYTES = 1024 * 1024
  const bytes = new Uint8Array(size)
  for (let begin = 0; begin < size; begin += PREVIEW_READ_CHUNK_BYTES) {
    signal.throwIfAborted()
    const end = Math.min(begin + PREVIEW_READ_CHUNK_BYTES, size)
    const range = await window.api.previewResources.readRange({ resourceId: id, begin, end })
    signal.throwIfAborted()
    if (range.begin !== begin || range.end !== end || range.total !== size)
      throw new Error('Inline image preview returned an unexpected range.')
    // Local Web serializes the typed array as indexed JSON values.
    const count =
      range.data instanceof Uint8Array ? range.data.length : Object.keys(range.data).length
    if (count !== end - begin) throw new Error('Inline image preview returned an incomplete range.')
    for (let index = 0; index < count; index++) bytes[begin + index] = range.data[index]
  }
  return new Blob([bytes], { type: mimeType })
}
