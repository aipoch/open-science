import type { PdfTranslationFragment, PdfTranslationSource } from './extraction/source.js'

type Rect = PdfTranslationFragment['rect']
type Unit = PdfTranslationSource['units'][number]
const right = (r: Rect): number => r.x + r.width,
  bottom = (r: Rect): number => r.y + r.height
const within = (r: Rect, b: Rect): boolean =>
  r.x >= b.x - 0.0001 &&
  right(r) <= right(b) + 0.0001 &&
  r.y >= b.y - 0.0001 &&
  bottom(r) <= bottom(b) + 0.0001
const overlaps = (r: Rect, b: Rect): boolean =>
  r.x < right(b) && b.x < right(r) && r.y < bottom(b) && b.y < bottom(r)
const union = (a: Rect, b: Rect): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.max(right(a), right(b)) - Math.min(a.x, b.x),
  height: Math.max(bottom(a), bottom(b)) - Math.min(a.y, b.y)
})
const caption = /^\s*(t\s*a\s*b\s*l\s*e|f\s*i\s*g(?:\s*u\s*r\s*e)?\.?)\s*\d+\b/iu

/** Content-first display only: do not change saved translation identities or the fixed layout. */
export function captionedContentPanels(
  units: readonly Unit[],
  number: number,
  rules: readonly Rect[],
  images: readonly Rect[],
  nativeCells?: readonly { r: Rect; text: string; index: number }[]
): { rect: Rect; ids: string[]; corrections?: Map<PdfTranslationFragment, Rect> }[] {
  const rows = units.flatMap((u) =>
    u.fragments.filter((f) => f.pageNumber === number).map((f) => ({ u, f, r: f.rect }))
  )
  const captions = rows.filter(({ u }) => caption.test(u.source))
  const result: ReturnType<typeof captionedContentPanels> = []
  const cellByIndex = new Map(nativeCells?.map((i) => [i.index, i]))
  const admitNative = (rect: Rect, indices: Set<number>): boolean => {
    const corrections = new Map<PdfTranslationFragment, Rect>(),
      ids = new Set<string>(),
      covered = new Set<number>()
    for (const u of units) {
      const local = u.fragments.filter((f) => f.pageNumber === number),
        items = local.flatMap((f) => f.items),
        selected = items.filter((i) => indices.has(i.index))
      if (!selected.length && !local.some((f) => overlaps(f.rect, rect))) continue
      for (const f of local) {
        if (
          !f.items.length ||
          f.items.some((i) => cellByIndex.get(i.index)?.text !== i.text.trim())
        )
          return false
        const real = f.items.map((i) => cellByIndex.get(i.index)!.r).reduce(union)
        if (!selected.length && overlaps(real, rect)) return false
        corrections.set(f, real)
      }
      if (!selected.length) continue
      if (
        caption.test(u.source) ||
        local.length !== u.fragments.length ||
        selected.length !== items.length
      )
        return false
      for (const i of selected) {
        if (covered.has(i.index)) return false
        covered.add(i.index)
      }
      ids.add(u.id)
    }
    if (!ids.size || covered.size !== indices.size) return false
    result.push({ rect, ids: [...ids], corrections })
    return true
  }
  const admit = (rect: Rect): void => {
    const members = rows.filter(({ r }) => overlaps(r, rect))
    if (
      !members.length ||
      members.some(
        ({ u }) =>
          caption.test(u.source) ||
          u.fragments.some((f) => f.pageNumber !== number || !within(f.rect, rect)) ||
          (!(u.figure && u.sourceOnly) &&
            (u.source.length > 100 || u.source.trim().split(/\s+/u).length > 12))
      )
    )
      return
    result.push({ rect, ids: [...new Set(members.map((m) => m.u.id))] })
  }
  const joined: Rect[] = []
  for (const rule of [...rules].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const prior = joined.at(-1)
    if (
      prior &&
      Math.abs(prior.y - rule.y) < 0.0001 &&
      Math.abs(prior.height - rule.height) < 0.0001 &&
      rule.x <= right(prior) + 0.0001 &&
      right(rule) >= prior.x - 0.0001
    )
      joined[joined.length - 1] = union(prior, rule)
    else joined.push(rule)
  }
  for (const { u, r: c } of captions) {
    if (!/^\s*t/iu.test(u.source)) continue
    // Bottom captions often have no outer frame. A header rule, native cells on
    // both sides, and recurring column positions must agree on the same table.
    const atoms = nativeCells ?? rows.map(({ r, u }) => ({ r, text: u.source }))
    const localRules = joined.filter(
      (r) =>
        r.width > 0.15 &&
        c.y > bottom(r) &&
        c.y - r.y < 0.37 &&
        Math.abs((c.x + right(c) - r.x - right(r)) / 2) < 0.035
    )
    const pairs = localRules
      .flatMap((a, i) =>
        localRules
          .slice(i + 1, i + 2)
          .filter(
            (b) =>
              b.y > bottom(a) &&
              b.y - bottom(a) < 0.005 &&
              Math.abs(b.x - a.x) < 0.003 &&
              Math.abs(right(b) - right(a)) < 0.003 &&
              a.width > 0.15 &&
              c.y > bottom(b) &&
              c.y - bottom(b) < 0.36 &&
              Math.abs((c.x + right(c) - a.x - right(a)) / 2) < 0.035
          )
          .map((b) => ({ a, b }))
      )
      .reverse()
    for (const { a, b } of pairs) {
      const left = a.x - 0.014,
        end = right(a) + 0.014
      const local = atoms.filter(
        ({ r }) =>
          r.x >= left && right(r) <= end && bottom(r) <= c.y + 0.0001 && bottom(r) > a.y - 0.035
      )
      const header = local.filter(({ r }) => bottom(r) <= a.y + 0.002 && a.y - bottom(r) < 0.012)
      const body = local.filter(({ r }) => r.y >= bottom(b) - 0.001)
      if (header.length < 2 || body.length < 4 || body.length > 512) continue
      const height = Math.max(...header.map((v) => v.r.height))
      const bands: (typeof body)[] = []
      for (const v of [...body].sort((l, r) => l.r.y - r.r.y)) {
        const band = bands.at(-1)
        if (band && Math.abs(v.r.y - band[0].r.y) < 0.4 * height) band.push(v)
        else bands.push([v])
      }
      if (
        bands.length < 2 ||
        bands.some(
          (band, i) =>
            band.some((v) => v.text.length > 110) ||
            (i > 0 && band[0].r.y - bands[i - 1][0].r.y > height * 2.6)
        )
      )
        continue
      const aligned = (p: Rect, q: Rect): boolean =>
        Math.abs(p.x - q.x) < height * 0.6 ||
        Math.abs(right(p) - right(q)) < height * 0.6 ||
        Math.abs((p.x + right(p) - q.x - right(q)) / 2) < height * 0.6
      const witnesses = bands.filter(
        (band) => band.length >= 2 && band.some((a) => /\d/u.test(a.text))
      )
      if (witnesses.length < 2) continue
      const first = witnesses.reduce((a, b) => (a.length > b.length ? a : b)),
        spaced = first.filter(
          (v) =>
            witnesses.filter((band) => band.some((w) => aligned(v.r, w.r))).length >=
            Math.max(2, Math.ceil(witnesses.length * 0.6))
        )
      if (
        !spaced.some((v) => spaced.some((w) => w.r.x > right(v.r) + 0.01 * a.width)) ||
        !body.some((v) => /\d/u.test(v.text))
      )
        continue
      const nativeBox = [a, b, ...header.map((v) => v.r), ...body.map((v) => v.r)].reduce(union)
      if (c.y - bottom(nativeBox) > height * 1.5) continue
      if (nativeCells) {
        const selection = new Set([...header, ...body])
        if (
          admitNative(
            nativeBox,
            new Set(nativeCells.filter((i) => selection.has(i)).map((i) => i.index))
          )
        )
          break
        continue
      }
      const members = rows.filter(({ r }) => overlaps(r, nativeBox))
      const box = members.reduce((rect, m) => union(rect, m.r), nativeBox)
      if (
        box.x < left ||
        right(box) > end ||
        box.y < nativeBox.y - height * 0.55 ||
        bottom(box) > c.y + 0.0001
      )
        continue
      admit(box)
      break
    }
    const tops = joined.filter(
      (r) =>
        Math.abs(r.x - c.x) < 0.012 &&
        right(r) >= right(c) - 0.002 &&
        r.y >= bottom(c) - 0.0005 &&
        r.y - bottom(c) < 0.016
    )
    if (tops.length !== 1) continue
    const top = tops[0],
      lines = joined
        .filter(
          (r) =>
            r.y > bottom(top) + 0.003 &&
            Math.abs(r.x - top.x) < 0.004 &&
            Math.abs(right(r) - right(top)) < 0.004
        )
        .sort((a, b) => a.y - b.y)
    if (lines.length < 2 || lines[0].y - top.y > 0.06) continue
    const last = lines[1],
      rect = union(top, last)
    if (rect.height > 0.65) continue
    // Require multiple occupied rows with separated cells. Horizontal rules alone can enclose prose.
    const cells = rows.filter(({ r }) => within(r, rect) && r.y > bottom(lines[0]))
    if (cells.length > 512) continue
    const paired = cells.filter(({ r }) =>
      cells.some(
        ({ r: b }) =>
          b.x >= right(r) - 0.001 &&
          b.x - r.x > rect.width * 0.12 &&
          Math.abs(b.y - r.y) < r.height * 0.3
      )
    )
    // Do not accept only the top portion of a table with more intermediate rules.
    if (
      lines[2] &&
      lines[2].y - last.y < 0.16 &&
      rows.some(
        ({ r }) =>
          r.y > last.y &&
          r.y < lines[2].y &&
          r.x >= rect.x &&
          right(r) <= right(rect) &&
          r.width < rect.width * 0.3
      )
    )
      continue
    // Column-major extraction can put several rows in one long unit. Only
    // override the prose guard if native header columns recur on multiple rows
    // and every text item belongs exclusively to a complete unit in the box.
    if (nativeCells) {
      const inside = nativeCells.filter((i) => overlaps(i.r, rect))
      if (inside.length > 1024) continue
      const headers = inside.filter((i) => bottom(i.r) <= lines[0].y + 0.0001)
      const body = inside.filter((i) => i.r.y >= bottom(lines[0]) - 0.0001)
      const columnCells = body.filter((a) =>
        headers.some((h) => Math.abs(a.r.x - h.r.x) < a.r.height / 2)
      )
      const alignedRows = columnCells.filter((a) =>
        columnCells.some(
          (b) => b.r.x > right(a.r) + rect.width * 0.08 && Math.abs(a.r.y - b.r.y) < a.r.height / 2
        )
      )
      if (alignedRows.some((a) => alignedRows.some((b) => b.r.y > bottom(a.r)))) {
        if (inside.every((i) => within(i.r, rect)))
          admitNative(rect, new Set(inside.map((i) => i.index)))
        continue
      }
    }
    if (paired.some(({ r }) => paired.some(({ r: b }) => b.y > bottom(r)))) admit(rect)
  }
  for (const im of images) {
    if (im.width < 0.2 || im.height < 0.12) continue
    const near = captions.filter(
      ({ u, r }) =>
        !/^\s*t/iu.test(u.source) &&
        ((r.y >= bottom(im) - 0.002 &&
          r.y - bottom(im) < 0.035 &&
          r.x < right(im) &&
          right(r) > im.x) ||
          (r.x >= right(im) - 0.002 && r.x - right(im) < 0.045 && Math.abs(r.y - im.y) < 0.04))
    )
    if (near.length !== 1) continue
    const edge = rows.filter(
      ({ r, u }) =>
        !caption.test(u.source) &&
        u.fragments.length <= 3 &&
        u.source.length <= 80 &&
        u.source.trim().split(/\s+/u).length <= 9 &&
        !/[.!?。！？]$/u.test(u.source) &&
        Math.min(r.width, r.height) < 0.022 &&
        r.width < im.width * 0.45 &&
        r.x >= im.x - 0.045 &&
        right(r) <= right(im) + 0.045 &&
        r.y >= im.y - 0.016 &&
        bottom(r) <= bottom(im) + 0.016 &&
        !overlaps(r, near[0].r) &&
        (near[0].r.x < right(im) - 0.002 || right(r) < near[0].r.x - 0.002)
    )
    if (!edge.some(({ r }) => within(r, im)) || !edge.some(({ r }) => !within(r, im))) continue
    const rect = edge.reduce((a, e) => union(a, e.r), im)
    admit(rect)
  }
  return result
}
