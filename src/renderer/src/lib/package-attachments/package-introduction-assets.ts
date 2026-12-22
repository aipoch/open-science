import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes } from 'mdast'
import {
  getPackageIntroduction,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import {
  INTRODUCTION_ASSET_READ_CONCURRENCY,
  introductionAssetMime,
  validIntroductionAssets
} from '../../../../shared/introduction-assets'
import {
  introductionAssetPath,
  prepareIntroduction,
  prepareIntroductionImage,
  type IntroductionAsset
} from '../../../../shared/introduction-runtime'

export { INTRODUCTION_ASSET_READ_CONCURRENCY }
export type DirectorySource = {
  scope: { projectId: string; sessionId: string } | { requestId: string }
  attachmentId: string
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
    scope: requestId ? { requestId } : { projectId: index.projectId, sessionId: index.sessionId }
  }
}
export function directoryAsset(source: DirectorySource, path: string): IntroductionAssetSource {
  const mimeType = introductionAssetMime(path)
  if (!mimeType || !validIntroductionAssets([{ path, size: 1 }], 'html'))
    throw new Error('Invalid introduction asset path.')
  return { ...source, path, mimeType }
}
export function directoryReader(
  source?: IntroductionSources
): ((path: string, signal: AbortSignal) => Promise<Blob>) | undefined {
  if (!source || !('scope' in source)) return
  return async (path: string, signal: AbortSignal) =>
    (await readIntroductionAsset(directoryAsset(source, path), signal)).blob
}
export async function readIntroductionAsset(
  asset: IntroductionAssetSource,
  signal: AbortSignal
): Promise<IntroductionAsset> {
  signal.throwIfAborted()
  const { path, mimeType } = asset
  if (introductionAssetMime(path) !== mimeType)
    throw new Error('Unexpected introduction asset type.')
  if ('file' in asset) {
    if (asset.file.size !== asset.size) throw new Error('Unexpected introduction asset size.')
    return { path, mimeType, blob: asset.file.slice(0, asset.size, mimeType) }
  }
  const request = {
    attachmentId: asset.attachmentId,
    expectedSha256: asset.expectedSha256,
    relativePath: path,
    encoding: 'base64' as const,
    maxBytes: 8 * 1024 ** 2
  }
  const result =
    'requestId' in asset.scope
      ? await window.api.caseAttachments.read({ ...asset.scope, ...request })
      : await window.api.packageAttachments.read({ ...asset.scope, ...request })
  signal.throwIfAborted()
  const { size } = result
  if (
    !size ||
    result.truncated ||
    result.encoding !== 'base64' ||
    result.content.length !== Math.ceil(size / 3) * 4
  )
    throw new Error('Incomplete introduction asset.')
  const binary = atob(result.content)
  if (binary.length !== size) throw new Error('Unexpected introduction asset size.')
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = binary.charCodeAt(i)
  return { path, mimeType, blob: new Blob([bytes], { type: mimeType }) }
}

export async function readIntroductionAssets(
  assets: readonly IntroductionAssetSource[],
  signal: AbortSignal
): Promise<IntroductionAsset[]> {
  if (
    !validIntroductionAssets(
      assets.map(({ path, size }) => ({ path, size: size ?? 1 })),
      'html'
    )
  )
    throw new Error('Invalid introduction assets.')
  const data = new Array<IntroductionAsset>(assets.length)
  let next = 0
  let failed = false
  let firstError: unknown
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = next++
      if (index >= assets.length) return
      try {
        data[index] = await readIntroductionAsset(assets[index], signal)
      } catch (error) {
        failed = true
        firstError = error
        return
      }
    }
  }
  const workerCount = Math.min(INTRODUCTION_ASSET_READ_CONCURRENCY, assets.length)
  await Promise.all(Array.from({ length: workerCount }, worker))
  if (failed) throw firstError
  signal.throwIfAborted()
  return data
}

export async function validateIntroductionContent(
  content: string,
  format: 'md' | 'html',
  assets: readonly IntroductionAssetSource[],
  signal: AbortSignal
): Promise<void> {
  const data = await readIntroductionAssets(assets, signal)
  if (format === 'html') {
    await prepareIntroduction(content, {
      assets: data,
      signal,
      businessImage: async () => undefined
    })
    return
  }
  const paths = new Set<string>()
  for (const asset of data) {
    signal.throwIfAborted()
    await prepareIntroductionImage(asset)
    paths.add(asset.path)
  }
  const stack: Nodes[] = [unified().use(remarkParse).parse(content)]
  const definitions = new Map<string, string>()
  const references: string[] = []
  const sources: string[] = []
  while (stack.length) {
    const node = stack.pop()!
    if ('children' in node)
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i])
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url)
    if (node.type === 'imageReference') references.push(node.identifier)
    if (node.type === 'image') sources.push(node.url)
  }
  for (const id of references) sources.push(definitions.get(id) ?? '')
  for (const src of sources) {
    if (/^https?:\/\//i.test(src)) continue
    const target = src.startsWith('./') ? src.slice(2) : src
    if (!target.includes('/') || /^attachment\/[^/]+$/.test(target)) continue
    const path = introductionAssetPath(src)
    if (!path || !paths.has(path))
      throw new Error('Unavailable introduction dependency: ' + src.slice(0, 512))
  }
}
