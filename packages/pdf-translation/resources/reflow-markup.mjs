/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFObjectCopier, PDFStream } from 'pdf-lib'
import { independent } from './reflow-catalog.mjs'

const name = PDFName.of
const fields = new Set(
  'Type Subtype P NM T Subj Contents CreationDate M F C CA Rect AP QuadPoints'.split(' ')
)
const numeric = (raw) =>
  raw instanceof PDFArray &&
  raw
    .asArray()
    .map((_, i) => raw.lookup(i))
    .map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN))
const enclosed = (a, b, eps = 0) =>
  a.x >= b.x - eps &&
  a.y >= b.y - eps &&
  a.x + a.width <= b.x + b.width + eps &&
  a.y + a.height <= b.y + b.height + eps

const textMarkup = new Set(['/Squiggly', '/Highlight', '/Underline', '/StrikeOut'])

// Match all native text in the owner's rectangle, not just the selected words.
// PDFium emits U+0002 for a discretionary hyphen; PDF.js may keep its dash.
function completeNativeSource(native, text, g, f, source) {
  if (!text) return false
  const args = [
    text,
    g.left + f.x * g.width,
    g.top - f.y * g.height,
    g.left + (f.x + f.width) * g.width,
    g.top - (f.y + f.height) * g.height
  ]
  const count = native.p.FPDFText_GetBoundedText(...args, 0, 0)
  if (count <= 0 || count > 100000) return false
  const ptr = native.alloc(2 * (count + 1))
  try {
    const used = native.p.FPDFText_GetBoundedText(...args, ptr, count + 1)
    if (used < count || used > count + 1) return false
    const compact = (s) => s.normalize('NFC').replace(/\s/gu, '')
    const actual = compact(
        Buffer.from(native.m.HEAPU8.slice(ptr, ptr + 2 * used))
          .toString('utf16le')
          .replace(/\0$/u, '')
      ),
      expected = compact(source)
    let j = 0
    for (let i = 0; i < actual.length; i++) {
      if (
        actual[i] === '\u0002' &&
        /\p{L}/u.test(actual[i - 1] ?? '') &&
        /\p{L}/u.test(actual[i + 1] ?? '')
      ) {
        if (expected[j] === '-') j++
      } else if (actual[i] !== expected[j++]) return false
    }
    return expected.length > 0 && j === expected.length
  } finally {
    native.free(ptr)
  }
}

export function ownedMarkup(original, input, number, index, geometry, native, text) {
  const page = original.getPage(number - 1),
    raw = page.node.Annots()?.lookup(index)
  if (
    !(raw instanceof PDFDict) ||
    !textMarkup.has(raw.lookup(name('Subtype'))?.toString()) ||
    raw.keys().some((k) => !fields.has(k.decodeText()))
  )
    return
  const ap = raw.lookup(name('AP')),
    box = numeric(raw.lookup(name('Rect'))),
    quads = numeric(raw.lookup(name('QuadPoints')))
  if (
    !box ||
    box.length !== 4 ||
    !quads?.length ||
    quads.length % 8 ||
    quads.length > 8192 ||
    ![...box, ...quads].every(Number.isFinite)
  )
    return
  const [l, b, r, t] = box
  if (r <= l || t <= b || quads.some((v, i) => (i % 2 ? v < b || v > t : v < l || v > r))) return
  try {
    for (const [k, v] of raw.entries()) if (k !== name('P')) independent(original, v)
  } catch {
    return
  }
  const g = geometry,
    rect = {
      x: (l - g.left) / g.width,
      y: (g.top - t) / g.height,
      width: (r - l) / g.width,
      height: (t - b) / g.height
    }
  const centers = []
  for (let j = 0; j < quads.length; j += 8) {
    let sx = 0,
      sy = 0
    for (let k = 0; k < 8; k += 2) {
      sx += quads[j + k]
      sy += quads[j + k + 1]
    }
    centers.push({
      x: (sx / 4 - g.left) / g.width,
      y: (g.top - sy / 4) / g.height,
      width: 0,
      height: 0
    })
  }
  const owners = input.units.flatMap((u, i) =>
    u.fragments.length === 1 &&
    u.fragments[0].pageNumber === number &&
    enclosed(rect, u.fragments[0].rect, 4 / Math.max(g.width, g.height) + 0.001) &&
    centers.every((pt) => enclosed(pt, u.fragments[0].rect))
      ? [i]
      : []
  )
  if (owners.length !== 1) return
  const i = owners[0],
    f = input.units[i].fragments[0].rect,
    x = Math.min(f.x, rect.x),
    y = Math.min(f.y, rect.y),
    crop = {
      x,
      y,
      width: Math.max(f.x + f.width, rect.x + rect.width) - x,
      height: Math.max(f.y + f.height, rect.y + rect.height) - y
    }
  if (!enclosed(crop, { x: 0, y: 0, width: 1, height: 1 })) return
  if (
    input.units.some(
      (u, idx) =>
        idx !== i &&
        u.fragments.some(
          (f) =>
            f.pageNumber === number &&
            f.rect.x < crop.x + crop.width &&
            crop.x < f.rect.x + f.rect.width &&
            f.rect.y < crop.y + crop.height &&
            crop.y < f.rect.y + f.rect.height
        )
    )
  )
    return
  const mark = { raw, index: i, number, geometry: g, rect, crop, box, quads }
  const unit = input.units[i]
  if (
    unit.translation.trim() &&
    unit.source !== unit.translation &&
    unit.kind !== 'visual' &&
    completeNativeSource(native, text, g, f, unit.source)
  )
    return { ...mark, omit: true }
  // Without a complete source match use the existing lossless fallback.
  if (
    input.allowLinkOmission &&
    raw.lookup(name('Subtype'))?.toString() === '/Squiggly' &&
    ap instanceof PDFDict &&
    ap.keys().length === 1 &&
    ap.lookup(name('N')) instanceof PDFStream
  )
    return mark
}

export function writeOwnedMarkup(original, document, m, c) {
  const p = document.getPage(c.pageNumber - 1),
    a = c.source,
    b = c.target,
    g = m.geometry
  const xs = (x) => p.getWidth() * (b.x + (((x - g.left) / g.width - a.x) / a.width) * b.width)
  const ys = (y) =>
    p.getHeight() * (1 - b.y - (((g.top - y) / g.height - a.y) / a.height) * b.height)
  const copier = PDFObjectCopier.for(original.context, document.context),
    out = document.context.obj({})
  for (const [k, v] of m.raw.entries())
    if (!['P', 'Rect', 'QuadPoints'].includes(k.decodeText())) out.set(k, copier.copy(v))
  const xy = (coords) => document.context.obj(coords.map((v, i) => (i % 2 ? ys(v) : xs(v))))
  out.set(name('P'), p.ref)
  out.set(name('Rect'), xy(m.box))
  out.set(name('QuadPoints'), xy(m.quads))
  p.node.addAnnot(document.context.register(out))
}
