import {
  defaultTreeAdapter,
  Parser,
  Tokenizer,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  type Token
} from 'parse5'
import { parsePackageNoteDestination } from '../../../../shared/package-attachment'
import {
  introductionImageIdentity,
  PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'

type ImagePart = { blob: Blob; destination: string }
const INITIAL_NODE_LIMIT = 10_000

class IntroductionTokenizer extends Tokenizer {
  protected override _appendCharToCurrentCharacterToken(
    type: Token.CharacterToken['type'],
    chars: string
  ): void {
    // parse5 7.3 appends to the same token here without advancing its parser state. Keep
    // the first two characters for the tree builder's single leading newline check.
    const token = this.currentCharacterToken
    if (token?.type === type && token.chars.length >= 2) return
    super._appendCharToCurrentCharacterToken(type, chars)
  }
}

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
  const parser = new Parser<DefaultTreeAdapterMap>({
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
      },
      // Keep text nodes and their merge rules for the traversal limit. Output uses source slices.
      insertText(parent) {
        defaultTreeAdapter.insertText(parent, '')
      },
      insertTextBefore(parent, _text, reference) {
        defaultTreeAdapter.insertTextBefore(parent, '', reference)
      }
    }
  })
  parser.tokenizer = new IntroductionTokenizer(parser.options, parser)
  parser.tokenizer.write(content, true)
  const nodes: DefaultTreeAdapterTypes.Node[] = [parser.document]
  const sources: { startOffset: number; endOffset: number; destination?: string }[] = []
  let visited = 0
  while (nodes.length) {
    if (++visited > INITIAL_NODE_LIMIT) throw new Error('Introduction document is too complex.')
    const node = nodes.pop()!
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i])
    }
    if (!defaultTreeAdapter.isElementNode(node) || node.tagName !== 'img') continue
    const src = node.attrs.find((attr) => attr.name === 'src')?.value.trim()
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
      const image = resolveImage(destination)
      if (!image) continue
      const identity = introductionImageIdentity(image)
      if (!byIdentity.has(identity)) {
        const lease = images.retain(image)
        if (lease) releases.push(lease.release)
        const blob = await lease?.blob
        signal.throwIfAborted()
        byIdentity.set(identity, blob ? { blob, destination } : undefined)
      }
      const part = byIdentity.get(identity)
      if (part) parts.push(part)
    }
    parts.push(content.slice(offset))
    return parts
  } finally {
    signal.removeEventListener('abort', releaseImages)
    releaseImages()
  }
}
