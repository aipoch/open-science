/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
const compact = (s) => s.replace(/\s/gu, '')
const right = (r) => r.x + r.width
const end = (r) => r.y + r.height
const intersect = (a, b) => a.x < right(b) && b.x < right(a) && a.y < end(b) && b.y < end(a)
const union = (a, b) => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.max(right(a), right(b)) - Math.min(a.x, b.x),
  height: Math.max(end(a), end(b)) - Math.min(a.y, b.y)
})
function box(bounds, g) {
  const [l, b, r, t] = bounds
  return {
    x: (l - g.left) / g.width,
    y: (g.top - t) / g.height,
    width: (r - l) / g.width,
    height: (t - b) / g.height
  }
}
function valid(r) {
  return (
    Object.values(r).every(Number.isFinite) &&
    r.width > 0 &&
    r.height > 0 &&
    r.x >= 0 &&
    r.y >= 0 &&
    right(r) <= 1.000001 &&
    end(r) <= 1.000001
  )
}
function rounded(r, g) {
  const scale = Math.min(2, 2400 / Math.max(g.width, g.height)),
    w = Math.ceil(g.width * scale),
    h = Math.ceil(g.height * scale),
    x = Math.floor(r.x * w) / w,
    y = Math.floor(r.y * h) / h
  return { x, y, width: Math.ceil(right(r) * w) / w - x, height: Math.ceil(end(r) * h) / h - y }
}

function beginsWithNativeTitle(unit, title) {
  if (unit.source !== unit.translation || !compact(unit.source).startsWith(title)) return false
  let prefix = ''
  for (const item of unit.fragments[0].items ?? []) {
    prefix += compact(item.text)
    if (prefix === title) return true
    if (!title.startsWith(prefix)) break
  }
  return false
}

// PDF producers may emit one native text object per letter; their italic ink
// overlaps horizontally. Paint the complete run only if it is isolated.
export function shearIsland(native, page, g, input, number, provenRuns) {
  if (native.p.FPDFPage_CountObjects(page) > 5000) return new Map()
  let objects
  try {
    objects = native.objects(page)
  } catch {
    return new Map()
  }
  const result = new Map(),
    at = native.alloc(24),
    all = objects.filter((o) => o.type === 1).map((o) => ({ ...o, r: box(o.bounds, g) }))
  const foreignForms = objects.filter((o) => o.type === 5).map((o) => box(o.bounds, g))
  const changed = input.units
    .filter((u) => u.translation !== u.source)
    .flatMap((u) => u.fragments.filter((f) => f.pageNumber === number).map((f) => f.rect))
  try {
    let run = [],
      prev
    const finish = () => {
      if (run.length >= 1 && run.length <= 256) {
        const ink = run.map((o) => o.r).reduce(union),
          // A narrow punctuation mark in otherwise normal-sized horizontal text
          // may need a little blank space to meet the raster planner's minimum.
          dy = Math.max(0, (0.0051 - ink.height) / 2),
          rect = { ...ink, y: ink.y - dy, height: ink.height + 2 * dy },
          seen = new Set(run),
          vis = rounded(rect, g)
        const isolated =
          !foreignForms.some((r) => intersect(r, vis)) &&
          !all.some((o) => !seen.has(o) && intersect(o.r, vis))
        if (provenRuns && run.length > 1 && isolated && valid(ink)) {
          const owners = input.units.flatMap((u, index) =>
            u.fragments.some((f) => f.pageNumber === number && intersect(f.rect, vis))
              ? [{ u, index }]
              : []
          )
          const owner = owners.length === 1 ? owners[0] : undefined,
            f = owner?.u.fragments[0],
            spelling = compact(run.map((o) => o.text).join(''))
          if (
            f &&
            owner.u.kind === 'text' &&
            owner.u.fragments.length === 1 &&
            owner.u.translation !== owner.u.source &&
            spelling &&
            compact(owner.u.source) === spelling &&
            f.items?.length &&
            compact(f.items.map((i) => i.text).join('')) === spelling &&
            [
              Math.abs(ink.x - f.rect.x) * g.width,
              Math.abs(right(ink) - right(f.rect)) * g.width,
              Math.abs(ink.y - f.rect.y) * g.height,
              Math.abs(end(ink) - end(f.rect)) * g.height
            ].every((diff) => diff <= ink.height * g.height * 0.35)
          ) {
            provenRuns.set(owner.index, new Set(run.map((o) => o.i)))
            for (const o of run) result.set(o.obj, null)
          }
        }
        if (
          valid(rect) &&
          (run.length > 1 ||
            (dy > 0 && dy * g.height <= 2 && ink.width * g.width >= 4 && run[0].text?.trim())) &&
          rect.width >= 0.005 &&
          rect.height >= 0.005 &&
          !changed.some((r) => intersect(r, vis)) &&
          isolated
        )
          for (const o of run) result.set(o.obj, rect)
      }
      run = []
      prev = undefined
    }
    for (const o of all) {
      if (!valid(o.r) || !native.p.FPDFPageObj_GetMatrix(o.obj, at)) {
        finish()
        continue
      }
      const m = [...native.m.HEAPF32.slice(at / 4, at / 4 + 6)],
        [a, b, c, d] = m
      if (!m.every(Number.isFinite) || a <= 0 || b !== 0 || d <= 0 || !c || Math.abs(c / d) > 0.5) {
        finish()
        continue
      }
      const last = run.at(-1)
      if (
        last &&
        (o.i !== last.i + 1 ||
          m.slice(0, 4).some((v, i) => v !== prev[i]) ||
          Math.abs(m[5] - prev[5]) > 0.25 ||
          m[4] <= prev[4] ||
          (o.r.x - right(last.r)) * g.width > Math.max(last.r.height, o.r.height) * g.height * 0.65)
      )
        finish()
      run.push(o)
      prev = m
    }
    finish()
    return result
  } finally {
    native.free(at)
  }
}

export const xyzHeadingKey = (d) =>
  d?.mode === 1 &&
  d.params?.length === 3 &&
  d.params.slice(0, 2).every(Number.isFinite) &&
  (d.params[2] === 0 || d.params[2] === null)
    ? JSON.stringify([d.pageNumber, ...d.params.slice(0, 2).map(Math.fround)])
    : undefined

export function nativeOutlineAnchors(native, source, input, nav, catalog) {
  const aliases = new Set(
      catalog
        .filter((e) => e.raw)
        .map((e) => xyzHeadingKey(e.destination))
        .filter(Boolean)
    ),
    anchors = new Map(),
    byPage = new Map(),
    regions = []
  for (const o of nav.outlines ?? []) {
    const key = xyzHeadingKey(o.destination)
    if (!key || !aliases.has(key)) continue
    const title = compact(o.title.decodeText())
    if (title.length < 3 || title.length > 200) continue
    const n = o.destination.pageNumber
    const list = byPage.get(n) ?? []
    list.push({ key, title, d: o.destination })
    byPage.set(n, list)
  }
  const { p, m } = native,
    at = native.alloc(32)
  try {
    for (const [n, entries] of byPage) {
      if (entries.length > 128 || nav.unsafePages.has(n)) continue
      const pg = p.FPDF_LoadPage(source.doc, n - 1)
      if (!pg) continue
      let text
      try {
        text = p.FPDFText_LoadPage(pg)
        if (!text) continue
        const count = p.FPDFText_CountChars(text),
          g = nav.geometry[n - 1]
        if (count < 1 || count > 30000) continue
        let spelling = ''
        const indices = []
        for (let i = 0; i < count; i++) {
          const cp = p.FPDFText_GetUnicode(text, i)
          if (!cp || cp > 0x10ffff) continue
          const c = String.fromCodePoint(cp)
          if (!c.trim()) continue
          spelling += c
          for (let j = 0; j < c.length; j++) indices.push(i)
        }
        const rows = input.units.flatMap((u, index) =>
          u.fragments.filter((f) => f.pageNumber === n).map((f) => ({ u, index, r: f.rect }))
        )
        for (const { key, title, d } of entries) {
          if (entries.some((e) => e.key === key && e.title !== title)) continue
          const start = spelling.indexOf(title)
          if (start < 0 || spelling.indexOf(title, start + 1) >= 0) continue
          let rect,
            prev,
            ok = true,
            near = false
          for (let k = start; k < start + title.length; k++) {
            const i = indices[k]
            if (k > start && i === indices[k - 1]) continue
            if (p.FPDFText_GetCharAngle(text, i) !== 0) {
              if (!p.FPDFText_GetMatrix(text, i, at)) {
                ok = false
                break
              }
              const [a, b, c, d] = m.HEAPF32.slice(at / 4, at / 4 + 4)
              if (
                ![a, b, c, d].every(Number.isFinite) ||
                a <= 0 ||
                b !== 0 ||
                d <= 0 ||
                Math.abs(c / d) > 0.5
              ) {
                ok = false
                break
              }
            }
            if (!p.FPDFText_GetCharBox(text, i, at, at + 8, at + 16, at + 24)) {
              ok = false
              break
            }
            const [l, r, b, t] = m.HEAPF64.slice(at / 8, at / 8 + 4),
              h = t - b,
              cur = box([l, b, r, t], g)
            if (
              !valid(cur) ||
              (prev &&
                (l < prev.l - 0.5 ||
                  l - prev.r > Math.max(h, prev.h) * 1.6 ||
                  Math.abs(b - prev.b) > Math.max(h, prev.h) * 0.6))
            ) {
              ok = false
              break
            }
            if (
              (k === start || /^\d+[.)、]$/u.test(spelling.slice(start, k))) &&
              Math.abs(d.params[0] - l) <= Math.max(2, h * 0.2) &&
              d.params[1] >= t - h * 0.15 &&
              d.params[1] <= t + Math.max(2, h * 0.8)
            )
              near = true
            rect = rect ? union(rect, cur) : cur
            prev = { l, r, b, h }
          }
          if (!ok || !near || !rect) continue
          const owners = rows.filter((row) => intersect(row.r, rounded(rect, g)))
          if (
            owners.length === 1 &&
            owners[0].u.fragments.length === 1 &&
            (compact(owners[0].u.source) === title || beginsWithNativeTitle(owners[0].u, title))
          ) {
            anchors.set(key, { index: owners[0].index })
            continue
          }
          if (rect.width < 0.005 || rect.height < 0.005) continue
          // The heading may already be visible inside a larger unchanged crop.
          // Mapping will still require exactly one painted region containing it.
          anchors.set(key, { rect })
          if (owners.length) continue
          const vis = rounded(rect, g),
            args = [
              text,
              g.left + vis.x * g.width,
              g.top - vis.y * g.height,
              g.left + right(vis) * g.width,
              g.top - end(vis) * g.height
            ],
            length = p.FPDFText_GetBoundedText(...args, 0, 0)
          if (length < 1 || length > 512) continue
          const ptr = native.alloc((length + 1) * 2)
          try {
            const size = p.FPDFText_GetBoundedText(...args, ptr, length + 1)
            if (
              size <= 0 ||
              size > length + 1 ||
              compact(
                Buffer.from(m.HEAPU8.slice(ptr, ptr + 2 * size))
                  .toString('utf16le')
                  .replace(/\0$/u, '')
              ) !== title
            )
              continue
          } finally {
            native.free(ptr)
          }
          anchors.set(key, { rect })
          regions.push({ pageNumber: n, rect })
        }
      } finally {
        if (text) p.FPDFText_ClosePage(text)
        p.FPDF_ClosePage(pg)
      }
    }
  } finally {
    native.free(at)
  }
  return { anchors, regions }
}
