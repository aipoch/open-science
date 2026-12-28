import type { PdfTranslationFragment, PdfTranslationSource } from './extraction/source.js'

type Rect = PdfTranslationFragment['rect']
type Units = PdfTranslationSource['units']

/** Preserve a captioned, graphically bounded panel regardless of the label vocabulary or chart type. */
export function framedFigures(
  units: Units,
  number: number,
  captions: readonly PdfTranslationFragment[],
  rules: readonly Rect[],
  vectors: readonly Rect[],
  nativeRect?: (fragment: PdfTranslationFragment) => Rect | undefined
): { rect: Rect; ids: string[]; corrections: Map<PdfTranslationFragment, Rect> }[] {
  const results: ReturnType<typeof framedFigures> = []
  const right = (r: Rect): number => r.x + r.width,
    end = (r: Rect): number => r.y + r.height
  const rows = units.flatMap((u) =>
    u.fragments.filter((f) => f.pageNumber === number).map((f) => ({ u, f, r: f.rect }))
  )
  for (const { rect: c } of captions) {
    const starts = rules.filter(
      (r) =>
        Math.abs(r.x - c.x) < 0.01 &&
        right(r) >= right(c) - 0.002 &&
        r.y >= end(c) &&
        r.y - end(c) < 0.015
    )
    if (starts.length !== 1) continue
    const top = starts[0],
      bottom = rules
        .filter(
          (r) =>
            r.y > end(top) + 0.02 &&
            r.y - end(top) < 0.6 &&
            Math.abs(r.x - top.x) < 0.002 &&
            Math.abs(right(r) - right(top)) < 0.002
        )
        .sort((a, b) => a.y - b.y)[0]
    if (!bottom) continue
    // Source text boxes may overhang an edge slightly (e.g. a hanging inequality).
    const left = Math.max(0, top.x - 0.003)
    const rect = {
      x: left,
      y: top.y,
      width: Math.min(1, right(top) + 0.003) - left,
      height: end(bottom) - top.y
    }
    const inside = (r: Rect): boolean =>
      r.x >= rect.x - 0.0001 &&
      right(r) <= right(rect) + 0.0001 &&
      r.y >= rect.y &&
      end(r) <= end(rect)
    const members = rows.filter(
      ({ r }) => right(r) > rect.x && r.x < right(rect) && end(r) > rect.y && r.y < end(rect)
    )
    const art = vectors.filter(
      (r) => inside(r) && r.width >= rect.width * 0.12 && r.height >= rect.height * 0.12
    )
    const corrections = new Map<PdfTranslationFragment, Rect>()
    for (const { f, r } of members) {
      if (!inside(r)) {
        const actual = nativeRect?.(f)
        if (actual && inside(actual)) corrections.set(f, actual)
      }
    }
    if (
      !art.length ||
      !members.length ||
      members.some(({ u }) =>
        u.fragments.some((f) => f.pageNumber !== number || !inside(corrections.get(f) ?? f.rect))
      )
    )
      continue
    // Longer descriptions belong to the surrounding prose unless the native drawing encloses them.
    if (
      members.some(
        ({ u, r }) =>
          (u.source.length > 90 || u.source.trim().split(/\s+/u).length > 12) &&
          !art.some((a) => r.x >= a.x && right(r) <= right(a) && r.y >= a.y && end(r) <= end(a))
      )
    )
      continue
    results.push({ rect, ids: [...new Set(members.map(({ u }) => u.id))], corrections })
  }
  return results
}
