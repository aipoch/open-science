import type { PdfTranslationFragment, PdfTranslationSource } from './extraction/source.js'
type Rect = PdfTranslationFragment['rect']
const end = (r: Rect): number => r.y + r.height,
  right = (r: Rect): number => r.x + r.width,
  mid = (r: Rect): number => r.x + r.width / 2
const hit = (a: Rect, b: Rect): boolean =>
  a.x < right(b) && b.x < right(a) && a.y < end(b) && b.y < end(a)
const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x - 0.0001 &&
  right(a) <= right(b) + 0.0001 &&
  a.y >= b.y - 0.0001 &&
  end(a) <= end(b) + 0.0001
const union = (a: Rect, b: Rect): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.max(right(a), right(b)) - Math.min(a.x, b.x),
  height: Math.max(end(a), end(b)) - Math.min(a.y, b.y)
})
const caption = /^\s*(?:fig(?:ure)?\.?|图|圖)\s*\d+\s*[:：.]/iu

export function bottomVectorFigures(
  units: PdfTranslationSource['units'],
  number: number,
  clips: readonly Rect[],
  vectors: readonly Rect[],
  painted: readonly Rect[]
): { rect: Rect; ids: string[] }[] {
  const entries = units.flatMap((u) =>
      u.fragments.filter((f) => f.pageNumber === number).map((f) => ({ u, r: f.rect }))
    ),
    panels: { rect: Rect; ids: string[] }[] = []
  const titles = entries.filter((e) => caption.test(e.u.source))
  for (const { r: c } of titles) {
    const nearby = (r: Rect, gap: number): boolean =>
      r.width > 0.12 && r.height > 0.07 && end(r) <= c.y + 0.0005 && c.y - end(r) < gap
    const clipped = clips.filter(
      (r) => nearby(r, 0.05) && Math.abs(mid(c) - mid(r)) < 0.05 && r.width * r.height < 0.65
    )
    if (clipped.length > 1) continue
    let rect = clipped[0]
    if (!rect) {
      const parts = vectors
        .filter((r) => nearby(r, 0.085) && right(r) > c.x - 0.02 && r.x < right(c) + 0.02)
        .sort((a, b) => a.x - b.x)
      if (
        !parts.length ||
        parts.length > 8 ||
        parts.some(
          (r, i) =>
            i > 0 &&
            (Math.abs(end(r) - end(parts[0])) > 0.025 ||
              Math.abs(r.y - parts[0].y) > 0.03 ||
              r.x - right(parts[i - 1]) > 0.11)
        )
      )
        continue
      const core = parts.reduce(union)
      if (Math.abs(mid(core) - mid(c)) > 0.06) continue
      const labels = entries.filter(
        ({ u, r }) =>
          !caption.test(u.source) &&
          u.source.length < 64 &&
          u.source.trim().split(/\s+/u).length <= 8 &&
          r.x >= core.x - 0.085 &&
          right(r) <= right(core) + 0.05 &&
          r.y >= core.y - 0.014 &&
          end(r) < c.y &&
          r.y < end(core) + 0.065
      )
      if (
        !labels.some((e) => /^\d/u.test(e.u.source)) ||
        !labels.some((e) => /[a-z]/iu.test(e.u.source))
      )
        continue
      rect = labels.reduce((box, e) => union(box, e.r), core)
    }
    const members = entries.filter((e) => hit(rect, e.r))
    if (
      members.length < 3 ||
      members.length > 512 ||
      members.some(
        ({ u }) =>
          caption.test(u.source) ||
          u.source.length > 80 ||
          u.source.trim().split(/\s+/u).length > 9 ||
          u.fragments.some((f) => f.pageNumber !== number || !inside(f.rect, rect))
      )
    )
      continue
    if (
      painted.filter((r) => inside(r, rect)).length < 3 ||
      titles.some(
        (e) =>
          e.r !== c &&
          (hit(rect, e.r) ||
            (e.r.y >= end(rect) &&
              e.r.y - end(rect) < 0.05 &&
              Math.abs(mid(e.r) - mid(rect)) < 0.05))
      ) ||
      panels.some((p) => hit(p.rect, rect))
    )
      continue
    panels.push({ rect, ids: [...new Set(members.map((e) => e.u.id))] })
  }
  return panels
}
