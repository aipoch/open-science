import { MAX_PREVIEW_BYTES, type ArtifactPreviewResult } from '../../../../shared/artifacts'
import {
  getPackageIntroduction,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import {
  INTRODUCTION_ASSET_READ_CONCURRENCY,
  introductionAssetMime,
  validIntroductionAsset
} from '../../../../shared/introduction-assets'
import type { IntroductionAsset } from '../../../../shared/introduction-runtime'
import { INTRODUCTION_PREVIEW_ACTIVE_BYTES } from './package-introduction-content'

export { INTRODUCTION_ASSET_READ_CONCURRENCY }
export type DirectorySource = {
  scope: { projectId: string; sessionId: string } | { requestId: string }
  attachmentId: string
  expectedRevision?: number
  expectedSha256: string
}
export type IntroductionAssetSource = { path: string; mimeType: string } & (
  { size: number; file: File } | (DirectorySource & { size?: number })
)
export type IntroductionSources = readonly IntroductionAssetSource[] | DirectorySource
export function introductionSource(
  index: PackageAttachmentIndex,
  requestId?: string
): DirectorySource | undefined {
  const entry = getPackageIntroduction(index)
  if (!entry) return
  return {
    attachmentId: entry.id,
    expectedSha256: entry.sha256,
    scope: requestId ? { requestId } : { projectId: index.projectId, sessionId: index.sessionId },
    ...(!requestId && { expectedRevision: index.revision })
  }
}
export function directoryAsset(source: DirectorySource, path: string): IntroductionAssetSource {
  const mimeType = introductionAssetMime(path)
  if (!mimeType || !validIntroductionAsset(path))
    throw new Error('Invalid introduction asset path.')
  return { ...source, path, mimeType }
}
export type IntroductionAssetReader = (path: string, signal: AbortSignal) => Promise<Blob>

// One reader per frame. Both initial dependencies and script requests can stay alive
// in the guest until it closes, so only failed reads return their reservation.
export function directoryReader(source?: IntroductionSources): IntroductionAssetReader | undefined {
  if (!source) return
  const files = 'scope' in source ? undefined : new Map(source.map((asset) => [asset.path, asset]))
  let remaining = INTRODUCTION_PREVIEW_ACTIVE_BYTES
  return async (path, signal) => {
    const asset = 'scope' in source ? directoryAsset(source, path) : files?.get(path)
    if (!asset) throw new Error('Unavailable introduction dependency: ' + path)
    if (!remaining) throw new Error('Introduction preview budget exceeded.')
    let reserved = 0
    const reserve = (bytes: number): void => {
      if (bytes > remaining) throw new Error('Introduction preview budget exceeded.')
      remaining -= bytes
      reserved = bytes
    }
    try {
      return (await readIntroductionAsset(asset, signal, MAX_PREVIEW_BYTES, reserve)).blob
    } catch (error) {
      remaining += reserved
      throw error
    }
  }
}

export async function readIntroductionAsset(
  asset: IntroductionAssetSource,
  signal: AbortSignal,
  maxBytes: number,
  reserve?: (bytes: number) => void
): Promise<IntroductionAsset> {
  signal.throwIfAborted()
  const { path, mimeType } = asset
  if (introductionAssetMime(path) !== mimeType)
    throw new Error('Unexpected introduction asset type.')
  // Bound the whole preview independently of the IPC page size, including local drafts.
  if (asset.size !== undefined && asset.size > maxBytes)
    throw new Error('Introduction asset too large.')
  if ('file' in asset) {
    if (asset.file.size !== asset.size) throw new Error('Unexpected introduction asset size.')
    reserve?.(asset.file.size)
    return { path, mimeType, blob: asset.file.slice(0, asset.size, mimeType) }
  }
  const request = {
    attachmentId: asset.attachmentId,
    expectedSha256: asset.expectedSha256,
    relativePath: path,
    encoding: 'base64' as const,
    maxBytes: 8 * 1024 ** 2
  }
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = asset.size
  let offset = 0
  do {
    const result: ArtifactPreviewResult =
      'requestId' in asset.scope
        ? await window.api.caseAttachments.read({ ...asset.scope, ...request, offset })
        : await window.api.packageAttachments.read({
            ...asset.scope,
            ...request,
            offset,
            expectedRevision: asset.expectedRevision
          })
    signal.throwIfAborted()
    size ??= result.size
    if (size > maxBytes) throw new Error('Introduction asset too large.')
    const end = result.truncated ? result.nextOffset : result.size
    if (
      !Number.isSafeInteger(size) ||
      !end ||
      end <= offset ||
      end > size ||
      size !== result.size ||
      result.encoding !== 'base64' ||
      (result.offset ?? 0) !== offset ||
      (result.truncated && end === size) ||
      result.content.length !== Math.ceil((end - offset) / 3) * 4
    )
      throw new Error('Incomplete introduction asset.')
    if (offset === 0) reserve?.(size)
    const binary = atob(result.content)
    if (binary.length !== end - offset) throw new Error('Unexpected introduction asset size.')
    chunks.push(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
    offset = end
  } while (offset < size)
  return { path, mimeType, blob: new Blob(chunks, { type: mimeType }) }
}
