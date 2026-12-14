import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5'
import { parsePackageNoteDestination } from '../../../../shared/package-attachment'
import {
  introductionImageIdentity,
  PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'

type ImagePart = { blob: Blob; destination: string }
const INITIAL_NODE_LIMIT = 10_000

// Preserve the author's original HTML, including its doctype and script text. Substitute only
// package image src attributes, before the browser's preload scanner sees the document.
export async function introductionDocumentParts(
  content: string,
  resolveImage: ResolvePackageIntroductionImage,
  signal: AbortSignal,
  images = new PackageIntroductionImages()
): Promise<(string | ImagePart)[]> {
  signal.throwIfAborted()
  // Bound parse5 allocations before traversing the tree. Text and document nodes are counted
  // separately during traversal because parse5 can merge them without allocating a node.
  let allocated = 0
  const countAllocation = (): void => {
    if (++allocated > INITIAL_NODE_LIMIT) throw new Error('Introduction document is too complex.')
  }
  const document = parse(content, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(tagName, namespace, attributes) {
        countAllocation()
        return defaultTreeAdapter.createElement(tagName, namespace, attributes)
      },
      createCommentNode(data) {
        countAllocation()
        return defaultTreeAdapter.createCommentNode(data)
      }
    }
  })
  const nodes: DefaultTreeAdapterTypes.Node[] = [document]
  const sources: { startOffset: number; endOffset: number; destination?: string }[] = []
  let visited = 0
  while (nodes.length) {
    if (++visited > INITIAL_NODE_LIMIT) throw new Error('Introduction document is too complex.')
    const node = nodes.pop()!
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i])
    }
    if (!defaultTreeAdapter.isElementNode(node) || node.tagName !== 'img') continue
    const src = node.attrs.find((attr) => attr.name === 'src')?.value
    const attributes = node.sourceCodeLocation?.attrs
    if (attributes?.src && src && parsePackageNoteDestination(src)) {
      sources.push({ ...attributes.src, destination: src })
      // A high-DPI display would otherwise prefer an unverified candidate over the package image.
      if (attributes.srcset) sources.push(attributes.srcset)
    }
  }
  // The HTML parser may reorder nodes inside malformed tables; offsets refer to the source.
  sources.sort((a, b) => a.startOffset - b.startOffset)
  const parts: (string | ImagePart)[] = []
  const byDestination = new Map<string, ImagePart | undefined>()
  const byIdentity = new Map<ReturnType<typeof introductionImageIdentity>, ImagePart | undefined>()
  const releases: Array<() => void> = []
  const releaseImages = (): void => {
    for (const release of releases) release()
  }
  signal.addEventListener('abort', releaseImages, { once: true })
  try {
    let offset = 0
    for (const { startOffset, endOffset, destination } of sources) {
      signal.throwIfAborted()
      parts.push(content.slice(offset, startOffset))
      offset = endOffset
      if (!destination) continue
      if (!byDestination.has(destination)) {
        const image = resolveImage(destination)
        let part: ImagePart | undefined
        if (image) {
          const identity = introductionImageIdentity(image)
          if (!byIdentity.has(identity)) {
            const lease = images.retain(image)
            if (lease) {
              releases.push(lease.release)
              const blob = await lease.blob
              signal.throwIfAborted()
              if (blob) part = { blob, destination }
            }
            byIdentity.set(identity, part)
          }
          part = byIdentity.get(identity)
        }
        byDestination.set(destination, part)
      }
      const part = byDestination.get(destination)
      if (part) parts.push(part)
    }
    parts.push(content.slice(offset))
    return parts
  } finally {
    signal.removeEventListener('abort', releaseImages)
    releaseImages()
  }
}
