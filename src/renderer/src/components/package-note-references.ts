import { parser as css } from '@lezer/css'
import { parse, postprocess, preprocess } from 'micromark'
import { gfm } from 'micromark-extension-gfm'
import { decodeString } from 'micromark-util-decode-string'
import { normalizeIdentifier } from 'micromark-util-normalize-identifier'
import { parseFragment, defaultTreeAdapter, type DefaultTreeAdapterTypes } from 'parse5'
import { unsupportedIntroductionScript } from '../../../shared/introduction-assets'
import type { PackageIntroductionFormat } from '../../../shared/package-attachment'

type Destination = {
  from: number
  to: number
  path: string
  image?: boolean
  autolink?: boolean
  unsupported?: boolean
  assetKind?: 'style' | 'script' | 'media'
  fallbackFor?: string
}
export type Reference = Destination & { line: number; column: number; useLines?: number[] }

export class ReferenceLimit extends Error {}

// parse5 returns decoded values, but selections must address the original markup.
// Most attributes need no mapping. Account for entities and CRLF only when decoded.
function attributeOffsets(raw: string, value: string, start: number): (index: number) => number {
  if (raw === value) return (index) => start + index
  const offsets: number[] = []
  let pos = 0
  for (const match of raw.matchAll(/&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]*);|\r\n/gi)) {
    while (pos < match.index) offsets.push(start + pos++)
    const decoded = match[0] === '\r\n' ? '\n' : decodeString(match[0])
    if (decoded === match[0]) continue
    for (let i = 0; i < decoded.length; i++) offsets.push(start + pos)
    pos += match[0].length
  }
  return (index) => offsets[index] ?? start + pos + index - offsets.length
}

// In srcset a URL runs to ASCII whitespace. Commas inside it belong to the
// URL. Only trailing commas and commas after descriptors separate candidates.
function* srcsetUrls(value: string): Generator<{ path: string; index: number }> {
  let i = 0
  const space = /[\t\n\f\r ]/
  while (i < value.length) {
    if (value[i] === ',' || space.test(value[i])) {
      i++
      continue
    }
    const index = i
    while (i < value.length && !space.test(value[i])) i++
    let end = i
    while (value[end - 1] === ',') end--
    const path = value.slice(index, end)
    yield { path, index }
    if (value[i - 1] === ',') continue
    let parentheses = false
    while (i < value.length) {
      const char = value[i++]
      if (char === ',' && !parentheses) break
      if (char === '(') parentheses = true
      if (char === ')') parentheses = false
    }
  }
}

function htmlReferences(source: string, base: number, add: (target: Destination) => void): void {
  let budget = 10000
  const root = parseFragment(source, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        if (--budget < 0) throw new ReferenceLimit('Too many HTML elements')
        return defaultTreeAdapter.createElement(...args)
      }
    }
  })
  function styles(text: string, offset: (index: number) => number): void {
    css.parse(text).iterate({
      enter(node) {
        if (node.name !== 'CallLiteral' || !/^url\(/i.test(text.slice(node.from, node.from + 4)))
          return
        const content =
          node.node.getChild('StringLiteral') ?? node.node.getChild('ParenthesizedContent')
        if (!content) return
        const raw = text.slice(content.from, content.to)
        const path = raw
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2')
          .trim()
        if (/^(?:var|attr)\(/i.test(path)) return
        const index = content.from + raw.indexOf(path)
        add({
          path,
          from: offset(index),
          to: offset(index + path.length),
          unsupported: true,
          assetKind: 'media'
        })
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
    if (tag === 'style' && loc?.startTag && loc.endTag) {
      const start = base + loc.startTag.endOffset
      styles(source.slice(loc.startTag.endOffset, loc.endTag.startOffset), (index) => start + index)
    }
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
        const offset = attributeOffsets(literal, value, start)
        styles('a{' + value + '}', (index) => offset(index - 2))
        continue
      }
      if (name === 'srcset' && (tag === 'source' || tag === 'img')) {
        const fallbackFor =
          tag === 'img' ? node.attrs.find((a) => a.name === 'src')?.value : undefined
        const offset = attributeOffsets(literal, value, start)
        for (const { path, index } of srcsetUrls(value)) {
          add({
            path,
            from: offset(index),
            to: offset(index + path.length),
            unsupported: true,
            fallbackFor: fallbackFor?.trim()
          })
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
      const offset = attributeOffsets(literal, value, start)
      add({
        path: value.trim(),
        from: offset(value.length - value.trimStart().length),
        to: offset(value.trimEnd().length),
        unsupported: !supported,
        assetKind:
          tag === 'script' &&
          name === 'src' &&
          !unsupportedIntroductionScript(node.attrs.find((a) => a.name === 'type')?.value)
            ? 'script'
            : tag === 'link' &&
                name === 'href' &&
                node.attrs.some(
                  (a) =>
                    a.name === 'rel' && a.value.toLowerCase().split(/\s+/).includes('stylesheet')
                )
              ? 'style'
              : undefined,
        image: tag === 'img' && name === 'src'
      })
    }
  }
}

// Micromark destination tokens exclude brackets, titles and angle delimiters. Keep the
// original offsets even when the URL contains Markdown escapes or HTML entities.
function markdownReferences(
  text: string,
  add: (target: Destination, useLines?: number[]) => void
): void {
  const definitions = new Map<string, Destination>()
  const links: { label?: string; line: number; inline?: boolean; image: boolean }[] = []
  const uses = new Map<string, { link: number[]; image: number[] }>()
  let definition = ''
  const events = postprocess(
    parse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(text, undefined, true))
  )
  for (const [kind, token, context] of events) {
    const { type, start, end } = token
    if (type === 'image' || type === 'link') {
      if (kind === 'enter') links.push({ line: start.line, image: type === 'image' })
      else {
        const link = links.pop()!
        if (!link.inline && link.label) {
          const lines = uses.get(link.label) ?? { link: [], image: [] }
          lines[link.image ? 'image' : 'link'].push(link.line)
          uses.set(link.label, lines)
        }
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
        if (type === 'resourceDestinationString') add({ ...target, image: link?.image })
        else if (!definitions.has(definition)) definitions.set(definition, target)
        break
      }
      case 'htmlFlow':
      case 'htmlText':
        htmlReferences(text.slice(start.offset, end.offset), start.offset, add)
        break
      case 'autolinkProtocol':
        if (/^file:/i.test(raw()))
          add({ path: raw(), from: start.offset, to: end.offset, autolink: true })
        break
    }
  }
  for (const [label, lines] of uses) {
    const target = definitions.get(label)
    if (!target) continue
    if (lines.link.length) add(target, lines.link)
    if (lines.image.length) add({ ...target, image: true }, lines.image)
  }
}

export function parseReferences(format: PackageIntroductionFormat, text: string): Reference[] {
  const refs: Reference[] = []
  let count = 0
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  const add = (target: Destination, useLines?: number[]): void => {
    const { path, from } = target
    if (!path || /^(?:[#?]|\/\/|(?:\.\/)?(?:attachment\/)?\.resources\/)/.test(path)) return
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^(?:file:|[a-z]:[\\/])/i.test(path)) return
    count += useLines?.length ?? 1
    if (count > 5000) throw new ReferenceLimit('Too many references')
    let low = 0,
      high = starts.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (starts[mid] <= from) low = mid
      else high = mid
    }
    refs.push({ ...target, line: low + 1, column: from - starts[low] + 1, useLines })
  }
  if (format === 'md') markdownReferences(text, add)
  else htmlReferences(text, 0, add)
  return refs.sort(
    (a, b) => (a.useLines?.[0] ?? a.line) - (b.useLines?.[0] ?? b.line) || a.from - b.from
  )
}
