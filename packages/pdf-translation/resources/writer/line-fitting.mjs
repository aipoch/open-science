// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import {
  boundsBetween,
  regionsOverlap,
  check,
  approximationOperands,
  objectTolerance
} from './shared.mjs'
import { pdfTranslationLineEnds } from '../line-breaks.mjs'
import {
  pdfLinkLabelKey,
  pdfLinkAddressMatches,
  translatedPdfBracketedReference,
  translatedPdfLinkFragment
} from '../link-labels.mjs'
import { nativeSignedScriptRanges } from '../script-atomicity.mjs'

export function fitTranslation({
  unit,
  fontSet,
  accentSpelling,
  regions,
  planner,
  request,
  originalUnit
}) {
  const { preserveUnsupported } = request

  checkTranslationGlyphs({ unit, fontSet, accentSpelling, regions })
  const lineMetrics = createLineMetrics({ unit, regions, fontSet, planner })
  const { ends, measure } = lineMetrics
  // Check inter-fragment ink while choosing a font, so a colliding candidate
  // can retry at a smaller readable size instead of retaining the whole source.
  const regionsFit = (candidate) => {
    // Collision ownership follows verified source and final glyph ink, not empty
    // font-box margins. Keep mutation/fit rectangles and native collision checks.
    for (const region of candidate) {
      if (!region.sourceInk || region.cos !== 1 || region.sin !== 0) continue
      const boxes = [...region.sourceInkBoxes]
      for (const line of region.lines) {
        if (line.text) {
          const ink = measure(line.text, line.point ?? region.point)
          boxes.push({
            x: line.x + ink.left * (line.horizontalScale ?? 1),
            width: ink.width * (line.horizontalScale ?? 1),
            bottom: line.y + ink.bottom,
            top: line.y + ink.top
          })
        }
        if (line.anchor) {
          const anchor = line.anchor
          for (const box of !anchor.generated ? [anchor.glyphBounds ?? anchor.link] : [])
            boxes.push({
              x: box.left + line.dx,
              width: box.right - box.left,
              bottom: box.bottom + line.dy,
              top: box.top + line.dy
            })
        }
      }
      // Fragments of one paragraph can have overlapping envelopes but disjoint ink.
      // Keep each proven source/final box for the narrow collision check.
      region.collisionBoxes = boxes
      region.collisionRect = boundsBetween(
        [
          Math.min(...boxes.map((box) => box.x)) - 0.01,
          Math.min(...boxes.map((box) => box.bottom)) - 0.01
        ],
        [
          Math.max(...boxes.map((box) => box.x + box.width)) + 0.01,
          Math.max(...boxes.map((box) => box.top)) + 0.01
        ]
      )
    }
    const separated = candidate.every((region, index) =>
      candidate.slice(0, index).every((other) => !regionsOverlap(other, region, true))
    )
    if (!separated) overlappingCandidate = true
    return separated
  }
  const fitPlainLines = (region, point, start, limit, lines, horizontalScale = 1) => {
    const rect = region.local
    while (start < limit) {
      let stop = start,
        ink
      for (const end of ends) {
        if (end <= start) continue
        if (end > limit) break
        const next = measure(unit.translation.slice(start, end), point)
        if (next.width * horizontalScale > rect.width) break
        stop = end
        ink = next
      }
      if (stop === start) break
      let baseline = lines.length
        ? lines.at(-1).y - point * region.lineHeight
        : Math.min(region.sourceBaseline, rect.top - ink.top)
      // CJK descenders can need more room than the source's Latin baseline.
      // Use spare space above this block without enlarging its owned rectangle.
      const lift = Math.max(0, rect.bottom - baseline - ink.bottom)
      if (lift) {
        if (
          baseline + lift + ink.top > rect.top ||
          lines.some((line) => line.y + lift + measure(line.text, point).top > rect.top)
        )
          break
        for (const line of lines) line.y += lift
        baseline += lift
      }
      const inset =
        region.centeredX !== undefined && start === 0 && stop === unit.translation.length
          ? Math.max(
              0,
              Math.min(
                rect.width - ink.width * horizontalScale,
                region.centeredX - rect.x - (ink.width * horizontalScale) / 2
              )
            )
          : 0
      lines.push({
        text: unit.translation.slice(start, stop),
        x: rect.x - ink.left * horizontalScale + inset,
        y: baseline,
        ...(horizontalScale !== 1 ? { horizontalScale } : {})
      })
      start = stop
    }
    if (
      region.compactLeading &&
      lines.some(
        (line, index) =>
          index &&
          lines[index - 1].y +
            measure(lines[index - 1].text, point).bottom -
            (line.y + measure(line.text, point).top) <
            0.01
      )
    )
      return undefined
    return start
  }
  let fitted,
    overlappingCandidate = false
  fitted = fitParagraphLines({ unit, regions, fitted, lineMetrics, fitPlainLines, regionsFit })
  if (!fitted && regions.length > 1 && regions.some((region) => region.anchors.length)) {
    fitted = fitLinkedRegions({ regions, unit, lineMetrics, fitted, regionsFit })
  }
  // A shorter translation can leave empty source rows, a stranded citation,
  // or large horizontal padding before a fixed anchor. Retry continuous inline
  // flow only for dense prose and proven available space. Compacting a nonempty
  // row needs complete named citations or native alphabets in dense prose; numeric links stay fixed.
  // Retain the verified fixed layout if its native glyphs or links cannot fit.
  const fixedFit = fitted
  fitted = fitFixedAnchors(fitted, unit, lineMetrics)
  // Fixed links retain publisher typography when possible. Otherwise reflow
  // their original glyph objects as indivisible inline boxes in the same region.
  // The annotation follows exactly the same translation; its action never changes.
  if (!fitted && regions.length === 1 && regions[0].anchors.length) {
    fitted = fitSingleLinkedRegion({ regions, unit, lineMetrics, fitted })
  }
  fitted ??= fixedFit
  fitted = balanceFittedRegions({ fitted, regions, unit, lineMetrics, fitPlainLines, regionsFit })
  check(
    fitted,
    overlappingCandidate
      ? preserveUnsupported
        ? 'unsupported-layout'
        : 'multi-region'
      : 'overflow'
  )
  fitted = finishFittedRegions({
    fitted,
    unit,
    lineMetrics,
    fitPlainLines,
    regionsFit,
    request,
    fontSet
  })
  return fitted.map((region) => ({ ...region, unit: originalUnit }))
}

function checkTranslationGlyphs({ unit, fontSet, accentSpelling, regions }) {
  const {
    glyphTokens,
    doubleAcutePair,
    fontForCharacter,
    face,
    outline,
    latinGlyph,
    modifierGlyph
  } = fontSet
  const {
    provedAcute,
    carriedAcute,
    acuteOffsets,
    carriedDoubleAcute,
    provedDoubleAcute,
    doubleAcuteSource,
    doubleAcuteOffsets
  } = accentSpelling

  check(unit.translation.length <= 8000, 'overflow')
  check(!/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(unit.translation), 'font')
  const approximationOffsets = new Set()
  if (unit.translation.includes('∼')) {
    const source = approximationOperands(unit.source),
      target = approximationOperands(unit.translation),
      signs = (value) => value.split('∼').length - 1
    if (
      source.length === signs(unit.source) &&
      target.length === signs(unit.translation) &&
      source.length === target.length &&
      source.every(({ expression }, index) => expression === target[index].expression)
    )
      for (const { index } of target) approximationOffsets.add(index)
  }
  let glyphOffset = 0,
    unsupportedScript = false
  check(
    glyphTokens(unit.translation).every((c) => {
      const offset = glyphOffset
      glyphOffset += c.length
      // Retained inline objects use the publisher's original font, including
      // scientific footnote symbols absent from the translated prose font.
      const supported =
        (c === '´ı'
          ? provedAcute.size === carriedAcute.length && acuteOffsets.has(offset)
          : doubleAcutePair.test(c)
            ? carriedDoubleAcute &&
              provedDoubleAcute.size === doubleAcuteSource.length &&
              doubleAcuteOffsets.has(offset) &&
              fontForCharacter.has(c)
            : (c !== '∼' || approximationOffsets.has(offset)) &&
              (face.hasGlyphForCodePoint(outline(c).codePointAt(0)) ||
                latinGlyph(c) ||
                modifierGlyph(c))) ||
        regions.some((region) =>
          region.anchors.some(
            (anchor) =>
              !anchor.generated &&
              offset >= anchor.targetOffset &&
              offset < anchor.targetOffset + anchor.label.length
          )
        )
      unsupportedScript ||= !supported && /^[⁰¹²³⁴⁵⁶⁷⁸⁹]$/u.test(c)
      return supported
    }),
    unsupportedScript ? 'unsupported-layout' : 'font'
  )
}

function createLineMetrics({ unit, regions, fontSet, planner }) {
  const {
    latinFace,
    latinFallback,
    fallbackScripts,
    modifierFace,
    modifierRange,
    modifierFontIndex,
    fontRuns,
    fontCount,
    face,
    shapeText,
    scriptScale
  } = fontSet
  const { linkFits } = planner

  const ends = pdfTranslationLineEnds(unit.translation).filter(
    (end) => !/^(?:´ı|˝[oOuU])$/u.test(unit.translation.slice(end - 1, end + 1))
  )
  // A preserved inline expression introduces its own boundary. Keep a
  // directly preceding comparison phrase with the expression it describes.
  const comparisonPrefixes = new Map()
  for (const { anchors } of regions) {
    for (const anchor of anchors) {
      if (!anchor.mathGroup || anchor.generated || !anchor.movable) continue
      const prefix = /(?:至[少多]为|不[少多]于)[ \t]*$/u.exec(
        unit.translation.slice(0, anchor.targetOffset)
      )
      if (prefix) comparisonPrefixes.set(anchor, prefix.index)
    }
  }
  // Shape in font units once, then scale for each fitting attempt. Bound the
  // cache so long scientific paragraphs cannot accumulate quadratic strings.
  const measurements = new Map()
  const measure = (text, point) => {
    let ink = measurements.get(text)
    if (!ink) {
      const runs =
        (latinFace && latinFallback.test(text)) ||
        (modifierFace && modifierRange.test(text)) ||
        fallbackScripts.test(text)
          ? fontRuns(text)
          : [{ text, fontIndex: 0, script: 0 }]
      let x = 0,
        left = 0,
        right = 0,
        top = 0,
        bottom = 0
      for (const { text, fontIndex, script } of runs) {
        const runFace =
            fontIndex < fontCount
              ? face
              : fontIndex === modifierFontIndex
                ? modifierFace
                : latinFace,
          run = runFace.layout(shapeText(text), { liga: false, kern: false }),
          ratio = (face.unitsPerEm / runFace.unitsPerEm) * (script ? scriptScale : 1),
          rise = script * face.unitsPerEm
        run.glyphs.forEach((glyph, i) => {
          const at = run.positions[i],
            box = glyph.bbox
          left = Math.min(left, x + (at.xOffset + box.minX) * ratio)
          right = Math.max(right, x + (at.xOffset + box.maxX) * ratio)
          top = Math.max(top, (at.yOffset + box.maxY) * ratio + rise)
          bottom = Math.min(bottom, (at.yOffset + box.minY) * ratio + rise)
          x += at.xAdvance * ratio
        })
      }
      ink = { left, width: Math.max(x, right) - left, top, bottom }
      if (measurements.size < 256) measurements.set(text, ink)
    }
    const scale = point / face.unitsPerEm
    return {
      left: ink.left * scale,
      width: ink.width * scale,
      top: ink.top * scale,
      bottom: ink.bottom * scale
    }
  }
  const anchorInk = (anchor, point) => {
    if (!anchor.generated)
      return {
        left: 0,
        width: anchor.nativeRowWidth ?? anchor.local.width + (anchor.annotation ? point * 0.15 : 0),
        top: (anchor.localGlyphs ?? anchor.local).top - anchor.baseline + anchor.rise,
        bottom: (anchor.localGlyphs ?? anchor.local).bottom - anchor.baseline + anchor.rise,
        occupiedTop:
          Math.max(anchor.local.top, (anchor.localGlyphs ?? anchor.local).top) -
          anchor.baseline +
          anchor.rise,
        occupiedBottom:
          Math.min(anchor.local.bottom, (anchor.localGlyphs ?? anchor.local).bottom) -
          anchor.baseline +
          anchor.rise
      }
    const natural = measure(anchor.label, point * anchor.scale)
    const fittedPoint =
      point *
      anchor.scale *
      (anchor.annotation
        ? Math.min(
            1,
            anchor.local.width / natural.width,
            anchor.local.height / (natural.top - natural.bottom)
          )
        : 1)
    const ink = measure(anchor.label, fittedPoint)
    const rise = anchor.annotation
      ? anchor.rise +
        (anchor.local.top + anchor.local.bottom - 2 * anchor.baseline - ink.top - ink.bottom) / 2
      : anchor.rise
    return {
      ...ink,
      point: fittedPoint,
      width: anchor.annotation
        ? Math.max(anchor.local.width, ink.width) + point * 0.15
        : ink.width + point * 0.1,
      // The original click rectangle is not glyph ink. Keep its dimensions
      // separately for annotation movement admission below.
      top: ink.top + rise,
      bottom: ink.bottom + rise,
      occupiedTop: Math.max(
        ink.top + rise,
        anchor.annotation ? anchor.local.top - anchor.baseline + anchor.rise : -Infinity
      ),
      occupiedBottom: Math.min(
        ink.bottom + rise,
        anchor.annotation ? anchor.local.bottom - anchor.baseline + anchor.rise : Infinity
      ),
      rise
    }
  }
  const anchorLine = (anchor, point, x, baseline) => {
    const line = {
      anchor,
      dx:
        x -
        (anchor.nativeRowWidth === undefined || anchor.completeWrappedUri
          ? anchor.local.x
          : anchor.origin),
      dy: baseline + anchor.rise - anchor.baseline
    }
    if (!anchor.generated) return { ...line, indices: anchor.indices }
    const ink = anchorInk(anchor, point)
    return {
      ...line,
      text: anchor.label,
      point: ink.point,
      // Regenerated scripts need a small side bearing on each side: native
      // PDF glyph bounds can extend beyond fontkit's advance at this size.
      // A proven URI tail can be narrower in the translation font than its
      // unchanged click rectangle. Align its final glyph advance with that
      // rectangle so translated sentence punctuation stays beside the URL.
      x:
        x -
        ink.left +
        (anchor.nativeUriTail
          ? Math.max(0, anchor.local.width - measure(anchor.label, ink.point).width)
          : anchor.annotation
            ? 0
            : point * 0.03),
      y: baseline + ink.rise
    }
  }
  // Reject a candidate during fitting, so a smaller font can still be tried.
  // Final preflight repeats this check before mutating any native objects.
  const reflowedLinksFit = (region, lines) =>
    lines.every(({ anchor, dx, dy }) => {
      if (!anchor || (anchor.generated && !anchor.annotation)) return true
      const x = region.cos * dx - region.sin * dy,
        y = region.sin * dx + region.cos * dy
      return linkFits(region.rect, anchor, {
        left: anchor.link.left + x,
        right: anchor.link.right + x,
        bottom: anchor.link.bottom + y,
        top: anchor.link.top + y
      })
    })
  // Small plot labels are already below the body-text floor. Preserve their
  // original size instead of enlarging them to 8 pt and forcing a fallback.
  const minimumPoint = Math.min(...regions.map((region) => region.minimumPoint))
  return {
    ends,
    comparisonPrefixes,
    measure,
    anchorInk,
    anchorLine,
    reflowedLinksFit,
    minimumPoint
  }
}

function fitParagraphLines({ unit, regions, fitted, lineMetrics, fitPlainLines, regionsFit }) {
  const { minimumPoint, measure } = lineMetrics

  const compactLeading =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      unit.translation
    ) && regions.every((region) => !region.anchors.length && region.baselines.length > 1)
  // Normal leading remains the first choice. Dense native cells can fit CJK
  // ink at the same readable font size with a smaller, still positive row gap.
  const leadingOptions = compactLeading
    ? [undefined, 1.1, ...(regions.length === 1 ? [1.15] : [])]
    : [undefined]
  for (const leading of leadingOptions) {
    const compact = leading !== undefined
    if (fitted) break
    for (
      let point = Math.min(...regions.map((r) => r.sourceSize));
      point >= minimumPoint && !fitted;
      point = point > minimumPoint ? Math.max(minimumPoint, point - 0.5) : 0
    ) {
      // Anchored paragraphs spanning regions use the ownership-aware reflow below.
      if (regions.length > 1 && regions.some((region) => region.anchors.length)) break
      let start = 0
      const flowed = []
      for (const original of regions) {
        const region = compact
          ? { ...original, lineHeight: leading, compactLeading: true }
          : original
        const rect = region.local,
          lines = []
        if (region.anchors.length) {
          const { anchors } = region
          if (!region.fixed) break
          const fits = fitAnchorGaps(anchors, lines, region, rect, point)
          if (fits) {
            check(
              lines.some((line) => line.text?.trim()),
              'annotations'
            )
            start = unit.translation.length
          }
          flowed.push({ ...region, point, lines })
          continue
        }
        const stop = fitPlainLines(region, point, start, unit.translation.length, lines)
        if (stop === undefined) break
        start = stop
        flowed.push({ ...region, point, lines })
      }
      if (
        flowed.length === regions.length &&
        start === unit.translation.length &&
        regionsFit(flowed)
      )
        fitted = flowed
    }
  }
  return fitted

  function fitAnchorGaps(anchors, lines, region, rect, point) {
    let fits = true,
      offset = 0
    for (let gap = 0; gap <= anchors.length; gap++) {
      const previous = anchors[gap - 1],
        next = anchors[gap]
      if (previous) {
        lines.push({ indices: previous.indices })
        offset = previous.targetOffset + previous.label.length
      }
      // Original glyph positions already account for gap whitespace.
      const text = unit.translation.slice(offset, next?.targetOffset).trim()
      if (!text) continue
      const sourceStarts = region.prose.filter(
        (o) =>
          o.index > (previous?.indices.at(-1) ?? -1) && o.index < (next?.indices[0] ?? Infinity)
      )
      const areas = []
      if (region.singleLine) {
        // A native email on the row below still leaves this prose row available.
        const emailBelow =
          anchors.length === 1 &&
          next?.annotation?.wholeRegion &&
          !next.generated &&
          next.sourceLabel === next.label &&
          /^mailto:\s*/iu.test(next.annotation.uri ?? '') &&
          next.annotation.uri.replace(/^mailto:\s*/iu, '') === next.label &&
          !unit.source.slice(next.sourceOffset + next.sourceLabel.length).trim() &&
          !unit.translation.slice(next.targetOffset + next.label.length).trim() &&
          region.cos === 1 &&
          region.sin === 0 &&
          sourceStarts.length > 0 &&
          sourceStarts.every((o) => o.bottom > next.local.top + 0.01)
        areas.push({
          x: Math.max(
            previous ? Math.max(rect.x, previous.local.x + previous.local.width) : rect.x,
            sourceStarts.length ? Math.min(...sourceStarts.map((o) => o.x)) : rect.x
          ),
          right:
            next && !emailBelow ? Math.min(rect.x + rect.width, next.local.x) : rect.x + rect.width,
          top: rect.top,
          bottom: emailBelow ? Math.max(rect.bottom, next.local.top + 0.01) : rect.bottom,
          y: region.sourceBaseline
        })
      } else {
        // Only use baselines and indentation actually owned by this gap.
        // Never flow translated text across a fixed link or into a new line.
        for (const o of sourceStarts) {
          let area = areas.at(-1)
          if (!area || Math.abs(area.y - o.y) >= 0.01) {
            if (area && area.y - o.y < (region.nativeProseSize ?? region.sourceSize) - 0.01) {
              // Fixed gaps may be too short even after the native rows
              // passed validation. Let movable anchors use inline reflow.
              check(
                anchors.every((anchor) => anchor.movable),
                'annotations'
              )
              fits = false
              break
            }
            area = {
              x: o.x,
              lastX: o.x,
              right: rect.x + rect.width,
              y: o.y,
              top: Math.min(rect.top, o.y + region.sourceSize),
              bottom: Math.max(rect.bottom, o.y - region.sourceSize * 0.35)
            }
            areas.push(area)
          }
          check(o.x >= area.lastX - objectTolerance, 'annotations')
          area.lastX = o.x
          const intersects = (anchor) =>
            anchor &&
            (o.bottom + o.top) / 2 < anchor.local.top &&
            (o.bottom + o.top) / 2 > anchor.local.bottom
          if (intersects(previous))
            area.x = Math.max(area.x, previous.local.x + previous.local.width)
          if (intersects(next)) area.right = Math.min(area.right, next.local.x)
        }
      }
      if (!fits) break
      const breaks = pdfTranslationLineEnds(text)
      let cursor = 0
      for (const area of areas) {
        if (cursor === text.length) break
        let stop = cursor,
          ink
        for (const end of breaks) {
          if (end <= cursor) continue
          const candidate = measure(text.slice(cursor, end), point)
          if (candidate.width > area.right - area.x) break
          stop = end
          ink = candidate
        }
        if (stop === cursor) break
        // A publisher's tall footnote hit area can graze the next line.
        // Use only spare space in this owned line, and carry the ceiling
        // into native font preflight instead of trusting estimated glyph ink.
        let ceiling = area.top
        for (const anchor of anchors) {
          if (
            anchor.overhang &&
            area.x + ink.width > anchor.local.x &&
            area.x < anchor.local.x + anchor.local.width &&
            area.y < anchor.local.bottom &&
            area.y + ink.top > anchor.local.bottom
          )
            ceiling = Math.min(ceiling, anchor.local.bottom - 0.01)
        }
        const baseline = ceiling < area.top ? Math.min(area.y, ceiling - ink.top) : area.y
        if (
          baseline < area.y - point * 0.2 ||
          baseline + ink.top > area.top ||
          baseline + ink.bottom < area.bottom
        )
          break
        const world = (x, y) => [region.cos * x - region.sin * y, region.sin * x + region.cos * y]
        lines.push({
          text: text.slice(cursor, stop),
          x: area.x - ink.left,
          y: baseline,
          rect: boundsBetween(world(area.x, area.bottom), world(area.right, ceiling))
        })
        cursor = stop
      }
      if (cursor !== text.length) {
        fits = false
        break
      }
    }
    if (fits)
      fits = lines.every((line) => {
        if (line.indices) return true
        const ink = measure(line.text, point)
        return anchors.every(
          (anchor) =>
            line.x + ink.left >= anchor.local.x + anchor.local.width ||
            line.x + ink.left + ink.width <= anchor.local.x ||
            line.y + ink.bottom >= anchor.local.top ||
            line.y + ink.top <= anchor.local.bottom
        )
      })
    return fits
  }
}

function fitFixedAnchors(fitted, unit, lineMetrics) {
  const { measure } = lineMetrics

  if (fitted?.length === 1 && fitted[0].anchors.length) {
    const region = fitted[0]
    const sourceRows = [...region.baselines].sort((a, b) => b - a)
    const targetRows = region.lines
      .map(
        (line) =>
          line.y ?? region.anchors.find((anchor) => anchor.indices === line.indices)?.baseline
      )
      .filter(Number.isFinite)
      .sort((a, b) => b - a)
    // A short chained comparison has no tab stop. Preserve both native
    // signs but close an artificial gap left by the translated prefix.
    const [firstRelation, secondRelation] = region.anchors
    const spacedComparison =
      sourceRows.length === 1 &&
      region.cos === 1 &&
      region.sin === 0 &&
      region.anchors.length === 2 &&
      region.anchors.every(
        (anchor) =>
          !anchor.annotation &&
          !anchor.generated &&
          anchor.movable &&
          anchor.indices.length === 1 &&
          anchor.baseline === sourceRows[0]
      ) &&
      /^[⩽⩾]$/u.test(firstRelation.label) &&
      firstRelation.label === secondRelation.label &&
      /^[ \t]*\p{Script=Greek}[ \t]*$/u.test(
        unit.translation.slice(firstRelation.targetOffset + 1, secondRelation.targetOffset)
      ) &&
      /^[ \t]*\d/u.test(unit.translation.slice(secondRelation.targetOffset + 1)) &&
      region.lines.some((line, index) => {
        const previous = region.lines[index - 1]
        return (
          line.indices === firstRelation.indices &&
          previous?.text &&
          /\d[ \t]*$/u.test(previous.text) &&
          firstRelation.local.x - previous.x - measure(previous.text, region.point).width >
            region.point * 2
        )
      })
    // A verbatim list ordinal must travel with its paragraph's native alphabet.
    const nativeAlphabetProse =
      (unit.source.match(/[A-Za-z]{2,}/gu) ?? []).length >= 8 &&
      region.anchors.some((anchor) => anchor.nativeAlphabet) &&
      region.anchors.every(
        (anchor) =>
          !anchor.annotation &&
          !anchor.generated &&
          (anchor.nativeAlphabet ||
            (anchor.prose &&
              anchor.sourceOffset === 0 &&
              anchor.targetOffset === 0 &&
              /^\([1-9]\d{0,2}\)$/u.test(anchor.label)))
      )
    if (spacedComparison) fitted = undefined
    else if (
      sourceRows.length > 1 &&
      sourceRows.every(
        (y, index) => !index || sourceRows[index - 1] - y < region.sourceSize * 1.7
      ) &&
      (targetRows.some((y, index) => index && targetRows[index - 1] - y > region.sourceSize * 2) ||
        ((nativeAlphabetProse ||
          region.anchors.every((anchor) => {
            const identity = pdfLinkLabelKey(anchor.sourceLabel ?? '')
            return (
              anchor.annotation &&
              !anchor.generated &&
              anchor.sourceLabel === anchor.label &&
              (identity?.startsWith('dated-') ||
                /^(?:Figure|Fig\.)\s+\d+[A-Z]?$/u.test(anchor.sourceLabel))
            )
          })) &&
          region.lines.some((line, index) => {
            const anchor = region.anchors.find((anchor) => anchor.indices === line.indices),
              previous = region.lines[index - 1]
            if (
              !(anchor?.annotation || anchor?.nativeAlphabet) ||
              !previous?.text?.trim() ||
              !Number.isFinite(previous.y)
            )
              return false
            const descent = previous.y - anchor.baseline
            return (
              (descent >= region.sourceSize * 0.8 &&
                descent <= region.sourceSize * 1.7 &&
                previous.x +
                  measure(previous.text, region.point).width +
                  (anchor.nativeRowWidth ?? anchor.local.width) +
                  region.point * 0.15 <=
                  region.local.x + region.local.width) ||
              (Math.abs(descent) < 0.01 &&
                anchor.local.x - previous.x - measure(previous.text, region.point).width >
                  region.point * 2)
            )
          }))) &&
      region.anchors.every((anchor) => anchor.movable && Number.isFinite(anchor.baseline))
    )
      fitted = undefined
  }
  return fitted
}

function fitLinkedRegions({ regions, unit, lineMetrics, fitted, regionsFit }) {
  const { ends, comparisonPrefixes, minimumPoint } = lineMetrics

  const anchors = regions.flatMap((region, owner) =>
    region.anchors.map((anchor) => {
      const closest = region.baselines.reduce(
        (nearest, baseline) =>
          Math.abs(baseline - anchor.baseline) < Math.abs(nearest - anchor.baseline)
            ? baseline
            : nearest,
        region.sourceBaseline
      )
      const rise = anchor.scriptRise ?? anchor.baseline - (anchor.nativeRowBaseline ?? closest)
      return Object.assign(anchor, {
        owner,
        rise
      })
    })
  )
  const flowable = anchors.every((anchor) => anchor.movable && Number.isFinite(anchor.baseline))
  const scriptRanges = nativeSignedScriptRanges(unit.source, unit.translation, regions)
  const referencePrefixes = new Map()
  for (const anchor of anchors) {
    if (anchor.reportStart !== undefined) {
      referencePrefixes.set(anchor, anchor.reportStart)
      continue
    }
    const prefix = /(?:\b(?:Figure|Fig\.?|Table|Tab\.?|Theorem)|[图圖表]|定理)\s*$/iu,
      original = unit.source.slice(0, anchor.sourceOffset).match(prefix),
      translated = unit.translation.slice(0, anchor.targetOffset).match(prefix),
      sourceNumber = unit.source.slice(anchor.sourceOffset).match(/^\d+/u)?.[0],
      targetNumber = unit.translation.slice(anchor.targetOffset).match(/^\d+/u)?.[0],
      identity = original && sourceNumber && pdfLinkLabelKey(original[0] + sourceNumber)
    if (
      identity &&
      translated &&
      targetNumber &&
      pdfLinkLabelKey(translated[0] + targetNumber) === identity
    )
      referencePrefixes.set(anchor, anchor.targetOffset - translated[0].length)
  }
  const boundaries = [
    ...new Set([
      0,
      ...ends,
      ...referencePrefixes.values(),
      ...comparisonPrefixes.values(),
      ...scriptRanges.map((range) => range.start),
      ...anchors.flatMap((a) => [a.targetOffset, a.targetOffset + a.label.length])
    ])
  ]
    .filter(
      (at) =>
        !anchors.some((a) => at > a.targetOffset && at < a.targetOffset + a.label.length) &&
        !anchors.some((a) => at > referencePrefixes.get(a) && at < a.targetOffset) &&
        !anchors.some((a) => at > comparisonPrefixes.get(a) && at < a.targetOffset) &&
        !scriptRanges.some((range) => at > range.start && at < range.scriptStart)
    )
    .sort((a, b) => a - b)
  const groups = []
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1],
      anchor = anchors.find((a) => a.targetOffset === start)
    const token = anchor ? { anchor } : { text: unit.translation.slice(start, boundaries[i]) }
    const previous = groups.at(-1),
      previousAnchor = previous?.at(-1).anchor,
      uri = token.anchor?.annotation?.uri,
      wrappedUriBreak =
        uri &&
        uri === previousAnchor?.annotation?.uri &&
        token.anchor.targetOffset === previousAnchor.targetOffset + previousAnchor.label.length &&
        Math.abs(token.anchor.baseline - previousAnchor.baseline) >= minimumPoint * 0.8 &&
        pdfLinkAddressMatches(unit.source).some(
          (address) =>
            address.text.replace(/ /gu, '') === uri &&
            previousAnchor.sourceOffset >= address.index &&
            token.anchor.sourceOffset + (token.anchor.sourceLabel ?? token.anchor.label).length <=
              address.index + address.text.length
        )
    if (
      previous &&
      !token.anchor?.nativeFootnoteRow &&
      (/^[，。！？；：、,.;:!?）)］\]｝}》」』】”’％%]/u.test((token.text ?? '').trimStart()) ||
        /[（(［[｛{《「『【“‘]$/u.test((previous.at(-1).text ?? '').trimEnd()) ||
        (comparisonPrefixes.has(token.anchor) &&
          boundaries[i - 2] === comparisonPrefixes.get(token.anchor)) ||
        scriptRanges.some((range) => start > range.start && start < range.end) ||
        // Script anchors introduce their own boundaries. A literal ratio
        // remains atomic across that seam just as it does in plain prose.
        (previousAnchor && /^\s*\//u.test(token.text ?? '') && !ends.includes(start)) ||
        (token.anchor && !wrappedUriBreak && !/[\s，,；;]$/u.test(previous.at(-1).text ?? '')) ||
        // A typed reference prefix belongs to the native number's region,
        // including intervening whitespace. Its identity was proven above;
        // a bare measurement or changed reference type gains no ownership.
        (token.anchor &&
          referencePrefixes.has(token.anchor) &&
          previous.at(-1).text ===
            unit.translation.slice(referencePrefixes.get(token.anchor), token.anchor.targetOffset)))
    )
      previous.push(token)
    else groups.push([token])
  }
  const compactLinkedLeading =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      unit.translation
    ) &&
    anchors.every((anchor) => anchor.annotation) &&
    regions.every(
      (region) =>
        region.cos === 1 &&
        region.sin === 0 &&
        region.baselines.length > 1 &&
        region.baselines
          .toSorted((a, b) => b - a)
          .every(
            (baseline, index, rows) =>
              !index ||
              (rows[index - 1] - baseline >= region.sourceSize * 0.8 &&
                rows[index - 1] - baseline <= region.sourceSize * 1.7)
          )
    )
  // A continuation can reuse its native linked rows when discretionary
  // leading would push an otherwise fitting citation outside its hit envelope.
  const tail =
    regions.length === 2 && regions[1].fragment.pageNumber === regions[0].fragment.pageNumber + 1
      ? regions[1]
      : undefined
  const nativeLinkRows =
    tail?.cos === 1 &&
    tail.sin === 0 &&
    tail.anchors.every(
      (anchor) =>
        !anchor.generated &&
        anchor.annotation?.internalDestination &&
        anchor.annotation.wholeRegion &&
        anchor.sourceLabel === anchor.label &&
        tail.baselines.includes(anchor.baseline)
    )
      ? [...new Set(tail.anchors.map((anchor) => anchor.baseline))].sort((a, b) => b - a)
      : []
  const fitNativeLinkedRows =
    nativeLinkRows.length >= 3 &&
    nativeLinkRows[0] === tail.sourceBaseline &&
    nativeLinkRows.every(
      (baseline, index) =>
        !index ||
        (nativeLinkRows[index - 1] - baseline >= tail.sourceSize &&
          nativeLinkRows[index - 1] - baseline <= tail.sourceSize * 1.7)
    )
  fitted = fitLinkedGroups({
    compactLinkedLeading,
    fitNativeLinkedRows,
    fitted,
    regions,
    flowable,
    lineMetrics,
    tail,
    nativeLinkRows,
    regionsFit,
    groups,
    unit,
    anchors
  })
  return fitted
}

function fitLinkedGroups({
  compactLinkedLeading,
  fitNativeLinkedRows,
  fitted,
  regions,
  flowable,
  lineMetrics,
  tail,
  nativeLinkRows,
  regionsFit,
  groups,
  unit,
  anchors
}) {
  const { minimumPoint, anchorInk, measure, anchorLine, reflowedLinksFit } = lineMetrics

  // Preserve ordinary flow first. Dense linked prose can use the existing
  // compact gap only with complete hit areas and final ink/link preflight.
  for (const [reserveHitArea, compact, nativeRows] of [
    [false, false],
    [true, false],
    ...(compactLinkedLeading ? [[true, true]] : []),
    ...(fitNativeLinkedRows ? [[true, false, true]] : [])
  ]) {
    if (fitted) break
    for (
      let point = Math.min(...regions.map((r) => r.sourceSize));
      flowable && point >= minimumPoint && !fitted;
      point = point > minimumPoint ? Math.max(minimumPoint, point - 0.5) : 0
    ) {
      // A retry uses fresh rows and owners; the first validated plan remains the fallback.
      const flowGroups = (groups) => {
        let fitted
        const seams = [],
          rows = regions.map(() => [])
        let owner = 0,
          valid = true
        for (const [groupIndex, group] of groups.entries()) {
          const owners = new Set(
            group
              .filter((token) => token.anchor && !token.anchor.generated)
              .map((token) => token.anchor.owner)
          )
          if (owners.size > 1) {
            valid = false
            break
          }
          const required = [...owners][0]
          if (required !== undefined && required < owner) {
            valid = false
            break
          }
          if (required !== undefined && required > owner)
            seams.push({
              from: owner,
              to: required,
              groupIndex,
              head: rows[owner].at(-1),
              tailEmpty: rows[required].length === 0
            })
          if (required !== undefined) owner = required
          const parts = group.map((token) => ({
            ...token,
            ink: token.anchor ? anchorInk(token.anchor, point) : measure(token.text, point)
          }))
          let placed = false
          while (
            owner < regions.length &&
            (required === undefined || required === owner) &&
            !placed
          ) {
            const region = regions[owner],
              rect = region.local,
              pageRows = rows[owner]
            // Regenerated labels may follow translated word order within this
            // paragraph's page. Native objects remain with their source region;
            // annotation indices and actions cannot move between PDF pages.
            if (
              group.some(
                (token) =>
                  token.anchor &&
                  regions[token.anchor.owner].fragment.pageNumber !== region.fragment.pageNumber
              )
            ) {
              owner++
              continue
            }
            for (const append of pageRows.length ? [true, false] : [false]) {
              const combined = append ? [...pageRows.at(-1).parts, ...parts] : parts
              const width = combined.reduce((sum, part) => sum + part.ink.width, 0)
              const top = Math.max(...combined.map((part) => part.ink.top)),
                bottom = Math.min(...combined.map((part) => part.ink.bottom)),
                occupiedTop = Math.max(
                  ...combined.map((part) => part.ink.occupiedTop ?? part.ink.top)
                ),
                occupiedBottom = Math.min(
                  ...combined.map((part) => part.ink.occupiedBottom ?? part.ink.bottom)
                )
              const previous = pageRows.at(append ? -2 : -1)
              let baseline = previous
                ? Math.min(
                    previous.baseline - point * region.lineHeight,
                    previous.occupiedBottom - occupiedTop - point * (compact ? 0.03 : 0.15)
                  )
                : Math.min(region.sourceBaseline, rect.top - (reserveHitArea ? occupiedTop : top))
              if (nativeRows && region === tail) {
                baseline = nativeLinkRows[pageRows.length - Number(append)]
                if (
                  !Number.isFinite(baseline) ||
                  baseline + occupiedTop > rect.top ||
                  (previous &&
                    (previous.baseline - baseline < point * region.lineHeight ||
                      previous.occupiedBottom - baseline - occupiedTop < point * 0.03))
                )
                  continue
              }
              if (width > rect.width || baseline + bottom < rect.bottom) continue
              const row = {
                parts: combined,
                baseline,
                bottom: baseline + bottom,
                occupiedBottom: baseline + occupiedBottom
              }
              if (append) pageRows[pageRows.length - 1] = row
              else pageRows.push(row)
              placed = true
              break
            }
            if (!placed) owner++
          }
          if (!placed) {
            valid = false
            break
          }
        }
        if (!valid) return
        fitted = regions.map((region, index) => {
          const lines = []
          for (const row of rows[index]) {
            let x = region.local.x
            for (const part of row.parts) {
              if (part.anchor) lines.push(anchorLine(part.anchor, point, x, row.baseline))
              else {
                const previous = lines.at(-1)
                if (previous?.text !== undefined && !previous.anchor && previous.y === row.baseline)
                  previous.text += part.text
                else lines.push({ text: part.text, x: x - part.ink.left, y: row.baseline })
              }
              x += part.ink.width
            }
          }
          return {
            ...region,
            point,
            lines,
            reflowed: true,
            ...(compact ? { compactLeading: true } : {})
          }
        })
        if (
          !fitted.every((region) => reflowedLinksFit(region, region.lines)) ||
          !regionsFit(fitted)
        )
          fitted = undefined
        return fitted ? { fitted, rows, seams } : undefined
      }
      const original = flowGroups(groups)
      fitted = original?.fitted
      // Keep a complete Han word with its native bracketed citation when the
      // citation's owner forces a move to the next column. Reflow at exactly
      // the already accepted font/leading, never borrowing another region.
      if (
        original &&
        regions.length === 2 &&
        unit.fragments.length === 2 &&
        regions[0].fragment.pageNumber === regions[1].fragment.pageNumber &&
        regions.every((r) => r.cos === 1 && r.sin === 0) &&
        regions[0].rect.x + regions[0].rect.width < regions[1].rect.x &&
        regions[0].fragment.rect.x + regions[0].fragment.rect.width < regions[1].fragment.rect.x &&
        regions[1].rect.bottom > regions[0].rect.top
      ) {
        const seam = original.seams.find((s) => s.from === 0 && s.to === 1 && s.tailEmpty),
          head = seam?.head,
          right = seam && groups[seam.groupIndex],
          first = right?.[0],
          citation = right?.[1]?.anchor,
          reference =
            citation &&
            translatedPdfBracketedReference(
              unit.source,
              unit.translation,
              citation.sourceLabel ?? citation.label,
              citation.sourceOffset
            ),
          citationOwned =
            reference &&
            reference.start === citation.targetOffset &&
            reference.targetBlock.start === citation.targetOffset - 1 &&
            [...reference.targetBlock.text.matchAll(/\d+/gu)].every((n) => {
              const matches = anchors.filter(
                (a) => a.targetOffset === reference.targetBlock.start + n.index && a.label === n[0]
              )
              return (
                matches.length === 1 &&
                matches[0].annotation &&
                !matches[0].generated &&
                matches[0].owner === 1
              )
            })
        if (
          head?.parts.length &&
          head.parts.every((p) => p.text && !p.anchor) &&
          first?.text &&
          right[1]?.anchor?.annotation &&
          !right[1].anchor.generated &&
          right[1].anchor.owner === 1 &&
          citationOwned &&
          /^\d+$/u.test(right[1].anchor.label)
        ) {
          retryJoinedWord(head, first, seam, right, flowGroups, original)
        }
      }
    }
  }
  return fitted

  function retryJoinedWord(head, first, seam, right, flowGroups, original) {
    const headText = head.parts.map((p) => p.text).join(''),
      joined = headText + first.text,
      word = new Intl.Segmenter(undefined, { granularity: 'word' })
        .segment(joined)
        .containing(headText.length - 1)
    if (
      word?.isWordLike &&
      /^\p{Script=Han}{2,}$/u.test(word.segment) &&
      word.index > 0 &&
      headText.slice(0, word.index).trim() &&
      word.index < headText.length &&
      word.index + word.segment.length > headText.length &&
      /^[[(（［]$/u.test(first.text.slice(word.index + word.segment.length - headText.length))
    ) {
      const partial = headText.slice(word.index),
        taken = []
      let start = seam.groupIndex
      while (start > 0 && taken.map((t) => t.text).join('').length < partial.length) {
        const previous = groups[start - 1]
        if (!previous.every((t) => t.text && !t.anchor)) break
        taken.unshift(...previous)
        start--
      }
      if (
        taken.length <= head.parts.length &&
        taken.map((t) => t.text).join('') === partial &&
        head.parts.slice(-taken.length).every((p, i) => p.text === taken[i].text)
      ) {
        const adjusted = [
            ...groups.slice(0, start),
            [...taken, ...right],
            ...groups.slice(seam.groupIndex + 1)
          ],
          text = (list) =>
            list
              .flat()
              .map((t) => t.text ?? t.anchor.label)
              .join('')
        if (text(adjusted) === text(groups)) {
          const retry = flowGroups(adjusted)
          if (
            retry &&
            retry.rows.every(
              (rows, i) =>
                rows.length === original.rows[i].length &&
                rows.every((r, j) => r.baseline === original.rows[i][j].baseline)
            )
          )
            fitted = retry.fitted
        }
      }
    }
  }
}

function fitSingleLinkedRegion({ regions, unit, lineMetrics, fitted }) {
  const { ends, comparisonPrefixes } = lineMetrics

  const region = regions[0],
    { anchors, local: rect } = region
  const flowable = anchors.every((anchor) => anchor.movable && Number.isFinite(anchor.baseline))
  for (const anchor of anchors) {
    const closest = region.baselines.reduce(
      (nearest, baseline) =>
        Math.abs(baseline - anchor.baseline) < Math.abs(nearest - anchor.baseline)
          ? baseline
          : nearest,
      region.sourceBaseline
    )
    const offset = anchor.baseline - closest
    anchor.rise = anchor.scriptRise ?? (anchor.nativeRowBaseline === undefined ? offset : 0)
  }
  const scriptRanges = nativeSignedScriptRanges(unit.source, unit.translation, [region])
  // A digit-only figure link still belongs on the same line as its prefix and panel letter.
  const linkedPanelPrefixes = new Map(),
    figurePrefix = /(?:\b(?:Figure|Fig\.?)\s*|[图圖]\s*)$/iu
  for (const anchor of anchors) {
    if (!anchor.annotation?.internalDestination || !/^\d+$/u.test(anchor.label)) continue
    const prefix = unit.translation.slice(0, anchor.targetOffset).match(figurePrefix),
      sourceSuffix = unit.source.slice(anchor.sourceOffset + anchor.label.length),
      targetSuffix = unit.translation.slice(anchor.targetOffset + anchor.label.length)
    if (
      !prefix ||
      !figurePrefix.test(unit.source.slice(0, anchor.sourceOffset)) ||
      !/^[A-Za-z](?![A-Za-z\d])/u.test(sourceSuffix) ||
      !/^[A-Za-z](?![A-Za-z\d])/u.test(targetSuffix) ||
      sourceSuffix[0] !== targetSuffix[0]
    )
      continue
    const mapped = translatedPdfLinkFragment(
      unit.source,
      unit.translation,
      anchor.label,
      anchor.sourceOffset
    )
    if (mapped?.start === anchor.targetOffset && mapped.text === anchor.label)
      linkedPanelPrefixes.set(anchor, anchor.targetOffset - prefix[0].length)
  }
  const boundaries = [
    ...new Set([
      0,
      ...ends,
      ...linkedPanelPrefixes.values(),
      ...comparisonPrefixes.values(),
      ...Array.from(
        linkedPanelPrefixes.keys(),
        (anchor) => anchor.targetOffset + anchor.label.length + 1
      ),
      ...scriptRanges.map((range) => range.start),
      ...anchors.flatMap((anchor) => [
        anchor.targetOffset,
        anchor.targetOffset + anchor.label.length
      ])
    ])
  ]
    .filter(
      (at) =>
        !anchors.some(
          (anchor) => at > anchor.targetOffset && at < anchor.targetOffset + anchor.label.length
        ) &&
        !anchors.some(
          (anchor) => at > linkedPanelPrefixes.get(anchor) && at < anchor.targetOffset
        ) &&
        !anchors.some((a) => at > comparisonPrefixes.get(a) && at < a.targetOffset) &&
        !scriptRanges.some((range) => at > range.start && at < range.scriptStart)
    )
    .sort((a, b) => a - b)
  const tokens = boundaries.slice(1).map((end, index) => {
    const start = boundaries[index],
      anchor = anchors.find((item) => item.targetOffset === start)
    return anchor ? { anchor } : { text: unit.translation.slice(start, end) }
  })
  // Keep punctuation attached across an inserted anchor boundary. Each group
  // can wrap as a whole, so a closing mark never starts the next line.
  const groups = []
  for (const [index, token] of tokens.entries()) {
    const previous = groups.at(-1)
    if (
      previous &&
      !token.anchor?.nativeFootnoteRow &&
      ((!token.anchor && linkedPanelPrefixes.has(previous.at(-1).anchor)) ||
        (comparisonPrefixes.has(token.anchor) &&
          boundaries[index - 1] === comparisonPrefixes.get(token.anchor)) ||
        (linkedPanelPrefixes.has(token.anchor) &&
          boundaries[index - 1] === linkedPanelPrefixes.get(token.anchor)) ||
        /^[，。！？；：、,.;:!?）)］\]｝}》」』】”’％%]/u.test((token.text ?? '').trimStart()) ||
        /[（(［[｛{《「『【“‘]$/u.test((previous.at(-1).text ?? '').trimEnd()) ||
        scriptRanges.some(
          (range) => boundaries[index] > range.start && boundaries[index] < range.end
        ) ||
        (previous.at(-1).anchor &&
          /^\s*\//u.test(token.text ?? '') &&
          !ends.includes(boundaries[index])) ||
        (token.anchor &&
          !/[\s，,；;]$/u.test(previous.at(-1).text ?? '') &&
          // A standalone full URI may start after its introducer colon;
          // adjacent segments can also use their proven native row break.
          // Keep those boundaries instead of making one oversized box.
          !(
            (token.anchor.nativeRowWidth !== undefined &&
              /[:：]\s*$/u.test(previous.at(-1).text ?? '')) ||
            (token.anchor.nativeRowBaseline !== undefined &&
              previous.at(-1).anchor?.annotation?.uri === token.anchor.annotation?.uri &&
              token.anchor.targetOffset ===
                previous.at(-1).anchor.targetOffset + previous.at(-1).anchor.label.length &&
              Math.abs(token.anchor.baseline - previous.at(-1).anchor.baseline) >=
                region.sourceSize * 0.8)
          )))
    )
      previous.push(token)
    else groups.push([token])
  }
  const compactLinkedLeading =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      unit.translation
    ) &&
    ((/https?:\/\//u.test(unit.source) &&
      anchors.some((anchor) => /^https?:\/\//u.test(anchor.annotation?.uri ?? ''))) ||
      (anchors.every((anchor) => anchor.generated && anchor.annotation) &&
        anchors.filter((anchor) =>
          pdfLinkLabelKey(anchor.sourceLabel ?? '')?.startsWith('authors:')
        ).length >= 2)) &&
    region.baselines.length > 1 &&
    region.baselines
      .toSorted((a, b) => b - a)
      .every(
        (baseline, index, rows) =>
          !index ||
          (rows[index - 1] - baseline >= region.sourceSize * 0.8 &&
            rows[index - 1] - baseline <= region.sourceSize * 1.7)
      )
  fitted = fitAnchorRows({
    fitted,
    compactLinkedLeading,
    region,
    flowable,
    lineMetrics,
    unit,
    tokens,
    rect,
    groups,
    anchors
  })
  return fitted
}

function fitAnchorRows({
  fitted,
  compactLinkedLeading,
  region,
  flowable,
  lineMetrics,
  unit,
  tokens,
  rect,
  groups,
  anchors
}) {
  const { minimumPoint, anchorInk, measure, anchorLine, reflowedLinksFit } = lineMetrics

  // Try normal spacing first. Dense URL or verified author-citation paragraphs
  // can use a smaller positive row gap, with the same final ink/link checks.
  // Preserve the verified glyph-based candidate. Reserve the complete link
  // hit area only if ordinary flow fails its unchanged final checks.
  for (const reserveHitArea of [false, true]) {
    if (fitted) break
    for (const compact of compactLinkedLeading ? [false, true] : [false]) {
      if (fitted) break
      for (
        let point = region.sourceSize;
        flowable && point >= minimumPoint && !fitted;
        point = point > minimumPoint ? Math.max(minimumPoint, point - 0.5) : 0
      ) {
        // Keep link glyphs and hit areas at their original width. Only compact
        // unlinked prose, within the same limit used for short CJK table labels.
        // Retained formulas and link labels do not consume that prose budget.
        fitRowsAtSize(point, reserveHitArea, compact)
      }
    }
  }
  return fitted

  function fitRowsAtSize(point, reserveHitArea, compact) {
    let horizontalScale = 1
    if (
      point === minimumPoint &&
      region.baselines.length === 1 &&
      unit.source.length <= 80 &&
      tokens.reduce((count, token) => count + (token.anchor ? 0 : [...token.text].length), 0) <=
        32 &&
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
        unit.translation
      )
    ) {
      const reserved = tokens.reduce(
          (sum, token) => sum + (token.anchor ? anchorInk(token.anchor, point).width : 0),
          0
        ),
        prose = tokens.reduce(
          (sum, token) => sum + (token.anchor ? 0 : measure(token.text, point).width),
          0
        ),
        scale = (rect.width - reserved - 0.02) / prose
      if (scale >= 0.85 && scale < 1) horizontalScale = scale
    }
    const measureProse = (text) => {
      const ink = measure(text, point)
      return {
        ...ink,
        left: ink.left * horizontalScale,
        width: ink.width * horizontalScale
      }
    }
    const rows = [[]]
    let width = 0,
      valid = true
    for (const group of groups) {
      const parts = group.map((token) => ({
        ...token,
        ink: token.anchor ? anchorInk(token.anchor, point) : measureProse(token.text)
      }))
      const groupWidth = parts.reduce((sum, part) => sum + part.ink.width, 0)
      // Normalized PDF coordinates can round an exact fit below its
      // measured width by a few ulps. Final ink/link checks still apply.
      if (groupWidth > rect.width + 1e-6) {
        valid = false
        break
      }
      if (width + groupWidth > rect.width + 1e-6 && rows.at(-1).length) {
        rows.push([])
        width = 0
      }
      for (const part of parts) {
        const row = rows.at(-1),
          last = row.at(-1)
        if (last?.text !== undefined && part.text !== undefined) {
          const combined = measureProse(last.text + part.text)
          last.text += part.text
          width += combined.width - last.ink.width
          last.ink = combined
        } else {
          row.push({ ...part, x: rect.x + width })
          width += part.ink.width
        }
      }
      if (width > rect.width + 1e-6) {
        valid = false
        break
      }
    }
    const lines = []
    let baseline, previousBottom, firstTop, lastBottom
    for (const row of valid ? rows : []) {
      const top = Math.max(...row.map((part) => part.ink.top)),
        bottom = Math.min(...row.map((part) => part.ink.bottom)),
        occupiedTop = Math.max(...row.map((part) => part.ink.occupiedTop ?? part.ink.top)),
        occupiedBottom = Math.min(...row.map((part) => part.ink.occupiedBottom ?? part.ink.bottom))
      baseline =
        baseline === undefined
          ? Math.max(
              rect.bottom - (reserveHitArea ? occupiedBottom : bottom),
              Math.min(region.sourceBaseline, rect.top - (reserveHitArea ? occupiedTop : top))
            )
          : Math.min(
              baseline - point * region.lineHeight,
              previousBottom - occupiedTop - point * (compact ? 0.03 : 0.15)
            )
      firstTop ??= baseline + occupiedTop
      lastBottom = baseline + bottom
      if (baseline + top > rect.top) {
        valid = false
        break
      }
      for (const part of row) {
        if (part.anchor) lines.push(anchorLine(part.anchor, point, part.x, baseline))
        else
          lines.push({
            text: part.text,
            x: part.x - part.ink.left,
            y: baseline,
            horizontalScale
          })
      }
      previousBottom = baseline + occupiedBottom
    }
    // Borrowed whitespace can be above the original baseline. Lift the whole
    // fitted block only as much as needed, keeping every anchor with its row.
    const lift = Math.max(0, rect.bottom - lastBottom)
    if (valid && lines.length && (!lift || firstTop + lift <= rect.top)) {
      if (lift)
        for (const line of lines) {
          if (line.y !== undefined) line.y += lift
          if (line.dy !== undefined) line.dy += lift
        }
      // Keep an overhanging internal reference and its native glyph at their
      // original vertical position when a tiny baseline nudge enlarges the hit.
      for (const line of lines) {
        const anchor = line.anchor,
          hit = anchor?.annotation
        if (
          region.cos === 1 &&
          region.sin === 0 &&
          anchors.length === 1 &&
          region.baselines.length === 1 &&
          anchor?.overhang &&
          !anchor.generated &&
          anchor.indices.length === 1 &&
          !anchor.additionalAnnotations &&
          hit?.internalDestination &&
          hit.wholeRegion &&
          /^\d{1,3}$/u.test(anchor.label) &&
          anchor.label === anchor.sourceLabel &&
          Math.abs(line.dy) > 0.001 &&
          Math.abs(line.dy) <= 0.1 &&
          anchor.glyphBounds.bottom >= hit.bottom &&
          anchor.glyphBounds.top <= hit.top &&
          ((hit.bottom < rect.bottom && line.dy < 0) || (hit.top > rect.top && line.dy > 0))
        )
          line.dy = 0
      }
      if (reflowedLinksFit(region, lines))
        fitted = [
          {
            ...region,
            point,
            lines,
            reflowed: true,
            ...(compact ? { compactLeading: true } : {})
          }
        ]
    }
  }
}

function balanceFittedRegions({ fitted, regions, unit, lineMetrics, fitPlainLines, regionsFit }) {
  const { minimumPoint, measure, ends } = lineMetrics

  // Compact one-line CJK labels can be slightly wider than an abbreviated
  // source cell. A complete short prose run can use a little more width
  // compression and borrow height within its owned box for CJK descenders.
  if (
    !fitted &&
    regions.length === 1 &&
    !regions[0].anchors.length &&
    regions[0].baselines.length === 1 &&
    unit.source.length <= 80 &&
    [...unit.translation].length <= 32 &&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      unit.translation
    )
  ) {
    const region = regions[0],
      rect = region.local,
      point = minimumPoint,
      ink = measure(unit.translation, point),
      horizontalScale = (rect.width - 0.02) / ink.width,
      y = Math.min(region.sourceBaseline, rect.top - ink.top),
      shortProse =
        region.fragment.items?.length === 1 &&
        region.fragment.items[0].text === unit.source &&
        /^[a-z]+(?: [a-z]+){2,}$/u.test(unit.source),
      compact = []
    if (
      horizontalScale >= (shortProse ? 0.8 : 0.85) &&
      horizontalScale < 1 &&
      (shortProse || y + ink.bottom >= rect.bottom) &&
      fitPlainLines(region, point, 0, unit.translation.length, compact, horizontalScale) ===
        unit.translation.length &&
      compact.length === 1
    )
      fitted = [{ ...region, point, lines: compact }]
    // A short expanded label may have one extra owned line. Try the same
    // bounded condensation only after ordinary wrapping and one-line fitting;
    // keep scientific tokens whole and every glyph inside the source cell.
    for (const scale of fitted || !/^[A-Z]+\d+$/u.test(unit.source.trim())
      ? []
      : [0.95, 0.9, 0.85]) {
      const lines = []
      let start = 0
      while (start < unit.translation.length && lines.length < 2) {
        let stop = start,
          next
        for (const end of ends) {
          if (end <= start) continue
          const candidate = measure(unit.translation.slice(start, end), point)
          if (candidate.width * scale > rect.width - 0.02) break
          stop = end
          next = candidate
        }
        if (stop === start) break
        let baseline = lines.length
          ? lines.at(-1).y - point * region.lineHeight
          : Math.min(region.sourceBaseline, rect.top - next.top)
        const lift = Math.max(0, rect.bottom - baseline - next.bottom)
        if (lift) {
          if (
            baseline + lift + next.top > rect.top ||
            lines.some((line) => line.y + lift + measure(line.text, point).top > rect.top)
          )
            break
          for (const line of lines) line.y += lift
          baseline += lift
        }
        lines.push({
          text: unit.translation.slice(start, stop),
          x: rect.x - next.left * scale,
          y: baseline,
          horizontalScale: scale
        })
        start = stop
      }
      if (start === unit.translation.length && lines.length === 2) {
        const candidate = [{ ...region, point, lines }]
        if (regionsFit(candidate)) {
          fitted = candidate
          break
        }
      }
    }
  }
  // A short translated block can need more width without needing more rows.
  // Keep longer blocks on the normal paragraph fit to preserve their rhythm.
  const [plainRegion] = regions
  if (
    !fitted &&
    regions.length === 1 &&
    plainRegion.sourceInk &&
    plainRegion.cos === 1 &&
    plainRegion.sin === 0 &&
    !plainRegion.anchors.length &&
    plainRegion.baselines.length &&
    plainRegion.baselines.length <= 2 &&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      unit.translation
    )
  ) {
    const point = minimumPoint,
      rowCount = plainRegion.baselines.length,
      scales =
        rowCount === 1
          ? [(plainRegion.local.width - 0.02) / measure(unit.translation, point).width]
          : [0.98, 0.95, 0.9, 0.85]
    for (const scale of scales) {
      if (scale < 0.85 || scale >= 1) continue
      const lines = []
      if (
        fitPlainLines(plainRegion, point, 0, unit.translation.length, lines, scale) ===
          unit.translation.length &&
        lines.length <= rowCount
      ) {
        fitted = [{ ...plainRegion, point, lines }]
        break
      }
    }
  }
  return fitted
}

function finishFittedRegions({
  fitted,
  unit,
  lineMetrics,
  fitPlainLines,
  regionsFit,
  request,
  fontSet
}) {
  const { preserveUnsupported } = request
  const { fontRuns, fonts, scriptScale } = fontSet

  fitted = alignAdjacentRegions({ fitted, unit, lineMetrics, fitPlainLines, regionsFit })
  fitted = rebalanceColumnTail({ fitted, unit, lineMetrics, regionsFit })
  check(regionsFit(fitted), preserveUnsupported ? 'unsupported-layout' : 'multi-region')
  for (const region of fitted) {
    region.lines = region.lines.flatMap((line) => {
      if (line.indices) return [line]
      const runs = fontRuns(line.text)
      check(!line.anchor || runs.length === 1, 'annotations')
      let x = line.x
      return runs.map(({ text, fontIndex, script }) => {
        const font = fonts[fontIndex],
          rowPoint = line.point ?? region.point,
          point = script ? rowPoint * scriptScale : rowPoint,
          value = { ...line, text, fontIndex, x, encoded: font.encodeText(text).asBytes() }
        if (script) {
          value.rowBaseline = line.y
          value.y += rowPoint * script
          value.point = point
        }
        x += font.widthOfTextAtSize(text, point) * (line.horizontalScale ?? 1)
        return value
      })
    })
  }
  return fitted
}

function alignAdjacentRegions({ fitted, unit, lineMetrics, fitPlainLines, regionsFit }) {
  const { ends, measure } = lineMetrics

  // A dense translation may fit entirely in the first column. Where a
  // proven clause break fits both original regions, keep the return visible.
  if (fitted.length === 2 && unit.fragments.length === 2) {
    const [head, tail] = fitted,
      last = head.lines.at(-1)
    if (
      !tail.lines.length &&
      last?.text &&
      head.fragment.pageNumber === tail.fragment.pageNumber &&
      head.rect.x + head.rect.width + head.point <= tail.rect.x &&
      tail.rect.bottom > head.rect.top &&
      [head, tail].every(
        (region) =>
          region.sourceInk && !region.anchors.length && region.cos === 1 && region.sin === 0
      ) &&
      head.lines.every(
        (line) =>
          line.text &&
          !line.anchor &&
          !line.indices &&
          !line.rect &&
          line.point === undefined &&
          line.horizontalScale === undefined
      )
    ) {
      const end = unit.translation.length,
        lastStart = end - last.text.length,
        split =
          (end * head.matchingSource.length) /
          (head.matchingSource.length + tail.matchingSource.length),
        allowed = new Set(ends),
        boundaries = [...unit.translation.matchAll(/[，。；！？]|[;,!?](?=\s)/gu)]
          .map((mark) => mark.index + mark[0].length)
          .filter((at) => at < end && allowed.has(at))
          .sort((a, b) => Math.abs(a - split) - Math.abs(b - split))
          .filter((at, index) => index < 12 || at > lastStart)
      for (const at of boundaries) {
        const headLines = [],
          tailLines = []
        if (
          unit.translation.slice(at).trim().length < 4 ||
          fitPlainLines(head, head.point, 0, at, headLines) !== at ||
          fitPlainLines(tail, tail.point, at, end, tailLines) !== end ||
          !tailLines.some((line) => measure(line.text, tail.point).width >= tail.local.width * 0.2)
        )
          continue
        const candidate = [
          { ...head, lines: headLines },
          { ...tail, lines: tailLines }
        ]
        if (regionsFit(candidate)) {
          fitted = candidate
          break
        }
      }
    }
  }
  // Repair only a dictionary word split across adjacent physical prose regions.
  for (let index = 1; index < fitted.length; index++) {
    const head = fitted[index - 1],
      tail = fitted[index],
      last = head.lines.at(-1),
      first = tail.lines[0]
    if (
      !last?.text ||
      !first?.text ||
      head.fragment.pageNumber !== tail.fragment.pageNumber ||
      head.point !== tail.point ||
      ![head, tail].every((r) => r.cos === 1 && r.sin === 0) ||
      head.rect.bottom < tail.rect.top ||
      head.rect.bottom - tail.rect.top > head.point * 0.5 ||
      Math.min(head.rect.x + head.rect.width, tail.rect.x + tail.rect.width) <=
        Math.max(head.rect.x, tail.rect.x) ||
      last.y - first.y < head.point * 0.7 ||
      last.y - first.y > head.point * 2 ||
      ![...head.lines, ...tail.lines].every(
        (l) =>
          l.text &&
          !l.anchor &&
          !l.indices &&
          !l.rect &&
          l.point === undefined &&
          l.horizontalScale === undefined &&
          Number.isFinite(l.x) &&
          Number.isFinite(l.y)
      ) ||
      head.lines.slice(0, -1).some((l) => Math.abs(l.y - last.y) < head.point * 0.5) ||
      tail.lines.slice(1).some((l) => Math.abs(l.y - first.y) < tail.point * 0.5)
    )
      continue
    const joined = last.text + first.text,
      word = new Intl.Segmenter(undefined, { granularity: 'word' })
        .segment(joined)
        .containing(last.text.length - 1)
    if (
      !word?.isWordLike ||
      !/^\p{Script=Han}{2,}$/u.test(word.segment) ||
      word.index >= last.text.length ||
      word.index + word.segment.length <= last.text.length
    )
      continue
    const prefix = last.text.slice(0, word.index),
      continuation = last.text.slice(word.index) + first.text
    if (!prefix.trim() || prefix + continuation !== joined) continue
    const inks = [measure(prefix, head.point), measure(continuation, tail.point)],
      moved = [last, first].map((line, i) => ({
        ...line,
        text: i ? continuation : prefix,
        x: line.x + measure(line.text, head.point).left - inks[i].left
      }))
    if (
      moved.some((line, i) => {
        const r = i ? tail : head,
          ink = inks[i]
        return (
          line.x + ink.left < r.local.x ||
          line.x + ink.left + ink.width > r.local.x + r.local.width ||
          line.y + ink.top > r.local.top ||
          line.y + ink.bottom < r.local.bottom
        )
      })
    )
      continue
    const candidate = fitted.slice()
    candidate[index - 1] = { ...head, lines: [...head.lines.slice(0, -1), moved[0]] }
    candidate[index] = { ...tail, lines: [moved[1], ...tail.lines.slice(1)] }
    if (regionsFit(candidate)) fitted = candidate
  }
  return fitted
}

function rebalanceColumnTail({ fitted, unit, lineMetrics, regionsFit }) {
  const { measure } = lineMetrics

  // Keep a short cross-page tail with its preceding clause when both rows are
  // unanchored prose. Never move native objects, resize text, or borrow space.
  const previous = fitted.at(-2),
    tail = fitted.at(-1),
    last = previous?.lines.at(-1),
    first = tail?.lines[0]
  // A same-page column continuation may leave only a short prose tail after a
  // lowered script. Keep every fixed run in place; only its following comma
  // clause can move to the next column's original rectangle.
  const columnHeadLeft = (() => {
    if (
      fitted.length !== 2 ||
      unit.fragments.length !== 2 ||
      !last?.text ||
      !first?.text ||
      previous.fragment.pageNumber !== tail.fragment.pageNumber ||
      previous.fragment.rect.x + previous.fragment.rect.width >= tail.fragment.rect.x ||
      previous.rect.x + previous.rect.width >= tail.rect.x ||
      tail.rect.bottom <= previous.rect.top ||
      previous.point !== tail.point ||
      ![previous, tail].every((region) => region.cos === 1 && region.sin === 0)
    )
      return null
    const fixed = previous.lines.slice(0, -1),
      inkLeft = last.x + measure(last.text, previous.point).left
    let left = inkLeft,
      lowered = false
    for (const [index, line] of fixed.entries()) {
      const baseline = line.anchor ? line.anchor.baseline + line.dy - line.anchor.rise : line.y
      if (!Number.isFinite(baseline)) return null
      if (Math.abs(baseline - last.y) >= previous.point * 0.5) continue
      if (!line.text || line.indices || line.rect || line.horizontalScale !== undefined) return null
      if (line.anchor) {
        const anchor = line.anchor,
          base = fixed[index - 1],
          letter = unit.source[anchor.sourceOffset - 1]
        if (
          !anchor.generated ||
          anchor.annotation ||
          !Number.isFinite(anchor.scriptRise) ||
          !Number.isFinite(anchor.scale) ||
          anchor.scriptRise >= -0.1 ||
          anchor.scale < 0.5 ||
          anchor.scale >= 0.9 ||
          !/^[A-Za-z\p{Script=Greek}]$/u.test(letter ?? '') ||
          unit.translation[anchor.targetOffset - 1] !== letter ||
          !/^[A-Za-z\p{Script=Greek}\d]$/u.test(anchor.label) ||
          !base?.text?.endsWith(letter) ||
          base.anchor ||
          base.indices ||
          base.rect ||
          Math.abs(base.y - last.y) > 0.001 ||
          !Number.isFinite(line.point) ||
          line.point >= previous.point ||
          Math.abs(line.y - base.y - anchor.scriptRise) > 0.001
        )
          return null
        lowered = true
      } else if (line.point !== undefined || Math.abs(line.y - last.y) > 0.001) return null
      const ink = measure(line.text, line.point ?? previous.point),
        start = line.x + ink.left,
        end = start + ink.width
      if (
        ![start, end, line.y].every(Number.isFinite) ||
        start < previous.local.x ||
        end > inkLeft + 0.001 ||
        line.y + ink.top > previous.local.top ||
        line.y + ink.bottom < previous.local.bottom
      )
        return null
      left = Math.min(left, start)
    }
    return lowered ? left : null
  })()
  if (
    previous &&
    (tail.fragment.pageNumber === previous.fragment.pageNumber + 1 || columnHeadLeft !== null) &&
    tail.lines.length === 1 &&
    previous.point === tail.point &&
    [previous, tail].every((region) => region.cos === 1 && region.sin === 0) &&
    [last, first].every(
      (line) =>
        line?.text &&
        !line.anchor &&
        !line.indices &&
        !line.rect &&
        line.point === undefined &&
        line.horizontalScale === undefined
    ) &&
    (columnHeadLeft !== null ||
      !previous.lines.slice(0, -1).some((line) => {
        const baseline = line.anchor ? line.anchor.baseline + line.dy - line.anchor.rise : line.y
        return !Number.isFinite(baseline) || Math.abs(baseline - last.y) < previous.point * 0.5
      })) &&
    measure(first.text, tail.point).width < tail.local.width * 0.25
  ) {
    // ASCII periods are deliberately excluded: decimal points and abbreviations
    // are not proven sentence boundaries. Preserve every character, including spaces.
    const boundaries = [
      ...last.text.matchAll(
        columnHeadLeft !== null ? /，|,(?=\s)/gu : /[，。；！？]|[;,!?](?=\s)/gu
      )
    ].reverse()
    for (const boundary of boundaries) {
      const at = boundary.index + boundary[0].length
      if (!pdfTranslationLineEnds(last.text).includes(at)) continue
      const prefix = last.text.slice(0, at),
        continuation = last.text.slice(at) + first.text,
        headInk = measure(prefix, previous.point),
        tailInk = measure(continuation, tail.point)
      if (
        !last.text.slice(at).trim() ||
        (columnHeadLeft === null
          ? headInk.width
          : last.x + measure(last.text, previous.point).left + headInk.width - columnHeadLeft) <
          previous.local.width * 0.25 ||
        tailInk.width < tail.local.width * 0.25 ||
        tailInk.width > tail.local.width
      )
        continue
      if (prefix + continuation !== last.text + first.text) continue
      const moved = [
        {
          ...last,
          text: prefix,
          x: last.x + measure(last.text, previous.point).left - headInk.left
        },
        {
          ...first,
          text: continuation,
          x: first.x + measure(first.text, tail.point).left - tailInk.left
        }
      ]
      if (
        moved.some((line, index) => {
          const region = index ? tail : previous,
            ink = index ? tailInk : headInk
          return (
            line.x + ink.left < region.local.x ||
            line.x + ink.left + ink.width > region.local.x + region.local.width ||
            line.y + ink.top > region.local.top ||
            line.y + ink.bottom < region.local.bottom
          )
        })
      )
        continue
      const candidate = fitted.slice()
      candidate[candidate.length - 2] = {
        ...previous,
        lines: [...previous.lines.slice(0, -1), moved[0]]
      }
      candidate[candidate.length - 1] = { ...tail, lines: [moved[1]] }
      if (regionsFit(candidate)) fitted = candidate
      break
    }
  }
  return fitted
}
