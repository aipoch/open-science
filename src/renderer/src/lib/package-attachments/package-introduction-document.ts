import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5'
import { parsePackageNoteDestination } from '../../../../shared/package-attachment'
import type {
  PackageIntroductionImageSource,
  ResolvePackageIntroductionImage
} from '@/pages/workspace/previews/PackageIntroductionImage'
import {
  INTRODUCTION_IMAGE_COUNT_LIMIT,
  INTRODUCTION_IMAGE_MAX_BYTES,
  INTRODUCTION_IMAGE_TOTAL_BYTES,
  isPackageIntroductionRasterMime
} from './package-introduction-content'

type ImagePart = { blob: Blob; destination: string }

export type ImageIdentity = string | File
export type HtmlImages = Map<ImageIdentity, { image: PackageIntroductionImageSource; size: number }>

// Both HTML readers account for a verified file once, even when several paths resolve to it.
export function createIntroductionImages(resolveImage?: ResolvePackageIntroductionImage): {
  images: HtmlImages
  resolveImageIdentity: (source: string) => ImageIdentity | undefined
} {
  const images: HtmlImages = new Map()
  const sources = new Map<string, ImageIdentity | undefined>()
  let totalImageBytes = 0
  function resolveImageIdentity(source: string): ImageIdentity | undefined {
    if (sources.has(source)) return sources.get(source)
    const image = resolveImage?.(source)
    let identity: ImageIdentity | undefined
    if (
      image &&
      (image.mimeType === undefined || isPackageIntroductionRasterMime(image.mimeType))
    ) {
      const key = 'file' in image ? image.file : image.path
      const size = 'file' in image ? image.file.size : (image.size ?? INTRODUCTION_IMAGE_MAX_BYTES)
      if (images.has(key)) identity = key
      else if (
        Number.isSafeInteger(size) &&
        size > 0 &&
        size <= INTRODUCTION_IMAGE_MAX_BYTES &&
        images.size < INTRODUCTION_IMAGE_COUNT_LIMIT &&
        totalImageBytes + size <= INTRODUCTION_IMAGE_TOTAL_BYTES
      ) {
        identity = key
        totalImageBytes += size
        images.set(key, { image, size })
      }
    }
    sources.set(source, identity)
    return identity
  }

  return { images, resolveImageIdentity }
}

// Preserve the author's original HTML, including its doctype and script text. Substitute only
// package image src attributes, before the browser's preload scanner sees the document.
export async function introductionDocumentParts(
  content: string,
  resolveImage: ResolvePackageIntroductionImage,
  readImage: (image: PackageIntroductionImageSource) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<(string | ImagePart)[]> {
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(content, { sourceCodeLocationInfo: true })]
  const sources: { startOffset: number; endOffset: number; destination: string }[] = []
  let visited = 0
  while (nodes.length) {
    if (++visited > 10_000) throw new Error('Introduction document is too complex.')
    const node = nodes.pop()!
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i])
    }
    if (!defaultTreeAdapter.isElementNode(node) || node.tagName !== 'img') continue
    const src = node.attrs.find((attr) => attr.name === 'src')?.value
    const location = node.sourceCodeLocation?.attrs?.src
    if (location && src && parsePackageNoteDestination(src))
      sources.push({
        startOffset: location.startOffset,
        endOffset: location.endOffset,
        destination: src
      })
  }
  // The HTML parser may reorder nodes inside malformed tables; offsets refer to the source.
  sources.sort((a, b) => a.startOffset - b.startOffset)
  const parts: (string | ImagePart)[] = []
  const { images, resolveImageIdentity } = createIntroductionImages(resolveImage)
  const cached = new Map<ImageIdentity, ImagePart | undefined>()
  let offset = 0
  for (const source of sources) {
    signal.throwIfAborted()
    parts.push(content.slice(offset, source.startOffset))
    const key = resolveImageIdentity(source.destination)
    if (key !== undefined) {
      if (!cached.has(key)) {
        const { image, size } = images.get(key)!
        const blob = await readImage(image)
        cached.set(
          key,
          blob && blob.size <= size ? { blob, destination: source.destination } : undefined
        )
      }
      const part = cached.get(key)
      if (part) parts.push(part)
    }
    offset = source.endOffset
  }
  parts.push(content.slice(offset))
  return parts
}
