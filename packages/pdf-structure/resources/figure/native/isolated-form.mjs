/* eslint-disable @typescript-eslint/explicit-function-return-type */
// The entire ordinary isolated Form is owned. All native paint clips must be
// inside its exact rectangular group clip; this is independent of opacity and
// preserves ordinary transparent overlays. Default packet/group guards stay strict.
import { createHash } from 'node:crypto'
import { nativeCompleteFormCropPngSafe } from './complete-form.mjs'
import { getPdfCropRasterProtectionFromPng } from '../../shared/crop.mjs'
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { nativeClosedProgramInkPacket, nativeRecoveryFigureInkPacket } from './plot-labels.mjs'
import { nativeFigureLabelBounds } from '../crop-geometry.mjs'
import { nativeFigurePathPaint } from './complete-form.mjs'
import { nativeFigureRecoveryProfileData } from '../../paint/native-figure-recovery-profile.mjs'
import { containsRect, rectsIntersect, unionRects } from '../../shared/geometry.mjs'
const expand = (r, n) => r.map((x, i) => x + (i < 2 ? -n : n)),
  positive = (g) => !g.rendererSkipped && g.ink[0] < g.ink[2] && g.ink[1] < g.ink[3]
function deriveIsolatedForm(page, f, captions, tables, tokens, c, recoveryProfile) {
  if (
    page.rotation !== 0 ||
    page.invalidGraphicsBounds !== 0 ||
    !f.rect ||
    !f.caption?.rect ||
    f.sourceItems?.length ||
    f.parts ||
    f.cropRects ||
    f.headerRaster ||
    f.fallbackFigure
  )
    return
  const anchor = tokens.find((t) => t.sourceItem?.text?.trim())?.sourceItem
  const p = recoveryProfile
    ? nativeRecoveryFigureInkPacket(page, tokens, c, [], recoveryProfile)
    : nativeClosedProgramInkPacket(page, tokens, c, [anchor])
  if (!p) return
  if (p.records.length > 4096 || p.evidence.paths.size > 4096 || p.evidence.images.length > 64)
    return
  const groups = [...(p.evidence.isolatedGroups?.values() ?? [])],
    begins = p.o.fnArray.flatMap((op, i) => (op === OPS.paintFormXObjectBegin ? [i] : [])),
    ends = p.o.fnArray.flatMap((op, i) => (op === OPS.paintFormXObjectEnd ? [i] : []))
  if (groups.length !== 1 || begins.length !== 1 || ends.length !== 1) return
  const group = groups[0],
    begin = begins[0],
    end = ends[0]
  if (
    group.begin !== begin - 1 ||
    group.end !== end + 1 ||
    !p.valid(group.rect) ||
    !p.valid(group.clip) ||
    !p.valid(f.rect) ||
    !p.valid(f.caption.rect) ||
    !rectsIntersect(f.rect, group.rect) ||
    !containsRect(group.rect, group.clip, 1e-6) ||
    p.o.argsArray[begin]?.[0] !== null ||
    p.o.argsArray[begin]?.[1] !== null
  )
    return
  const belongs = (i) => i > begin && i < end,
    records = p.records.filter((r) => r.part.some((z) => belongs(z.g.i)))
  if (
    !records.length ||
    records.length > 64 ||
    records.some(
      (r) =>
        !r.advanceComplete ||
        !r.part.every((z) => belongs(z.g.i) && containsRect(group.clip, z.g.ink, 1e-6))
    )
  )
    return
  if (
    records.some((r) =>
      r.part.some(
        ({ g }) =>
          g.textPaint.fillAlpha !== 1 ||
          !/^#[a-f0-9]{6}$/iu.test(g.textPaint.fillColor) ||
          g.textPaint.fillColor.toLowerCase() === '#ffffff'
      )
    )
  )
    return
  const sourceItems = records.map((r) => r.r.sourceItem).sort((a, b) => a.index - b.index)
  if (
    !(recoveryProfile
      ? nativeRecoveryFigureInkPacket(page, tokens, c, sourceItems, recoveryProfile)
      : nativeClosedProgramInkPacket(page, tokens, c, sourceItems))
  )
    return
  if (
    sourceItems.some(
      (s) =>
        tokens.filter(
          (t) =>
            t.sourceItem?.pageNumber === s.pageNumber &&
            t.sourceItem?.index === s.index &&
            t.sourceItem?.text === s.text &&
            t.text === s.text
        ).length !== 1
    )
  )
    return
  const glyphOwners = new Map()
  for (const r of p.records)
    for (const g of new Set(r.part.map((z) => z.g))) {
      if (glyphOwners.has(g)) return
      glyphOwners.set(g, r)
    }
  const owned = new Set(records),
    ownedGlyphs = new Set(records.flatMap((r) => r.part.map((z) => z.g)))
  if (p.glyphs.some((g) => belongs(g.i) && positive(g) && !ownedGlyphs.has(g))) return
  const full = (r) => {
      const s = c.content.styles[r.r.fontName]
      if (s?.ascent === 0 && s?.descent === 0 && !owned.has(r))
        return unionRects([r.rect, ...r.part.map((z) => z.g.ink)])
      if (
        !Number.isFinite(s?.ascent) ||
        s.ascent <= 0 ||
        s.ascent > 2 ||
        !Number.isFinite(s.descent) ||
        s.descent > 0 ||
        s.descent < -2
      )
        return
      const b = nativeFigureLabelBounds(r.r, s, p.v)
      return b && unionRects([r.rect, b, ...r.part.map((z) => z.g.ink)])
    },
    domains = new Map(p.records.map((r) => [r, full(r)]))
  if ([...domains.values()].some((r) => !p.valid(r))) return
  if (
    p.glyphs.some((g) => {
      const s = c.content.styles[g.fontName]
      return (
        positive(g) &&
        !(s?.ascent === 0 && s?.descent === 0 && !ownedGlyphs.has(g)) &&
        (!Number.isFinite(s?.ascent) ||
          s.ascent <= 0 ||
          s.ascent > 2 ||
          !Number.isFinite(s.descent) ||
          s.descent > 0 ||
          s.descent < -2)
      )
    })
  )
    return
  const cap = p.records.filter((r) => containsRect(f.caption.rect, r.rect, 1e-6))
  if (!cap.length || !/^Figure\s+[1-9]\d*:/u.test(cap[0].r.str) || cap[0].part[0].g.i <= group.end)
    return
  const number = /^Figure\s+([1-9]\d*):/u.exec(cap[0].r.str)?.[1]
  if (
    captions.filter(
      (c) =>
        c.page === page.pageNumber &&
        new RegExp(`^(?:Figure|Fig\\.?)\\s+${number}[.:]`, 'u').test(c.lines[0])
    ).length !== 1
  )
    return
  const rect = unionRects([group.rect, ...records.map((r) => domains.get(r))])
  if (!rectsIntersect(f.rect, rect) || rect[3] > f.caption.rect[1]) return
  const lane = [
      Math.min(f.rect[0], rect[0], f.caption.rect[0]),
      rect[3],
      Math.max(f.rect[2], rect[2], f.caption.rect[2]),
      f.caption.rect[1]
    ],
    captionRecords = new Set(cap),
    captionGlyphs = new Set(cap.flatMap((r) => r.part.map((z) => z.g)))
  if (
    p.records.some(
      (r) => !owned.has(r) && !captionRecords.has(r) && rectsIntersect(lane, domains.get(r))
    ) ||
    p.glyphs.some(
      (g) =>
        positive(g) && !ownedGlyphs.has(g) && !captionGlyphs.has(g) && rectsIntersect(lane, g.ink)
    ) ||
    captions.some((q) => q.page === page.pageNumber && rectsIntersect(lane, q.rect)) ||
    tables.some((q) => rectsIntersect(lane, q))
  )
    return
  const captureMargin = 2 / (Math.ceil(page.width * 1.5) / page.width)
  if (
    c.graphicsBounds
      .filter((g) => belongs(g.operationIndex) && g.kind === 'image')
      .some((g) => {
        const rect = g.normalizedRect?.map((x, i) => x * (i % 2 ? page.height : page.width))
        return !p.finite(rect, 4) || !containsRect(expand(group.clip, captureMargin), rect, 1e-6)
      })
  )
    return
  const foreignPaints = [],
    images = p.evidence.images.filter((im) => belongs(im.operationIndex))
  let pathPaints = 0
  for (const im of images) {
    const raw = p.o.argsArray[im.operationIndex],
      actual = c.graphicsBounds.filter(
        (g) => g.kind === 'image' && g.operationIndex === im.operationIndex
      )
    if (
      p.o.fnArray[im.operationIndex] !== OPS.paintImageXObject ||
      raw.length !== 3 ||
      !Number.isSafeInteger(raw[1]) ||
      raw[1] <= 0 ||
      !Number.isSafeInteger(raw[2]) ||
      raw[2] <= 0 ||
      !containsRect(group.clip, im.rect, 1e-6) ||
      actual.length !== 1 ||
      !/^[a-f0-9]{64}$/u.test(actual[0].imageHash ?? '')
    )
      return
  }
  if (p.evidence.images.some((im) => !belongs(im.operationIndex))) return
  for (const [i, s] of p.evidence.paths) {
    const a = p.o.argsArray[i]
    if (a[0] === OPS.endPath || (a[1]?.length === 1 && a[1][0] === null && a[2] === null)) continue
    if (belongs(i)) {
      if (
        !p.valid(s.clip) ||
        !containsRect(group.clip, s.clip, 1e-6) ||
        ![s.fillAlpha, s.strokeAlpha].every((x) => Number.isFinite(x) && x >= 0 && x <= 1)
      )
        return
      pathPaints++
    } else {
      const paint = nativeFigurePathPaint(p, i, s)
      if (!paint || rectsIntersect(lane, paint.rect)) return
      foreignPaints.push(paint)
    }
  }
  foreignPaints.push(
    ...p.records.filter((r) => !owned.has(r)).map((r) => ({ rect: domains.get(r), floor: 0 })),
    ...p.glyphs
      .filter((g) => positive(g) && !ownedGlyphs.has(g))
      .map((g) => ({ rect: g.ink, floor: 0 }))
  )
  const scale = Math.ceil(page.width * 1.5) / page.width,
    padded = expand(rect, 2 / scale)
  if (
    !containsRect([0, 0, page.width, page.height], padded, 1e-6) ||
    foreignPaints.some((q) => rectsIntersect(padded, expand(q.rect, (q.floor + 2) / scale))) ||
    captions.some((q) => q.page === page.pageNumber && rectsIntersect(q.rect, padded)) ||
    tables.some((q) => rectsIntersect(q, padded))
  )
    return
  const missingVisible =
      images.some((im) => !containsRect(f.rect, im.rect, 1e-6)) ||
      [...ownedGlyphs].some((g) => positive(g) && !containsRect(f.rect, g.ink, 1e-6)),
    borrowedForeign = foreignPaints.some((q) => rectsIntersect(f.rect, q.rect))
  if (!missingVisible && !borrowedForeign) return
  return {
    rect,
    sourceItems,
    graphicsCount: images.length + pathPaints,
    formCropRaster: {
      ownedRects: [group.rect, ...records.map((r) => domains.get(r))],
      foreignPaints
    },
    nativeClip: group.clip
  }
}

const certificates = new WeakMap()
export function nativeIsolatedFormFigureCrop(
  page,
  figure,
  captions,
  tables,
  tokens,
  context,
  recoveryProfile
) {
  try {
    const result = deriveIsolatedForm(
      page,
      figure,
      captions,
      tables,
      tokens,
      context,
      recoveryProfile
    )
    if (!result) return
    const binding = () =>
        createHash('sha256')
          .update(JSON.stringify([page, figure, captions, tables, tokens, context]))
          .digest('hex'),
      nativeBinding = binding(),
      output = {
        rect: result.rect,
        sourceItems: result.sourceItems,
        graphicsCount: result.graphicsCount,
        formCropRaster: result.formCropRaster,
        isolatedFormRaster: true
      }
    certificates.set(output.formCropRaster, {
      recoveryProfile,
      tokens,
      context,
      page,
      binding,
      nativeBinding,
      ownerBinding: JSON.stringify(output),
      clip: result.nativeClip
    })
    return output
  } catch {
    return
  }
}
export function nativeIsolatedFormPngSafe(png, rect, page, candidate) {
  const proof = certificates.get(candidate?.formCropRaster)
  if (!proof) return candidate?.isolatedFormRaster ? false : undefined
  try {
    if (
      proof.recoveryProfile &&
      !nativeFigureRecoveryProfileData(proof.recoveryProfile, page, proof.tokens, proof.context)
    )
      return false
    const projection = {
      rect: candidate.rect,
      sourceItems: candidate.sourceItems,
      graphicsCount: candidate.graphicsCount,
      formCropRaster: candidate.formCropRaster,
      isolatedFormRaster: candidate.isolatedFormRaster
    }
    if (
      page !== proof.page ||
      proof.binding() !== proof.nativeBinding ||
      JSON.stringify(projection) !== proof.ownerBinding
    )
      return false
    const raster = getPdfCropRasterProtectionFromPng(png, rect, page)
    return (
      !!raster &&
      containsRect(rect, expand(proof.clip, 1 / raster.scaleLower), 1e-6) &&
      nativeCompleteFormCropPngSafe(png, rect, page, candidate)
    )
  } catch {
    return false
  }
}
