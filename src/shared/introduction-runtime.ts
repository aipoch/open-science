// Portable Introduction Runtime v1. Keep the Web copy byte-identical to this source.

import {
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  Parser,
  type Token,
  Tokenizer
} from 'parse5'
import {
  INTRODUCTION_ASSET_READ_CONCURRENCY,
  introductionAssetMime,
  type IntroductionPreviewReader,
  introductionQueue,
  unsupportedIntroductionScript,
  validIntroductionAsset,
  validIntroductionAssets
} from './introduction-assets'

export type IntroductionAsset = { path: string; mimeType: string; blob: Blob }
type CssPart = string | { path: string }
type IntroductionAssetPart = {
  asset: string
  blob: Blob
  as: 'src' | 'href' | 'url' | 'image' | 'font'
  css?: CssPart[]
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
  assets: Map<string, IntroductionAsset> | undefined,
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
      if (assets || source !== 'introduction.html') unsupported(source)
    } else if (/^url$/i.test(value) && css[token.lastIndex] === '(') {
      url.lastIndex = token.lastIndex + 1
      const ref = url.exec(css)
      if (!ref && !assets && source === 'introduction.html') continue
      if (!ref) unsupported(source)
      token.lastIndex = url.lastIndex
      const src = ref[1] ?? ref[2] ?? ref[3]
      if (src.startsWith('#') || /^data:/i.test(src)) continue
      if (
        !assets &&
        source === 'introduction.html' &&
        (/^https?:/i.test(src) || !src.replace(/^\.\//, '').includes('/'))
      )
        continue
      const path = introductionAssetPath(src, source)
      if (
        !path ||
        !/^(image\/|font\/woff2$)/.test(
          (assets ? assets.get(path)?.mimeType : introductionAssetMime(path)) ?? ''
        )
      )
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
type BusinessImage = { blob: Blob; fileId?: string } | { destination: string }
type PrepareOptions<T extends BusinessImage> = {
  readAsset?: (path: string, signal: AbortSignal) => Promise<Blob>
  onCount?: (count: number) => void
  signal: AbortSignal
  businessImage: (src: string) => Promise<T | undefined>
  browser?: boolean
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

// Discover dependencies from the parsed document, then from its external stylesheets.
// The reader owns transport and cancellation. No directory listing is required from the CDN.
async function dependencies(
  root: DefaultTreeAdapterTypes.Document,
  content: string,
  options: PrepareOptions<BusinessImage>,
  sheets: Map<string, CssPart[]>,
  count: () => void,
  fail: () => never
): Promise<IntroductionAsset[] | undefined> {
  const { readAsset, signal, maxNodes = 10000, maxDepth = 10000 } = options
  if (!readAsset) return
  const paths = new Set<string>()
  const add = (path: string): void => {
    if (!introductionAssetMime(path)) unsupported(path)
    paths.add(path)
    if (paths.size > maxNodes) fail()
  }
  const css = (value: string, from: string): void => {
    const external = from !== 'introduction.html'
    const parts = cssParts(value, from, undefined, external ? count : () => {})
    if (external) sheets.set(from, parts)
    for (const part of parts) if (typeof part !== 'string') add(part.path)
  }
  const stack: { node: DefaultTreeAdapterTypes.Node; depth: number }[] = [{ node: root, depth: 0 }]
  while (stack.length) {
    const { node, depth } = stack[stack.length - 1]
    stack.pop()
    if (depth > maxDepth) fail()
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        stack.push({ node: node.childNodes[i], depth: depth + 1 })
    if (!defaultTreeAdapter.isElementNode(node)) continue
    const attr = (name: string): string | undefined =>
      node.attrs.find((a) => a.name === name)?.value
    const tag = node.tagName
    const loc = node.sourceCodeLocation
    const inline = attr('style')
    if (inline) css(inline, 'introduction.html')
    if (tag === 'style' && loc?.startTag)
      css(
        content.slice(loc.startTag.endOffset, loc.endTag?.startOffset ?? loc.endOffset),
        'introduction.html'
      )
    const sheet = tag === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')
    if (tag === 'script' && unsupportedIntroductionScript(attr('type'))) unsupported('script')
    const src = (
      sheet ? attr('href') : tag === 'img' || tag === 'script' ? attr('src') : undefined
    )?.trim()
    if (!src || /^(?:https?:|data:)/i.test(src)) continue
    const path = introductionAssetPath(src)
    if (path) add(path)
    else if ((tag === 'script' || sheet) && !/\.(?:css|js)$/i.test(src)) unsupported(src)
    else if (src.replace(/^\.\//, '').includes('/') && !/^(?:\.\/)?attachment\/[^/]+$/.test(src))
      unsupported(src)
  }
  if (!paths.size) return []
  const loaded: IntroductionAsset[] = []
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  while (loaded.length < paths.size) {
    const all = [...paths]
    if (
      !validIntroductionAssets(
        all.map((path) => ({ path, size: 1 })),
        'html'
      )
    )
      unsupported('invalid or conflicting paths')
    options.onCount?.(paths.size)
    const batch = all.slice(loaded.length)
    let next = 0
    const results = new Array<IntroductionAsset>(batch.length)
    const worker = async (): Promise<void> => {
      while (next < batch.length) {
        combined.throwIfAborted()
        const i = next++,
          path = batch[i]
        try {
          const blob = await readAsset(path, combined)
          combined.throwIfAborted()
          if (!blob.size) unsupported(path)
          results[i] = { path, mimeType: introductionAssetMime(path) ?? unsupported(path), blob }
        } catch (error) {
          controller.abort(error)
          throw error
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(batch.length, INTRODUCTION_ASSET_READ_CONCURRENCY) }, worker)
    )
    for (const item of results) {
      loaded.push(item)
      if (item.mimeType === 'text/css') css(await readText(item), item.path)
    }
  }
  return loaded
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
  const sheets = new Map<string, CssPart[]>()
  const resources = await dependencies(root, content, options, sheets, count, fail)
  for (const entry of resources ?? []) {
    signal.throwIfAborted()
    const { path, mimeType } = entry
    const image = mimeType.startsWith('image/')
    const blob = image
      ? await prepareIntroductionImage(entry)
      : entry.blob.slice(0, entry.blob.size, mimeType)
    assets.set(path, { path, mimeType, blob })
    if (image) parts.push({ asset: path, blob, as: 'image' })
  }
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
      else
        result.push({
          asset: item.path,
          blob: assets.get(item.path)?.blob ?? unsupported(item.path),
          as: 'url'
        })
    }
    if (attribute) result.push('"')
    changes.push({ ...span, parts: result })
  }
  const nodes: { node: DefaultTreeAdapterTypes.Node; depth: number }[] = [{ node: root, depth: 0 }]
  let visited = 0
  while (nodes.length) {
    const { node, depth } = nodes[nodes.length - 1]
    nodes.pop()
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
    // Standalone browser notes retain normal navigation and remote media. Only
    // package image candidates belong to the attachment resolver.
    if (options.browser && !resources) {
      if (tag === 'img' && attrs.src && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(value('src').trim())) {
        changes.push({ ...attrs.src, image: value('src') })
        if (attrs.srcset) changes.push(attrs.srcset)
      }
      continue
    }
    if (tag === 'base' || (tag === 'meta' && attrs['http-equiv']) || (tag === 'link' && !sheet)) {
      changes.push(loc)
      continue
    }
    for (const name of ['srcset', 'ping', 'srcdoc']) if (attrs[name]) changes.push(attrs[name])
    if (tag === 'iframe' && attrs.src) changes.push(attrs.src)
    // Legacy single-file notes have no directory. Their missing dependencies remain
    // inert under the response policy and must not disable the rest of the note.
    if (!resources) {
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
    if (!sheet && tag !== 'script' && tag !== 'img') continue
    const as = sheet ? 'href' : 'src'
    const span = attrs[as]
    if (!span) continue
    const src = value(as).trim()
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
  for (const path of fonts)
    parts.push({ asset: path, blob: assets.get(path)?.blob ?? unsupported(path), as: 'font' })
  // Foster parenting may reorder malformed tables. Keep the source order for the image budget.
  changes.sort((a, b) => a.startOffset - b.startOffset)
  const images = new Map<string, Promise<T | undefined>>()
  const enqueue = introductionQueue()
  const pending: { index: number; image: Promise<T | undefined> }[] = []
  let offset = 0
  for (const change of changes) {
    signal.throwIfAborted()
    if (change.startOffset < offset) continue
    parts.push(content.slice(offset, change.startOffset))
    offset = change.endOffset
    if (change.image) {
      const src = change.image
      let image = images.get(src)
      if (!image) {
        image = enqueue(signal, () => options.businessImage(src))
        images.set(src, image)
      }
      pending.push({ index: parts.length, image })
      parts.push('')
    } else if (change.parts) parts.push(...change.parts)
  }
  if (images.size) {
    options.onCount?.(images.size)
    await Promise.all(
      pending.map(async ({ index, image }) => {
        const result = await image
        if (result) parts[index] = result
      })
    )
  }
  signal.throwIfAborted()
  parts.push(content.slice(offset))
  return parts
}

// Only images and text under the selected directory are visible to authored scripts.
export function introductionRequests(
  nonce: string,
  signal: AbortSignal,
  read?: IntroductionPreviewReader
) {
  const enqueue = introductionQueue()
  let serial = 0
  return (message: unknown, port: MessagePort): boolean => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'asset')
      return false
    const data = message as Record<string, unknown>
    if (data.nonce !== nonce || data.serial !== serial + 1 || signal.aborted) return true
    const request = ++serial
    const reply = (value?: Blob | string): void => {
      if (!signal.aborted) port.postMessage({ type: 'asset', nonce, serial: request, value })
    }
    const path = data.path
    const mimeType = typeof path === 'string' && introductionAssetMime(path)
    if (
      !read ||
      typeof path !== 'string' ||
      !mimeType ||
      !validIntroductionAsset(path) ||
      !(data.image === true
        ? mimeType.startsWith('image/')
        : mimeType === 'application/json' || mimeType === 'text/plain') ||
      request > 10000
    ) {
      reply()
      return true
    }
    void enqueue(signal, () =>
      read.prepare<Blob | string>(path, signal, (blob) => {
        const asset = { path, mimeType, blob }
        return data.image ? prepareIntroductionImage(asset) : readText(asset)
      })
    ).then(reply, () => reply())
    return true
  }
}
