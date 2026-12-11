import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5'
import { parsePackageNoteDestination } from '../../../../shared/package-attachment'

// Preserve the author's original HTML, including its doctype and script text. Substitute only
// package image src attributes, before the browser's preload scanner sees the document.
export async function introductionDocumentParts(
  content: string,
  readImage: (destination: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<(string | Blob)[]> {
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(content, { sourceCodeLocationInfo: true })]
  const sources: { startOffset: number; endOffset: number; destination: string }[] = []
  while (nodes.length) {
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
  const parts: (string | Blob)[] = []
  const cached = new Map<string, Blob | undefined>()
  let offset = 0
  for (const [i, source] of sources.entries()) {
    signal.throwIfAborted()
    parts.push(content.slice(offset, source.startOffset))
    if (i < 32) {
      if (!cached.has(source.destination))
        cached.set(source.destination, await readImage(source.destination))
      const image = cached.get(source.destination)
      if (image) parts.push(image)
    }
    offset = source.endOffset
  }
  parts.push(content.slice(offset))
  return parts
}
