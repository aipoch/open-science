// Portable Introduction Runtime v1. Keep the Web copy byte-identical to this source.
// Asset readers verify ownership, size and digest before calling the preprocessor.
import {
  defaultTreeAdapter,
  Parser,
  Tokenizer,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  type Token
} from 'parse5'

export type IntroductionAsset = { path: string; mimeType: string; blob: Blob }
type CssPart = string | { path: string }
type IntroductionAssetPart = {
  asset: string
  blob: Blob
  as: 'src' | 'href' | 'url' | 'image' | 'text' | 'font'
  css?: CssPart[]
  text?: string
}

import { introductionAssetPath } from './introduction-bootstrap'
export { introductionAssetPath } from './introduction-bootstrap'

function unsupported(path: string): never {
  throw new Error(`Unavailable introduction dependency: ${path.slice(0, 512)}`)
}

async function readText(asset: IntroductionAsset): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(await asset.blob.arrayBuffer())
}

// External icons have a deliberately small inert vocabulary. Reject the whole asset on
// active content, references or XML directives rather than interpreting XML as HTML.
export async function prepareIntroductionImage(asset: IntroductionAsset): Promise<Blob> {
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(asset.mimeType))
    return asset.blob.slice(0, asset.blob.size, asset.mimeType)
  if (asset.mimeType !== 'image/svg+xml') unsupported(asset.path)
  const xml = await readText(asset)
  if (/<!DOCTYPE|<\?(?!xml\s)/i.test(xml)) unsupported(asset.path)
  const doc = new DOMParser().parseFromString(xml, 'image/svg+xml')
  const root = doc.documentElement
  if (root.localName !== 'svg' || doc.getElementsByTagName('*').length > 10000)
    unsupported(asset.path)
  for (const node of Array.from(doc.getElementsByTagName('*'))) {
    if (
      node.namespaceURI !== 'http://www.w3.org/2000/svg' ||
      !/^(svg|g|path|title|desc|rect|circle|ellipse|line|polyline|polygon|defs|linearGradient|radialGradient|stop|clipPath)$/.test(
        node.localName
      )
    )
      unsupported(asset.path)
    for (const attr of Array.from(node.attributes)) {
      if (
        !/^(xmlns|id|version|viewBox|width|height|x|y|d|points|r|rx|ry|cx|cy|x[12]|y[12]|fill|stroke|opacity|transform|offset|gradientUnits|gradientTransform|preserveAspectRatio|clip-path|clip-rule|fill-rule|fill-opacity|stroke-(width|linecap|linejoin|miterlimit|dasharray|dashoffset|opacity)|stop-(color|opacity))$/.test(
          attr.name
        ) ||
        (/[\\(/]/.test(attr.value) &&
          attr.name !== 'xmlns' &&
          !/^url\(#[\w-]+\)$|^(?:matrix|translate|scale|rotate|skewX|skewY|rgba?|hsla?)\([0-9., %eE+-]+\)$/.test(
            attr.value
          ))
      )
        unsupported(asset.path)
    }
  }
  return new Blob([new XMLSerializer().serializeToString(root)], { type: asset.mimeType })
}

// Tokenize just the supported CSS dependency grammar. Strings and comments are opaque.
// Escaped identifiers, @import and image-set must be bundled by the author first.
function cssParts(
  css: string,
  source: string,
  assets: Map<string, IntroductionAsset>,
  count: () => void
): CssPart[] {
  const parts: CssPart[] = []
  const token = /\/\*|"|'|\\|@?[-\w\u0080-\uFFFF]+/g
  const url = /\s*(?:"([^"\r\n\\]*)"|'([^'\r\n\\]*)'|([^\s"'()\\]+))\s*\)/y
  let offset = 0
  for (let match = token.exec(css); match; match = token.exec(css)) {
    const value = match[0]
    if (value === '/*') {
      const end = css.indexOf('*/', token.lastIndex)
      if (end < 0) break
      token.lastIndex = end + 2
    } else if (value === '"' || value === "'") {
      let i = token.lastIndex
      for (; i < css.length; i++) {
        if (css[i] === '\\') i++
        else if (css[i] === value || /[\r\n\f]/.test(css[i])) break
      }
      token.lastIndex = i + 1
    } else if (value === '\\' || /^@import$|^(?:-webkit-)?image-set$/i.test(value)) {
      unsupported(source)
    } else if (/^url$/i.test(value) && css[token.lastIndex] === '(') {
      url.lastIndex = token.lastIndex + 1
      const ref = url.exec(css)
      if (!ref) unsupported(source)
      token.lastIndex = url.lastIndex
      const src = ref[1] ?? ref[2] ?? ref[3]
      if (src.startsWith('#') || /^data:/i.test(src)) continue
      const path = introductionAssetPath(src, source)
      if (!path || !/^(image\/|font\/woff2$)/.test(assets.get(path)?.mimeType ?? ''))
        unsupported(src)
      count()
      parts.push(css.slice(offset, match.index), { path })
      offset = token.lastIndex
    }
  }
  parts.push(css.slice(offset))
  return parts
}

class IntroductionTokenizer extends Tokenizer {
  protected override _appendCharToCurrentCharacterToken(
    type: Token.CharacterToken['type'],
    chars: string
  ): void {
    // parse5 7.3 coalesces runs. Only the leading newline check needs their text.
    const token = this.currentCharacterToken
    if (token?.type === type && token.chars.length >= 2) return
    super._appendCharToCurrentCharacterToken(type, chars)
  }
}

type Span = { startOffset: number; endOffset: number }
type Replacement = Span & { image?: string; parts?: (string | IntroductionAssetPart)[] }
type BusinessImage = { blob: Blob; destination?: string; fileId?: string }
type PrepareOptions<T extends BusinessImage> = {
  assets?: readonly IntroductionAsset[]
  signal: AbortSignal
  businessImage: (src: string) => Promise<T | undefined>
  maxNodes?: number
  maxDepth?: number
  complexityError?: () => Error
}

function parseDocument(
  content: string,
  maxNodes: number,
  maxDepth: number,
  fail: () => never
): DefaultTreeAdapterTypes.Document {
  let allocated = 0
  let depth = 0
  const count = (): void => {
    if (++allocated > maxNodes) fail()
  }
  const parser = new Parser<DefaultTreeAdapterMap>({
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        count()
        return defaultTreeAdapter.createElement(...args)
      },
      createCommentNode(data) {
        count()
        return defaultTreeAdapter.createCommentNode(data)
      },
      insertText(parent) {
        const n = parent.childNodes.length
        defaultTreeAdapter.insertText(parent, '')
        if (n !== parent.childNodes.length) count()
      },
      insertTextBefore(parent, _text, reference) {
        const n = parent.childNodes.length
        defaultTreeAdapter.insertTextBefore(parent, '', reference)
        if (n !== parent.childNodes.length) count()
      },
      onItemPush() {
        if (++depth > maxDepth) fail()
      },
      onItemPop() {
        depth--
      }
    }
  })
  parser.tokenizer = new IntroductionTokenizer(parser.options, parser)
  parser.tokenizer.write(content, true)
  return parser.document
}

export async function prepareIntroduction<T extends BusinessImage>(
  content: string,
  options: PrepareOptions<T>
): Promise<(string | T | IntroductionAssetPart)[]> {
  const { signal, maxNodes = 10000, maxDepth = 10000 } = options
  signal.throwIfAborted()
  const fail = (): never => {
    throw options.complexityError?.() ?? new Error('Introduction document is too complex.')
  }
  const root = parseDocument(content, maxNodes, maxDepth, fail)
  let references = 0
  const count = (): void => {
    if (++references > maxNodes) fail()
  }
  const assets = new Map<string, IntroductionAsset>()
  const parts: (string | T | IntroductionAssetPart)[] = []
  for (const entry of options.assets ?? []) {
    signal.throwIfAborted()
    const { path, mimeType } = entry
    const image = mimeType.startsWith('image/')
    const blob = image
      ? await prepareIntroductionImage(entry)
      : entry.blob.slice(0, entry.blob.size, mimeType)
    assets.set(path, { path, mimeType, blob })
    if (image) parts.push({ asset: path, blob, as: 'image' })
    if (mimeType === 'application/json' || mimeType === 'text/plain')
      parts.push({ asset: path, blob, as: 'text', text: await readText(entry) })
  }
  const sheets = new Map<string, CssPart[]>()
  const changes: Replacement[] = []
  const style = (span: Span, value: string, attribute: boolean): void => {
    const css = cssParts(value, 'introduction.html', assets, count)
    if (css.length === 1) return
    const result: (string | IntroductionAssetPart)[] = attribute ? ['style="'] : []
    for (const item of css) {
      if (typeof item === 'string')
        result.push(
          attribute
            ? item.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
            : item
        )
      else result.push({ asset: item.path, blob: assets.get(item.path)!.blob, as: 'url' })
    }
    if (attribute) result.push('"')
    changes.push({ ...span, parts: result })
  }
  const nodes: { node: DefaultTreeAdapterTypes.Node; depth: number }[] = [{ node: root, depth: 0 }]
  let visited = 0
  while (nodes.length) {
    const { node, depth } = nodes.pop()!
    if (++visited > maxNodes || depth > maxDepth) fail()
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        nodes.push({ node: node.childNodes[i], depth: depth + 1 })
    }
    if (!defaultTreeAdapter.isElementNode(node)) continue
    const loc = node.sourceCodeLocation
    if (!loc) continue
    const attrs = loc.attrs ?? {}
    const value = (name: string): string => node.attrs.find((a) => a.name === name)?.value ?? ''
    const tag = node.tagName
    const sheet = tag === 'link' && value('rel').toLowerCase().split(/\s+/).includes('stylesheet')
    if (tag === 'base' || (tag === 'meta' && attrs['http-equiv']) || (tag === 'link' && !sheet)) {
      changes.push(loc)
      continue
    }
    for (const name of ['srcset', 'ping', 'srcdoc']) if (attrs[name]) changes.push(attrs[name])
    if (tag === 'iframe' && attrs.src) changes.push(attrs.src)
    // Legacy single-file notes have no directory. Their missing dependencies remain
    // inert under the response policy and must not disable the rest of the note.
    if (!options.assets) {
      if (tag === 'img' && attrs.src && !/^data:/i.test(value('src')))
        changes.push({ ...attrs.src, image: value('src') })
      continue
    }
    if (attrs.style) style(attrs.style, value('style'), true)
    if (tag === 'style' && loc.startTag && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const startOffset = loc.startTag.endOffset
      const endOffset = loc.endTag?.startOffset ?? loc.endOffset
      style({ startOffset, endOffset }, content.slice(startOffset, endOffset), false)
    }
    if (tag === 'script' && /^(module|importmap|speculationrules)$/i.test(value('type').trim()))
      unsupported('script')
    if (!sheet && tag !== 'script' && tag !== 'img') continue
    const as = sheet ? 'href' : 'src'
    const span = attrs[as]
    if (!span) continue
    const src = value(as)
    if (tag === 'img' && /^data:/i.test(src)) continue
    const path = introductionAssetPath(src)
    if (!path && tag === 'img') {
      const target = src.startsWith('./') ? src.slice(2) : src
      if (!target.includes('/') || /^attachment\/[^/]+$/.test(target))
        changes.push({ ...span, image: src })
      else if (/^[a-z][\w+.-]*:/i.test(src)) changes.push(span)
      else unsupported(src)
      continue
    }
    const asset = path && assets.get(path)
    if (!asset) unsupported(src)
    const { mimeType, blob } = asset
    const part: IntroductionAssetPart = { asset: asset.path, blob, as }
    if (sheet) {
      if (mimeType !== 'text/css') unsupported(src)
      if (!sheets.has(asset.path))
        sheets.set(asset.path, cssParts(await readText(asset), asset.path, assets, count))
      part.css = sheets.get(asset.path)
    } else if (tag === 'script') {
      if (!/^(text|application)\/javascript$/.test(mimeType)) unsupported(src)
    } else if (!mimeType.startsWith('image/')) unsupported(src)
    count()
    changes.push({ ...span, parts: [part] })
  }
  // Fonts are private CSS dependencies. Only send those actually referenced by a stylesheet.
  const fonts = new Set<string>()
  for (const css of sheets.values())
    for (const item of css)
      if (typeof item !== 'string' && assets.get(item.path)?.mimeType === 'font/woff2')
        fonts.add(item.path)
  for (const path of fonts) parts.push({ asset: path, blob: assets.get(path)!.blob, as: 'font' })
  // Foster parenting may reorder malformed tables. Keep the source order for the image budget.
  changes.sort((a, b) => a.startOffset - b.startOffset)
  let offset = 0
  for (const change of changes) {
    signal.throwIfAborted()
    if (change.startOffset < offset) continue
    parts.push(content.slice(offset, change.startOffset))
    offset = change.endOffset
    if (change.image) {
      const image = await options.businessImage(change.image)
      if (image) parts.push(image)
    } else if (change.parts) parts.push(...change.parts)
  }
  signal.throwIfAborted()
  parts.push(content.slice(offset))
  return parts
}
