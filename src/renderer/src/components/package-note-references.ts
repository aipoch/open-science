import { parser as css } from '@lezer/css'
import { parse, postprocess, preprocess } from 'micromark'
import { gfm } from 'micromark-extension-gfm'
import { decodeString } from 'micromark-util-decode-string'
import { normalizeIdentifier } from 'micromark-util-normalize-identifier'
import { parseFragment, defaultTreeAdapter, type DefaultTreeAdapterTypes } from 'parse5'
import type { PackageIntroductionFormat } from '../../../shared/package-attachment'

type Destination = {
  from: number
  to: number
  path: string
  unsupported?: boolean
  fallbackFor?: string
}
export type Reference = Destination & { line: number; column: number; useLine?: number }

function htmlReferences(source: string, base: number, add: (target: Destination) => void): void {
  let budget = 10000
  const root = parseFragment(source, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        if (--budget < 0) throw new Error('Too many HTML elements')
        return defaultTreeAdapter.createElement(...args)
      }
    }
  })
  function styles(text: string, start: number): void {
    css.parse(text).iterate({
      enter(node) {
        if (node.name !== 'CallLiteral' || !/^url\(/i.test(text.slice(node.from, node.from + 4)))
          return
        const content =
          node.node.getChild('StringLiteral') ?? node.node.getChild('ParenthesizedContent')
        if (!content) return
        const raw = text.slice(content.from, content.to)
        const path = raw.trim().replace(/^(['"])(.*)\1$/, '$2')
        const from = start + content.from + raw.indexOf(path)
        add({ path, from, to: from + path.length, unsupported: true })
      }
    })
  }
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = [...root.childNodes]
  while (nodes.length) {
    const node = nodes.pop()!
    if (!defaultTreeAdapter.isElementNode(node)) continue
    nodes.push(...node.childNodes)
    const tag = node.tagName
    const loc = node.sourceCodeLocation
    if (tag === 'style' && loc?.startTag && loc.endTag)
      styles(
        source.slice(loc.startTag.endOffset, loc.endTag.startOffset),
        base + loc.startTag.endOffset
      )
    for (const { name, value } of node.attrs) {
      const attr = loc?.attrs?.[name]
      if (!attr || !value.trim()) continue
      const raw = source.slice(attr.startOffset, attr.endOffset)
      const prefix = /^[^=]+=[\t\n\f\r ]*["']?/.exec(raw)?.[0]
      if (!prefix) continue
      const literal = raw.slice(
        prefix.length,
        /["']$/.test(prefix) && raw.endsWith(prefix.at(-1)!) ? -1 : undefined
      )
      const start = base + attr.startOffset + prefix.length
      if (name === 'style') {
        styles(literal, start)
        continue
      }
      if (name === 'srcset' && (tag === 'source' || tag === 'img')) {
        const fallbackFor =
          tag === 'img' ? node.attrs.find((a) => a.name === 'src')?.value : undefined
        for (const match of literal.matchAll(/(?:^|,)\s*(data:[^\s]+|[^\s,]+)[^,]*/gi)) {
          const path = match[1]
          const from = start + match.index + match[0].indexOf(path)
          add({ path, from, to: from + path.length, unsupported: true, fallbackFor })
        }
        continue
      }
      const supported = (tag === 'a' && name === 'href') || (tag === 'img' && name === 'src')
      if (
        !supported &&
        !(
          name === 'src' &&
          ['audio', 'video', 'source', 'track', 'script', 'iframe', 'embed', 'input'].includes(tag)
        ) &&
        !(name === 'poster' && tag === 'video') &&
        !(name === 'href' && ['link', 'image', 'use'].includes(tag)) &&
        !(name === 'data' && tag === 'object')
      )
        continue
      const from = start + literal.length - literal.trimStart().length
      add({ path: value.trim(), from, to: from + literal.trim().length, unsupported: !supported })
    }
  }
}

// Micromark destination tokens exclude brackets, titles and angle delimiters. Keep the
// original offsets even when the URL contains Markdown escapes or HTML entities.
function markdownReferences(
  text: string,
  add: (target: Destination, useLine?: number) => void
): void {
  const definitions = new Map<string, Destination>()
  const links: { label?: string; line: number; inline?: boolean }[] = []
  const uses: typeof links = []
  let definition = ''
  const events = postprocess(
    parse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(text, undefined, true))
  )
  for (const [kind, token, context] of events) {
    const { type, start, end } = token
    if (type === 'image' || type === 'link') {
      if (kind === 'enter') links.push({ line: start.line })
      else {
        const link = links.pop()!
        if (!link.inline && link.label) uses.push(link)
      }
      continue
    }
    if (kind !== 'enter') continue
    const raw = (): string => context.sliceSerialize(token)
    const link = links.at(-1)
    switch (type) {
      case 'definitionLabelString':
        definition = normalizeIdentifier(raw())
        break
      case 'referenceString':
      case 'labelText':
        if (link) link.label = normalizeIdentifier(raw())
        break
      case 'resource':
        if (link) link.inline = true
        break
      case 'definitionDestinationString':
      case 'resourceDestinationString': {
        const target = { path: decodeString(raw()), from: start.offset, to: end.offset }
        if (type === 'resourceDestinationString') add(target)
        else if (!definitions.has(definition)) definitions.set(definition, target)
        break
      }
      case 'htmlFlow':
      case 'htmlText':
        htmlReferences(text.slice(start.offset, end.offset), start.offset, add)
        break
      case 'autolinkProtocol':
        if (/^file:/i.test(raw())) add({ path: raw(), from: start.offset, to: end.offset })
        break
    }
  }
  for (const use of uses) {
    const target = definitions.get(use.label!)
    if (target) add(target, use.line)
  }
}

export function parseReferences(format: PackageIntroductionFormat, text: string): Reference[] {
  const refs: Reference[] = []
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  const add = (target: Destination, useLine?: number): void => {
    const { path, from } = target
    if (!path || /^(?:[#?]|\/\/|(?:\.\/)?(?:attachment\/)?\.resources\/)/.test(path)) return
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^(?:file:|[a-z]:[\\/])/i.test(path)) return
    if (refs.length >= 5000) throw new Error('Too many references')
    let low = 0,
      high = starts.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (starts[mid] <= from) low = mid
      else high = mid
    }
    refs.push({ ...target, line: low + 1, column: from - starts[low] + 1, useLine })
  }
  if (format === 'md') markdownReferences(text, add)
  else htmlReferences(text, 0, add)
  return refs.sort((a, b) => (a.useLine ?? a.line) - (b.useLine ?? b.line) || a.from - b.from)
}
