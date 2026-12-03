/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFString, PDFHexString } from 'pdf-lib'
import {
  translatedPdfLinkLabel,
  translatedPdfLinkFragment,
  translatedPdfBracketedReference
} from './link-labels.mjs'
import { literalSourceIdentity } from './literal-source-identity.mjs'
import { mapBlankPageAnchor } from './reflow-page-anchors.mjs'
import { ownedMarkup } from './reflow-markup.mjs'
import { shearIsland, xyzHeadingKey } from './reflow-local-text.mjs'
import { orphanOutlineView } from './reflow-catalog.mjs'
import {
  captureNativeLinkOrigins,
  nativeLinkOriginSpan,
  nativeLinkSourceSpan
} from './native-link-origin.mjs'

const compact = (text) => text.replace(/\s/gu, '')
const contains = (a, b) =>
  a.x >= b.x - 0.002 &&
  a.y >= b.y - 0.002 &&
  a.x + a.width <= b.x + b.width + 0.002 &&
  a.y + a.height <= b.y + b.height + 0.002

// Publisher hit areas can include the opening bracket or following comma.
// The native certificate owns the complete hit; the existing semantic helper
// still requires its complete list, numeric order and repeated occurrence.
function closedNumericHit(source, translation, located, native) {
  if (!native || native.start !== located.start || compact(native.text) !== compact(located.text))
    return
  const hit = compact(located.text).match(/^([[［]?)(\d{1,4})([,，\]］]?)$/u)
  if (!hit || (!hit[1] && !hit[3])) return
  const at = located.start + located.text.indexOf(hit[2]),
    mapped = translatedPdfBracketedReference(source, translation, hit[2], at)
  if (
    !mapped ||
    located.start < mapped.sourceBlock.start ||
    located.start + located.text.length > mapped.sourceBlock.end
  )
    return
  let start = mapped.start,
    end = mapped.end
  if (hit[1]) {
    if (!/^[[［]\s*$/u.test(translation.slice(mapped.targetBlock.start, start))) return
    start = mapped.targetBlock.start
  }
  if (hit[3]) {
    const tail = translation
      .slice(end, mapped.targetBlock.end)
      .match(hit[3] === ',' || hit[3] === '，' ? /^\s*[,，]/u : /^\s*[\]］]/u)
    if (!tail) return
    end += tail[0].length
  }
  return { start, text: translation.slice(start, end) }
}

// Match only a unique, exact visible spelling. Keep UTF-16 offsets for the
// existing semantic label mapper and the font's per-line placement records.
function span(text, label) {
  const offsets = [],
    chars = []
  for (let i = 0; i < text.length; i++)
    if (!/\s/u.test(text[i])) {
      offsets.push(i)
      chars.push(text[i])
    }
  const haystack = chars.join(''),
    needle = compact(label),
    start = haystack.indexOf(needle)
  if (!needle || start < 0 || haystack.indexOf(needle, start + 1) >= 0) return undefined
  const from = offsets[start],
    end = offsets[start + needle.length - 1] + 1
  return { start: from, text: text.slice(from, end) }
}

// Long PDF.js runs can merge several citations. Read the native text on
// either side of the hit at the same height, within its unique source column.
function qualifiedFigureHit(native, text, box, owner, label) {
  const read = (left, right) => {
    const args = [text, left, box[3], right, box[1]],
      p = native.p
    const count = p.FPDFText_GetBoundedText(...args, 0, 0)
    if (count < 1 || count > 100) return ''
    const at = native.alloc((count + 1) * 2)
    try {
      const len = p.FPDFText_GetBoundedText(...args, at, count + 1)
      if (len < 1 || len > count + 1) return ''
      const raw = Buffer.from(native.m.HEAPU8.slice(at, at + len * 2))
        .toString('utf16le')
        .replace(/\0$/u, '')
      return /[\p{C}]/u.test(raw) ? '' : compact(raw)
    } finally {
      native.free(at)
    }
  }
  const needle = compact(label),
    left = read(Math.max(owner[0], box[0] - 50), box[2]),
    right = read(box[0], Math.min(owner[1], box[2] + 50))
  if (
    !left.endsWith(needle) ||
    !right.startsWith(needle) ||
    left.length + right.length - 2 * needle.length < 8
  )
    return
  return { before: left.slice(0, left.length - needle.length), after: right.slice(needle.length) }
}

// Keep the source hierarchy and presentation, but resolve destinations through
// PDFium so named targets use the same parser as ordinary page links.
function readOutlines(original, native, source, readDestination, pages) {
  const outlines = [],
    seen = new Set(),
    { p } = native
  try {
    const root = original.catalog.lookup(PDFName.of('Outlines'))
    if (!root) return { outlines }
    if (!(root instanceof PDFDict)) throw Error('Outline root')
    const walk = (raw, bookmark, parent, depth) => {
      while (raw || bookmark) {
        if (
          !(raw instanceof PDFDict) ||
          !bookmark ||
          seen.has(raw) ||
          depth > 64 ||
          outlines.length >= 10000
        )
          throw Error('Outline structure limit')
        seen.add(raw)
        const title = raw.lookup(PDFName.of('Title'))
        if (!(title instanceof PDFString || title instanceof PDFHexString))
          throw Error('Outline title')
        const action = raw.lookup(PDFName.of('A'))
        if (
          raw.has(PDFName.of('AA')) ||
          (action &&
            (!(action instanceof PDFDict) ||
              action.lookup(PDFName.of('S'))?.toString() !== '/GoTo' ||
              action.has(PDFName.of('Next'))))
        )
          throw Error('Unsupported outline action')
        const nativeAction = p.FPDFBookmark_GetAction(bookmark)
        const dest =
          p.FPDFBookmark_GetDest(source.doc, bookmark) ||
          (action ? p.FPDFAction_GetDest(source.doc, nativeAction) : 0)
        const orphan = orphanOutlineView(
          raw.lookup(PDFName.of('Dest')) ?? action?.lookup(PDFName.of('D')),
          pages
        )
        const destination = dest && !orphan ? readDestination(dest) : undefined
        if ((raw.has(PDFName.of('Dest')) || action || dest) && !destination && !orphan)
          throw Error('Outline destination')
        const style = {}
        for (const key of ['Count', 'F']) {
          const value = raw.lookup(PDFName.of(key))
          if (value !== undefined) {
            if (!(value instanceof PDFNumber) || !Number.isSafeInteger(value.asNumber()))
              throw Error('Outline style')
            style[key] = value
          }
        }
        const color = raw.lookup(PDFName.of('C'))
        if (color !== undefined) {
          if (!(color instanceof PDFArray) || color.size() !== 3) throw Error('Outline color')
          style.C = color.asArray().map((value) => {
            const number = original.context.lookup(value)
            if (!(number instanceof PDFNumber) || !Number.isFinite(number.asNumber()))
              throw Error('Outline color')
            return number.asNumber()
          })
        }
        const index = outlines.length
        outlines.push({ title, parent, style, destination })
        walk(
          raw.lookup(PDFName.of('First')),
          p.FPDFBookmark_GetFirstChild(source.doc, bookmark),
          index,
          depth + 1
        )
        raw = raw.lookup(PDFName.of('Next'))
        bookmark = p.FPDFBookmark_GetNextSibling(source.doc, bookmark)
      }
    }
    walk(root.lookup(PDFName.of('First')), p.FPDFBookmark_GetFirstChild(source.doc, 0), -1, 0)
    const count = root.lookup(PDFName.of('Count'))
    if (
      count !== undefined &&
      (!(count instanceof PDFNumber) || !Number.isSafeInteger(count.asNumber()))
    )
      throw Error('Outline count')
    return {
      outlines,
      outlineCount: count,
      showOutlines: original.catalog.lookup(PDFName.of('PageMode'))?.toString() === '/UseOutlines'
    }
  } catch {
    // The original bytes retain malformed or unsupported document-level graphs.
    return { outlines: [], wholeDocument: true }
  }
}

export function readReflowLinks(
  native,
  source,
  input,
  originalDocument,
  retainTextRegion,
  knownDestinations
) {
  // Form fields (including hidden fields and XFA) have document-level relationships.
  // Rebuilding page content cannot preserve their values, actions or editability.
  if (originalDocument.catalog.has(PDFName.of('AcroForm'))) {
    const form = originalDocument.catalog.lookup(PDFName.of('AcroForm')),
      fields = form instanceof PDFDict && form.lookup(PDFName.of('Fields'))
    if (
      !(fields instanceof PDFArray) ||
      fields.size() ||
      form.keys().some((k) => !['Fields', 'DA', 'DR'].includes(k.decodeText())) ||
      originalDocument.getPages().some((page) => {
        const annotations = page.node.Annots()
        return annotations?.asArray().some((_, i) => {
          const a = annotations.lookup(i)
          return !(a instanceof PDFDict) || a.lookup(PDFName.of('Subtype')) === PDFName.of('Widget')
        })
      })
    )
      return { wholeDocument: true }
  }
  const pageCount = input.pages.length,
    unsafePages = new Set(),
    unsupportedPages = new Set(),
    originalTextRegions = [],
    brokenHotspots = [],
    provenShearRuns = new Map(),
    markup = []
  const sourcePageNumbers = new Map(
    originalDocument.getPages().map((page, index) => [page.ref.toString(), index + 1])
  )
  const { p, m } = native,
    result = [],
    geometry = []
  const at = native.alloc(32)
  const readDestination = (dest) => {
    const target = p.FPDFDest_GetDestPageIndex(source.doc, dest) + 1
    const mode = p.FPDFDest_GetView(dest, at, at + 4)
    const count = m.HEAPU32[at / 4]
    const params = [...m.HEAPF32.slice(at / 4 + 1, at / 4 + 1 + Math.min(count, 4))]
    if (
      target < 1 ||
      target > pageCount ||
      mode < 1 ||
      mode > 8 ||
      count > 4 ||
      !params.every(Number.isFinite) ||
      // PDFium's view API collapses null FitH/FitV operands to zero.
      // Do not replace "keep current position" with a guessed coordinate.
      ([3, 4, 7, 8].includes(mode) && (count !== 1 || params[0] === 0))
    )
      return undefined
    else {
      const destination = { pageNumber: target, mode, params }
      if (mode === 1) {
        if (!p.FPDFDest_GetLocationInPage(dest, at, at + 4, at + 8, at + 12, at + 16, at + 20))
          return undefined
        else
          destination.params = [
            m.HEAP32[at / 4] ? m.HEAPF32[at / 4 + 3] : null,
            m.HEAP32[at / 4 + 1] ? m.HEAPF32[at / 4 + 4] : null,
            m.HEAP32[at / 4 + 2] ? m.HEAPF32[at / 4 + 5] : null
          ]
      }
      return destination
    }
  }
  try {
    for (let number = 1; number <= pageCount; number++) {
      const page = p.FPDF_LoadPage(source.doc, number - 1)
      try {
        if (!p.FPDF_GetPageBoundingBox(page, at)) throw Error('Link page bounds')
        const [left, top, right, bottom] = m.HEAPF32.slice(at / 4, at / 4 + 4)
        geometry.push({ left, top, width: right - left, height: top - bottom })
        // CropBox/MediaBox origins need not be zero. All graphic and link
        // coordinates are normalized against this visible-page geometry.
        if (
          [
            right - left - input.pages[number - 1].width,
            top - bottom - input.pages[number - 1].height
          ].some((offset) => !Number.isFinite(offset) || Math.abs(offset) >= 0.001)
        )
          unsafePages.add(number)
        let text
        try {
          if (p.FPDFPage_GetRotation(page)) unsafePages.add(number)
          text = p.FPDFText_LoadPage(page)
          let nativeText, fragments, shearCrops
          const shearOwners = new Map()
          const ownedHorizontalShear = (index) => {
            const handle = p.FPDFText_GetTextObject(text, index)
            if (!handle || !p.FPDFText_GetMatrix(text, index, at)) return false
            const [a, b, c, d] = m.HEAPF32.slice(at / 4, at / 4 + 4)
            // Synthetic italic shears the vertical glyph axis, not the baseline.
            // Never admit a rotated, reflected, or degenerate writing direction here.
            if (
              ![a, b, c, d].every(Number.isFinite) ||
              a <= 0 ||
              d <= 0 ||
              b !== 0 ||
              c === 0 ||
              Math.abs(c / d) > 0.5
            )
              return false
            if (!shearOwners.has(handle)) {
              // Work in page space. A nested Form would require its own transform proof.
              if (!nativeText) {
                try {
                  nativeText = new Map(
                    native
                      .objects(page)
                      .filter((o) => o.type === 1)
                      .map((o) => [o.obj, o])
                  )
                } catch {
                  nativeText = new Map()
                }
              }
              fragments ??= input.units.flatMap((u) =>
                u.fragments
                  .filter((f) => f.pageNumber === number)
                  .map((f) => ({ rect: f.rect, items: f.items, source: u.source }))
              )
              const object = nativeText.get(handle),
                spelling = object && compact(object.text)
              let proved = false
              if (spelling) {
                const [l, lo, r, hi] = object.bounds,
                  rect = {
                    x: (l - left) / (right - left),
                    y: (top - hi) / (top - bottom),
                    width: (r - l) / (right - left),
                    height: (hi - lo) / (top - bottom)
                  }
                const owners = fragments.filter((f) => contains(rect, f.rect))
                proved =
                  rect.width > 0 &&
                  rect.height > 0 &&
                  owners.length === 1 &&
                  Array.isArray(owners[0].items) &&
                  compact(
                    owners[0].items.map((i) => (typeof i?.text === 'string' ? i.text : '')).join('')
                  ).includes(spelling) &&
                  compact(owners[0].source).includes(spelling)
              }
              shearOwners.set(handle, proved)
            }
            return shearOwners.get(handle)
          }
          const characters = p.FPDFText_CountChars(text)
          if (characters < 0 || characters > 250000) unsafePages.add(number)
          else
            for (let index = 0; index < characters; index++) {
              const angle = p.FPDFText_GetCharAngle(text, index)
              if (
                Number.isFinite(angle) &&
                Math.abs(Math.sin(angle)) <= 0.0001 &&
                Math.cos(angle) >= 0.9999
              )
                continue
              if (Number.isFinite(angle) && ownedHorizontalShear(index)) continue
              if (Number.isFinite(angle)) {
                shearCrops ??= shearIsland(
                  native,
                  page,
                  geometry[number - 1],
                  input,
                  number,
                  provenShearRuns
                )
                const crop = shearCrops.get(p.FPDFText_GetTextObject(text, index))
                if (crop === null) continue
                if (crop) {
                  if (!originalTextRegions.some((r) => r.pageNumber === number && r.rect === crop))
                    originalTextRegions.push({ pageNumber: number, rect: crop })
                  continue
                }
              }
              if (p.FPDFText_GetCharBox(text, index, at, at + 8, at + 16, at + 24)) {
                const [x1, x2, y1, y2] = m.HEAPF64.slice(at / 8, at / 8 + 4)
                const rect = {
                  x: (x1 - left) / (right - left),
                  y: (top - y2) / (top - bottom),
                  width: (x2 - x1) / (right - left),
                  height: (y2 - y1) / (top - bottom)
                }
                if (
                  [x1, x2, y1, y2].every(Number.isFinite) &&
                  input.originalRegions?.some(
                    (region) => region.pageNumber === number && contains(rect, region.rect)
                  )
                )
                  continue
                if ([x1, x2, y1, y2].every(Number.isFinite)) {
                  const retained = retainTextRegion?.(page, number, rect, geometry[number - 1])
                  if (retained) {
                    if (
                      !originalTextRegions.some(
                        (region) =>
                          region.pageNumber === number &&
                          ['x', 'y', 'width', 'height'].every(
                            (key) => region.rect[key] === retained[key]
                          )
                      )
                    )
                      originalTextRegions.push({ pageNumber: number, rect: retained })
                    continue
                  }
                }
              }
              unsafePages.add(number)
              break
            }
          for (let index = 0; index < p.FPDFPage_GetAnnotCount(page); index++) {
            const annotation = p.FPDFPage_GetAnnot(page, index)
            try {
              // Comments, highlights, widgets and other non-link annotations must not
              // disappear silently. Preserve the affected source page instead of
              // rejecting every translated page in the document.
              if (p.FPDFAnnot_GetSubtype(annotation) !== 2) {
                const m = ownedMarkup(
                  originalDocument,
                  input,
                  number,
                  index,
                  geometry[number - 1],
                  native,
                  text
                )
                if (m) {
                  markup.push(m)
                  continue
                }
                unsupportedPages.add(number)
                continue
              }
              if (result.length >= 10000) throw Error('Reflow link limit')
              const link = p.FPDFAnnot_GetLink(annotation),
                action = p.FPDFLink_GetAction(link)
              const kind = action ? p.FPDFAction_GetType(action) : 0
              const dest =
                p.FPDFLink_GetDest(source.doc, link) ||
                (kind === 1 ? p.FPDFAction_GetDest(source.doc, action) : 0)
              const entry = { pageNumber: number, index, regions: [], labels: [] }
              result.push(entry)
              const raw = originalDocument
                .getPage(number - 1)
                .node.Annots()
                ?.lookup(index)
              const rawAction = raw instanceof PDFDict ? raw.lookup(PDFName.of('A')) : undefined
              const rawDestination =
                raw instanceof PDFDict
                  ? (raw.lookup(PDFName.of('Dest')) ??
                    (rawAction instanceof PDFDict ? rawAction.lookup(PDFName.of('D')) : undefined))
                  : undefined
              const rawDestinationPage =
                rawDestination instanceof PDFArray
                  ? sourcePageNumbers.get(rawDestination.get(0)?.toString())
                  : undefined
              if (
                dest &&
                (rawDestination instanceof PDFName ||
                  rawDestination instanceof PDFString ||
                  rawDestination instanceof PDFHexString)
              ) {
                const id = rawDestination.decodeText()
                if (knownDestinations?.has(id))
                  entry.footnote = /^(?:Hfootnote|footnote)[.:_-]([1-9]\d{0,3})$/iu.exec(id)?.[1]
              }
              const markUnsupported = () => {
                entry.unsupported = true
                unsupportedPages.add(number)
                if (rawDestinationPage) unsupportedPages.add(rawDestinationPage)
              }
              // Only plain, invisible link hot spots may be dropped. Never discard
              // an appearance, additional action or a different annotation subtype.
              const omitBrokenHotspot = () => {
                const border = raw?.lookup(PDFName.of('Border')),
                  style = raw?.lookup(PDFName.of('BS'))
                return (
                  input.allowLinkOmission &&
                  !entry.unsupported &&
                  raw instanceof PDFDict &&
                  raw
                    .keys()
                    .every((k) =>
                      [
                        'Type',
                        'Subtype',
                        'F',
                        'BS',
                        'Border',
                        'Rect',
                        'P',
                        'A',
                        'Dest',
                        'StructParent',
                        'QuadPoints',
                        'H',
                        'C'
                      ].includes(k.decodeText())
                    ) &&
                  (style instanceof PDFDict
                    ? style.lookup(PDFName.of('W'))?.asNumber?.() === 0
                    : border instanceof PDFArray && border.lookup(2)?.asNumber?.() === 0)
                )
              }
              // Permission to lose clickability is separate from permission to
              // lose visible appearance or an unknown PDF action.
              const bestEffort =
                input.reportReflowNavigation === true &&
                input.navigationPolicy === 'content-first-best-effort'
              entry.passive =
                bestEffort &&
                omitBrokenHotspot() &&
                raw.lookup(PDFName.of('Subtype')) === PDFName.of('Link') &&
                !(rawAction && raw.has(PDFName.of('Dest'))) &&
                (!rawAction ||
                  (rawAction instanceof PDFDict &&
                    rawAction
                      .keys()
                      .every((k) => ['Type', 'S', 'D', 'URI'].includes(k.decodeText()))))
              if (bestEffort && !entry.passive) unsupportedPages.add(number)
              const discardBroken = () => {
                if (bestEffort) {
                  if (!entry.passive || !p.FPDFAnnot_GetRect(annotation, at)) {
                    markUnsupported()
                    return
                  }
                  if (brokenHotspots.length + result.length > 10000)
                    throw Error('Reflow link limit')
                  const rect = [...m.HEAPF32.slice(at / 4, at / 4 + 4)]
                  brokenHotspots.push({ pageNumber: number, index, rect })
                }
                result.pop()
              }
              if (
                p.FPDFAnnot_HasKey(annotation, 'AA') ||
                ![0, 1, 3].includes(kind) ||
                (rawAction instanceof PDFDict && rawAction.has(PDFName.of('Next')))
              ) {
                markUnsupported()
              }
              if (dest) {
                entry.destination = readDestination(dest)
                if (!entry.destination) {
                  markUnsupported()
                }
              } else if (kind === 3) {
                const length = p.FPDFAction_GetURIPath(source.doc, action, 0, 0)
                if (length < 1 || length > 65536) {
                  markUnsupported()
                  continue
                }
                const pointer = native.alloc(length)
                try {
                  p.FPDFAction_GetURIPath(source.doc, action, pointer, length)
                  try {
                    const bytes = m.HEAPU8.subarray(pointer, pointer + length - 1)
                    const encoding =
                      bytes[0] === 0xfe && bytes[1] === 0xff
                        ? 'utf-16be'
                        : bytes[0] === 0xff && bytes[1] === 0xfe
                          ? 'utf-16le'
                          : 'utf-8'
                    entry.uri = new TextDecoder(encoding, { fatal: true }).decode(bytes)
                  } catch {
                    if (omitBrokenHotspot()) discardBroken()
                    else markUnsupported()
                    continue
                  }
                  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(entry.uri)) {
                    const base = originalDocument.catalog.lookup(PDFName.of('URI'))
                    const value =
                      base instanceof PDFDict ? base.lookup(PDFName.of('Base')) : undefined
                    try {
                      entry.uri = new URL(entry.uri, value?.decodeText()).href
                    } catch {
                      if (omitBrokenHotspot()) {
                        discardBroken()
                        continue
                      }
                      markUnsupported()
                    }
                  }
                } finally {
                  native.free(pointer)
                }
              } else {
                if (
                  !action &&
                  (rawDestination instanceof PDFString ||
                    rawDestination instanceof PDFName ||
                    rawDestination instanceof PDFHexString) &&
                  knownDestinations &&
                  !knownDestinations.has(rawDestination.decodeText()) &&
                  omitBrokenHotspot()
                ) {
                  discardBroken()
                  continue
                }
                markUnsupported()
                continue
              }
              if (!p.FPDFAnnot_GetRect(annotation, at)) throw Error('Link rectangle')
              const coordinates = [...m.HEAPF32.slice(at / 4, at / 4 + 4)]
              entry.rawRect = [
                Math.min(coordinates[0], coordinates[2]),
                Math.min(coordinates[1], coordinates[3]),
                Math.max(coordinates[0], coordinates[2]),
                Math.max(coordinates[1], coordinates[3])
              ]
              const quads = p.FPDFAnnot_CountAttachmentPoints(annotation)
              if (quads > 10000) throw Error('Reflow link quad limit')
              const boxes = []
              for (let q = 0; q < quads; q++) {
                if (!p.FPDFAnnot_GetAttachmentPoints(annotation, q, at)) throw Error('Link quad')
                const points = [...m.HEAPF32.slice(at / 4, at / 4 + 8)]
                const xs = points.filter((_, i) => i % 2 === 0),
                  ys = points.filter((_, i) => i % 2 === 1)
                boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])
              }
              if (!boxes.length) boxes.push(entry.rawRect)
              for (const [x1, y1, x2, y2] of boxes) {
                if (![x1, y1, x2, y2].every(Number.isFinite)) throw Error('Link rectangle')
                entry.regions.push({
                  x: (x1 - left) / (right - left),
                  y: (top - y2) / (top - bottom),
                  width: (x2 - x1) / (right - left),
                  height: (y2 - y1) / (top - bottom)
                })
                text ??= p.FPDFText_LoadPage(page)
                const length = p.FPDFText_GetBoundedText(text, x1, y2, x2, y1, 0, 0)
                if (length < 0 || length > 100000) throw Error('Link label length')
                const pointer = native.alloc((length + 1) * 2)
                try {
                  const written = p.FPDFText_GetBoundedText(
                    text,
                    x1,
                    y2,
                    x2,
                    y1,
                    pointer,
                    length + 1
                  )
                  entry.labels.push(
                    Buffer.from(m.HEAPU8.slice(pointer, pointer + written * 2))
                      .toString('utf16le')
                      .replace(/\0+$/u, '')
                  )
                  const label = entry.labels.at(-1),
                    rect = entry.regions.at(-1)
                  if (/^Fig(?:ure)?\.?\s*\d+$/iu.test(label.trim())) {
                    const owners = input.units.flatMap((u) =>
                      u.fragments
                        .filter((f) => f.pageNumber === number && contains(rect, f.rect))
                        .map((f) => ({ u, f }))
                    )
                    if (owners.length === 1 && !span(owners[0].u.source, label)) {
                      const r = owners[0].f.rect,
                        hint = qualifiedFigureHit(
                          native,
                          text,
                          [x1, y1, x2, y2],
                          [left + r.x * (right - left), left + (r.x + r.width) * (right - left)],
                          label
                        )
                      if (hint) {
                        entry.contexts ??= []
                        entry.contexts[entry.labels.length - 1] = hint
                      }
                    }
                  }
                } finally {
                  native.free(pointer)
                }
              }
            } finally {
              p.FPDFPage_CloseAnnot(annotation)
            }
          }
        } finally {
          if (text) p.FPDFText_ClosePage(text)
        }
      } finally {
        p.FPDF_ClosePage(page)
      }
    }
    captureNativeLinkOrigins(native, source, input, result, geometry)
    const bookmarks = readOutlines(
      originalDocument,
      native,
      source,
      readDestination,
      sourcePageNumbers
    )
    return {
      ...bookmarks,
      links: result,
      geometry,
      unsafePages,
      unsupportedPages,
      originalTextRegions,
      brokenHotspots,
      provenShearRuns,
      markup,
      // A one-page document has no independent page left to reflow. Preserve
      // its original bytes when every page is affected; multi-page documents
      // can still reflow their unaffected pages safely.
      wholeDocument: bookmarks.wholeDocument || unsupportedPages.size === pageCount
    }
  } finally {
    native.free(at)
  }
}

// Retaining the whole connected component guarantees that a single retry can
// restore both endpoints, including reverse links and cross-page paragraphs.
export function retainLinkedPages(retained, links, units, followLinks = true) {
  let previous
  do {
    previous = retained.size
    if (followLinks)
      for (const link of links) {
        const target = link.destination?.pageNumber
        if (retained.has(link.pageNumber) || retained.has(target)) {
          retained.add(link.pageNumber)
          if (target) retained.add(target)
        }
      }
    for (const unit of units)
      if (unit.fragments.some((f) => retained.has(f.pageNumber)))
        for (const f of unit.fragments) retained.add(f.pageNumber)
  } while (previous !== retained.size)
}

export function mapReflowLinks(
  {
    links,
    geometry,
    outlines,
    outlineCount,
    showOutlines,
    catalogDestinations = [],
    blankPageAnchors = new Map(),
    headingAnchors = new Map(),
    brokenHotspots = [],
    unsupportedPages
  },
  input,
  {
    originals,
    lines,
    crops,
    placements,
    sourcePages,
    firstContent,
    outputPageHeight,
    exactCrops = false,
    footnoteHits
  },
  measure
) {
  const failed = new Set(),
    missingRegions = [],
    mapped = []
  const bestEffort =
    input.reportReflowNavigation === true &&
    input.navigationPolicy === 'content-first-best-effort' &&
    input.allowLinkOmission === true
  // Unknown annotations can depend on named destinations in ways we cannot inspect.
  const optionalTargets = bestEffort && !unsupportedPages?.size
  const omitted = bestEffort ? [...brokenHotspots] : []
  let omittedNavigationTargets = 0
  const missingTarget = (d) => {
    failed.add(d.pageNumber)
    if (
      missingRegions.length > 512 ||
      d.mode !== 1 ||
      d.params.length !== 3 ||
      d.params[2] !== null ||
      !d.params.slice(0, 2).every(Number.isFinite)
    )
      return
    const g = geometry[d.pageNumber - 1]
    missingRegions.push({
      pageNumber: d.pageNumber,
      rect: {
        x: (d.params[0] - g.left) / g.width,
        y: (g.top - d.params[1]) / g.height,
        width: 0,
        height: 0
      }
    })
  }
  // The native destination parser exposes single-precision operands. Match an
  // actual catalog identity at that exact precision, never a nearby coordinate.
  const nativePointKey = (dest) =>
    Number.isSafeInteger(dest?.pageNumber) &&
    dest.pageNumber > 0 &&
    dest.mode === 1 &&
    dest.params?.length === 3 &&
    dest.params[2] === null &&
    dest.params.slice(0, 2).every(Number.isFinite)
      ? JSON.stringify([dest.pageNumber, ...dest.params.slice(0, 2).map(Math.fround)])
      : undefined
  const aliases = new Map(),
    mappedStarts = new Map()
  for (const entry of catalogDestinations) {
    const key = nativePointKey(entry.destination)
    if (key) aliases.set(key, [...(aliases.get(key) ?? []), entry])
  }
  // Publishers often place an XYZ view at a rounded column margin, slightly
  // above the first line. Use a matching native caption or an unambiguous
  // paragraph start, not the closest text anywhere on the page.
  const marginStart = (dest) => {
    const names = aliases.get(nativePointKey(dest))
    if (!names?.length) return
    const g = geometry[dest.pageNumber - 1],
      [x, y] = dest.params
    const unique = (list) => (list.length === 1 ? list[0] : undefined)
    const point = (pageNumber, r) => ({
      pageNumber,
      mode: 1,
      params: [r.x * 595.28, (1 - r.y) * 841.89, null]
    })
    // Rounded coordinates at the top-left page edge describe a page start,
    // not a paragraph in the body. Reuse the first painted source-page item.
    if (x === Math.round(g.left) && y === Math.round(g.top)) {
      const first = firstContent?.get(dest.pageNumber)
      if (first && !first.covered && sourcePages[first.pageNumber - 1]?.includes(dest.pageNumber))
        return point(first.pageNumber, first.rect)
    }
    const rows = input.units.flatMap((unit, index) =>
      unit.fragments[0]?.pageNumber === dest.pageNumber
        ? [{ unit, index, r: unit.fragments[0].rect }]
        : []
    )
    const candidates = names.map((entry) => {
      const name = entry.raw?.decodeText?.() ?? '',
        cap = /^(fig|tbl)(\d+)$/iu.exec(name)
      if (cap) {
        const heading = unique(
          rows.filter(({ unit }) => {
            const m = /^\s*(fig(?:ure)?\.?|table)\s*(\d+)\b/iu.exec(unit.source)
            return m && m[2] === cap[2] && /^t/i.test(cap[1]) === /^t/i.test(m[1])
          })
        )
        if (!heading || Math.abs(g.left + heading.r.x * g.width - x) > 1) return
        const headTop = g.top - heading.r.y * g.height,
          at = placements.get(heading.index)?.[0]
        if (at && y >= headTop && y - headTop < Math.min(5, heading.r.height * g.height))
          return point(at.pageNumber, at.rect)
        if (!/^fig$/iu.test(cap[1])) return
        const image = unique(
          crops.filter((c) => {
            const r = c.source,
              gap = g.top - (r.y + r.height) * g.height - headTop,
              topGap = y - (g.top - r.y * g.height)
            return (
              !c.turn &&
              c.sourcePage === dest.pageNumber &&
              r.width > 0.25 &&
              r.height > 0.12 &&
              r.x >= heading.r.x - 0.002 &&
              r.x + r.width <= heading.r.x + heading.r.width + 0.002 &&
              gap >= -1 &&
              gap < 16 &&
              topGap >= 0 &&
              topGap < 24
            )
          })
        )
        if (image) return point(image.pageNumber, image.target)
      } else if (/^(?:p\d+|sec\d+(?:\.\d+)*)$/iu.test(name)) {
        const section = /^sec(.+)$/iu.exec(name)?.[1]
        const owner = unique(
          rows.filter(({ unit, index, r }) => {
            const dx = g.left + r.x * g.width - x,
              dy = y - (g.top - r.y * g.height)
            const indent =
              !section &&
              dx > 0 &&
              dx <= 2 * r.height * g.height &&
              unit.fragments.length >= 3 &&
              unit.fragments
                .slice(1, 3)
                .every(
                  (f, i) =>
                    f.pageNumber === dest.pageNumber &&
                    f.items?.length &&
                    f.rect.y > unit.fragments[i].rect.y &&
                    f.rect.y - unit.fragments[i].rect.y < r.height * 2 &&
                    Math.abs(g.left + f.rect.x * g.width - x) <= 0.51
                )
            return (
              unit.kind === 'text' &&
              unit.fragments[0].items?.length &&
              (!section || /^(\d+(?:\.\d+)*)\.?\s/u.exec(unit.source)?.[1] === section) &&
              lines.get(index)?.length &&
              (Math.abs(dx) <= 0.51 || indent) &&
              dy >= 0 &&
              dy <= Math.min(r.height * g.height, 9)
            )
          })
        )
        const first = owner && lines.get(owner.index)[0]
        if (first) return point(first.pageNumber, first.rect)
      }
    })
    if (
      candidates[0] &&
      candidates.every((c) => JSON.stringify(c) === JSON.stringify(candidates[0]))
    )
      return candidates[0]
  }
  const namedStart = (dest) => {
    const key = nativePointKey(dest)
    if (!key) return
    if (mappedStarts.has(key)) return mappedStarts.get(key)
    const values = (aliases.get(key) ?? []).map((entry) =>
        mapBlankPageAnchor(
          entry,
          blankPageAnchors,
          firstContent,
          sourcePages,
          placements,
          lines,
          input.units
        )
      ),
      first = values[0],
      result =
        first && values.every((value) => JSON.stringify(value) === JSON.stringify(first))
          ? first
          : marginStart(dest)
    mappedStarts.set(key, result)
    return result
  }
  const affine = (rect, crop) => ({
    pageNumber: crop.pageNumber,
    rect: {
      x: crop.target.x + ((rect.x - crop.source.x) / crop.source.width) * crop.target.width,
      y: crop.target.y + ((rect.y - crop.source.y) / crop.source.height) * crop.target.height,
      width: (rect.width / crop.source.width) * crop.target.width,
      height: (rect.height / crop.source.height) * crop.target.height
    }
  })
  const cropFor = (number, rect) =>
    crops.filter((c) => c.sourcePage === number && contains(rect, c.source))
  const origin = (link) => {
    if (originals.has(link.pageNumber))
      return [{ pageNumber: originals.get(link.pageNumber), rawRect: link.rawRect }]
    if (link.unsupported) return undefined
    if (footnoteHits?.has(link)) return [footnoteHits.get(link)]
    const result = []
    for (const [i, rect] of link.regions.entries()) {
      const images = cropFor(link.pageNumber, rect)
      if (
        images.length === 1 &&
        (!exactCrops ||
          (!images[0].turn &&
            rect.x >= images[0].source.x &&
            rect.y >= images[0].source.y &&
            rect.x + rect.width <= images[0].source.x + images[0].source.width &&
            rect.y + rect.height <= images[0].source.y + images[0].source.height))
      ) {
        result.push(affine(rect, images[0]))
        continue
      }
      const owners = input.units.flatMap((unit, unitIndex) =>
        unit.fragments.some((f) => f.pageNumber === link.pageNumber && contains(rect, f.rect))
          ? [{ unit, unitIndex }]
          : []
      )
      if (owners.length !== 1) return undefined
      const { unit, unitIndex } = owners[0],
        nativeSource = nativeLinkOriginSpan(link, unit, unitIndex, i),
        nativeOccurrence = nativeLinkSourceSpan(link, unit, unitIndex, i),
        source =
          span(unit.source, link.labels[i]) ??
          nativeOccurrence ??
          (() => {
            const hint = link.contexts?.[i]
            if (!hint) return
            const needle = compact(link.labels[i]),
              full = span(unit.source, hint.before + needle + hint.after)
            if (!full) return
            const pos = [...full.text.matchAll(/\S/gu)].map((c) => c.index)
            const start = full.start + pos[hint.before.length],
              end = full.start + pos[hint.before.length + needle.length - 1] + 1
            const text = unit.source.slice(start, end)
            return compact(text) === needle ? { start, text } : undefined
          })()
      if (!source) return undefined
      const target =
        nativeSource ??
        closedNumericHit(unit.source, unit.translation, source, nativeOccurrence) ??
        (compact(source.text) === compact(unit.source)
          ? { start: 0, text: unit.translation }
          : (translatedPdfLinkLabel(
              unit.source,
              unit.translation,
              source.text,
              source.start,
              link.uri
            ) ??
            translatedPdfLinkFragment(unit.source, unit.translation, source.text, source.start) ??
            (unit.kind === 'text'
              ? literalSourceIdentity(unit.source, unit.translation, source.text, source.start)
              : undefined) ??
            (/^(?:https?:\/\/|mailto:|[^\s@]+@)/u.test(source.text) ||
            /^\[\d+(?:\s*[,–-]\s*\d+)*\]$/u.test(source.text) ||
            unit.source === unit.translation
              ? span(unit.translation, source.text)
              : undefined)))
      if (!target) return undefined
      let covered = ''
      for (const line of lines.get(unitIndex) ?? []) {
        const start = Math.max(target.start, line.start),
          end = Math.min(target.start + target.text.length, line.start + line.text.length)
        if (start >= end) continue
        const text = line.text.slice(start - line.start, end - line.start)
        covered += text
        result.push({
          pageNumber: line.pageNumber,
          rect: {
            x: line.rect.x + measure(line.text.slice(0, start - line.start)) / 595.28,
            y: line.rect.y,
            width: measure(text) / 595.28,
            height: line.rect.height
          }
        })
      }
      if (compact(covered) !== compact(target.text)) return undefined
    }
    return result.length ? result : undefined
  }
  const destination = (dest) => {
    const original = originals.get(dest.pageNumber)
    if (original) return { pageNumber: original, mode: dest.mode, params: dest.params }
    // Reflow can split a FitR rectangle across pages; preserve the source page and
    // all four operands rather than replacing its fitted view with an XYZ point.
    if (dest.mode === 5) return undefined
    const { left, top, width, height } = geometry[dest.pageNumber - 1]
    const [a, b] = dest.params
    if ([2, 6].includes(dest.mode) || (dest.mode === 1 && a == null && b == null)) {
      const locations = crops
        .filter((c) => c.sourcePage === dest.pageNumber)
        .map((c) => ({ pageNumber: c.pageNumber, rect: c.target }))
      for (const [index, unit] of input.units.entries())
        if (unit.fragments.some((f) => f.pageNumber === dest.pageNumber))
          locations.push(...(placements.get(index) ?? []))
      locations.sort((a, b) => a.pageNumber - b.pageNumber || a.rect.y - b.rect.y)
      const first = locations[0]
      if (first)
        return {
          pageNumber: first.pageNumber,
          mode: 1,
          params: [first.rect.x * 595.28, (1 - first.rect.y) * 841.89, null]
        }
      const number = sourcePages.findIndex((pages) => pages.includes(dest.pageNumber)) + 1
      return number ? { pageNumber: number, mode: 2, params: [] } : undefined
    }
    const x = [1, 4, 8].includes(dest.mode) ? a : null
    const y = dest.mode === 1 ? b : [3, 7].includes(dest.mode) ? a : null
    const point = {
      x: x == null ? null : (x - left) / width,
      y: y == null ? null : (top - y) / height
    }
    const owns = (r) =>
      (point.x == null || (point.x >= r.x - 0.002 && point.x <= r.x + r.width + 0.002)) &&
      (point.y == null || (point.y >= r.y - 0.002 && point.y <= r.y + r.height + 0.002))
    const images = crops.filter((c) => c.sourcePage === dest.pageNumber && owns(c.source))
    const owners = input.units.flatMap((unit, index) =>
      unit.fragments.some((f) => f.pageNumber === dest.pageNumber && owns(f.rect)) ? [index] : []
    )
    let target
    if (
      images.length === 1 &&
      (!exactCrops ||
        (!images[0].turn &&
          (point.x === null ||
            (point.x >= images[0].source.x &&
              point.x <= images[0].source.x + images[0].source.width)) &&
          (point.y === null ||
            (point.y >= images[0].source.y &&
              point.y <= images[0].source.y + images[0].source.height))))
    )
      target = affine(
        { x: point.x ?? images[0].source.x, y: point.y ?? images[0].source.y, width: 0, height: 0 },
        images[0]
      )
    else if (owners.length === 1) target = placements.get(owners[0])?.[0]
    if (!target) {
      const heading = headingAnchors.get(xyzHeadingKey(dest))
      if (heading?.index !== undefined) target = placements.get(heading.index)?.[0]
      else if (heading?.rect) {
        const matches = cropFor(dest.pageNumber, heading.rect).filter((c) => !c.turn)
        if (matches.length === 1) target = affine(heading.rect, matches[0])
        else if (matches.length > 1 && matches.every((c) => c.pageNumber === matches[0].pageNumber))
          return { pageNumber: matches[0].pageNumber, mode: 2, params: [] }
      }
    }
    if (!target) return namedStart(dest)
    return {
      pageNumber: target.pageNumber,
      mode: 1,
      params: [target.rect.x * 595.28, (1 - target.rect.y) * 841.89, null]
    }
  }
  for (const link of links) {
    if (link.unsupported && originals.has(link.pageNumber) && !link.destination) continue
    const regions = origin(link),
      target = link.destination ? destination(link.destination) : undefined
    if (!regions || (link.destination && !target)) {
      if (bestEffort && link.passive && !link.unsupported) {
        omitted.push({ pageNumber: link.pageNumber, index: link.index, rect: link.rawRect })
        continue
      }
      // Visible or unrecognised annotations still require strict page recovery.
      if (!regions) {
        failed.add(link.pageNumber)
        for (const rect of link.regions) {
          if (missingRegions.length > 512) break
          missingRegions.push({ pageNumber: link.pageNumber, rect })
        }
      }
      if (link.destination && !target) missingTarget(link.destination)
    } else mapped.push({ link, regions, target })
  }
  let mappedOutlines = outlines.map((outline) => {
    const target = outline.destination ? destination(outline.destination) : undefined
    if (outline.destination && !target) {
      if (optionalTargets) omittedNavigationTargets++
      else missingTarget(outline.destination)
    }
    return { ...outline, target }
  })
  // Keep a failed bookmark as a non-clickable group only when it has a
  // surviving child. Recompute indices and visible-descendant counts after pruning.
  if (optionalTargets && mappedOutlines.some((o) => o.destination && !o.target)) {
    const kept = new Set(),
      originalParents = new Set(mappedOutlines.map((o) => o.parent)),
      visible = new Map(),
      indices = new Map()
    for (let i = mappedOutlines.length - 1; i >= 0; i--) {
      const o = mappedOutlines[i],
        children = visible.get(i) ?? 0
      if (!o.target && !children && (o.destination || originalParents.has(i))) continue
      kept.add(i)
      const closed = o.style.Count?.asNumber() < 0
      o.style = { ...o.style }
      delete o.style.Count
      if (children) o.style.Count = PDFNumber.of(closed ? -children : children)
      visible.set(o.parent, (visible.get(o.parent) ?? 0) + 1 + (closed ? 0 : children))
    }
    mappedOutlines = mappedOutlines.flatMap((o, i) => {
      if (!kept.has(i)) return []
      indices.set(i, indices.size)
      return [{ ...o, parent: o.parent < 0 ? -1 : indices.get(o.parent) }]
    })
    outlineCount = visible.get(-1) ?? 0
  }
  const mappedCatalog = catalogDestinations.map((entry) => {
    // The opening view at the top of the first page follows the page edge, not a paragraph.
    const { pageNumber, mode, params } = entry.destination
    const opensAtTop =
      entry.openAction &&
      pageNumber === 1 &&
      !originals.has(1) &&
      sourcePages[0]?.includes(1) &&
      (mode === 3 || mode === 7) &&
      params.length === 1 &&
      Number.isFinite(params[0]) &&
      Math.fround(params[0]) === Math.fround(geometry[0].top) &&
      Number.isFinite(outputPageHeight)
    const target =
      (opensAtTop
        ? { pageNumber: 1, mode, params: [outputPageHeight] }
        : destination(entry.destination)) ??
      mapBlankPageAnchor(
        entry,
        blankPageAnchors,
        firstContent,
        sourcePages,
        placements,
        lines,
        input.units
      )
    if (!target) {
      if (optionalTargets) omittedNavigationTargets++
      else missingTarget(entry.destination)
    }
    return { ...entry, target }
  })
  return {
    failed,
    missingRegions,
    mapped,
    outlines: mappedOutlines,
    outlineCount,
    showOutlines,
    catalogDestinations: optionalTargets ? mappedCatalog.filter((e) => e.target) : mappedCatalog,
    omitted,
    omittedNavigationTargets
  }
}

// Publisher continuation labels describe the original pagination. Keep their
// saved text, but point to the matching legend at its actual output position.
export function linkReflowLegends(document, units, placements) {
  const groups = new Map()
  for (const [index, u] of units.entries()) {
    const m = /^\s*f\s*i\s*g(?:\s*u\s*r\s*e)?\.?\s*(\d+)\b[.:\s]*(.+)$/isu.exec(u.source)
    if (!m) continue
    const list = groups.get(m[1]) ?? []
    list.push({
      index,
      stub: /^(?:legend|caption) on (?:the )?next page\.?$/iu.test(m[2].trim()),
      page: u.fragments[0].pageNumber
    })
    groups.set(m[1], list)
  }
  for (const entries of groups.values()) {
    if (entries.length !== 2) continue
    const from = entries.find((e) => e.stub),
      to = entries.find((e) => !e.stub)
    if (!from || !to || to.page !== from.page + 1) continue
    const f = placements.get(from.index),
      t = placements.get(to.index)?.[0]
    if (f?.length !== 1 || !f[0].text || !t?.text || t.pageNumber < f[0].pageNumber) continue
    const p = document.getPage(f[0].pageNumber - 1),
      target = document.getPage(t.pageNumber - 1),
      r = f[0].rect,
      w = p.getWidth(),
      h = p.getHeight(),
      bounds = [r.x * w, (1 - r.y - r.height) * h, (r.x + r.width) * w, (1 - r.y) * h]
    const annotations = p.node.Annots()
    if (
      annotations?.asArray().some((_, i) => {
        const a = annotations.lookup(i),
          v = a instanceof PDFDict && a.lookup(PDFName.of('Rect'))
        if (!(v instanceof PDFArray) || v.size() !== 4) return true
        const [x, y, x1, y1] = v.asArray().map((_, n) => v.lookup(n)?.asNumber?.())
        return (
          ![x, y, x1, y1].every(Number.isFinite) ||
          (x < bounds[2] && x1 > bounds[0] && y < bounds[3] && y1 > bounds[1])
        )
      })
    )
      continue
    p.node.addAnnot(
      document.context.register(
        document.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Border: [0, 0, 0],
          Rect: bounds,
          Dest: [
            target.ref,
            'XYZ',
            t.rect.x * target.getWidth(),
            (1 - t.rect.y) * target.getHeight(),
            null
          ]
        })
      )
    )
  }
}

export function writeReflowLinks(document, navigation, originals) {
  const { mapped, outlines, outlineCount, showOutlines } = navigation
  const modes = ['', 'XYZ', 'Fit', 'FitH', 'FitV', 'FitR', 'FitB', 'FitBH', 'FitBV']
  const destination = (target) =>
    document.context.obj([
      document.getPage(target.pageNumber - 1).ref,
      PDFName.of(modes[target.mode]),
      ...target.params
    ])
  for (const { link, regions, target } of mapped) {
    const dest = target && destination(target)
    if (originals.has(link.pageNumber)) {
      // Rewrite the existing dictionary, preserving appearance and quad geometry.
      const page = document.getPage(originals.get(link.pageNumber) - 1)
      const annotation = page.node.Annots().lookup(link.index)
      if (dest) {
        const action = annotation.lookup(PDFName.of('A'))
        const owner =
          annotation.has(PDFName.of('Dest')) || !(action instanceof PDFDict) ? annotation : action
        const key = PDFName.of(owner === annotation ? 'Dest' : 'D')
        const previous = owner.lookup(key)
        if (originals.has(link.destination.pageNumber) && previous instanceof PDFArray) {
          // Preserve null FitH/FitV operands and all original view parameters.
          previous.set(0, document.getPage(target.pageNumber - 1).ref)
        } else owner.set(key, dest)
      }
      continue
    }
    for (const { pageNumber, rect } of regions) {
      const page = document.getPage(pageNumber - 1),
        w = page.getWidth(),
        h = page.getHeight()
      const annotation = document.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Border: [0, 0, 0],
        Rect: [
          rect.x * w,
          (1 - rect.y - rect.height) * h,
          (rect.x + rect.width) * w,
          (1 - rect.y) * h
        ],
        ...(dest
          ? { Dest: dest }
          : {
              A: { S: 'URI', URI: PDFString.of(Buffer.from(link.uri, 'utf8').toString('latin1')) }
            })
      })
      page.node.addAnnot(document.context.register(annotation))
    }
  }
  // A copied page already has its source annotations. Resolve all retained
  // indices above before removing hotspots in descending source-index order.
  for (const link of [...(navigation.omitted ?? [])].sort((a, b) => b.index - a.index)) {
    const number = originals.get(link.pageNumber)
    if (!number) continue
    const annotations = document.getPage(number - 1).node.Annots()
    const copied = annotations?.lookup(link.index)
    if (
      !(copied instanceof PDFDict) ||
      copied.lookup(PDFName.of('Subtype')) !== PDFName.of('Link') ||
      copied.has(PDFName.of('AP')) ||
      copied.has(PDFName.of('AA'))
    )
      throw Error('Copied link identity changed')
    annotations.remove(link.index)
  }
  if (!outlines.length) return
  const root = document.context.obj({
    Type: 'Outlines',
    ...(outlineCount ? { Count: outlineCount } : {})
  })
  const rootRef = document.context.register(root)
  const nodes = outlines.map((outline) =>
    document.context.obj({
      Title: outline.title,
      ...outline.style,
      ...(outline.target ? { Dest: destination(outline.target) } : {})
    })
  )
  const refs = nodes.map((node) => document.context.register(node)),
    siblings = new Map()
  for (const [index, outline] of outlines.entries()) {
    const parent = outline.parent < 0 ? root : nodes[outline.parent]
    nodes[index].set(PDFName.of('Parent'), outline.parent < 0 ? rootRef : refs[outline.parent])
    const previous = siblings.get(outline.parent)
    if (previous !== undefined) {
      nodes[index].set(PDFName.of('Prev'), refs[previous])
      nodes[previous].set(PDFName.of('Next'), refs[index])
    } else parent.set(PDFName.of('First'), refs[index])
    parent.set(PDFName.of('Last'), refs[index])
    siblings.set(outline.parent, index)
  }
  document.catalog.set(PDFName.of('Outlines'), rootRef)
  if (showOutlines) document.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'))
}
