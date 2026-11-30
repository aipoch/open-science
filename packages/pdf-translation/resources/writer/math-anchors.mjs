// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { check, sourceMatches, inlineTargetOffset, sourceGraphemes } from './shared.mjs'
import { resolveInlineFractions } from '../math-fractions.mjs'
import {
  resolveNativeMathAccents,
  resolveNativeLatinAccents,
  resolveNativeNegatedEqualities
} from '../math-accents.mjs'
import { nativeTransposeSourceIndices, nativeMathSymbolText } from '../math-symbols.mjs'

export function findFractionAnchors({
  unchanged,
  unit,
  selected,
  nativeFragment,
  pageEvidence,
  dropCap,
  sourceMetrics,
  bodySize,
  document
}) {
  const { objects } = nativeFragment
  const { nativeFontName } = pageEvidence
  const { registeredMarks, sizes, objectBaselines } = sourceMetrics
  const { p } = document

  // A separately owned directional limit arrow stays at its native x.
  // Moving its base would split the operator across two layout owners.
  if (!unchanged && /\blim\b/u.test(unit.source))
    for (const base of selected) {
      if (!/\blim\s*$/u.test(base.text)) continue
      const arrow = objects[base.i + 1]
      if (
        arrow?.type !== 1 ||
        arrow.text.trim() !== '←' ||
        !/^(?:[A-Z]{6}\+)?CMSY7$/u.test(nativeFontName(arrow)) ||
        selected.includes(arrow)
      )
        continue
      const [left, bottom, right, top] = base.bounds,
        [arrowLeft, arrowBottom, arrowRight, arrowTop] = arrow.bounds,
        height = top - bottom
      check(
        !(
          arrowLeft >= Math.max(left, right - height * 1.75) &&
          arrowRight <= right &&
          arrowTop < bottom &&
          bottom - arrowBottom <= height * 1.05
        ),
        'annotations'
      )
    }
  const bodyBaselines = selected
    .filter((o) => o !== dropCap && !registeredMarks.has(o.i) && sizes.get(o.i) >= bodySize * 0.9)
    .map((o) => objectBaselines.get(o.i))
  const fractionItems = selected.map((object) => ({
    ...object,
    fontSize: sizes.get(object.i),
    baseline: objectBaselines.get(object.i)
  }))
  const fractions = [...new Set(bodyBaselines)]
    .flatMap((baseline) =>
      resolveInlineFractions(fractionItems, baseline, bodySize, true).map((fraction) => ({
        ...fraction,
        baseline
      }))
    )
    .filter(
      (fraction, i, all) => all.findIndex((other) => other.numerator === fraction.numerator) === i
    )
    .flatMap((fraction) => {
      // Older snapshots can flatten a ruled 1/(2x) to 12x. Require the
      // complete token and the exact explicit target before using the
      // original fraction objects for that spelling.
      const coefficient = /^1\/\(([1-9]\d?[A-Za-z])\)$/u.exec(fraction.label),
        flattened = coefficient && '1' + coefficient[1],
        flattenedMatches = flattened
          ? [
              ...unit.source.matchAll(
                /(?<![A-Za-z\p{Script=Greek}\d_])1[1-9]\d?[A-Za-z](?![A-Za-z\p{Script=Greek}\d_])/gu
              )
            ].filter(([label]) => label === flattened)
          : [],
        sourceLabel =
          flattenedMatches.length === 1 &&
          unit.source.split(flattened).length === 2 &&
          unit.translation.split(fraction.label).length === 2
            ? flattened
            : fraction.label
      if (!unit.source.includes(sourceLabel)) return []
      const numerator = selected.find((object) => object.i === fraction.numerator),
        denominator = selected.filter((object) => fraction.denominator.includes(object.i)),
        bars = objects.filter(
          (object) =>
            [2, 3].includes(object.type) &&
            object.bounds[3] - object.bounds[1] > 0 &&
            object.bounds[3] - object.bounds[1] < bodySize * (fraction.enclosure ? 0.12 : 0.1) &&
            (!fraction.enclosure ||
              (object.type === 2 &&
                p.FPDFPath_CountSegments(object.obj) === 2 &&
                p.FPDFPageObj_GetDashCount(object.obj) === 0)) &&
            object.bounds[1] > Math.max(...denominator.map((item) => item.bounds[3])) &&
            object.bounds[3] < numerator.bounds[1] &&
            Math.abs(object.bounds[0] - fraction.bounds[0]) < bodySize * 0.15 &&
            Math.abs(object.bounds[2] - fraction.bounds[2]) < bodySize * 0.15
        )
      if (
        bars.length !== 1 ||
        (sourceLabel !== fraction.label &&
          (bars[0].i !== numerator.i + 1 ||
            denominator.some((object, index) => object.i !== bars[0].i + index + 1)))
      )
        return []
      let textIndices = fraction.indices,
        label = fraction.label,
        bounds = [
          Math.min(fraction.bounds[0], bars[0].bounds[0]),
          fraction.bounds[1],
          Math.max(fraction.bounds[2], bars[0].bounds[2]),
          fraction.bounds[3]
        ]
      if (fraction.enclosure) {
        const [open, close] = fraction.enclosure
        bounds = [
          open.bounds[0],
          Math.min(bounds[1], open.bounds[1], close.bounds[1]),
          close.bounds[2],
          Math.max(bounds[3], open.bounds[3], close.bounds[3])
        ]
      }
      // Computer Modern's extensible floor delimiters occupy legacy j/k
      // slots. Only retain the paired, tall delimiters immediately enclosing
      // this independently verified fraction; ordinary j/k remain letters.
      const floorLabel = new RegExp(
        '⌊\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*⌋',
        'u'
      ).exec(unit.source)?.[0]
      if (floorLabel) {
        const candidates = selected.filter(
            (o) =>
              /^[jk]$/u.test(o.text.trim()) &&
              /^(?:[A-Z]{6}\+)?CMEX(?:7|8|9|10|12)$/u.test(nativeFontName(o)) &&
              o.bounds[1] <= bounds[1] &&
              o.bounds[3] >= bounds[3] &&
              o.bounds[3] - o.bounds[1] > bodySize &&
              o.bounds[2] - o.bounds[0] < bodySize * 0.4
          ),
          left = candidates.filter(
            (o) =>
              o.text.trim() === 'j' &&
              o.bounds[2] <= bounds[0] &&
              bounds[0] - o.bounds[2] < bodySize * 0.8
          ),
          right = candidates.filter(
            (o) =>
              o.text.trim() === 'k' &&
              o.bounds[0] >= bounds[2] &&
              o.bounds[0] - bounds[2] < bodySize * 0.8
          )
        if (left.length === 1 && right.length === 1) {
          textIndices = [...fraction.indices, left[0].i, right[0].i].sort((a, b) => a - b)
          label = floorLabel
          bounds = [
            left[0].bounds[0],
            Math.min(left[0].bounds[1], right[0].bounds[1]),
            right[0].bounds[2],
            Math.max(left[0].bounds[3], right[0].bounds[3])
          ]
        }
      }
      return [
        {
          ...fraction,
          label,
          ...(sourceLabel !== fraction.label ? { sourceLabel } : {}),
          textIndices,
          indices: [...textIndices, bars[0].i].sort((a, b) => a - b),
          graphicIndices: [bars[0].i],
          bounds
        }
      ]
    })
  return { bodyBaselines, fractions }
}

export function recoverAccentObjects({
  fractions,
  accentSpelling,
  sourceMetrics,
  selected,
  pageEvidence,
  unit,
  document,
  nativeFragment,
  fragment,
  fontSet,
  unchanged
}) {
  const { carriedAcute, acuteName, carriedDoubleAcute, acuteWord, provedAcute, provedDoubleAcute } =
    accentSpelling
  const { horizontalSource, sizes, objectBaselines } = sourceMetrics
  const { nativeFontName } = pageEvidence
  const { e, p } = document
  const { page, origin, sourceRect } = nativeFragment
  const { doubleAcuteWord } = fontSet

  const radicals = [],
    underlines = [],
    preservedGraphics = fractions.flatMap((fraction) => fraction.graphicIndices)
  const legacyAcute =
    carriedAcute.length > 0 &&
    horizontalSource &&
    selected.some(
      (o) => /^(?:[A-Z]{6}\+)?CM(?:R|TI)\d+$/u.test(nativeFontName(o)) && o.text.includes(acuteName)
    )
  const doubleAcute =
    carriedDoubleAcute &&
    horizontalSource &&
    selected.some((o) => o.text.includes(carriedDoubleAcute))
  const latinAccent = selected.some((o) => o.text.trim() === '¨') || legacyAcute || doubleAcute
  const negatedNumber =
    /\u0338= \d/u.test(unit.source) &&
    selected.some((o) => o.text.trim() === '\u0338') &&
    selected.some((o) => /^= \d{1,4}$/u.test(o.text.trim()))
  const accentObjects =
    latinAccent || negatedNumber || /[\u0302ˆ¯˜˙]/u.test(unit.source)
      ? selected.map((o) => {
          if (!latinAccent)
            return {
              ...o,
              fontName: nativeFontName(o),
              size: sizes.get(o.i),
              glyphs: undefined
            }
          const at = e.alloc(4)
          try {
            check(p.FPDFTextObj_GetFontSize(o.obj, at))
            return {
              ...o,
              fontName: nativeFontName(o),
              fontIdentity: p.FPDFTextObj_GetFont(o.obj),
              size: e.m.HEAPF32[at / 4],
              glyphs: undefined
            }
          } finally {
            e.free(at)
          }
        })
      : []
  if (
    latinAccent ||
    negatedNumber ||
    /\p{Script=Greek}\s*=˜/u.test(unit.source) ||
    accentObjects.some((o) => /CMEX/u.test(o.fontName) && /^[be]$/u.test(o.text.trim()))
  ) {
    const text = p.FPDFText_LoadPage(page),
      at = e.alloc(32)
    check(text, 'source-mismatch')
    try {
      const positions = new Map(accentObjects.map((o) => [o.obj, { object: o, cursor: 0 }])),
        count = p.FPDFText_CountChars(text)
      check(count >= 0 && count <= 100000, 'source-mismatch')
      for (let index = 0; index < count; index++) {
        const position = positions.get(p.FPDFText_GetTextObject(text, index)),
          code = p.FPDFText_GetUnicode(text, index)
        if (!position || !code || code === 10 || code === 13) continue
        const char = String.fromCodePoint(code),
          offset = position.object.text.indexOf(char, position.cursor)
        if (offset < 0) continue
        position.cursor = offset + char.length
        if (!p.FPDFText_GetCharBox(text, index, at, at + 8, at + 16, at + 24)) continue
        const [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
        if (![left, right, bottom, top].every(Number.isFinite)) continue
        ;(position.object.glyphs ??= []).push({
          text: char,
          offset,
          bounds: [left, bottom, right, top]
        })
      }
    } finally {
      e.free(at)
      p.FPDFText_ClosePage(text)
    }
  }
  if (legacyAcute) {
    for (const object of accentObjects) {
      if (!/^(?:[A-Z]{6}\+)?CM(?:R|TI)\d+$/u.test(object.fontName)) continue
      for (const word of object.text.matchAll(acuteWord)) {
        if (word[0] !== acuteName) continue
        const offset = word.index + word[0].indexOf('´ı'),
          mark = object.glyphs?.find((glyph) => glyph.offset === offset && glyph.text === '´'),
          base = object.glyphs?.find((glyph) => glyph.offset === offset + 1 && glyph.text === 'ı')
        if (!mark || !base) continue
        const [left, bottom, right] = mark.bounds,
          [x, , end, top] = base.bounds
        if (
          right > left &&
          end > x &&
          Math.min(right, end) > Math.max(left, x) &&
          bottom >= top &&
          bottom - top < object.size * 0.15
        )
          provedAcute.add([fragment.pageNumber, object.i, offset].join(':'))
      }
    }
  }
  if (doubleAcute) {
    for (const object of accentObjects) {
      if (!/^(?:[A-Z]{6}\+)?URWPalladioL-Roma$/u.test(object.fontName)) continue
      for (const word of object.text.matchAll(doubleAcuteWord)) {
        if (word[0] !== carriedDoubleAcute) continue
        const offset = word.index + word[0].indexOf('˝'),
          mark = object.glyphs?.find((glyph) => glyph.offset === offset),
          base = object.glyphs?.find((glyph) => glyph.offset === offset + 1)
        if (mark?.text !== '˝' || base?.text !== object.text[offset + 1]) continue
        const [left, bottom, right, upper] = mark.bounds,
          [x, y, end, top] = base.bounds,
          width = end - x,
          height = top - y
        if (
          right > left &&
          upper > bottom &&
          width > 0 &&
          height > 0 &&
          left >= x &&
          right <= end &&
          upper - bottom < height * 0.5 &&
          bottom >= top &&
          bottom - top < object.size * 0.15
        )
          provedDoubleAcute.add([fragment.pageNumber, object.i, offset].join(':'))
      }
    }
  }
  const accents = /[\u0302ˆ¯˜˙]/u.test(unit.source)
    ? resolveNativeMathAccents(accentObjects)
        .map((accent) => ({
          ...accent,
          label: accent.labels.find((label) => unit.source.includes(label))
        }))
        .filter((accent) => accent.label)
    : []
  const latinAccents = resolveNativeLatinAccents(accentObjects),
    latinText = new Map(selected.map((o) => [o.i, o.text])),
    literalLatinSource =
      latinAccents.length > 0 &&
      unit.fragments.length === 1 &&
      sourceMatches(
        unit.source,
        selected.map((o) => o.text).join(''),
        origin.verifiedHyphens(sourceRect)
      )
  for (const accent of latinAccents) {
    // The reader may retain the literal spacing mark. Exact whole-source
    // identity takes precedence over a composed matching projection.
    if (literalLatinSource) continue
    latinText.set(accent.accentIndex, '')
    const text = latinText.get(accent.baseIndex)
    latinText.set(
      accent.baseIndex,
      text.slice(0, accent.offset) + accent.letter + text.slice(accent.offset + 1)
    )
  }
  const unchangedTransposeIndices = unchanged
    ? nativeTransposeSourceIndices(
        selected.map((object) => ({
          ...object,
          fontName: nativeFontName(object),
          size: sizes.get(object.i),
          baseline: objectBaselines.get(object.i)
        })),
        unit.source
      )
    : []
  const allowsLegacySlash = unit.source.includes('\u0338')
  const negatedEqualities = selected.some(
    (object) => object.text.trim() === '\u0338' || (allowsLegacySlash && object.text.trim() === '6')
  )
    ? resolveNativeNegatedEqualities(
        selected.map((object) => ({
          ...object,
          fontName: nativeFontName(object),
          size: sizes.get(object.i),
          baseline: objectBaselines.get(object.i),
          glyphs: negatedNumber
            ? accentObjects.find((part) => part.i === object.i)?.glyphs
            : undefined
        })),
        allowsLegacySlash
      )
    : []
  const expectsPlanckSymbol = unit.source.includes('ℏ') && !unit.source.includes('~')
  // Retain the proven legacy relation as a native glyph. Raw spelling
  // still belongs to the final PDFium source-identity check.
  const rawLegacyRelations = new Map()
  return {
    radicals,
    underlines,
    preservedGraphics,
    accents,
    latinAccents,
    latinText,
    literalLatinSource,
    unchangedTransposeIndices,
    negatedEqualities,
    expectsPlanckSymbol,
    rawLegacyRelations
  }
}

export function inspectNativeRules({
  sourceMetrics,
  selected,
  document,
  nativeFragment,
  nativeAccents,
  pageEvidence,
  unit,
  index,
  unchanged,
  fragment,
  planner
}) {
  const { horizontalSource } = sourceMetrics

  // An inline underscore or radical bar can be a stroked path between native text
  // objects. Reflowing only the text strands that semantic mark over
  // unrelated prose. Keep the unit until the complete identifier has
  // proven text/path ownership; fraction bars already have that proof.
  if (horizontalSource) {
    findRadicalBars({
      selected,
      document,
      nativeFragment,
      nativeAccents,
      sourceMetrics,
      pageEvidence
    })
  }
  verifyTableRules({
    selected,
    nativeFragment,
    document,
    unit,
    index,
    unchanged,
    fragment,
    planner,
    sourceMetrics
  })
}

function findRadicalBars({
  selected,
  document,
  nativeFragment,
  nativeAccents,
  sourceMetrics,
  pageEvidence
}) {
  const { e, p } = document
  const { page } = nativeFragment
  const { radicals } = nativeAccents
  const { nativeFontName } = pageEvidence

  const byIndex = new Map(selected.map((o) => [o.i, o])),
    at = e.alloc(32)
  // A root can cover the first glyph of one complete native product
  // object. Observe its real glyph origins; never split that object.
  const rootProduct = (root, object, point) => {
    if (!/^[A-Z]\s+[A-Z]$/u.test(object.text.trim())) return
    const text = p.FPDFText_LoadPage(page)
    if (!text) return
    const chars = new Map([
      [root.obj, []],
      [object.obj, []]
    ])
    const fontBytes = (font) => {
      p.FPDFFont_GetFontData(font, 0, 0, at)
      const length = e.m.HEAPU32[at / 4]
      if (!length || length > 32 * 1024 ** 2) return
      const buffer = e.alloc(length)
      try {
        if (!p.FPDFFont_GetFontData(font, buffer, length, at)) return
        return e.m.HEAPU8.slice(buffer, buffer + length)
      } finally {
        e.free(buffer)
      }
    }
    try {
      const count = p.FPDFText_CountChars(text)
      if (count < 0 || count > 100000) return
      for (let index = 0; index < count; index++) {
        const owned = chars.get(p.FPDFText_GetTextObject(text, index))
        if (!owned) continue
        const code = p.FPDFText_GetUnicode(text, index),
          generated = p.FPDFText_IsGenerated(text, index)
        if (
          !code ||
          p.FPDFText_HasUnicodeMapError(text, index) ||
          p.FPDFText_GetCharAngle(text, index) !== 0 ||
          Math.abs(p.FPDFText_GetFontSize(text, index) - point) > point * 0.001 ||
          !p.FPDFText_GetCharBox(text, index, at, at + 8, at + 16, at + 24)
        )
          return
        const [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
        if (!p.FPDFText_GetCharOrigin(text, index, at, at + 8)) return
        const origin = [...e.m.HEAPF64.slice(at / 8, at / 8 + 2)]
        if (![left, right, bottom, top, ...origin].every(Number.isFinite)) return
        owned.push({
          char: String.fromCodePoint(code),
          generated,
          origin,
          bounds: [left, bottom, right, top]
        })
      }
      const roots = chars.get(root.obj),
        values = chars.get(object.obj)
      if (
        roots.length !== 1 ||
        roots[0].char !== '√' ||
        roots[0].generated ||
        values.length !== 3 ||
        values[0].generated ||
        values[2].generated ||
        !/^[A-Z]$/u.test(values[0].char) ||
        !/^[A-Z]$/u.test(values[2].char) ||
        values[1].char !== ' ' ||
        values[1].generated !== 1 ||
        values[1].bounds[0] !== values[1].bounds[2] ||
        values[1].bounds[1] !== values[1].bounds[3] ||
        values.map((g) => g.char).join('') !== object.text.trim() ||
        Math.abs(values[0].origin[1] - values[2].origin[1]) > point * 0.001 ||
        values[0].bounds[2] >= values[2].bounds[0]
      )
        return
      const bounds = [
          Math.min(values[0].bounds[0], values[2].bounds[0]),
          Math.min(values[0].bounds[1], values[2].bounds[1]),
          Math.max(values[0].bounds[2], values[2].bounds[2]),
          Math.max(values[0].bounds[3], values[2].bounds[3])
        ],
        fonts = []
      if (bounds.some((n, axis) => Math.abs(n - object.bounds[axis]) > point * 0.001)) return
      for (const o of [root, object]) {
        const clip = p.FPDFPageObj_GetClipPath(o.obj)
        if (
          (clip && p.FPDFClipPath_CountPaths(clip) > 0) ||
          p.FPDFTextObj_GetTextRenderMode(o.obj) !== 0 ||
          !p.FPDFPageObj_GetIsActive(o.obj, at) ||
          !e.m.HEAP32[at / 4]
        )
          return
        const font = p.FPDFTextObj_GetFont(o.obj),
          bytes = fontBytes(font)
        if (!bytes) return
        fonts.push({ object: o.obj, font, bytes })
      }
      return {
        first: values[0],
        second: values[2],
        current: () =>
          fonts.every((f) => {
            const bytes = fontBytes(f.font)
            return (
              p.FPDFTextObj_GetFont(f.object) === f.font &&
              bytes &&
              bytes.length === f.bytes.length &&
              bytes.every((b, n) => b === f.bytes[n])
            )
          })
      }
    } finally {
      p.FPDFText_ClosePage(text)
    }
  }
  inspectRadicalPaths({
    nativeFragment,
    nativeAccents,
    byIndex,
    sourceMetrics,
    document,
    pageEvidence,
    at,
    rootProduct
  })
  if (radicals.length)
    check(
      selected.every(
        (object) =>
          nativeMathSymbolText(object, nativeFontName(object)).trim() !== '√' ||
          radicals.some((radical) => radical.textIndices[0] === object.i)
      ),
      'unsupported-layout'
    )
}

function inspectRadicalPaths({
  nativeFragment,
  nativeAccents,
  byIndex,
  sourceMetrics,
  document,
  pageEvidence,
  at,
  rootProduct
}) {
  const { objects } = nativeFragment
  const { preservedGraphics, radicals } = nativeAccents
  const { sizes, objectBaselines } = sourceMetrics
  const { p, e } = document
  const { nativeFontName } = pageEvidence

  try {
    for (const mark of objects) {
      if (![2, 3].includes(mark.type) || preservedGraphics.includes(mark.i)) continue
      const stencil = mark.type === 3
      const before = byIndex.get(mark.i - 1),
        after = byIndex.get(mark.i + 1),
        point = sizes.get(before?.i),
        baseline = objectBaselines.get(before?.i),
        [left, bottom, right, top] = mark.bounds
      if (
        !before ||
        !after ||
        !Number.isFinite(point) ||
        point <= 0 ||
        Math.abs(sizes.get(after.i) - point) > point * 0.01 ||
        top - bottom > point * 0.15 ||
        (!stencil && p.FPDFPath_CountSegments(mark.obj) !== 2)
      )
        continue
      const underscore =
          /[A-Za-z0-9]\s*$/u.test(before.text) &&
          /^\s*(?:[A-Za-z0-9]|\*(?=\s|$))/u.test(after.text) &&
          Math.abs(objectBaselines.get(after.i) - baseline) <= point * 0.01 &&
          right - left >= point * 0.2 &&
          right - left <= point * 0.8 &&
          Math.abs((bottom + top) / 2 - baseline) <= point * 0.15 &&
          left - before.bounds[2] >= -point * 0.1 &&
          left - before.bounds[2] <= point * 0.3 &&
          after.bounds[0] - right >= -point * 0.1 &&
          after.bounds[0] - right <= point * 0.3 &&
          nativeFontName(before) &&
          nativeFontName(before) === nativeFontName(after),
        // TeX can paint the radical's overbar between the root glyph
        // and its radicand. Its baseline is near the root's top, not
        // the prose baseline. Preserve the whole unit until this path
        // can move together with its proven native mathematical group.
        radicalBar =
          nativeMathSymbolText(before, nativeFontName(before)).trim() === '√' &&
          right - left >= point * 0.2 &&
          right - left <= point * 5 &&
          Math.abs(left - before.bounds[2]) <= point * 0.15 &&
          Math.abs((bottom + top) / 2 - before.bounds[3]) <= point * 0.15,
        radical =
          !stencil &&
          radicalBar &&
          /^[A-Za-zα-ωΑ-Ω∆0-9]{1,8}$/u.test(after.text.trim()) &&
          Math.abs(left - after.bounds[0]) <= point * 0.15 &&
          Math.abs(right - after.bounds[2]) <= point * 0.15 &&
          bottom >= after.bounds[3] &&
          bottom - after.bounds[3] <= point * 0.3 &&
          after.bounds[1] >= before.bounds[1] - point * 0.15 &&
          after.bounds[1] <= before.bounds[1] + point * 0.3
      // An adjacent native overbar may cover several objects. Without
      // complete radicand ownership, retain the unit instead of stranding the path.
      if (stencil ? !radicalBar : !underscore && !radicalBar) continue
      const clip = p.FPDFPageObj_GetClipPath(mark.obj)
      if (clip && p.FPDFClipPath_CountPaths(clip) > 0) continue
      check(p.FPDFPageObj_GetIsActive(mark.obj, at))
      if (!e.m.HEAP32[at / 4]) continue
      if (!stencil) {
        check(p.FPDFPath_GetDrawMode(mark.obj, at, at + 4))
        if (e.m.HEAP32[at / 4] || !e.m.HEAP32[at / 4 + 1]) continue
        check(p.FPDFPageObj_GetStrokeColor(mark.obj, at, at + 4, at + 8, at + 12))
        if (!e.m.HEAPU32[at / 4 + 3]) continue
      }
      check(p.FPDFPageObj_GetMatrix(mark.obj, at))
      const [a, b, c, d, translateX] = e.m.HEAPF32.slice(at / 4, at / 4 + 6)
      let startX = left,
        endX = right
      if (stencil) {
        if (
          !/^(?:[A-Z]{6}\+)?CMEX9$/u.test(nativeFontName(before)) ||
          a <= 0 ||
          b !== 0 ||
          c !== 0 ||
          d >= 0 ||
          !p.FPDFImageObj_GetImagePixelSize(mark.obj, at, at + 4) ||
          e.m.HEAPU32[at / 4] !== 1 ||
          e.m.HEAPU32[at / 4 + 1] !== 1
        )
          continue
        // TeX can paint a horizontal rule as a one-pixel image mask.
        const mask = p.FPDFImageObj_GetBitmap(mark.obj)
        if (!mask) continue
        try {
          if (
            p.FPDFBitmap_GetFormat(mask) !== 1 ||
            e.m.HEAPU8[p.FPDFBitmap_GetBuffer(mask)] !== 255
          )
            continue
        } finally {
          p.FPDFBitmap_Destroy(mask)
        }
        if (
          !p.FPDFPageObj_GetFillColor(mark.obj, at, at + 4, at + 8, at + 12) ||
          e.m.HEAPU32[at / 4] !== 0 ||
          e.m.HEAPU32[at / 4 + 1] !== 0 ||
          e.m.HEAPU32[at / 4 + 2] !== 0 ||
          e.m.HEAPU32[at / 4 + 3] !== 255
        )
          continue
      } else {
        const start = p.FPDFPath_GetPathSegment(mark.obj, 0),
          end = p.FPDFPath_GetPathSegment(mark.obj, 1)
        if (p.FPDFPathSegment_GetType(start) !== 2 || p.FPDFPathSegment_GetType(end) !== 0) continue
        check(p.FPDFPathSegment_GetPoint(start, at, at + 4))
        check(p.FPDFPathSegment_GetPoint(end, at + 8, at + 12))
        const [x1, y1, x2, y2] = e.m.HEAPF32.slice(at / 4, at / 4 + 4)
        // Judge the painted direction, independent of draw order or
        // whether the PDF rotates a local vertical path into a line.
        const dx = a * (x2 - x1) + c * (y2 - y1),
          dy = b * (x2 - x1) + d * (y2 - y1)
        if (Math.abs(dx) < 0.000001 || Math.abs(dy) > 0.000001) continue
        startX = a * x1 + c * y1 + translateX
        endX = a * x2 + c * y2 + translateX
      }
      const product = !radical && radicalBar && !stencil && rootProduct(before, after, point),
        group = [
          Math.min(before.bounds[0], left, after.bounds[0]),
          Math.min(before.bounds[1], bottom, after.bounds[1]),
          Math.max(before.bounds[2], right, after.bounds[2]),
          Math.max(before.bounds[3], top, after.bounds[3])
        ]
      const wholeProduct =
        product &&
        Math.abs(Math.min(startX, endX) - product.first.origin[0]) <= point * 0.01 &&
        Math.abs(Math.max(startX, endX) - product.second.origin[0]) <= point * 0.01 &&
        left <= product.first.bounds[0] &&
        right >= product.first.bounds[2] &&
        bottom >= product.first.bounds[3] &&
        right < product.second.bounds[0] &&
        !objects.some(
          (o) =>
            ![before.i, mark.i, after.i].includes(o.i) &&
            o.bounds[0] < group[2] &&
            o.bounds[2] > group[0] &&
            o.bounds[1] < group[3] &&
            o.bounds[3] > group[1]
        ) &&
        product.current()
      // Keep the raised powers and the horizontal path together
      // when both complete squared terms fit under the native rule.
      const radicand = objects.slice(mark.i + 1, mark.i + 6),
        [first, firstPower, operator, second, secondPower] = radicand,
        radicandBaseline = objectBaselines.get(after.i),
        lowest = Math.min(...radicand.map(({ bounds }) => bounds[1])),
        highest = Math.max(...radicand.map(({ bounds }) => bounds[3])),
        powerBaseline = objectBaselines.get(firstPower?.i),
        squaredTerms =
          !radical &&
          !wholeProduct &&
          radicand.length === 5 &&
          first === after &&
          radicand.every((member) => byIndex.get(member.i) === member) &&
          [first, second].every(
            (member) =>
              (stencil ? /^[A-Z]$/u : /^[a-z]$/u).test(member.text.trim()) &&
              (stencil ? /^(?:[A-Z]{6}\+)?CMMI9$/u : /^(?:[A-Z]{6}\+)?CMMI10$/u).test(
                nativeFontName(member)
              )
          ) &&
          firstPower.text.trim() === '2' &&
          secondPower.text.trim() === '2' &&
          operator.text.trim() === (stencil ? '+' : '−') &&
          (stencil ? /^(?:[A-Z]{6}\+)?CMR9$/u : /^(?:[A-Z]{6}\+)?CMSY10$/u).test(
            nativeFontName(operator)
          ) &&
          [firstPower, secondPower].every(
            (member) =>
              (stencil ? /^(?:[A-Z]{6}\+)?CMR6$/u : /^(?:[A-Z]{6}\+)?CMR7$/u).test(
                nativeFontName(member)
              ) &&
              Math.abs(objectBaselines.get(member.i) - powerBaseline) < point * 0.001 &&
              Math.abs(sizes.get(member.i) / point - (stencil ? 2 / 3 : 0.7)) < 0.001
          ) &&
          powerBaseline - radicandBaseline > point * 0.2 &&
          powerBaseline - radicandBaseline < point * 0.35 &&
          [first, operator, second].every(
            (member) =>
              Math.abs(objectBaselines.get(member.i) - radicandBaseline) < point * 0.001 &&
              Math.abs(sizes.get(member.i) - point) < point * 0.001
          ) &&
          highest < bottom &&
          bottom - highest <= point * (stencil ? 0.14 : 0.12) &&
          radicand.every(
            (member, i) =>
              member.bounds[0] >= left &&
              member.bounds[2] <= right &&
              (i === 0 || radicand[i - 1].bounds[2] < member.bounds[0])
          ) &&
          Math.abs(Math.min(startX, endX) - first.bounds[0]) < point * 0.1 &&
          Math.abs(Math.max(startX, endX) - secondPower.bounds[2]) <
            point * (stencil ? 0.12 : 0.1) &&
          !objects.some(
            (object) =>
              ![before, mark, ...radicand].includes(object) &&
              object.bounds[0] < right &&
              object.bounds[2] > left &&
              object.bounds[1] < top &&
              object.bounds[3] > lowest
          )
      if (!radical && !wholeProduct && !squaredTerms) check(false, 'unsupported-layout')
      const members = squaredTerms ? radicand : [after]
      radicals.push({
        radical: true,
        label:
          '√' +
          members
            .map(({ text }) => text)
            .join('')
            .trim(),
        indices: [before.i, mark.i, ...members.map(({ i }) => i)],
        textIndices: [before.i, ...members.map(({ i }) => i)],
        graphicIndices: [mark.i],
        baseline: objectBaselines.get(after.i),
        bounds: [
          Math.min(before.bounds[0], left, ...members.map(({ bounds }) => bounds[0])),
          Math.min(before.bounds[1], bottom, ...members.map(({ bounds }) => bounds[1])),
          Math.max(before.bounds[2], right, ...members.map(({ bounds }) => bounds[2])),
          Math.max(before.bounds[3], top, ...members.map(({ bounds }) => bounds[3]))
        ]
      })
      preservedGraphics.push(mark.i)
    }
  } finally {
    e.free(at)
  }
}

function verifyTableRules({
  selected,
  nativeFragment,
  document,
  unit,
  index,
  unchanged,
  fragment,
  planner,
  sourceMetrics
}) {
  const { sourceRect, objects } = nativeFragment
  const { p, e } = document

  const left = Math.min(...selected.map((o) => o.bounds[0])),
    right = Math.max(...selected.map((o) => o.bounds[2])),
    bottom = Math.min(...selected.map((o) => o.bounds[1])),
    top = Math.max(...selected.map((o) => o.bounds[3])),
    crossingSideRule = (rule) => {
      // A side may cut through a native separator's stroke width.
      // Return only borrowed whitespace; never reclaim native text.
      if (
        rule.type !== 2 ||
        rule.bounds[2] - rule.bounds[0] > 1 ||
        rule.bounds[1] > bottom ||
        rule.bounds[3] < top ||
        !(
          (rule.bounds[0] <= sourceRect.x && rule.bounds[2] >= sourceRect.x) ||
          (rule.bounds[0] <= sourceRect.x + sourceRect.width &&
            rule.bounds[2] >= sourceRect.x + sourceRect.width)
        ) ||
        p.FPDFPath_CountSegments(rule.obj) !== 2 ||
        p.FPDFPageObj_GetLineCap(rule.obj) !== 0 ||
        p.FPDFPageObj_GetDashCount(rule.obj) !== 0
      )
        return false
      const clip = p.FPDFPageObj_GetClipPath(rule.obj)
      if (clip && p.FPDFClipPath_CountPaths(clip) !== -1) return false
      const at = e.alloc(24)
      try {
        if (
          !p.FPDFPageObj_GetIsActive(rule.obj, at) ||
          !e.m.HEAP32[at / 4] ||
          !p.FPDFPath_GetDrawMode(rule.obj, at, at + 4) ||
          e.m.HEAP32[at / 4] ||
          !e.m.HEAP32[at / 4 + 1] ||
          !p.FPDFPageObj_GetStrokeColor(rule.obj, at, at + 4, at + 8, at + 12) ||
          e.m.HEAPU32[at / 4 + 3] !== 255 ||
          !p.FPDFPageObj_GetMatrix(rule.obj, at)
        )
          return false
        const matrix = [...e.m.HEAPF32.slice(at / 4, at / 4 + 6)]
        if (
          !matrix.every(Number.isFinite) ||
          matrix[0] <= 0 ||
          matrix[3] <= 0 ||
          matrix[1] !== 0 ||
          matrix[2] !== 0
        )
          return false
        const points = []
        for (let n = 0; n < 2; n++) {
          const segment = p.FPDFPath_GetPathSegment(rule.obj, n)
          if (
            !segment ||
            p.FPDFPathSegment_GetType(segment) !== (n ? 0 : 2) ||
            p.FPDFPathSegment_GetClose(segment) ||
            !p.FPDFPathSegment_GetPoint(segment, at, at + 4)
          )
            return false
          const [x, y] = e.m.HEAPF32.slice(at / 4, at / 4 + 2)
          points.push([matrix[0] * x + matrix[4], matrix[3] * y + matrix[5]])
        }
        return (
          points.flat().every(Number.isFinite) &&
          points[0][0] === points[1][0] &&
          Math.min(points[0][1], points[1][1]) <= bottom &&
          Math.max(points[0][1], points[1][1]) >= top
        )
      } finally {
        e.free(at)
      }
    },
    rules = objects.filter(
      (o) =>
        o.type === 2 &&
        ((o.bounds[2] - o.bounds[0] <= 2 &&
          // Keep the existing interior-cell proof narrow. Thicker plot
          // strokes may intentionally overlap original labels; use them
          // only to bound whitespace outside all owned ink.
          (o.bounds[2] - o.bounds[0] <= 1 ||
            o.bounds[0] > right + 0.02 ||
            o.bounds[2] < left - 0.02) &&
          o.bounds[1] <= bottom &&
          o.bounds[3] >= top &&
          ((o.bounds[0] > sourceRect.x && o.bounds[2] < sourceRect.x + sourceRect.width) ||
            crossingSideRule(o))) ||
          // A thin rule spanning the complete native label bounds its
          // row. Return borrowed space below it even when the new
          // glyphs would sit on opposite sides without touching it.
          (o.bounds[3] - o.bounds[1] <= 2 &&
            o.bounds[0] <= left &&
            o.bounds[2] >= right &&
            o.bounds[3] < bottom - 0.02 &&
            o.bounds[3] > sourceRect.bottom))
    )
  // A painted vertical cell rule inside a text region proves separate
  // columns. Reflowing the whole row would move values into other cells.
  const at = e.alloc(24)
  try {
    verifyRuleInk({
      rules,
      document,
      at,
      bottom,
      nativeFragment,
      right,
      left,
      top,
      unit,
      index,
      unchanged,
      fragment,
      planner,
      sourceMetrics,
      selected
    })
  } finally {
    e.free(at)
  }
}

function verifyRuleInk({
  rules,
  document,
  at,
  bottom,
  nativeFragment,
  right,
  left,
  top,
  unit,
  index,
  unchanged,
  fragment,
  planner,
  sourceMetrics,
  selected
}) {
  const { p, e } = document
  const { sourceRect, objects } = nativeFragment
  const { fragmentBounds } = planner
  const { sizes } = sourceMetrics

  for (const rule of rules) {
    check(p.FPDFPath_GetDrawMode(rule.obj, at, at + 4))
    const [fill, stroke] = e.m.HEAP32.slice(at / 4, at / 4 + 2)
    let visible = false
    if (fill) {
      check(p.FPDFPageObj_GetFillColor(rule.obj, at, at + 4, at + 8, at + 12))
      visible ||= e.m.HEAPU32[at / 4 + 3] > 0
    }
    if (stroke) {
      check(p.FPDFPageObj_GetStrokeColor(rule.obj, at, at + 4, at + 8, at + 12))
      visible ||= e.m.HEAPU32[at / 4 + 3] > 0
    }
    if (!visible) continue
    if (rule.bounds[3] < bottom - 0.02) {
      sourceRect.bottom = Math.max(sourceRect.bottom, rule.bounds[3] + 0.5)
      sourceRect.height = sourceRect.top - sourceRect.bottom
      continue
    }
    // A cell boundary can sit inside borrowed whitespace without
    // crossing the original ink. Return that space before fitting;
    // a rule through the owned text still rejects the whole region.
    if (rule.bounds[0] > right + 0.02) {
      sourceRect.width = Math.min(sourceRect.width, rule.bounds[0] - 0.5 - sourceRect.x)
    } else if (rule.bounds[2] < left - 0.02) {
      const end = sourceRect.x + sourceRect.width
      sourceRect.x = Math.max(sourceRect.x, rule.bounds[2] + 0.5)
      sourceRect.width = end - sourceRect.x
    } else check(false, 'unsupported-layout')
  }
  // Matching native row rails bound borrowed side space even when no
  // vertical cell edge exists. They grant no new source/paint ownership.
  const rowRails = []
  for (const rule of objects) {
    if (
      rule.type !== 2 ||
      rule.bounds[3] - rule.bounds[1] > 2 ||
      p.FPDFPath_CountSegments(rule.obj) !== 2 ||
      p.FPDFPageObj_GetLineCap(rule.obj) !== 0 ||
      p.FPDFPageObj_GetDashCount(rule.obj) !== 0
    )
      continue
    const clip = p.FPDFPageObj_GetClipPath(rule.obj)
    if (clip && p.FPDFClipPath_CountPaths(clip) !== -1) continue
    check(p.FPDFPath_GetDrawMode(rule.obj, at, at + 4))
    if (e.m.HEAP32[at / 4] || !e.m.HEAP32[at / 4 + 1]) continue
    check(p.FPDFPageObj_GetStrokeColor(rule.obj, at, at + 4, at + 8, at + 12))
    if (e.m.HEAPU32[at / 4 + 3] !== 255) continue
    check(p.FPDFPageObj_GetMatrix(rule.obj, at))
    const matrix = [...e.m.HEAPF32.slice(at / 4, at / 4 + 6)]
    if (
      !matrix.every(Number.isFinite) ||
      matrix[0] <= 0 ||
      matrix[3] <= 0 ||
      matrix[1] !== 0 ||
      matrix[2] !== 0
    )
      continue
    const points = []
    for (let n = 0; n < 2; n++) {
      const segment = p.FPDFPath_GetPathSegment(rule.obj, n)
      if (
        !segment ||
        p.FPDFPathSegment_GetType(segment) !== (n ? 0 : 2) ||
        p.FPDFPathSegment_GetClose(segment) ||
        !p.FPDFPathSegment_GetPoint(segment, at, at + 4)
      )
        break
      const [x, y] = e.m.HEAPF32.slice(at / 4, at / 4 + 2)
      points.push([matrix[0] * x + matrix[4], matrix[3] * y + matrix[5]])
    }
    if (
      points.length !== 2 ||
      !points.flat().every(Number.isFinite) ||
      points[0][1] !== points[1][1]
    )
      continue
    const x0 = Math.min(points[0][0], points[1][0]),
      x1 = Math.max(points[0][0], points[1][0]),
      y = points[0][1]
    if (x0 <= left && x1 >= right && (y >= top || y <= bottom))
      rowRails.push({ left: x0, right: x1, y })
  }
  // Keep separate native rows when their text was grouped into
  // one source unit. Reflow would redistribute text across the rule.
  const next = unit.fragments[index + 1]
  if (!unchanged && next?.pageNumber === fragment.pageNumber) {
    const nextRect = fragmentBounds(next)
    const point = sizes.get(selected[0].i)
    const rowRight = Math.max(right, nextRect.x + nextRect.width)
    const adjacentCell = (rail, low, high) =>
      objects.some(
        (object) =>
          object.type === 1 &&
          object.bounds[0] > rowRight &&
          object.bounds[2] <= rail.right &&
          object.bounds[1] >= low &&
          object.bounds[3] <= high
      )
    check(
      !(
        Math.abs(nextRect.x - sourceRect.x) <= 0.02 &&
        rowRails.some(
          (rail) =>
            rail.left <= left - point &&
            rail.y < sourceRect.bottom &&
            rail.y > nextRect.top &&
            sourceRect.bottom - rail.y <= point &&
            rail.y - nextRect.top <= point &&
            adjacentCell(rail, rail.y, top + point) &&
            adjacentCell(rail, nextRect.bottom, rail.y)
        )
      ),
      'unsupported-layout'
    )
  }
  // A compact table can paint the three heading cells as one object.
  // Two native data rows inside the same frame prove cell separation.
  if (
    !unchanged &&
    unit.fragments.length === 1 &&
    selected.length === 1 &&
    Array.isArray(fragment.items) &&
    fragment.items.length === 3 &&
    fragment.items.every(
      (item) => typeof item?.text === 'string' && /^\p{L}{3,18}\.?$/u.test(item.text.trim())
    ) &&
    fragment.items.map(({ text }) => text.trim()).join(' ') === selected[0].text.trim()
  ) {
    const point = sizes.get(selected[0].i)
    const frame = rowRails.some((upper) => {
      if (
        !Number.isFinite(point) ||
        point <= 0 ||
        upper.y < top ||
        upper.y - top > point ||
        left - upper.left < point * 4
      )
        return false
      const rails = rowRails
        .filter(
          (rail) =>
            rail.left === upper.left &&
            rail.right === upper.right &&
            rail.y < upper.y &&
            upper.y - rail.y <= point * 6
        )
        .sort((a, b) => b.y - a.y)
      if (rails.length !== 3 || rails[0].y > bottom) return false
      const edges = [upper, ...rails]
      return rails.every((rail, row) => {
        const ceiling = edges[row].y
        if (ceiling - rail.y < point || ceiling - rail.y > point * 2) return false
        const contents = objects
          .filter(
            (object) =>
              object.type === 1 &&
              object.text.trim() &&
              object.bounds[0] >= upper.left &&
              object.bounds[2] <= upper.right &&
              object.bounds[1] > rail.y &&
              object.bounds[3] < ceiling
          )
          .sort((a, b) => a.bounds[0] - b.bounds[0])
        if (row === 0) return contents.length === 1 && contents[0] === selected[0]
        const [key, values] = contents
        return (
          contents.length === 2 &&
          key.bounds[2] < left &&
          /\p{L}{3,}/u.test(key.text) &&
          (values.text.match(/\d+/gu)?.length ?? 0) >= 3 &&
          values.bounds[0] < left + point * 2 &&
          values.bounds[2] > right - point * 2 &&
          objects.some(
            (divider) =>
              divider.type === 2 &&
              p.FPDFPath_CountSegments(divider.obj) === 2 &&
              p.FPDFPageObj_GetLineCap(divider.obj) === 0 &&
              p.FPDFPageObj_GetDashCount(divider.obj) === 0 &&
              divider.bounds[0] > key.bounds[2] &&
              divider.bounds[2] < values.bounds[0] &&
              divider.bounds[2] - divider.bounds[0] < point * 0.25 &&
              divider.bounds[1] < Math.min(key.bounds[1], values.bounds[1]) &&
              divider.bounds[3] > Math.max(key.bounds[3], values.bounds[3]) &&
              divider.bounds[1] > rail.y &&
              divider.bounds[3] < ceiling &&
              p.FPDFPath_GetDrawMode(divider.obj, at, at + 4) &&
              !e.m.HEAP32[at / 4] &&
              e.m.HEAP32[at / 4 + 1] &&
              p.FPDFPageObj_GetStrokeColor(divider.obj, at, at + 4, at + 8, at + 12) &&
              e.m.HEAPU32[at / 4 + 3] === 255
          )
        )
      })
    })
    check(!frame, 'unsupported-layout')
  }
  for (const upper of rowRails.filter((r) => r.y >= top)) {
    if (!rowRails.some((r) => r.y <= bottom && r.left === upper.left && r.right === upper.right))
      continue
    const end = Math.min(sourceRect.x + sourceRect.width, upper.right)
    sourceRect.x = Math.max(sourceRect.x, upper.left)
    sourceRect.width = end - sourceRect.x
  }
}

export function attachMathGraphics({
  nativeAccents,
  offsets,
  unit,
  region,
  sourceMetrics,
  nativeFragment,
  selected,
  fractions,
  document
}) {
  const { underlines, accents, radicals, negatedEqualities } = nativeAccents
  const { objectBaselines, horizontalSource, sizes } = sourceMetrics
  const { overprintGroups } = nativeFragment
  const { e, p } = document

  for (const { label: object, mark } of underlines) {
    const label = object.text.trim(),
      sourceOffset = offsets.get(object.i),
      targetOffset = 0
    check(
      sourceOffset === 0 &&
        unit.source.startsWith(label + ':') &&
        unit.translation.startsWith(label) &&
        /^[:：]/u.test(unit.translation.slice(label.length)) &&
        !region.anchors.some((anchor) => anchor.indices.includes(object.i)),
      'unsupported-layout'
    )
    region.anchors.push({
      mathGroup: true,
      indices: [object.i, mark.i],
      textIndices: [object.i],
      graphicIndices: [mark.i],
      sourceOffset,
      targetOffset,
      label,
      baseline: objectBaselines.get(object.i),
      link: {
        left: Math.min(object.bounds[0], mark.bounds[0]),
        bottom: Math.min(object.bounds[1], mark.bounds[1]),
        right: Math.max(object.bounds[2], mark.bounds[2]),
        top: Math.max(object.bounds[3], mark.bounds[3])
      }
    })
  }
  // Synthetic bold overprints are one visible label. Keep every proven
  // native copy together instead of laying out its repeated source letters.
  for (const group of overprintGroups) {
    const members = group.objects.map((obj) => selected.find((o) => o.obj === obj))
    if (!members.some(Boolean)) continue
    check(members.every(Boolean), 'annotations')
    const indices = members.map((o) => o.i)
    if (region.anchors.some((anchor) => indices.every((i) => anchor.indices.includes(i)))) continue
    check(
      !region.anchors.some((anchor) => indices.some((i) => anchor.indices.includes(i))),
      'annotations'
    )
    const sourceOffset = offsets.get(indices[0]),
      lastOffset = offsets.get(indices.at(-1)),
      label = unit.source.slice(sourceOffset, lastOffset + members.at(-1).text.trim().length),
      targetOffset = inlineTargetOffset(unit.source, unit.translation, label, sourceOffset, true)
    check(
      sourceOffset !== undefined &&
        lastOffset !== undefined &&
        sourceMatches(group.labelSource, label) &&
        targetOffset >= 0 &&
        unit.translation.slice(targetOffset, targetOffset + label.length) === label,
      'annotations'
    )
    region.anchors.push({
      mathGroup: true,
      indices,
      sourceOffset,
      targetOffset,
      label,
      baseline: objectBaselines.get(indices[0]),
      link: {
        left: Math.min(...members.map((o) => o.bounds[0])),
        bottom: Math.min(...members.map((o) => o.bounds[1])),
        right: Math.max(...members.map((o) => o.bounds[2])),
        top: Math.max(...members.map((o) => o.bounds[3]))
      }
    })
  }
  // Superscript references and scientific subscripts are original inline
  // glyphs, not a reason to leave the surrounding translated prose untouched.
  for (const accent of [...accents, ...fractions, ...radicals, ...negatedEqualities]) {
    const sourceOffset = offsets.get((accent.textIndices ?? accent.indices)[0]),
      label = accent.label,
      occurrences = (text, spelling) => [
        ...text.matchAll(
          new RegExp(
            [...sourceGraphemes.segment(spelling.replace(/\s/gu, ''))]
              .map(
                ({ segment }) =>
                  '(?:' +
                  [...new Set([segment.normalize('NFC'), segment.normalize('NFD')])]
                    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                    .join('|') +
                  ')'
              )
              .join('\\s*') +
              (accent.radical
                ? "(?![\\p{Script=Latin}\\p{Script=Greek}\\p{N}\\p{M}_′″‴'\\u{1D400}-\\u{1D7FF}])"
                : accent.negatedEquality && /\d$/u.test(label)
                  ? '(?!(?:[\\p{L}\\p{N}]|[.,]\\d))'
                  : ''),
            'gu'
          )
        )
      ],
      from = occurrences(unit.source, accent.sourceLabel ?? label),
      to = occurrences(unit.translation, label),
      occurrence = from.findIndex((match) => match.index === sourceOffset)
    if (accent.radical || accent.negatedEquality)
      check(
        occurrence >= 0 &&
          from.length === to.length &&
          region.anchors.every((anchor) => !anchor.indices.some((i) => accent.indices.includes(i))),
        'unsupported-layout'
      )
    if (occurrence < 0 || from.length !== to.length) continue
    region.anchors.push({
      mathGroup: true,
      indices: accent.indices,
      textIndices: accent.textIndices ?? accent.indices,
      graphicIndices: accent.graphicIndices ?? [],
      enclosedFraction: Boolean(accent.enclosure),
      sourceOffset,
      targetOffset: to[occurrence].index,
      label: to[occurrence][0],
      sourceLabel: from[occurrence][0],
      baseline: accent.baseline ?? Math.min(...accent.indices.map((i) => objectBaselines.get(i))),
      link: {
        left: accent.bounds[0],
        bottom: accent.bounds[1],
        right: accent.bounds[2],
        top: accent.bounds[3]
      }
    })
  }
  // An inline legend's dots label different entries by native fill color.
  // Keep their complete glyph objects when the response preserves the
  // ordered entry identifiers and the single trailing description.
  if (
    horizontalSource &&
    unit.fragments.length === 1 &&
    !region.anchors.length &&
    unit.source.includes('●')
  ) {
    const legend = (text) =>
        /^–\s*([A-Z]{2,5})[,，]\s*●\s*–\s*([A-Z]{2,5})[,，]\s*●\s*–\s*([A-Z]{2,5})[,，]\s*●\s*–\s*([\p{L} ]{2,48})[)）][.。]$/u.exec(
          text
        ),
      before = legend(unit.source),
      swatches = selected.filter((object) => /^●\s*$/u.test(object.text))
    if (
      before &&
      new Set(before.slice(1, 4)).size === 3 &&
      swatches.length === 3 &&
      selected.every(
        (object) =>
          !object.text.trim() ||
          (Math.abs(objectBaselines.get(object.i) - objectBaselines.get(swatches[0].i)) <= 0.01 &&
            Math.abs(sizes.get(object.i) - sizes.get(swatches[0].i)) <= 0.01)
      )
    ) {
      const at = e.alloc(16),
        colors = []
      try {
        for (const object of swatches) {
          check(p.FPDFPageObj_GetFillColor(object.obj, at, at + 4, at + 8, at + 12))
          colors.push(Array.from(e.m.HEAPU32.slice(at / 4, at / 4 + 4)))
        }
      } finally {
        e.free(at)
      }
      if (
        colors.every(([r, g, b, a]) => a === 255 && r + g + b > 0) &&
        new Set(colors.map((color) => color.join(','))).size === swatches.length
      ) {
        const after = legend(unit.translation),
          sources = [...unit.source.matchAll(/●/gu)],
          targets = [...unit.translation.matchAll(/●/gu)]
        check(
          after &&
            before.slice(1, 4).every((entry, i) => entry === after[i + 1]) &&
            swatches.every((object, i) => offsets.get(object.i) === sources[i].index)
        )
        for (const [i, object] of swatches.entries()) {
          const [left, bottom, right, top] = object.bounds
          region.anchors.push({
            indices: [object.i],
            sourceOffset: sources[i].index,
            targetOffset: targets[i].index,
            label: '●',
            needsInlineReflow: true,
            baseline: objectBaselines.get(object.i),
            link: { left, bottom, right, top }
          })
        }
      }
    }
  }
}
