import type { PdfLayoutPage, PdfLayoutTextItem, PdfTranslationLayout } from './layout.js'

type LayoutUnit = PdfTranslationLayout['units'][number]

export function samePageSize(left: PdfLayoutPage, right: PdfLayoutPage): boolean {
  return left.width === right.width && left.height === right.height
}

export function sameUnrotatedPageSize(left: PdfLayoutPage, right: PdfLayoutPage): boolean {
  return !left.rotation && !right.rotation && samePageSize(left, right)
}

export function appendLayoutUnitText(head: LayoutUnit, tail: LayoutUnit): void {
  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
}

// Affine geometry requires both font extents. The horizontal source check can
// also admit ordinary runs whose font extents are unavailable.
export function nativeAffineTextItem(i: PdfLayoutTextItem): boolean {
  return (
    !!i &&
    i.dir === 'ltr' &&
    !!i.fontName &&
    i.transform.length === 6 &&
    [...i.transform, i.width, i.height, i.fontAscent!, i.fontDescent!].every(Number.isFinite) &&
    i.width > 0 &&
    i.height > 0 &&
    i.fontAscent! > 0 &&
    i.fontAscent! <= 1 &&
    i.fontDescent! <= 0 &&
    i.fontDescent! >= -1 &&
    i.fontAscent! > i.fontDescent! &&
    i.fontVertical === false
  )
}
export function nativeHorizontalSourceItem(i: PdfLayoutTextItem): boolean {
  return (
    !!i &&
    i.dir === 'ltr' &&
    !!i.fontName &&
    i.transform.length === 6 &&
    [...i.transform, i.width, i.height].every(Number.isFinite) &&
    i.width > 0 &&
    i.height > 0 &&
    i.transform[0] > 0 &&
    i.transform[1] === 0 &&
    i.transform[2] === 0 &&
    Math.abs(i.transform[3] - i.height) < 1e-6 &&
    i.fontVertical === false
  )
}
export function nativeContentsUpright(i: PdfLayoutTextItem): boolean {
  return (
    nativeAffineTextItem(i) &&
    i.transform[0] > 0 &&
    i.transform[1] === 0 &&
    i.transform[2] === 0 &&
    Math.abs(i.transform[3] - i.height) < 1e-6
  )
}

export function nativeReferenceItems(
  unit: LayoutUnit,
  pages: PdfLayoutPage[]
): PdfLayoutTextItem[] {
  const items: PdfLayoutTextItem[] = []
  for (const key of unit.items) {
    const [page, index] = key.split(':').map(Number)
    const nativePage = pages[page - 1],
      item = nativePage?.items[index]
    if (!nativePage || nativePage.page !== page || !item) return []
    items.push(item)
  }
  return items
}

export type Rect = { x: number; y: number; right: number; bottom: number }

export const bounds = (items: Rect[]): Rect => ({
  x: Math.min(...items.map((i) => i.x)),
  y: Math.min(...items.map((i) => i.y)),
  right: Math.max(...items.map((i) => i.right)),
  bottom: Math.max(...items.map((i) => i.bottom))
})

// Use the same native font extent for owned text and competing text.
export function nativeProseProofDomain(items: PdfLayoutTextItem[]): Rect | undefined {
  const rects: Rect[] = []
  for (const item of items) {
    if (!item.str.trim()) continue
    if (
      item.transform.length !== 6 ||
      ![...item.transform, item.width, item.height].every(Number.isFinite) ||
      item.transform[0] <= 0 ||
      item.transform[3] <= 0 ||
      item.transform[1] !== 0 ||
      item.transform[2] !== 0 ||
      item.width < 0 ||
      item.height <= 0 ||
      !Number.isFinite(item.fontAscent) ||
      !Number.isFinite(item.fontDescent)
    )
      return undefined
    const ascent = item.fontAscent!,
      descent = item.fontDescent!
    if (ascent <= descent) return undefined
    rects.push({
      x: item.transform[4],
      right: item.transform[4] + item.width,
      y: item.transform[5] + item.height * descent,
      bottom: item.transform[5] + item.height * ascent
    })
  }
  return rects.length ? bounds(rects) : undefined
}

export function nativeTextOverlapsProof(item: PdfLayoutTextItem, domain: Rect): boolean {
  if (!item.str.trim()) return false
  const rect = nativeProseProofDomain([item])
  return (
    !rect ||
    (rect.x < domain.right &&
      rect.right >= domain.x &&
      rect.bottom > domain.y &&
      rect.y < domain.bottom)
  )
}

// Rotated margin text must be bounded in its own axes before testing a prose row.
export function nativeProseRowOverlap(item: PdfLayoutTextItem, domain: Rect): boolean {
  if (item.transform[1] === 0 && item.transform[2] === 0)
    return nativeTextOverlapsProof(item, domain)
  const [a, b, c, d, x, y] = item.transform,
    advance = Math.hypot(a, b),
    ascent = item.fontAscent,
    descent = item.fontDescent
  if (!item.str.trim()) return false
  if (
    item.fontVertical !== false ||
    item.dir !== 'ltr' ||
    item.width <= 0 ||
    ![...item.transform, item.width, ascent, descent].every(Number.isFinite) ||
    advance <= 0 ||
    ascent! <= descent!
  )
    return true
  const corners = [0, item.width].flatMap((offset) =>
    [descent!, ascent!].map((height) => ({
      x: x + (a / advance) * offset + c * height,
      y: y + (b / advance) * offset + d * height
    }))
  )
  return (
    Math.min(...corners.map((p) => p.x)) < domain.right &&
    Math.max(...corners.map((p) => p.x)) >= domain.x &&
    Math.max(...corners.map((p) => p.y)) > domain.y &&
    Math.min(...corners.map((p) => p.y)) < domain.bottom
  )
}

// Font/metric source bounds only; no glyph repaint or citation reconstruction.
export function nativeReferenceText(items: PdfLayoutTextItem[]): boolean {
  return (
    items.length > 0 &&
    items.length <= 4096 &&
    !!nativeProseProofDomain(items) &&
    items.every(
      (i) =>
        nativeContentsUpright(i) &&
        i.width > 0 &&
        !!i.fontName &&
        i.fontAscent! > 0 &&
        i.fontAscent! <= 1 &&
        i.fontDescent! >= -1 &&
        i.fontDescent! <= 0
    )
  )
}

export function nativeOrderedRows(
  items: PdfLayoutTextItem[],
  allowOverprintedAccent = false,
  allowOverprintedGrave = false,
  allowLocatorPeriod = false
): PdfLayoutTextItem[][] | undefined {
  const rows: PdfLayoutTextItem[][] = []
  for (const item of items) {
    const row = rows.at(-1),
      last = row?.at(-1)
    if (last && Math.abs(last.transform[5] - item.transform[5]) < item.height * 0.01) {
      const overlap = last.transform[4] + last.width - item.transform[4]
      if (
        overlap > item.height * 0.05 &&
        !(
          allowLocatorPeriod &&
          overlap < item.height * 0.07 &&
          item.str === '.' &&
          item.hasEOL &&
          item.fontName === last.fontName &&
          nativeReferencePreprintLocator.test(last.str)
        ) &&
        !(
          allowOverprintedAccent &&
          overlap < item.height * 0.6 &&
          item.transform[4] > last.transform[4] &&
          /^[\p{L}]/u.test(item.str) &&
          (/[˚¨˝]$/u.test(last.str) || (allowOverprintedGrave && /\p{Ll}`$/u.test(last.str)))
        )
      )
        return
      row!.push(item)
    } else {
      if (last && item.transform[5] >= last.transform[5] - item.height * 0.5) return
      rows.push([item])
    }
  }
  return rows
}

export const nativeReferencePreprintLocator = /^\p{L}{2,12}:\d{4}\.\d{4,5}(?:v\d+)?$/u

export function nativeReferenceRows(
  items: PdfLayoutTextItem[],
  allowOverprintedAccent = false,
  allowOverprintedGrave = false,
  allowLocatorPeriod = false
): PdfLayoutTextItem[][] | undefined {
  if (nativeReferenceText(items))
    return nativeOrderedRows(
      items,
      allowOverprintedAccent,
      allowOverprintedGrave,
      allowLocatorPeriod
    )
}

export function nativeAffineTextDomain(i: PdfLayoutTextItem): Rect | undefined {
  if (!nativeAffineTextItem(i)) return
  const [a, b, c, d, x, y] = i.transform,
    advance = Math.hypot(a, b),
    font = Math.hypot(c, d)
  if (
    advance <= 0 ||
    font <= 0 ||
    Math.abs((a * c + b * d) / (advance * font)) > 0.0001 ||
    a * d - b * c <= 0
  )
    return
  const points = [0, i.width].flatMap((u) =>
    [i.fontDescent! * font, i.fontAscent! * font].map((v) => [
      x + (a / advance) * u + (c / font) * v,
      y + (b / advance) * u + (d / font) * v
    ])
  )
  // Retain the exact navigation extent, including its near-quarter-turn snap, separately
  // from the metric extent measured along the actual font axis.
  const quarter = ((Math.round(Math.atan2(-b, a) / (Math.PI / 2)) % 4) + 4) % 4
  let [ux, uy] = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1]
  ][quarter]
  if (Math.hypot(a / advance - ux, -b / advance - uy) > 0.0001) {
    ux = a / advance
    uy = -b / advance
  }
  const nav = [0, i.width].flatMap((u) =>
    [(i.fontAscent! - 1) * font, i.fontAscent! * font].map((v) => [
      x + ux * u + uy * v,
      y - uy * u + ux * v
    ])
  )
  return [...points, ...nav].reduce(
    (r, [x, y]) => ({
      x: Math.min(r.x, x),
      right: Math.max(r.right, x),
      y: Math.min(r.y, y),
      bottom: Math.max(r.bottom, y)
    }),
    { x: Infinity, right: -Infinity, y: Infinity, bottom: -Infinity }
  )
}
