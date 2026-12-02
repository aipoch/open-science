/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker. */
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { deflateSync } from 'node:zlib'
import * as fontkit from 'fontkit'
import { PDFDocument, PDFName, StandardFonts, degrees, rgb } from 'pdf-lib'
import { engine } from './pdfium.mjs'
import { writeOwnedMarkup } from './reflow-markup.mjs'
import { nativeOutlineAnchors } from './reflow-local-text.mjs'
import { italicMathRuns } from './reflow-italic.mjs'
import { readReflowCatalog, writeReflowCatalog } from './reflow-catalog.mjs'
import { readBlankPageAnchors } from './reflow-page-anchors.mjs'
import { readNativeReflowRetention } from './reflow-native-retention.mjs'
import {
  readReflowLinks,
  retainLinkedPages,
  mapReflowLinks,
  linkReflowLegends,
  writeReflowLinks
} from './reflow-links.mjs'

const width = 595.28,
  height = 841.89,
  margin = 44,
  size = 11,
  leading = 18
const contentWidth = width - margin * 2,
  bottom = height - margin
const key = (text) => text.normalize('NFC').replace(/\s/gu, '')
const union = (a, b) => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
  height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y)
})
const touches = (a, b, pad = 3) =>
  a.x <= b.x + b.width + pad &&
  a.x + a.width + pad >= b.x &&
  a.y <= b.y + b.height + pad &&
  a.y + a.height + pad >= b.y
const inside = (a, b) =>
  a.x + a.width / 2 >= b.x &&
  a.x + a.width / 2 <= b.x + b.width &&
  a.y + a.height / 2 >= b.y &&
  a.y + a.height / 2 <= b.y + b.height
const contains = (a, b) =>
  a.x >= b.x - 0.002 &&
  a.y >= b.y - 0.002 &&
  a.x + a.width <= b.x + b.width + 0.002 &&
  a.y + a.height <= b.y + b.height + 0.002

// Recursive whitespace cuts keep headings above columns and read the left
// column completely before a right-column References heading. Unit IDs/indices
// remain unchanged, so saved translations and diagnostics still bind exactly.
function readingOrder(entries, depth = 0) {
  if (entries.length < 2 || depth > 24) return entries
  const boxes = entries.map((entry) =>
    entry.fragments.map((fragment) => fragment.rect).reduce(union)
  )
  for (const [axis, extent, minimum] of [
    ['x', 'width', 0.012],
    ['y', 'height', 0.008]
  ]) {
    const intervals = boxes
      .map((rect) => [rect[axis], rect[axis] + rect[extent]])
      .sort((a, b) => a[0] - b[0])
    let end = intervals[0][1],
      best
    for (const [start, right] of intervals.slice(1)) {
      if (start - end >= minimum && (!best || start - end > best.gap))
        best = { at: (end + start) / 2, gap: start - end }
      end = Math.max(end, right)
    }
    if (!best) continue
    const before = [],
      after = []
    entries.forEach((entry, index) =>
      (boxes[index][axis] + boxes[index][extent] / 2 < best.at ? before : after).push(entry)
    )
    if (before.length && after.length)
      return [...readingOrder(before, depth + 1), ...readingOrder(after, depth + 1)]
  }
  return entries
}

// PNG encoding stays inside the bounded worker; no files, browser or external executable.
function png(pixels, stride, x, y, w, h) {
  const scan = Buffer.alloc((w * 3 + 1) * h)
  for (let row = 0; row < h; row++)
    for (let col = 0; col < w; col++) {
      const at = (y + row) * stride + (x + col) * 4,
        out = row * (w * 3 + 1) + 1 + col * 3
      scan[out] = pixels[at + 2]
      scan[out + 1] = pixels[at + 1]
      scan[out + 2] = pixels[at]
    }
  const chunk = (name, data) => {
    const type = Buffer.from(name),
      body = Buffer.concat([type, data])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const result = Buffer.alloc(data.length + 12)
    result.writeUInt32BE(data.length)
    body.copy(result, 4)
    result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(w)
  header.writeUInt32BE(h, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// Use the visible page intersection for both background safety and graphic crops.
function graphicRect([left, low, right, high], { left: originX, top, width, height }) {
  const x = Math.max(0, (left - originX) / width),
    y = Math.max(0, (top - high) / height)
  return {
    x,
    y,
    width: Math.max(0, Math.min(1, (right - originX) / width) - x),
    height: Math.max(0, Math.min(1, (top - low) / height) - y)
  }
}

function readGraphics(native, page, includeText = false) {
  const { p } = native,
    objects = [],
    matrixBuffer = native.alloc(24)
  // A publisher Form may wrap the entire page. Walk through it to locate
  // actual figures, rather than copying its body text as one giant image.
  const multiply = (a, b) => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ]
  let visited = 0
  const visit = (object, matrix, depth) => {
    if (++visited > 100000 || depth > 16) throw Error('PDF graphic nesting limit')
    const type = p.FPDFPageObj_GetType(object)
    if (type === 1 && !includeText) return
    if (type === 5 && p.FPDFPageObj_GetMatrix(object, matrixBuffer)) {
      const next = multiply(matrix, [
        ...native.m.HEAPF32.slice(matrixBuffer / 4, matrixBuffer / 4 + 6)
      ])
      for (let i = 0; i < p.FPDFFormObj_CountObjects(object); i++)
        visit(p.FPDFFormObj_GetObject(object, i), next, depth + 1)
      return
    }
    const b = native.bounds(object),
      corners = [
        [b[0], b[1]],
        [b[0], b[3]],
        [b[2], b[1]],
        [b[2], b[3]]
      ].map(([x, y]) => [
        matrix[0] * x + matrix[2] * y + matrix[4],
        matrix[1] * x + matrix[3] * y + matrix[5]
      ])
    objects.push({
      type,
      bounds: [
        Math.min(...corners.map((c) => c[0])),
        Math.min(...corners.map((c) => c[1])),
        Math.max(...corners.map((c) => c[0])),
        Math.max(...corners.map((c) => c[1]))
      ]
    })
  }
  try {
    for (let i = 0; i < p.FPDFPage_CountObjects(page); i++)
      visit(p.FPDFPage_GetObject(page, i), [1, 0, 0, 1, 0, 0], 0)
  } finally {
    native.free(matrixBuffer)
  }
  return objects
}

// Match the pixels actually embedded by crop(), including outward rounding.
function cropPixels(rect, pw, ph) {
  const x = Math.max(0, Math.floor(rect.x * pw)),
    y = Math.max(0, Math.floor(rect.y * ph))
  return {
    x,
    y,
    width: Math.max(1, Math.min(pw - x, Math.ceil((rect.x + rect.width) * pw) - x)),
    height: Math.max(1, Math.min(ph - y, Math.ceil((rect.y + rect.height) * ph) - y))
  }
}

function planGraphics(objects, input, number, footerUnits, geometry, pw, ph) {
  const dimensions = geometry[number - 1]
  const translated = input.units.flatMap((unit) =>
    unit.source !== unit.translation
      ? unit.fragments.filter((fragment) => fragment.pageNumber === number).map((f) => f.rect)
      : []
  )
  const safeCrop = (rect) => {
    const pixels = cropPixels(rect, pw, ph),
      visible = {
        x: pixels.x / pw,
        y: pixels.y / ph,
        width: pixels.width / pw,
        height: pixels.height / ph
      }
    return !translated.some((fragment) => touches(visible, fragment, 0))
  }
  let rules
  const graphics = []
  for (const region of input.originalRegions ?? []) {
    if (region.pageNumber !== number) continue
    const r = region.rect
    if (safeCrop(r)) {
      graphics.push({ ...r })
      continue
    }
    // A saved three-rule table includes padding. A translated caption or note can
    // touch that padding without touching any part of the actual table.
    if (r.width < 0.1 || r.height < 0.025) continue
    rules ??= objects
      .filter((o) => o.type === 2)
      .map((o) => graphicRect(o.bounds, dimensions))
      .filter((b) => b.width >= 0.09 && b.height * dimensions.height <= 2)
      .sort((a, b) => a.y - b.y)
    const aligned = rules.filter(
      (b) =>
        b.y >= r.y &&
        b.y + b.height <= r.y + r.height &&
        Math.abs(b.x - r.x) <= 0.004 &&
        Math.abs(b.x + b.width - r.x - r.width) <= 0.004
    )
    if (aligned.length < 3) continue
    const top = aligned[0],
      bottom = aligned.at(-1),
      end = bottom.y + bottom.height
    if (
      top.y - r.y > 0.004 ||
      r.y + r.height - end > 0.004 ||
      !aligned.some((b) => b.y > top.y + top.height + 0.004 && b.y + b.height < bottom.y - 0.004)
    )
      continue
    const tight = { ...r, y: top.y, height: end - top.y }
    if (!safeCrop(tight)) continue
    // Do not cut a label straddling either outer rule, or claim a block of prose.
    const members = input.units.filter((u) =>
      u.fragments.some((f) => f.pageNumber === number && touches(f.rect, tight, 0))
    )
    if (
      members.length >= 3 &&
      members.every(
        (u) =>
          u.kind === 'visual' &&
          u.source === u.translation &&
          u.fragments.every((f) => f.pageNumber === number && contains(f.rect, tight))
      )
    )
      graphics.push(tight)
  }
  for (const object of objects) {
    if (object.type === 1) continue
    const [left, low, right, high] = object.bounds
    if (
      (right - left < 3 && high - low < 3) ||
      right < left ||
      high < low ||
      ![left, low, right, high].every(Number.isFinite)
    )
      continue
    const rect = graphicRect(object.bounds, dimensions)
    if (rect.width * rect.height > 0.85) continue
    // A decorative path can surround prose. Keep the translation without copying
    // its source into an image. Raster handling remains with the existing policy.
    if (object.type !== 3 && !safeCrop(rect)) continue
    // Merge connected diagram paths into one crop, retaining labels in place.
    let merged = rect
    for (let i = 0; i < graphics.length;) {
      if (touches(merged, graphics[i], 0.006) && safeCrop(union(merged, graphics[i]))) {
        merged = union(merged, graphics.splice(i, 1)[0])
        i = 0
      } else i++
    }
    graphics.push(merged)
  }
  // Isolated rules/underlines are decoration, not separate figures. Keep
  // disconnected crops separate: a same-row union can absorb adjacent prose.
  for (let i = graphics.length - 1; i >= 0; i--)
    if (graphics[i].width < 0.005 || graphics[i].height < 0.005) graphics.splice(i, 1)
  // Expand crops to keep protruding labels with their figures.
  const pageUnits = readingOrder(
    input.units.flatMap((unit, unitIndex) => {
      const fragments = unit.fragments.filter((fragment) => fragment.pageNumber === number)
      return fragments.length && !footerUnits.has(unitIndex) ? [{ unit, fragments }] : []
    })
  )
  for (const graphic of graphics)
    for (const { unit, fragments } of pageUnits) {
      if (unit.source !== unit.translation || unit.kind === 'text' || unit.kind === 'reference')
        continue
      if (/^(?:Table|Tab\.|Figure|Fig\.)\s*\d/iu.test(unit.source)) continue
      for (const fragment of fragments)
        if (
          fragment.rect.height < 0.045 &&
          inside(fragment.rect, graphic) &&
          safeCrop(union(graphic, fragment.rect))
        )
          Object.assign(graphic, union(graphic, fragment.rect))
    }
  // Rendering a larger source crop already paints every pixel of a nested one.
  // Old snapshots can contain both individual listing rows and the entire block.
  const ordered = graphics.sort(
    (a, b) => b.width * b.height - a.width * a.height || a.y - b.y || a.x - b.x
  )
  const unique = []
  for (const r of ordered)
    if (
      !unique.some(
        (g) =>
          r.x >= g.x &&
          r.y >= g.y &&
          r.x + r.width <= g.x + g.width &&
          r.y + r.height <= g.y + g.height
      )
    )
      unique.push(r)
  return unique.sort((a, b) => a.y - b.y || a.x - b.x)
}

// Select repeated download notices, not arbitrary marginalia or vertical axis labels.
function repeatedDownloadMargins(units) {
  const groups = new Map(),
    byPage = new Map()
  for (const [index, unit] of units.entries()) {
    if (
      unit.source !== unit.translation ||
      unit.fragments.length !== 1 ||
      !/\bdownloaded from\s+https?:\/\//iu.test(unit.source) ||
      !/\bterms (?:and|&) conditions\b/iu.test(unit.source)
    )
      continue
    const [f] = unit.fragments,
      r = f.rect
    if (
      f.items?.length !== 1 ||
      typeof f.items[0]?.text !== 'string' ||
      f.items[0].text.trim() !== unit.source.trim() ||
      r.width > 0.025 ||
      r.height < 0.55 ||
      (r.x + r.width > 0.05 && r.x < 0.95)
    )
      continue
    const key = unit.source.trim(),
      entries = groups.get(key) ?? []
    entries.push({ index, number: f.pageNumber, rect: r, key })
    groups.set(key, entries)
  }
  for (const entries of groups.values()) {
    if (new Set(entries.map((e) => e.number)).size !== entries.length || entries.length < 2)
      continue
    for (const entry of entries) byPage.set(entry.number, byPage.has(entry.number) ? null : entry)
  }
  return byPage
}

function arxivMarginStamps(units) {
  const byPage = new Map()
  for (const [index, u] of units.entries()) {
    if (u.source !== u.translation || u.fragments.length !== 1) continue
    const r = u.fragments[0].rect,
      t = u.source.trim()
    if (
      !/^arXiv:\d{4}\.\d{4,5}(?:v\d+)?\s+\[[A-Za-z][A-Za-z.-]+\]\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/u.test(
        t
      ) ||
      r.height < 0.22 ||
      r.width > 0.045 ||
      !(r.x + r.width < 0.08 || r.x > 0.92) ||
      u.fragments[0].items?.length !== 1 ||
      u.fragments[0].items[0].text !== u.source
    )
      continue
    const number = u.fragments[0].pageNumber
    byPage.set(number, byPage.has(number) ? null : { index, number, rect: r, key: t, omit: true })
  }
  return byPage
}

function nativeNoticeMatches(native, page, bounds, expected) {
  const { p } = native,
    text = p.FPDFText_LoadPage(page)
  if (!text) return false
  try {
    const [left, bottom, right, top] = bounds,
      args = [text, left, top, right, bottom],
      length = p.FPDFText_GetBoundedText(...args, 0, 0)
    if (length < 1 || length > expected.length + 8) return false
    const ptr = native.alloc((length + 1) * 2)
    try {
      const used = p.FPDFText_GetBoundedText(...args, ptr, length + 1)
      return (
        used > 0 &&
        used <= length + 1 &&
        Buffer.from(native.m.HEAPU8.slice(ptr, ptr + used * 2))
          .toString('utf16le')
          .replace(/\0+$/u, '')
          .trim() === expected
      )
    } finally {
      native.free(ptr)
    }
  } finally {
    p.FPDFText_ClosePage(text)
  }
}

// Rotate the entire raster, never omit publisher markings. Refuse mixed-content
// strips and pages with incoming destinations (their mapping assumes an unrotated crop).
function manuscriptStripTurn(native, page, rect, number, geometry, entries, objects, navigation) {
  if (rect.height < 0.6 || rect.width > 0.05 || (rect.x + rect.width > 0.065 && rect.x < 0.935))
    return 0
  const hits = entries.filter(({ fragments }) => fragments.some((f) => touches(f.rect, rect, 0)))
  const label = hits[0]?.unit.source.trim()
  if (
    hits.length < 2 ||
    hits.length > 12 ||
    !/^(?:[\p{L}\d-]{1,20}\s+){0,3}(?:author|accepted) manuscript$/iu.test(label ?? '')
  )
    return 0
  if (
    !hits.every(
      ({ unit, fragments }) =>
        unit.source === unit.translation &&
        unit.source.trim() === label &&
        unit.fragments.length === 1 &&
        fragments[0].items?.length === 1 &&
        typeof fragments[0].items[0]?.text === 'string' &&
        fragments[0].items[0].text.trim() === label &&
        contains(fragments[0].rect, rect)
    )
  )
    return 0
  if (
    navigation.links.some(
      (l) =>
        l.pageNumber === number && (l.unsupported || l.regions.some((r) => touches(r, rect, 0)))
    ) ||
    [...navigation.links, ...navigation.outlines, ...navigation.catalogDestinations].some(
      (l) => l.destination?.pageNumber === number
    )
  )
    return 0
  const paint = objects.filter((o) => touches(graphicRect(o.bounds, geometry), rect, 0))
  const backgrounds = paint.filter(
    (o) =>
      o.type === 2 &&
      contains(rect, graphicRect(o.bounds, geometry)) &&
      contains(graphicRect(o.bounds, geometry), rect)
  )
  if (backgrounds.length !== 1) return 0
  const expected = Array(hits.length).fill(label).join(' '),
    bounds = backgrounds[0].bounds
  if (!nativeNoticeMatches(native, page, bounds, expected)) return 0
  // The snapshot supplies the label but not its rotation. Read the actual text matrix.
  let inventory
  try {
    inventory = native.objects(page)
  } catch {
    return 0
  }
  const owners = inventory.filter(
    (o) => o.type === 1 && touches(graphicRect(o.bounds, geometry), rect, 0)
  )
  if (
    owners.length !== 1 ||
    owners[0].text.trim() !== expected ||
    !contains(graphicRect(owners[0].bounds, geometry), rect)
  )
    return 0
  // A neighboring box border can bleed into the edge of the band, away from
  // all native lettering. Preserve those pixels; don't admit a diagram inside it.
  const [left, , right] = bounds,
    [textLeft, , textRight] = owners[0].bounds
  if (
    paint.some((o) => {
      if (o === backgrounds[0]) return false
      const [l, b, r, t] = o.bounds
      return !(
        o.type === 2 &&
        Math.min(r - l, t - b) <= 2 &&
        ((r > right && l >= right - 2 && l > textRight) ||
          (l < left && r <= left + 2 && r < textLeft))
      )
    })
  )
    return 0
  const ptr = native.alloc(24)
  try {
    // A narrow path can also be a scientific illustration. Require a plain
    // unstroked rectangular fill in page space, not just a similar bounding box.
    const { p, m } = native,
      back = inventory.find((o) => o.type === 2 && o.bounds.every((v, i) => v === bounds[i]))?.obj
    if (
      !back ||
      !p.FPDFPath_GetDrawMode(back, ptr, ptr + 4) ||
      !m.HEAP32[ptr / 4] ||
      m.HEAP32[ptr / 4 + 1] ||
      !p.FPDFPageObj_GetMatrix(back, ptr) ||
      m.HEAPF32[ptr / 4 + 1] !== 0 ||
      m.HEAPF32[ptr / 4 + 2] !== 0
    )
      return 0
    const count = p.FPDFPath_CountSegments(back),
      points = []
    if (count !== 4 && count !== 5) return 0
    for (let i = 0; i < count; i++) {
      const seg = p.FPDFPath_GetPathSegment(back, i)
      if (
        !seg ||
        p.FPDFPathSegment_GetType(seg) !== (i === 0 ? 2 : 0) ||
        !p.FPDFPathSegment_GetPoint(seg, ptr, ptr + 4) ||
        Boolean(p.FPDFPathSegment_GetClose(seg)) !== (i === count - 1)
      )
        return 0
      points.push([...m.HEAPF32.slice(ptr / 4, ptr / 4 + 2)])
    }
    const [p0, p1, p2, p3, last] = points
    if (last && (last[0] !== p0[0] || last[1] !== p0[1])) return 0
    if (
      p0[0] === p2[0] ||
      p0[1] === p2[1] ||
      ![0, 1].some(
        (a) =>
          p0[a] === p1[a] && p1[1 - a] === p2[1 - a] && p2[a] === p3[a] && p3[1 - a] === p0[1 - a]
      )
    )
      return 0
    if (!native.p.FPDFPageObj_GetMatrix(owners[0].obj, ptr)) return 0
    const [a, b, c, d] = native.m.HEAPF32.slice(ptr / 4, ptr / 4 + 4)
    if (
      ![a, b, c, d].every(Number.isFinite) ||
      b * c >= 0 ||
      Math.abs(a / b) > 1e-6 ||
      Math.abs(d / c) > 1e-6
    )
      return 0
    return b < 0 ? 90 : -90
  } finally {
    native.free(ptr)
  }
}

// Keep an unresolved navigation endpoint in a visible source crop. The mapper
// will re-test its actual output geometry; never assign a nearby text destination.
function navigationCrops(input, missing, crops, geometry) {
  if (!missing?.length || missing.length > 512) return
  const byPage = new Map(),
    owners = new Set()
  let entries = 0,
    remainingChecks = 1_000_000
  const add = (page, region) => {
    if (!byPage.has(page)) byPage.set(page, [])
    byPage.get(page).push(region)
  }
  for (const [i, unit] of input.units.entries())
    for (const f of unit.fragments) {
      if (++entries > 12000) return
      add(f.pageNumber, { rect: f.rect, owner: i })
    }
  for (const c of crops) add(c.sourcePage, { rect: c.source })
  const patches = []
  for (const hit of missing) {
    const n = hit.pageNumber,
      g = geometry[n - 1],
      r = hit.rect
    // Include the original context below an XYZ view, including the blank
    // margin itself. Never emit an empty patch as a surrogate destination.
    let box = {
      x: r.x - 1 / g.width,
      y: r.y - 1 / g.height,
      width: r.width + 2 / g.width,
      height: r.height + 2 / g.height
    }
    if (!r.width && !r.height) {
      box.width += 12 / g.width
      box.height += 36 / g.height
    }
    const overlaps = (a, b) =>
      a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
    const selected = new Set()
    let count = 0,
      ok = true
    const local = [...(byPage.get(n) ?? []), ...patches.filter((p) => p.pageNumber === n)]
    for (;;) {
      remainingChecks -= local.length
      if (remainingChecks < 0) return
      const hits = local.filter((f) => !selected.has(f) && overlaps(f.rect, box))
      if (!hits.length) break
      if (++count > 32) {
        ok = false
        break
      }
      for (const f of hits) {
        selected.add(f)
        box = union(box, f.rect)
      }
      if (
        box.x < 0 ||
        box.y < 0 ||
        box.x + box.width > 1 ||
        box.y + box.height > 1 ||
        box.height > 0.49 ||
        box.width > 0.88
      ) {
        ok = false
        break
      }
    }
    if (!ok || !selected.size || ![box.x, box.y, box.width, box.height].every(Number.isFinite))
      continue
    // Keep the whole semantic unit native, including any isolated sibling
    // fragments outside this box. Don't divide a translation by source length.
    const ids = [...new Set([...selected].flatMap((f) => (f.owner === undefined ? [] : [f.owner])))]
    if (
      ids.some((i) =>
        input.units[i].fragments.some((f) => {
          if (f.pageNumber === n && contains(f.rect, box)) return false
          const peers = byPage.get(f.pageNumber)
          remainingChecks -= peers.length
          // The rest of this owner also stays native. A cropped fragment may
          // not include ink attributed to a different unit or graphic.
          const g = geometry[f.pageNumber - 1],
            scale = Math.min(2, 2400 / Math.max(g.width, g.height)),
            pw = Math.ceil(g.width * scale),
            ph = Math.ceil(g.height * scale),
            px = cropPixels(f.rect, pw, ph),
            visible = { x: px.x / pw, y: px.y / ph, width: px.width / pw, height: px.height / ph }
          return (
            remainingChecks < 0 ||
            !f.items?.length ||
            peers.some((peer) => peer.owner !== i && overlaps(peer.rect, visible))
          )
        })
      )
    )
      continue
    for (const i of ids) owners.add(i)
    for (let j = patches.length - 1; j >= 0; j--) if (selected.has(patches[j])) patches.splice(j, 1)
    patches.push({ pageNumber: n, rect: box })
  }
  if (!patches.length || !input.units.some((u, i) => u.source !== u.translation && !owners.has(i)))
    return
  return { patches, owners }
}

export async function generateReflow(
  input,
  retainedLinkPages = new Set(),
  localLinkRetry = 0,
  cropPass = 0
) {
  const originalInput = input
  const document = await PDFDocument.create({ updateMetadata: false }),
    bytes = await readFile(new URL('./NotoSansSC-Regular.otf', import.meta.url)),
    face = fontkit.create(bytes)
  document.registerFontkit({
    create(data) {
      const font = fontkit.create(data),
        subset = font.createSubset.bind(font)
      font.createSubset = () => {
        const value = subset()
        value.encodeStream = () => Readable.from([value.encode()])
        return value
      }
      return font
    }
  })
  // Keep distinct Unicode identities for characters sharing the same glyph outline.
  const aliases = new Map(),
    ranks = new Map(),
    missingModifiers = new Set(),
    fonts = []
  for (const unit of input.units)
    for (const char of unit.translation) {
      if (ranks.has(char) || /\s/u.test(char)) continue
      const glyph = face.glyphForCodePoint(char.codePointAt(0)).id
      if (!glyph) {
        if (/^[\u02b0-\u02ff]$/u.test(char)) missingModifiers.add(char)
        continue
      }
      const list = aliases.get(glyph) ?? []
      ranks.set(char, list.length)
      list.push(char)
      aliases.set(glyph, list)
    }
  const count = Math.max(1, ...[...aliases.values()].map((a) => a.length))
  for (let i = 0; i < count; i++)
    fonts.push(
      await document.embedFont(bytes, { subset: true, features: { liga: false, kern: false } })
    )
  // Only admit fallback glyphs with verified Unicode round trips in PDF.js.
  const fallbackWidths = new Map(),
    fallback = ['\u2044', '\u223c'].filter(
      (char) =>
        !face.hasGlyphForCodePoint(char.codePointAt(0)) &&
        input.units.some((u) => u.translation.includes(char))
    )
  if (fallback.length) {
    const symbol = await document.embedFont(StandardFonts.Symbol)
    for (const char of fallback) {
      fallbackWidths.set(char, symbol.widthOfTextAtSize(char, size))
      ranks.set(char, fonts.length)
    }
    fonts.push(symbol)
  }
  if (missingModifiers.size) {
    const bytes = await readFile(new URL('./DejaVuSans-Modifiers.ttf', import.meta.url)),
      supplemental = fontkit.create(bytes),
      glyphs = new Set()
    let font
    for (const ch of missingModifiers) {
      const glyph = supplemental.glyphForCodePoint(ch.codePointAt(0)).id
      if (!glyph || glyphs.has(glyph)) continue
      font ??= await document.embedFont(bytes, {
        subset: true,
        features: { liga: false, kern: false }
      })
      glyphs.add(glyph)
      fallbackWidths.set(ch, font.widthOfTextAtSize(ch, size))
      ranks.set(ch, fonts.length)
    }
    if (font) fonts.push(font)
  }
  const math = await italicMathRuns(document, input.units, fonts, ranks, fallbackWidths, size)
  const measure = (text) =>
    [...text].reduce(
      (sum, char) =>
        sum +
        (fallbackWidths.get(char) ??
          (face.glyphForCodePoint(char.codePointAt(0)).advanceWidth / face.unitsPerEm) * size),
      0
    )
  const lines = (text) => {
    const result = []
    let line = ''
    const add = (token) => {
      if (token === '\n') {
        result.push(line)
        line = ''
        return
      }
      if (measure(line + token) <= contentWidth) {
        line += token
        return
      }
      if (line.trim()) {
        result.push(line.trimEnd())
        line = ''
      }
      token = token.trimStart()
      for (const char of token) {
        if (measure(line + char) > contentWidth) {
          result.push(line)
          line = ''
        }
        line += char
      }
    }
    for (const token of text
      .replace(/\r\n?/gu, '\n')
      .match(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|\n|[^\S\n]+|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu
      ) ?? [])
      add(token)
    if (line.trim()) result.push(line.trimEnd())
    return result
  }
  const native = await engine(),
    source = native.open(input.data),
    { p } = native
  const sourcePageNumbers = [],
    sourcePages = [],
    originalPageNumbers = [],
    placements = new Map(),
    linePlacements = new Map(),
    cropPlacements = [],
    footnoteHits = new Map(),
    firstContent = new Map(),
    originalPlacements = new Map(),
    layoutFailures = []
  // An original page without any replacement needs no reflow at all. In particular,
  // bibliography text must not be expanded into overlapping screenshots of rows.
  const changedPages = new Set(
    input.units
      .filter((unit) => unit.translation !== unit.source)
      .flatMap((unit) => unit.fragments.map((fragment) => fragment.pageNumber))
  )
  const footerCandidates = input.units.flatMap((unit, index) =>
    unit.translation === unit.source && /^\d{1,6}$/u.test(unit.source.trim())
      ? unit.fragments
          .filter(
            ({ rect }) =>
              rect.y > 0.9 &&
              rect.x > 0.3 &&
              rect.x + rect.width < 0.7 &&
              rect.width < 0.15 &&
              rect.height < 0.035
          )
          .map((fragment) => ({ index, fragment, number: Number(unit.source.trim()) }))
      : []
  )
  // Require a consecutive number at the same footer position on a neighboring
  // source page; a lone numeric table value must remain original content.
  const footerUnits = new Set(
    footerCandidates
      .filter((candidate) =>
        footerCandidates.some(
          (peer) =>
            Math.abs(peer.fragment.pageNumber - candidate.fragment.pageNumber) === 1 &&
            peer.number - candidate.number ===
              peer.fragment.pageNumber - candidate.fragment.pageNumber &&
            Math.abs(peer.fragment.rect.y - candidate.fragment.rect.y) < 0.015 &&
            Math.abs(peer.fragment.rect.x - candidate.fragment.rect.x) < 0.03
        )
      )
      .map((candidate) => candidate.index)
  )
  // Record actual paint emission, independently of joined unit source mappings.
  // A later draw must not cover the first destination's visible line rectangle.
  const content = (rect, kind, unitIndex) => {
    const pageNumber = sourcePageNumbers.length
    for (const previous of firstContent.values())
      if (
        previous.pageNumber === pageNumber &&
        rect.x < previous.rect.x + previous.rect.width &&
        rect.x + rect.width > previous.rect.x &&
        rect.y < previous.rect.y + previous.rect.height &&
        rect.y + rect.height > previous.rect.y
      )
        previous.covered = true
    if (!firstContent.has(sourceNumber))
      firstContent.set(sourceNumber, {
        pageNumber,
        rect: { ...rect },
        kind,
        unitIndex,
        covered: false
      })
  }
  let originalDocument
  let page, cursor, sourceNumber
  const newPage = () => {
    if (sourcePageNumbers.length >= 2000) throw Error('Reflow page limit')
    page = document.addPage([width, height])
    cursor = margin
    sourcePageNumbers.push(sourceNumber)
    sourcePages.push([sourceNumber])
  }
  const markSources = (number, sources = [sourceNumber]) => {
    const mapped = sourcePages[number - 1]
    for (const source of sources) if (!mapped.includes(source)) mapped.push(source)
    mapped.sort((a, b) => a - b)
  }
  const place = (unitIndex, rect, text = '', number = sourcePageNumbers.length) => {
    markSources(
      number,
      input.units[unitIndex].fragments.map((f) => f.pageNumber)
    )
    const fragments = placements.get(unitIndex) ?? []
    const previous = fragments.at(-1)
    if (previous?.pageNumber === number && text && previous.text) {
      previous.rect = union(previous.rect, rect)
      previous.text += '\n' + text
    } else fragments.push({ pageNumber: number, rect, text })
    placements.set(unitIndex, fragments)
  }
  try {
    // Match fixed-layout generation: rewriting a signed document invalidates its signature.
    if (p.FPDF_GetSignatureCount(source.doc) !== 0)
      throw Object.assign(new Error('PDF generation rejected'), {
        failure: { code: 'unsupported-layout' }
      })
    if (p.FPDF_GetPageCount(source.doc) !== input.pages.length) throw Error('Source pages changed')
    originalDocument = await PDFDocument.load(input.data, { updateMetadata: false })
    const catalog = readReflowCatalog(originalDocument)
    const directionObjects = new Map()
    const sourceLinks = catalog.wholeDocument
      ? {}
      : readReflowLinks(
          native,
          source,
          input,
          originalDocument,
          (page, number, glyph, geometry) => {
            let objects = directionObjects.get(number)
            if (!objects) {
              objects = readGraphics(native, page, true)
                .filter((object) => object.type === 1)
                .map((object) => ({ rect: graphicRect(object.bounds, geometry) }))
              directionObjects.set(number, objects)
            }
            const owners = objects.filter(({ rect }) => contains(glyph, rect))
            if (owners.length !== 1) return
            const rect = owners[0].rect,
              dimensions = input.pages[number - 1],
              scale = Math.min(2, 2400 / Math.max(dimensions.width, dimensions.height)),
              pw = Math.ceil(dimensions.width * scale),
              ph = Math.ceil(dimensions.height * scale),
              pixels = cropPixels(rect, pw, ph),
              visible = {
                x: pixels.x / pw,
                y: pixels.y / ph,
                width: pixels.width / pw,
                height: pixels.height / ph
              }
            // Crops discarded as small decoration by planGraphics cannot prove
            // that unsupported text will actually be emitted.
            if (rect.width < 0.005 || rect.height < 0.005) return
            if (objects.some((object) => object !== owners[0] && touches(visible, object.rect, 0)))
              return
            // Preserve the complete original native object, including the pixels
            // actually cropped. No translated paragraph may be captured with it.
            if (
              input.units.some(
                (unit) =>
                  unit.source !== unit.translation &&
                  unit.fragments.some(
                    (fragment) =>
                      fragment.pageNumber === number && touches(visible, fragment.rect, 0)
                  )
              )
            )
              return
            // Keep the native rectangle: feeding rounded normalized coordinates
            // back through cropPixels can round outward by another pixel.
            return rect
          },
          new Set(
            catalog.destinations.flatMap((entry) => (entry.raw ? [entry.raw.decodeText()] : []))
          )
        )
    if (!catalog.wholeDocument && !sourceLinks.wholeDocument) {
      const { anchors, regions } = nativeOutlineAnchors(
        native,
        source,
        input,
        sourceLinks,
        catalog.destinations ?? []
      )
      sourceLinks.headingAnchors = anchors
      sourceLinks.originalTextRegions.push(...regions)
    }
    if (sourceLinks.originalTextRegions?.length)
      input = {
        ...input,
        originalRegions: [...(input.originalRegions ?? []), ...sourceLinks.originalTextRegions]
      }
    sourceLinks.catalogDestinations = catalog.destinations ?? []
    // Unsupported actions and unresolved destinations can depend on document-
    // level structures that copying individual pages cannot preserve safely.
    if (catalog.wholeDocument || sourceLinks.wholeDocument)
      return {
        data: input.data.slice(),
        layoutFailures: input.units.flatMap((unit, unitIndex) =>
          unit.translation === unit.source
            ? []
            : [
                {
                  unitIndex,
                  code: catalog.wholeDocument ? 'document-structure' : 'annotations',
                  phase: 'planning',
                  pageNumbers: [...new Set(unit.fragments.map((f) => f.pageNumber))],
                  fragmentCount: unit.fragments.length
                }
              ]
        ),
        reflow: {
          sourcePageNumbers: input.pages.map((_, i) => i + 1),
          sourcePages: input.pages.map((_, i) => [i + 1]),
          originalPageNumbers: input.pages.map((_, i) => i + 1),
          units: input.units.map((unit, unitIndex) => ({
            unitIndex,
            fragments: unit.fragments.map((f) => ({ ...f, text: '' }))
          }))
        }
      }
    const inheritedLinkRetention = retainedLinkPages.size > 0
    // copyPages may follow a link into another page. Strip every original
    // page's bead index from the private parse before copying any of them.
    if (catalog.articleThreads)
      for (const src of originalDocument.getPages()) src.node.delete(PDFName.of('B'))
    const allMarks = sourceLinks.markup ?? [],
      marks = allMarks.filter((m) => !m.omit)
    if (marks.length) {
      const indices = new Set(marks.map((m) => m.index))
      input = {
        ...input,
        originalRegions: [
          ...(input.originalRegions ?? []),
          ...marks.map((m) => ({ pageNumber: m.number, rect: m.crop }))
        ],
        units: input.units.map((u, i) => {
          if (!indices.has(i)) return u
          if (u.source !== u.translation)
            layoutFailures.push({
              unitIndex: i,
              code: 'annotations',
              phase: 'planning',
              pageNumbers: [u.fragments[0].pageNumber],
              fragmentCount: 1
            })
          return { ...u, kind: 'visual', translation: u.source }
        })
      }
    }
    for (const number of sourceLinks.unsupportedPages ?? []) retainedLinkPages.add(number)
    // The text renderer cannot reproduce native script/font identities. Keep
    // accepted targets in the original request and report source retention;
    // only this private planning view uses the existing original-visual path.
    const nativeRetention = readNativeReflowRetention(
      native,
      source,
      input,
      sourceLinks.geometry,
      false,
      'unsafe-only',
      sourceLinks.links,
      sourceLinks.provenShearRuns
    )
    if (nativeRetention.units.size) {
      input = {
        ...input,
        originalRegions: [
          ...(input.originalRegions ?? []),
          ...(nativeRetention.regions ?? []).map(({ pageNumber, rect }) => ({ pageNumber, rect }))
        ],
        units: input.units.map((unit, unitIndex) => {
          // Only proved native owners enter this set. A long paragraph may
          // contain the same scientific superscript as a short label.
          if (!nativeRetention.units.has(unitIndex)) return unit
          if (unit.translation !== unit.source)
            layoutFailures.push({
              unitIndex,
              code: 'unsupported-layout',
              phase: 'planning',
              pageNumbers: [...new Set(unit.fragments.map((f) => f.pageNumber))],
              fragmentCount: unit.fragments.length
            })
          return { ...unit, kind: 'visual', translation: unit.source }
        })
      }
      changedPages.clear()
      for (const unit of input.units)
        if (unit.source !== unit.translation)
          for (const fragment of unit.fragments) changedPages.add(fragment.pageNumber)
    }
    sourceLinks.blankPageAnchors = readBlankPageAnchors(
      native,
      source,
      input,
      sourceLinks.catalogDestinations,
      sourceLinks.geometry,
      sourceLinks.unsafePages
    )
    // One local retry can copy a failed link endpoint while still mapping the
    // other endpoint into translated content. Subsequent retries retain the
    // existing connected component when that local repair is insufficient.
    if (!localLinkRetry)
      retainLinkedPages(
        retainedLinkPages,
        sourceLinks.links,
        input.units,
        // Unsupported annotations already supplied their exact affected pages.
        // Do not traverse every otherwise-valid link from those pages during the
        // first plan; only a real mapping failure justifies full graph fallback.
        inheritedLinkRetention || !(sourceLinks.unsupportedPages?.size ?? 0)
      )
    const retainedPages = new Set(retainedLinkPages)
    for (const number of sourceLinks.unsafePages) retainedPages.add(number)
    for (const number of nativeRetention.pages) retainedPages.add(number)
    // A page-sized raster may contain body text and figures absent from the OCR
    // layer. Dropping it loses content; inserting it duplicates the translated body.
    // Only an explicit, separate original region can establish that it is a figure.
    for (const number of changedPages) {
      if (retainedPages.has(number)) continue
      const nativePage = p.FPDF_LoadPage(source.doc, number - 1)
      try {
        const objects = readGraphics(native, nativePage)
        for (const object of objects) {
          if (object.type !== 3) continue
          const rect = graphicRect(object.bounds, sourceLinks.geometry[number - 1])
          if (rect.width * rect.height <= 0.85) continue
          const separateFigure = input.originalRegions?.some(
            (region) =>
              region.pageNumber === number &&
              contains(rect, region.rect) &&
              !input.units.some(
                (unit) =>
                  unit.source !== unit.translation &&
                  unit.fragments.some(
                    (fragment) =>
                      fragment.pageNumber === number && touches(fragment.rect, region.rect, 0)
                  )
              )
          )
          if (!separateFigure) {
            retainedPages.add(number)
            break
          }
        }
      } finally {
        p.FPDF_ClosePage(nativePage)
      }
    }
    const isolateJoined =
      cropPass > 0 &&
      localLinkRetry &&
      retainedPages.size &&
      [...retainedPages].every((n) => retainedLinkPages.has(n)) &&
      !sourceLinks.unsafePages.size &&
      !nativeRetention.pages.size
    if (isolateJoined) {
      input = {
        ...input,
        units: input.units.map((u, i) => {
          if (
            !u.fragments.some((f) => retainedPages.has(f.pageNumber)) ||
            !u.fragments.some((f) => !retainedPages.has(f.pageNumber))
          )
            return u
          if (u.source !== u.translation)
            layoutFailures.push({
              unitIndex: i,
              code: 'annotations',
              phase: 'planning',
              pageNumbers: [...new Set(u.fragments.map((f) => f.pageNumber))],
              fragmentCount: u.fragments.length
            })
          return { ...u, translation: u.source, kind: 'visual' }
        })
      }
    }
    // Copy unsafe pages intact. Extend the fallback across joined paragraphs so
    // their source text cannot also be emitted on a neighboring reflowed page.
    let previousSize
    do {
      previousSize = retainedPages.size
      for (const unit of input.units)
        if (
          !(isolateJoined && unit.source === unit.translation) &&
          unit.fragments.some((fragment) => retainedPages.has(fragment.pageNumber))
        )
          for (const fragment of unit.fragments) retainedPages.add(fragment.pageNumber)
    } while (retainedPages.size !== previousSize)
    for (const number of retainedPages) changedPages.delete(number)
    for (const [unitIndex, unit] of input.units.entries())
      if (
        unit.translation !== unit.source &&
        unit.fragments.some((fragment) => retainedPages.has(fragment.pageNumber))
      )
        layoutFailures.push({
          unitIndex,
          code: unit.fragments.some((f) => nativeRetention.pages.has(f.pageNumber))
            ? 'unsupported-layout'
            : unit.fragments.some((f) => retainedLinkPages.has(f.pageNumber))
              ? 'annotations'
              : 'unsupported-layout',
          phase: 'planning',
          pageNumbers: [...new Set(unit.fragments.map((fragment) => fragment.pageNumber))],
          fragmentCount: unit.fragments.length
        })
    const margins = new Map([
        ...repeatedDownloadMargins(input.units),
        ...arxivMarginStamps(input.units)
      ]),
      emittedNotices = new Set()
    for (let number = 1; number <= input.pages.length; number++) {
      sourceNumber = number
      if (!changedPages.has(number)) {
        if (sourcePageNumbers.length >= 2000) throw Error('Reflow page limit')
        originalDocument ??= await PDFDocument.load(input.data, { updateMetadata: false })
        const [originalPage] = await document.copyPages(originalDocument, [number - 1])
        document.addPage(originalPage)
        sourcePageNumbers.push(number)
        sourcePages.push([number])
        originalPageNumbers.push(sourcePageNumbers.length)
        originalPlacements.set(number, sourcePageNumbers.length)
        for (const [index, unit] of input.units.entries())
          for (const fragment of unit.fragments)
            if (fragment.pageNumber === number) place(index, fragment.rect)
        // Original pages are complete page objects and cannot share a text-flow page.
        page = undefined
        cursor = margin
        continue
      }
      // Keep the active reflow page across source-page boundaries. Original-page
      // identity is retained separately; it must not force a mostly empty output page.
      const dimensions = input.pages[number - 1],
        nativePage = p.FPDF_LoadPage(source.doc, number - 1)
      let bitmap
      try {
        const marginNotice = margins.get(number)
        const inventory = readGraphics(native, nativePage, Boolean(marginNotice))
        const objects = marginNotice ? inventory.filter((o) => o.type !== 1) : inventory
        const scale = Math.min(2, 2400 / Math.max(dimensions.width, dimensions.height))
        const pw = Math.ceil(dimensions.width * scale),
          ph = Math.ceil(dimensions.height * scale)
        const crop = async (rect, turn = 0) => {
          if (!bitmap) {
            bitmap = p.FPDFBitmap_Create(pw, ph, 1)
            if (!bitmap) throw Error('Bitmap allocation')
            p.FPDFBitmap_FillRect(bitmap, 0, 0, pw, ph, 0xffffffff)
            p.FPDF_RenderPageBitmap(
              bitmap,
              nativePage,
              0,
              0,
              pw,
              ph,
              0,
              allMarks.some((m) => m.number === number) ? 0 : 1
            )
          }
          const { x, y, width: w, height: h } = cropPixels(rect, pw, ph)
          const stride = p.FPDFBitmap_GetStride(bitmap),
            at = p.FPDFBitmap_GetBuffer(bitmap)
          const image = await document.embedPng(
            png(native.m.HEAPU8.subarray(at, at + stride * ph), stride, x, y, w, h)
          )
          let drawWidth = Math.min(
              contentWidth,
              turn ? rect.height * dimensions.height : rect.width * dimensions.width
            ),
            drawHeight = drawWidth * (turn ? w / h : h / w)
          if (drawHeight > bottom - margin) {
            drawWidth *= (bottom - margin) / drawHeight
            drawHeight = bottom - margin
          }
          if (!page || cursor + drawHeight > bottom + 0.001) newPage()
          markSources(sourcePageNumbers.length)
          const target = {
            x: margin / width,
            y: cursor / height,
            width: drawWidth / width,
            height: drawHeight / height
          }
          page.drawImage(image, {
            x: margin + (turn === 90 ? drawWidth : 0),
            y: height - cursor - (turn === -90 ? 0 : drawHeight),
            width: turn ? drawHeight : drawWidth,
            height: turn ? drawWidth : drawHeight,
            ...(turn ? { rotate: degrees(turn) } : {})
          })
          content(target, 'crop')
          cropPlacements.push({
            turn,
            sourcePage: number,
            source: { x: x / pw, y: y / ph, width: w / pw, height: h / ph },
            target,
            pageNumber: sourcePageNumbers.length
          })
          cursor += drawHeight + 12
          return target
        }
        const graphics = planGraphics(
          objects,
          input,
          number,
          footerUnits,
          sourceLinks.geometry,
          pw,
          ph
        )
        let compactNotice = false
        if (marginNotice) {
          const r = marginNotice.rect,
            geometry = sourceLinks.geometry[number - 1]
          const nearbyText = inventory.filter(
            (o) => o.type === 1 && touches(graphicRect(o.bounds, geometry), r, 0)
          )
          const nativeBox =
            nearbyText.length === 1 ? graphicRect(nearbyText[0].bounds, geometry) : null
          const strip = marginNotice.omit && nativeBox ? union(nativeBox, r) : r
          const inStrip = (box) =>
            marginNotice.omit ? contains(box, strip) : contains(box, r) && contains(r, box)
          const nearby = inventory.filter((o) => touches(graphicRect(o.bounds, geometry), r, 0))
          // The crop may originate from either a saved region or PDFium's rotated
          // glyph fallback. Only replace an isolated single native text object.
          compactNotice =
            nearby.length === 1 &&
            nearby[0].type === 1 &&
            inStrip(graphicRect(nearby[0].bounds, geometry)) &&
            !input.units.some(
              (u, i) =>
                i !== marginNotice.index &&
                u.fragments.some((f) => f.pageNumber === number && touches(f.rect, r, 0))
            ) &&
            !sourceLinks.links.some(
              (l) => l.pageNumber === number && l.regions.some((b) => touches(b, r, 0))
            ) &&
            graphics.every((b) => !touches(b, strip, 0) || inStrip(b)) &&
            [...marginNotice.key].every(
              (c) => /\s/u.test(c) || face.hasGlyphForCodePoint(c.codePointAt(0))
            ) &&
            nativeNoticeMatches(native, nativePage, nearby[0].bounds, marginNotice.key)
          if (compactNotice)
            for (let i = graphics.length - 1; i >= 0; i--)
              if (inStrip(graphics[i])) graphics.splice(i, 1)
        }
        const pageUnits = readingOrder(
          input.units.flatMap((unit, unitIndex) => {
            const fragments = unit.fragments.filter((f) => f.pageNumber === number)
            if (!fragments.length) return []
            // A publisher's old footer number is not body content. Reflowing it can
            // otherwise create a continuation page containing only that number.
            if (footerUnits.has(unitIndex) || (compactNotice && unitIndex === marginNotice.index))
              return []
            return [{ unit, unitIndex, fragments }]
          })
        )
        if (compactNotice && !marginNotice.omit && !emittedNotices.has(marginNotice.key)) {
          emittedNotices.add(marginNotice.key)
          const unit = input.units[marginNotice.index]
          pageUnits.push({
            unit: { ...unit, kind: 'text' },
            unitIndex: marginNotice.index,
            fragments: unit.fragments
          })
        }
        const cropGraphic = (graphic) =>
          crop(
            graphic,
            manuscriptStripTurn(
              native,
              nativePage,
              graphic,
              number,
              sourceLinks.geometry[number - 1],
              pageUnits,
              objects,
              sourceLinks
            )
          )
        const drawn = new Map()
        // A column ordered before its neighbor must not eagerly paint the
        // neighbor's table. Emit a verified body immediately before its caption.
        const captionBodies = new Map(),
          deferredBodies = new Set(),
          deferredMembers = new Set()
        for (const entry of pageUnits) {
          if (
            !/^\s*(?:t\s*a\s*b\s*l\s*e|fig(?:ure)?\.?|表|图|圖)\s*\d+/iu.test(entry.unit.source) ||
            entry.fragments.length !== 1 ||
            entry.unit.kind !== 'text'
          )
            continue
          const c = entry.fragments[0].rect,
            near = graphics.filter(
              (g) =>
                g.width > 0.15 &&
                Math.abs(g.x + g.width / 2 - c.x - c.width / 2) < 0.04 &&
                c.y - g.y - g.height >= -0.001 &&
                c.y - g.y - g.height <
                  (/^\s*(?:fig|图|圖)/iu.test(entry.unit.source) ? 0.05 : 0.018)
            )
          if (near.length !== 1 || deferredBodies.has(near[0])) continue
          const g = near[0],
            members = pageUnits.filter((e) => e.fragments.some((f) => inside(f.rect, g)))
          if (
            members.length < 2 ||
            members.some(
              (e) =>
                e.unit.translation !== e.unit.source ||
                e.unit.kind !== 'visual' ||
                e.unit.fragments.some((f) => f.pageNumber !== number || !contains(f.rect, g))
            )
          )
            continue
          deferredBodies.add(g)
          for (const m of members) deferredMembers.add(m.unitIndex)
          captionBodies.set(entry.unitIndex, { g, members })
        }
        // Pair a small header image with its original right-hand title only when
        // the title still fits on one line. Other images remain block content.
        const headerImages = new Map()
        for (const g of graphics) {
          const w = g.width * dimensions.width,
            h = g.height * dimensions.height
          if (
            g.y > 0.12 ||
            w < 18 ||
            h < 18 ||
            Math.max(w, h) > 72 ||
            Math.max(w, h) > 1.35 * Math.min(w, h) ||
            !objects.some(
              (o) =>
                o.type === 3 && contains(graphicRect(o.bounds, sourceLinks.geometry[number - 1]), g)
            ) ||
            pageUnits.some((e) => e.fragments.some((f) => inside(f.rect, g)))
          )
            continue
          const candidates = pageUnits.filter(({ unit, fragments }) => {
            const r = fragments[0].rect,
              gap = (r.x - g.x - g.width) * dimensions.width
            return (
              unit.fragments.length === 1 &&
              unit.kind === 'text' &&
              gap >= -1 &&
              gap <= 16 &&
              Math.abs(r.y - g.y) * dimensions.height <= 8 &&
              r.y + r.height / 2 < g.y + g.height &&
              unit.translation.length <= 100 &&
              !/[\r\n]/u.test(unit.translation) &&
              measure(unit.translation) + w + 10 <= contentWidth
            )
          })
          if (candidates.length === 1) headerImages.set(g, candidates[0].unitIndex)
        }
        const originals = new Map(),
          originalDrawn = new Set()
        let group
        for (const entry of pageUnits) {
          if (
            entry.unit.source !== entry.unit.translation ||
            entry.unit.kind === 'text' ||
            entry.unit.kind === 'reference' ||
            entry.fragments.length !== 1 ||
            graphics.some((g) => contains(entry.fragments[0].rect, g))
          ) {
            group = undefined
            continue
          }
          const rect = entry.fragments[0].rect
          if (
            !group ||
            rect.y < group.rect.y ||
            rect.y - group.rect.y - group.rect.height > 0.022 ||
            Math.abs(rect.x - group.rect.x) > 0.035
          )
            group = { rect: { ...rect }, entries: [] }
          else group.rect = union(group.rect, rect)
          group.entries.push(entry.unitIndex)
          originals.set(entry.unitIndex, group)
        }
        for (const [entryIndex, { unit, unitIndex, fragments }] of pageUnits.entries()) {
          if (deferredMembers.has(unitIndex)) continue
          for (const graphic of graphics) {
            if (
              deferredBodies.has(graphic) ||
              headerImages.has(graphic) ||
              drawn.has(graphic) ||
              !(
                fragments.some((f) => inside(f.rect, graphic)) ||
                graphic.y + graphic.height <= fragments[0].rect.y
              )
            )
              continue
            const target = await cropGraphic(graphic)
            drawn.set(graphic, { target, number: sourcePageNumbers.length })
          }
          const body = captionBodies.get(unitIndex)
          if (body) {
            const { g, members } = body,
              px = cropPixels(g, pw, ph),
              required =
                (Math.min(contentWidth, g.width * dimensions.width) * px.height) / px.width +
                12 +
                lines(unit.translation).length * leading
            if (page && required <= bottom - margin && cursor + required > bottom) newPage()
            const target = await cropGraphic(g),
              n = sourcePageNumbers.length
            drawn.set(g, { target, number: n })
            for (const m of members) m.fragments.forEach(() => place(m.unitIndex, target, '', n))
          }
          // Unchanged labels already belong to the original figure. Output them
          // once through that image instead of repeating them as prose below it.
          if (
            unit.translation === unit.source &&
            fragments.every((fragment) =>
              graphics.some((graphic) => contains(fragment.rect, graphic))
            )
          ) {
            for (const fragment of fragments) {
              const graphic = graphics.find((graphic) => contains(fragment.rect, graphic)),
                painted = drawn.get(graphic)
              if (painted) place(unitIndex, painted.target, '', painted.number)
            }
            continue
          }
          if (
            unit.translation === unit.source &&
            ((unit.kind !== 'text' && unit.kind !== 'reference') ||
              unit.fragments.some((fragment) => fragment.pageNumber !== number))
          ) {
            const group = originals.get(unitIndex)
            if (group) {
              if (!originalDrawn.has(group)) {
                const target = await crop(group.rect)
                for (const index of group.entries) place(index, target)
                originalDrawn.add(group)
              }
              continue
            }
            for (const fragment of fragments) {
              const graphic = graphics.find((g) => contains(fragment.rect, g))
              if (!graphic) place(unitIndex, await crop(fragment.rect))
            }
            continue
          }
          const supported = [...unit.translation].every((c) => /\s/u.test(c) || ranks.has(c))
          if (!supported) {
            for (const fragment of unit.fragments)
              if (fragment.pageNumber === number) place(unitIndex, await crop(fragment.rect))
            if (unit.translation !== unit.source && unit.fragments[0].pageNumber === number)
              layoutFailures.push({
                unitIndex,
                code: 'font',
                phase: 'glyphs',
                pageNumbers: [...new Set(unit.fragments.map((f) => f.pageNumber))],
                fragmentCount: unit.fragments.length
              })
            continue
          }
          // Joined paragraphs are emitted once, at their first source fragment.
          if (unit.fragments[0].pageNumber !== number) continue
          const paragraphLines = lines(unit.translation)
          let textLeft = margin,
            rowEnd = 0
          const icon = [...headerImages].find(([, index]) => index === unitIndex)?.[0]
          if (icon && paragraphLines.length === 1) {
            const pixels = cropPixels(icon, pw, ph),
              h = (icon.width * dimensions.width * pixels.height) / pixels.width
            if (!page || cursor + Math.max(h, leading) > bottom) newPage()
            const y = cursor,
              target = await crop(icon)
            drawn.set(icon, { target, number: sourcePageNumbers.length })
            rowEnd = cursor - 12
            textLeft += target.width * width + 10
            cursor = y + Math.max(0, (h - leading) / 2)
          }
          const tableTitle = /^\s*(?:table|表)\s*\d+[.:]?\s*$/iu.test(unit.source)
          if (
            page &&
            (tableTitle || /^(?:fig(?:ure)?\.?\s*\d|图\s*\d|圖\s*\d)/iu.test(unit.source.trim()))
          ) {
            let c = fragments.at(-1).rect,
              titleHeight = 0
            const next = pageUnits[entryIndex + 1]
            if (tableTitle && next?.unit.kind === 'text' && next.unit.fragments.length === 1) {
              const nr = next.fragments[0].rect
              if (
                Math.abs(c.x - nr.x) < 0.012 &&
                nr.y >= c.y + c.height - 0.001 &&
                nr.y - c.y - c.height < 0.015
              ) {
                c = nr
                titleHeight = lines(next.unit.translation).length * leading + 10
              }
            }
            const below = graphics.filter(
              (g) =>
                !drawn.has(g) &&
                Math.abs(g.x - c.x) < 0.012 &&
                g.x + g.width >= c.x + c.width - 0.002 &&
                g.y >= c.y + c.height &&
                g.y - c.y - c.height < 0.015 &&
                (!tableTitle ||
                  pageUnits.some(
                    (e) => e.unit.kind === 'visual' && e.fragments.every((f) => contains(f.rect, g))
                  ))
            )
            if (below.length === 1) {
              const g = below[0],
                pixels = cropPixels(g, pw, ph),
                required =
                  paragraphLines.length * leading +
                  titleHeight +
                  10 +
                  (Math.min(contentWidth, g.width * dimensions.width) * pixels.height) /
                    pixels.width
              if (required <= bottom - margin && cursor + required > bottom) newPage()
            }
          }
          let lineOffset = 0
          // Keep at least two lines together where possible. Avoid a one-line
          // paragraph tail, without reserving an entire long paragraph's height.
          if (page && cursor + Math.min(2, paragraphLines.length) * leading > bottom) newPage()
          for (const [lineIndex, line] of paragraphLines.entries()) {
            const remaining = paragraphLines.length - lineIndex
            if (
              page &&
              remaining === 2 &&
              paragraphLines.length > 2 &&
              cursor + 2 * leading > bottom
            )
              newPage()
            if (!page || cursor + leading > bottom) newPage()
            let x = textLeft,
              run = '',
              rank = 0
            const start = unit.translation.indexOf(line, lineOffset)
            const notes = nativeRetention.footnotes?.get(unitIndex)
            let offset = start,
              script
            const flush = () => {
              if (run) {
                const italic = math.runs.get(rank)
                page.drawText(italic ? [...run].map((ch) => italic.base.get(ch)).join('') : run, {
                  x,
                  y: height - cursor - size + (script?.rise ?? 0) * size,
                  font: fonts[rank],
                  ...(italic?.skew ? { ySkew: degrees(italic.skew) } : {}),
                  size: size * (script?.ratio ?? 1),
                  color: rgb(0.08, 0.08, 0.08)
                })
                const advance = measure(run) * (script?.ratio ?? 1)
                if (script && run === script.link.footnote)
                  footnoteHits.set(script.link, {
                    pageNumber: sourcePageNumbers.length,
                    rect: {
                      x: x / width,
                      y: (cursor + size * (1 - script.rise - script.ratio)) / height,
                      width: advance / width,
                      height: (size * script.ratio) / height
                    }
                  })
                x += advance
                run = ''
              }
            }
            for (const char of line) {
              const next = ranks.get(char) ?? 0
              const newScript = notes?.find((n) => offset >= n.pos && offset < n.pos + n.length)
              if (next !== rank || newScript !== script) {
                flush()
                rank = next
                script = newScript
              }
              run += char
              offset += char.length
            }
            flush()
            if (start < 0) throw Error('Reflow line source changed')
            lineOffset = start + line.length
            const locatedLines = linePlacements.get(unitIndex) ?? []
            locatedLines.push({
              start,
              text: line,
              pageNumber: sourcePageNumbers.length,
              rect: {
                x: textLeft / width,
                y: cursor / height,
                width: Math.max(1, measure(line)) / width,
                height: leading / height
              }
            })
            linePlacements.set(unitIndex, locatedLines)
            if (key(line) && measure(line) > 0) content(locatedLines.at(-1).rect, 'line', unitIndex)
            if (key(line))
              place(
                unitIndex,
                {
                  x: textLeft / width,
                  y: cursor / height,
                  width: Math.max(1, measure(line)) / width,
                  height: leading / height
                },
                line
              )
            cursor += leading
          }
          cursor = Math.max(cursor, rowEnd) + 10
        }
        for (const graphic of graphics) if (!drawn.has(graphic)) await cropGraphic(graphic)
        // A page without located source text remains fully visible.
        if (!pageUnits.length && !graphics.length) await crop({ x: 0, y: 0, width: 1, height: 1 })
      } finally {
        if (bitmap) p.FPDFBitmap_Destroy(bitmap)
        p.FPDF_ClosePage(nativePage)
      }
    }
    const links = mapReflowLinks(
      sourceLinks,
      input,
      {
        originals: originalPlacements,
        exactCrops: cropPass > 0,
        lines: linePlacements,
        crops: cropPlacements,
        footnoteHits,
        placements,
        firstContent,
        outputPageHeight: height,
        sourcePages
      },
      measure
    )
    const retryPages = links.failed
    // Omission is valid only if the entire replacement was actually laid out.
    for (const m of allMarks) {
      if (!m.omit || originalPlacements.has(m.number)) continue
      if (
        key((placements.get(m.index) ?? []).map((f) => f.text).join('')) !==
        key(originalInput.units[m.index].translation)
      )
        retryPages.add(m.number)
    }
    for (const m of marks) {
      if (originalPlacements.has(m.number)) continue
      const matches = cropPlacements.filter(
        (c) => !c.turn && c.sourcePage === m.number && contains(m.crop, c.source)
      )
      if (matches.length !== 1) retryPages.add(m.number)
      else writeOwnedMarkup(originalDocument, document, m, matches[0])
    }
    if (retryPages?.size) {
      if (
        cropPass < 2 &&
        !retainedLinkPages.size &&
        input.allowLinkOmission &&
        changedPages.size > 1 &&
        (cropPass > 0 || [...changedPages].every((n) => retryPages.has(n))) &&
        !allMarks.length &&
        !retainedPages.size &&
        !layoutFailures.length
      ) {
        const plan = navigationCrops(
          input,
          links.missingRegions,
          cropPlacements,
          sourceLinks.geometry
        )
        if (plan) {
          const candidate = await generateReflow(
            {
              ...originalInput,
              originalRegions: [...(originalInput.originalRegions ?? []), ...plan.patches],
              units: originalInput.units.map((u, i) =>
                plan.owners.has(i) ? { ...u, translation: u.source, kind: 'visual' } : u
              )
            },
            new Set(),
            0,
            cropPass + 1
          ).catch((error) => {
            // A speculative crop can itself have an unresolved endpoint. Retry
            // the unmodified input below; never hide engine or resource errors.
            if (error?.message === 'Reflow link fallback failed') return undefined
            throw error
          })
          if (
            candidate?.reflow.units.some(
              ({ unitIndex, fragments }) =>
                !plan.owners.has(unitIndex) &&
                originalInput.units[unitIndex].source !==
                  originalInput.units[unitIndex].translation &&
                fragments.some((f) => f.text) &&
                key(fragments.map((f) => f.text).join('')) ===
                  key(originalInput.units[unitIndex].translation)
            )
          ) {
            const missed = new Set(candidate.layoutFailures.map((f) => f.unitIndex))
            for (const i of plan.owners) {
              const u = originalInput.units[i]
              if (u.translation !== u.source && !missed.has(i))
                candidate.layoutFailures.push({
                  unitIndex: i,
                  code: 'annotations',
                  phase: 'planning',
                  pageNumbers: [...new Set(u.fragments.map((f) => f.pageNumber))],
                  fragmentCount: u.fragments.length
                })
            }
            return candidate
          }
        }
      }
      if ([...retryPages].every((number) => retainedLinkPages.has(number)))
        throw Error('Reflow link fallback failed')
      const localRetry = !retainedLinkPages.size ? 1 : cropPass > 0 && localLinkRetry === 1 ? 2 : 0
      for (const number of retryPages) retainedLinkPages.add(number)
      if (!localRetry) retainLinkedPages(retainedLinkPages, sourceLinks.links, input.units)
      return generateReflow(originalInput, retainedLinkPages, localRetry, cropPass)
    }
    writeReflowLinks(document, links, originalPlacements)
    linkReflowLegends(document, input.units, placements)
    writeReflowCatalog(originalDocument, document, catalog, links, sourcePageNumbers, sourcePages)
    await math.finish()
    const data = await document.save()
    if (data.length > 64 * 1024 ** 2) throw Error('Reflow output size')
    return {
      data,
      layoutFailures,
      ...(links.omitted?.length ? { omittedLinks: links.omitted } : {}),
      ...(links.omittedNavigationTargets
        ? { omittedNavigationTargets: links.omittedNavigationTargets }
        : {}),
      reflow: {
        sourcePageNumbers,
        sourcePages,
        originalPageNumbers,
        units: [...placements].map(([unitIndex, fragments]) => ({ unitIndex, fragments }))
      }
    }
  } finally {
    source.close()
  }
}
