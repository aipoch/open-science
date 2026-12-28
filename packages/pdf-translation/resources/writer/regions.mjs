// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import {
  writerLocation,
  check,
  boundsBetween,
  objectSourceOffsets,
  inlineTargetOffset
} from './shared.mjs'
import {
  selectSourceObjects,
  measureSourceObjects,
  classifyInitial,
  matchRegionSource,
  recordUnchangedRegion
} from './source-objects.mjs'
import {
  findFractionAnchors,
  recoverAccentObjects,
  inspectNativeRules,
  attachMathGraphics
} from './math-anchors.mjs'
import { attachRegionLinks } from './link-anchors.mjs'
import {
  attachScriptAnchors,
  attachAngularSymbols,
  attachNativeSymbols
} from './script-anchors.mjs'
import { pdfLinkLabelKey } from '../link-labels.mjs'
import { nativeMathSymbolText } from '../math-symbols.mjs'

function locateFragment(planner, fragment, document) {
  const { fragmentBounds, planningPage } = planner
  const { geometry } = document

  const sourceRect = fragmentBounds(fragment),
    origin = geometry[fragment.pageNumber - 1]
  const snapshot = planningPage(fragment.pageNumber)
  const { page, objects, overhangingAccents, zeroInkPositioningMarkers, overprintGroups } = snapshot
  return {
    sourceRect,
    origin,
    snapshot,
    page,
    objects,
    overhangingAccents,
    zeroInkPositioningMarkers,
    overprintGroups
  }
}

export function planUnitRegions({
  unit,
  planner,
  document,
  unchanged,
  pageEvidence,
  request,
  originalUnit,
  numericInitialProof,
  planUnit,
  suppressedLinks,
  accentSpelling,
  fontSet,
  regions
}) {
  const { preserveUnsupported } = request

  let sourceCursor = 0
  for (const [index, fragment] of unit.fragments.entries()) {
    writerLocation.pageNumber = fragment.pageNumber
    check(
      index === 0 || fragment.pageNumber >= unit.fragments[index - 1].pageNumber,
      'multi-region'
    )
    const nativeFragment = locateFragment(planner, fragment, document)

    let sourceSize, sourcePoint, sourceColor, sourceBaseline, cos, sin
    let mixedSizes = false
    const proseColors = new Map()
    const nativePoints = new Map()
    {
      let { selected, leadingObjectPrefixes } = selectSourceObjects({
        nativeFragment,
        unchanged,
        unit,
        fragment,
        pageEvidence,
        document,
        planner,
        request,
        originalUnit
      })
      const sourceMetrics = measureSourceObjects({
        document,
        selected,
        unchanged,
        nativeFragment,
        pageEvidence,
        unit
      })
      let { bodySize, dropCap } = sourceMetrics
      const initial = classifyInitial({
        selected,
        sourceMetrics,
        unit,
        document,
        numericInitialProof,
        nativeFragment,
        fragment,
        index,
        planner,
        request,
        originalUnit,
        planUnit,
        suppressedLinks,
        dropCap,
        bodySize
      })
      if (initial.retriedRegions) return initial.retriedRegions
      ;({ dropCap, bodySize } = initial)
      const { bodyBaselines, fractions } = findFractionAnchors({
        unchanged,
        unit,
        selected,
        nativeFragment,
        pageEvidence,
        dropCap,
        sourceMetrics,
        bodySize,
        document
      })
      const nativeAccents = recoverAccentObjects({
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
      })

      let matchingObjects, reorderedAngularDecimal, occupiedSource, sourceInk
      ;({ matchingObjects, reorderedAngularDecimal, occupiedSource, sourceInk, selected } =
        matchRegionSource({
          selected,
          sourceMetrics,
          fragment,
          pageEvidence,
          nativeAccents,
          unchanged,
          leadingObjectPrefixes,
          nativeFragment,
          fractions,
          unit
        }))
      if (unchanged) {
        recordUnchangedRegion({
          nativeFragment,
          document,
          pageEvidence,
          fragment,
          regions,
          selected,
          matchingObjects,
          unit,
          sourceInk,
          unchanged
        })
        continue
      }
      // No complete top-level text object may mean a nested Form or a partial object.
      // The unchanged fallback must still independently verify the bounded source text.
      check(selected.length, preserveUnsupported ? 'unsupported-layout' : 'source-mismatch')
      if (!unchanged) {
        inspectNativeRules({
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
        })
      }
      let offsets, region
      ;({ offsets, region, sourceCursor } = createFragmentRegion({
        sourceMetrics,
        selected,
        nativeFragment,
        document,
        nativeAccents,
        pageEvidence,
        fragment,
        sourceInk,
        unit,
        sourceCursor,
        matchingObjects,
        index,
        leadingObjectPrefixes,
        occupiedSource,
        unchanged,
        request,
        regions,
        bodySize
      }))
      attachRegionLinks({
        nativeFragment,
        suppressedLinks,
        document,
        selected,
        planner,
        offsets,
        unit,
        fragment,
        nativeAccents,
        sourceMetrics,
        bodySize,
        region
      })
      attachMathGraphics({
        nativeAccents,
        offsets,
        unit,
        region,
        sourceMetrics,
        nativeFragment,
        selected,
        fractions,
        document
      })
      const { markers, explicitPowers, explicitScripts } = attachScriptAnchors({
        selected,
        region,
        sourceMetrics,
        offsets,
        pageEvidence,
        unit,
        bodyBaselines,
        bodySize
      })
      const replacedLegacyDegrees = attachAngularSymbols({
        sourceMetrics,
        unit,
        selected,
        offsets,
        bodySize,
        region,
        markers,
        reorderedAngularDecimal
      })
      attachNativeSymbols({
        selected,
        explicitScripts,
        offsets,
        markers,
        pageEvidence,
        bodySize,
        unit,
        fontSet,
        sourceMetrics,
        region
      })
      ;({ cos, sin, sourceBaseline, mixedSizes, sourcePoint, sourceSize, sourceColor } =
        measureNativeLines({
          selected,
          sourceMetrics,
          offsets,
          unit,
          region,
          document,
          nativeAccents,
          cos,
          sin,
          dropCap,
          bodySize,
          sourceBaseline,
          explicitPowers,
          bodyBaselines,
          nativePoints,
          mixedSizes,
          sourcePoint,
          sourceSize,
          proseColors,
          sourceColor,
          request,
          regions,
          replacedLegacyDegrees,
          markers,
          pageEvidence
        }))
    }
    orientRegion({
      cos,
      sin,
      planner,
      fragment,
      nativeFragment,
      regions,
      unit,
      document,
      sourceSize,
      mixedSizes,
      sourcePoint,
      sourceBaseline,
      sourceColor
    })
  }
}

function orientRegion({
  cos,
  sin,
  planner,
  fragment,
  nativeFragment,
  regions,
  unit,
  document,
  sourceSize,
  mixedSizes,
  sourcePoint,
  sourceBaseline,
  sourceColor
}) {
  const { fragmentBounds, linkFits, planningLinkFor, planningPage } = planner
  const { sourceRect } = nativeFragment
  const { p, e } = document

  // Fit in the source text's local horizontal axes, then rotate glyphs back on insertion.
  const localPoint = (x, y) => [cos * x + sin * y, -sin * x + cos * y]
  // Claim a complete native object for deletion, but never use its leading
  // punctuation overhang as extra space for translated prose.
  const admitted = fragmentBounds(fragment),
    layoutLeft = Math.max(admitted.x, sourceRect.x),
    layoutRight = Math.min(admitted.x + admitted.width, sourceRect.x + sourceRect.width),
    layoutRect = { ...sourceRect, x: layoutLeft, width: layoutRight - layoutLeft }
  const rect = boundsBetween(
    localPoint(layoutRect.x, layoutRect.bottom),
    localPoint(layoutRect.x + layoutRect.width, layoutRect.top)
  )
  const anchors = regions.at(-1).anchors
  for (const anchor of anchors) {
    for (const annotation of anchor.annotation
      ? [anchor.annotation, ...(anchor.additionalAnnotations ?? [])]
      : []) {
      check(
        linkFits(sourceRect, anchor, annotation),
        'annotations',
        planningLinkFor(annotation, sourceRect)
      )
    }
    if (anchor.glyphBounds)
      anchor.localGlyphs = boundsBetween(
        localPoint(anchor.glyphBounds.left, anchor.glyphBounds.bottom),
        localPoint(anchor.glyphBounds.right, anchor.glyphBounds.top)
      )
    anchor.local = boundsBetween(
      localPoint(anchor.link.left, anchor.link.bottom),
      localPoint(anchor.link.right, anchor.link.top)
    )
    // Native glyph ink can start after its text origin (e.g. a serif list
    // number). Reserve that side bearing when reflowing, so the retained
    // text origin stays inside the same box as the surrounding prose.
    if (anchor.origin < anchor.local.x) {
      anchor.local.width += anchor.local.x - anchor.origin
      anchor.local.x = anchor.origin
    }
    // The ink of a native terminal operator ends before its advance.
    // The reader validates that advance, so reserve it during line fitting.
    if (
      cos === 1 &&
      sin === 0 &&
      !anchor.generated &&
      !anchor.annotation &&
      anchor.label === '×' &&
      anchor.indices.length === 1 &&
      unit.source.slice(anchor.sourceOffset).trimEnd() === '×' &&
      unit.translation.slice(anchor.targetOffset).trimEnd() === '×'
    ) {
      const snapshot = planningPage(fragment.pageNumber),
        object = snapshot.objects[anchor.indices[0]]
      if (object?.text?.trim() === '×') {
        extendMultiplicationAnchor(snapshot, object, anchor)
      }
    }
    // A complete URI on its own proven native row can have a click box
    // wider than its text region. Budget its original glyph advance here;
    // keep the click padding intact for linkFits and final paint preflight.
    if (
      ((anchor.nativeRowBaseline !== undefined && anchor.label === anchor.annotation?.uri) ||
        anchor.completeWrappedUri) &&
      anchor.localGlyphs &&
      (anchor.local.width > rect.width || anchor.completeWrappedUri || anchor.nativeUriFootnote) &&
      anchor.origin >= rect.x &&
      anchor.localGlyphs.x >= anchor.origin &&
      anchor.localGlyphs.x + anchor.localGlyphs.width <= rect.x + rect.width
    )
      anchor.nativeRowWidth =
        Math.max(
          anchor.localGlyphs.x + anchor.localGlyphs.width,
          // Wrapped segments reserve their actual annotation edge too;
          // trailing translated punctuation cannot enter the click area.
          anchor.completeWrappedUri ? anchor.local.x + anchor.local.width : -Infinity
        ) - (anchor.completeWrappedUri ? anchor.local.x : anchor.origin)
  }
  anchors.sort((a, b) => a.sourceOffset - b.sourceOffset)
  const targetOrder = anchors.toSorted((a, b) => a.targetOffset - b.targetOffset)
  check(
    targetOrder.every(
      (anchor, index) =>
        !index ||
        targetOrder[index - 1].targetOffset + targetOrder[index - 1].label.length <=
          anchor.targetOffset
    ),
    'annotations'
  )
  // Scientific scripts and registration marks must follow their identifier,
  // rather than stay detached at their former horizontal position.
  let fixed = !anchors.some(
    (anchor) =>
      anchor.generated ||
      anchor.registeredBrand ||
      anchor.needsInlineReflow ||
      (!anchor.prose && /^[\d⁰¹²³⁴⁵⁶⁷⁸⁹,.;:–−-]+$/u.test(anchor.label))
  )
  for (let i = 1; i < anchors.length; i++) {
    const previous = anchors[i - 1],
      current = anchors[i]
    if (previous.generated || current.generated) {
      fixed = false
      continue
    }
    fixed &&=
      (previous.local.x + previous.local.width <= current.local.x &&
        previous.local.bottom < current.local.top &&
        current.local.bottom < previous.local.top) ||
      previous.local.bottom >= current.local.top
    const ordered = previous.targetOffset + previous.label.length <= current.targetOffset
    fixed &&= ordered
    check(
      (previous.generated ||
        current.generated ||
        previous.sourceOffset + (previous.sourceLabel ?? previous.label).length <=
          current.sourceOffset) &&
        (previous.generated ||
          current.generated ||
          (previous.textIndices ?? previous.indices).at(-1) <
            (current.textIndices ?? current.indices)[0]),
      'annotations'
    )
  }
  const baselines = regions.at(-1).baselines.toSorted((a, b) => b - a)
  Object.assign(regions.at(-1), {
    local: rect,
    fixed,
    cos,
    sin,
    sourceSize,
    nativeProseSize: mixedSizes ? undefined : sourcePoint,
    minimumPoint: Math.min(8, sourcePoint),
    // Keep dense reference lists close to their source leading without
    // reducing font size or allowing adjacent glyphs to overlap.
    lineHeight: Math.min(
      1.35,
      ...baselines.slice(1).map((y, i) => Math.max(1.2, (baselines[i] - y) / sourceSize))
    ),
    sourceBaseline,
    color: sourceColor
  })

  function extendMultiplicationAnchor(snapshot, object, anchor) {
    const text = p.FPDFText_LoadPage(snapshot.page),
      at = e.alloc(16)
    try {
      const matches = []
      for (let i = 0; text && i < p.FPDFText_CountChars(text); i++)
        if (
          p.FPDFText_GetTextObject(text, i) === object.obj &&
          p.FPDFText_GetUnicode(text, i) === 0xd7 &&
          p.FPDFText_GetLooseCharBox(text, i, at)
        ) {
          const [left, , right] = e.m.HEAPF32.slice(at / 4, at / 4 + 4)
          if (
            Math.abs(left - anchor.origin) < 0.01 &&
            right >= object.bounds[2] &&
            right <= layoutRight + 0.01
          )
            matches.push(right)
        }
      if (matches.length === 1)
        anchor.local.width = Math.max(anchor.local.width, matches[0] - anchor.local.x)
    } finally {
      if (text) p.FPDFText_ClosePage(text)
      e.free(at)
    }
  }
}

function createFragmentRegion({
  sourceMetrics,
  selected,
  nativeFragment,
  document,
  nativeAccents,
  pageEvidence,
  fragment,
  sourceInk,
  unit,
  sourceCursor,
  matchingObjects,
  index,
  leadingObjectPrefixes,
  occupiedSource,
  unchanged,
  request,
  regions,
  bodySize
}) {
  const { horizontalSource, sizes, objectBaselines } = sourceMetrics
  const { objects, page, sourceRect, origin, zeroInkPositioningMarkers } = nativeFragment
  const { e, p, input } = document
  const { underlines, preservedGraphics, rawLegacyRelations } = nativeAccents
  const { overlapsGraphic } = pageEvidence
  const { pages } = request

  // A publisher can paint a run-in label's underline as a tiny image.
  // Own and move the complete label/decoration together; never exempt a
  // diagram merely because it is thin or happens to touch source text.
  if (horizontalSource) {
    const label = selected[0],
      point = sizes.get(label?.i),
      baseline = objectBaselines.get(label?.i),
      mark = objects.find((object) => object.i === label?.i + 1),
      after = selected.find((object) => object.i === label?.i + 2)
    if (
      label &&
      /^[A-Z][A-Za-z]{1,11}$/u.test(label.text.trim()) &&
      mark?.type === 3 &&
      after &&
      /^:\s+\p{L}/u.test(after.text) &&
      [point, baseline, ...mark.bounds].every(Number.isFinite) &&
      point > 0 &&
      Math.abs(sizes.get(after.i) - point) < point * 0.01 &&
      Math.abs(objectBaselines.get(after.i) - baseline) < point * 0.01 &&
      Math.abs(mark.bounds[0] - label.bounds[0]) < point * 0.05 &&
      Math.abs(mark.bounds[2] - label.bounds[2]) < point * 0.05 &&
      mark.bounds[2] - mark.bounds[0] >= point &&
      mark.bounds[3] - mark.bounds[1] > 0 &&
      mark.bounds[3] - mark.bounds[1] < point * 0.08 &&
      mark.bounds[3] < label.bounds[1] &&
      label.bounds[1] - mark.bounds[3] < point * 0.2 &&
      objects.filter(
        (object) =>
          object.type === 1 &&
          Math.abs(object.bounds[0] - mark.bounds[0]) < point * 0.05 &&
          Math.abs(object.bounds[2] - mark.bounds[2]) < point * 0.05 &&
          object.bounds[1] > mark.bounds[3] &&
          object.bounds[1] - mark.bounds[3] < point * 0.2
      ).length === 1
    ) {
      const at = e.alloc(32)
      let bitmap
      try {
        const clipped = [label, mark, after].some((object) => {
          const clip = p.FPDFPageObj_GetClipPath(object.obj)
          return clip && p.FPDFClipPath_CountPaths(clip) > 0
        })
        check(p.FPDFPageObj_GetMatrix(mark.obj, at))
        const matrix = [...e.m.HEAPF32.slice(at / 4, at / 4 + 6)]
        check(p.FPDFPageObj_GetIsActive(mark.obj, at))
        const active = !!e.m.HEAP32[at / 4]
        check(p.FPDFPageObj_GetFillColor(label.obj, at, at + 4, at + 8, at + 12))
        const color = e.m.HEAPU32.slice(at / 4, at / 4 + 4)
        if (
          !clipped &&
          active &&
          matrix.every(Number.isFinite) &&
          matrix[0] > 0 &&
          matrix[1] === 0 &&
          matrix[2] === 0 &&
          matrix[3] !== 0 &&
          color[3] === 255
        ) {
          bitmap = p.FPDFImageObj_GetRenderedBitmap(input.doc, page, mark.obj)
          if (bitmap) {
            retainSolidUnderline(bitmap, color, label, mark)
          }
        }
      } finally {
        if (bitmap) p.FPDFBitmap_Destroy(bitmap)
        e.free(at)
      }
    }
  }
  if (overlapsGraphic(page, objects, fragment, sourceRect, preservedGraphics, sourceInk)) {
    // Renderer reflow can borrow blank space beyond the source text. Give
    // that space back when a figure paints there, retaining every owned
    // glyph and requiring a fresh paint check for the smaller region.
    const ink = {
      left: Math.min(...selected.map((o) => o.bounds[0])) - 0.1,
      right: Math.max(...selected.map((o) => o.bounds[2])) + 0.1,
      bottom: Math.min(...selected.map((o) => o.bounds[1])) - 0.1,
      top: Math.max(...selected.map((o) => o.bounds[3])) + 0.1
    }
    const candidates = [
      { ...sourceRect, bottom: Math.max(sourceRect.bottom, ink.bottom) },
      { ...sourceRect, top: Math.min(sourceRect.top, ink.top) },
      { ...sourceRect, width: Math.min(sourceRect.width, ink.right - sourceRect.x) },
      {
        ...sourceRect,
        x: Math.max(sourceRect.x, ink.left),
        width: sourceRect.x + sourceRect.width - Math.max(sourceRect.x, ink.left)
      }
    ]
      .filter((rect) => rect.width > 0 && rect.top > rect.bottom)
      .sort((a, b) => b.width * (b.top - b.bottom) - a.width * (a.top - a.bottom))
    const safe = candidates.find(
      (rect) => !overlapsGraphic(page, objects, fragment, rect, preservedGraphics, sourceInk)
    )
    check(safe)
    Object.assign(sourceRect, safe, { height: safe.top - safe.bottom })
  }
  const alignment = objectSourceOffsets(
    unit.source.slice(sourceCursor),
    matchingObjects,
    origin.verifiedHyphens(sourceRect),
    index < unit.fragments.length - 1,
    true,
    index < unit.fragments.length - 1
  )
  const offsets = new Map(
      [...alignment.offsets].map(([key, value]) => [key, value + sourceCursor])
    ),
    sourceOnlyOffsets = new Map(
      [...alignment.extraOffsets].map(([key, value]) => [key, value + sourceCursor])
    )
  sourceCursor += alignment.endOffset
  const region = {
    fragment,
    rect: sourceRect,
    source: selected.map((o) => rawLegacyRelations.get(o.i) ?? o.text).join(''),
    sourceVerification: leadingObjectPrefixes.size
      ? matchingObjects.map((o) => o.text).join('')
      : undefined,
    sourceVerificationPrefix: [...leadingObjectPrefixes.values()].join(''),
    matchingSource: matchingObjects
      .filter((o) => !alignment.extraOffsets.has(o.i))
      .map((o) => (alignment.typographicHyphens?.has(o.i) ? '-' : o.text))
      .join('')
      .replace(/-\s*$/u, (suffix) => (alignment.trimmedEndHyphen ? '' : suffix)),
    sourceOnlyIndices: sourceOnlyOffsets,
    // Keep the original empty formatting run and its font/position. It is
    // excluded only from matching against PDF.js's visible source text.
    zeroInkIndices: selected
      .filter((o) => zeroInkPositioningMarkers.has(o.i) && /^\u200c{1,8}$/u.test(o.text.trim()))
      .map((o) => o.i),
    sourceInk,
    sourceInkBoxes: sourceInk
      ? occupiedSource.map((box) => boundsBetween(box.slice(0, 2), box.slice(2)))
      : undefined,
    anchors: [],
    prose: [],
    baselines: [],
    unchanged
  }
  // Center a front-matter affiliation only when the native row and
  // its two narrower, independent neighbors share the page's axis.
  if (
    !unchanged &&
    horizontalSource &&
    fragment.pageNumber === 1 &&
    fragment.rect.y < 0.3 &&
    unit.fragments.length === 1 &&
    selected.length === 1 &&
    /\b(?:Department|School|Faculty|Institute|University|Laboratory|Cent(?:er|re))\b.*,/u.test(
      unit.source
    )
  ) {
    const [center] = origin.toPdf(pages[0].width / 2, 0),
      [left] = origin.toPdf(0, 0),
      [row] = selected,
      [before, after] = [objects[row.i - 1], objects[row.i + 1]],
      tolerance = sizes.get(row.i) * 0.15,
      isCentered = (object) =>
        object?.type === 1 &&
        /^\p{L}/u.test(object.text.trim()) &&
        Math.abs((object.bounds[0] + object.bounds[2]) / 2 - center) < tolerance
    if (
      left < center &&
      isCentered(row) &&
      isCentered(before) &&
      isCentered(after) &&
      before.bounds[1] > row.bounds[3] &&
      after.bounds[3] < row.bounds[1] &&
      [before, after].every(
        (peer) => peer.bounds[2] - peer.bounds[0] < (row.bounds[2] - row.bounds[0]) * 0.75
      )
    )
      region.centeredX = center
  }
  regions.push(region)
  anchorFragmentPrefix({
    index,
    unit,
    unchanged,
    selected,
    offsets,
    nativeFragment,
    pageEvidence,
    bodySize,
    region,
    sourceMetrics,
    sourceOnlyOffsets
  })
  return { offsets, region, sourceCursor }

  function retainSolidUnderline(bitmap, [red, green, blue, alpha], label, mark) {
    const width = p.FPDFBitmap_GetWidth(bitmap),
      height = p.FPDFBitmap_GetHeight(bitmap),
      stride = p.FPDFBitmap_GetStride(bitmap),
      buffer = p.FPDFBitmap_GetBuffer(bitmap)
    let solid =
      p.FPDFBitmap_GetFormat(bitmap) === 4 &&
      width > 0 &&
      height > 0 &&
      width * height <= 4096 &&
      stride >= width * 4 &&
      buffer > 0
    for (let y = 0; solid && y < height; y++)
      for (let x = 0; solid && x < width; x++) {
        const offset = buffer + y * stride + x * 4
        solid =
          e.m.HEAPU8[offset] === blue &&
          e.m.HEAPU8[offset + 1] === green &&
          e.m.HEAPU8[offset + 2] === red &&
          e.m.HEAPU8[offset + 3] === alpha
      }
    if (solid) {
      underlines.push({ label, mark })
      preservedGraphics.push(mark.i)
    }
  }
}

function anchorFragmentPrefix({
  index,
  unit,
  unchanged,
  selected,
  offsets,
  nativeFragment,
  pageEvidence,
  bodySize,
  region,
  sourceMetrics,
  sourceOnlyOffsets
}) {
  const { objects } = nativeFragment
  const { nativeFontName } = pageEvidence
  const { objectBaselines } = sourceMetrics

  // Keep each proven closing glyph at its native position before laying out the prose.
  const operandClose = index === 0 && /^(\d{1,4}\))(?=[–-]\p{Ll}{3})/u.exec(unit.source)?.[1]
  if (!unchanged && operandClose) {
    const [first] = selected,
      last = selected.findIndex((item) => offsets.get(item.i) === operandClose.length),
      parts = last > 0 ? selected.slice(0, last) : [],
      dash = selected[last],
      minus = first && objects[first.i - 1]
    if (
      parts.length &&
      parts.map((p) => p.text).join('') === operandClose &&
      /^[–-]/u.test(dash?.text ?? '') &&
      (offsets.get(first.i) ?? -1) === 0 &&
      parts.every(
        (part, i) => part.i === first.i + i && nativeFontName(part) === nativeFontName(dash)
      ) &&
      /^(?:[A-Z]{6}\+)?CMR\d+$/u.test(nativeFontName(first)) &&
      minus?.type === 1 &&
      minus.text.trim() === '−' &&
      /^(?:[A-Z]{6}\+)?CMSY\d+$/u.test(nativeFontName(minus)) &&
      first.bounds[1] <= minus.bounds[1] &&
      first.bounds[3] >= minus.bounds[3] &&
      first.bounds[0] >= minus.bounds[2] &&
      first.bounds[0] - minus.bounds[2] < bodySize * 0.55
    ) {
      check(unit.translation.startsWith(operandClose), 'unsupported-layout')
      region.anchors.push({
        mathGroup: true,
        indices: parts.map((p) => p.i),
        sourceOffset: 0,
        targetOffset: 0,
        label: operandClose,
        baseline: objectBaselines.get(first.i),
        link: {
          left: first.bounds[0],
          bottom: Math.min(...parts.map((p) => p.bounds[1])),
          right: parts.at(-1).bounds[2],
          top: Math.max(...parts.map((p) => p.bounds[3]))
        }
      })
    }
  }
  if (sourceOnlyOffsets.size) {
    const targetOffsetFor = (sourceOffset) => {
      const candidates = selected
        .filter((object) => offsets.has(object.i) && !sourceOnlyOffsets.has(object.i))
        .map((object) => ({
          sourceOffset: offsets.get(object.i),
          label: object.text.trim()
        }))
        .filter((candidate) => candidate.label)
        .sort((a, b) => a.sourceOffset - b.sourceOffset)
      const next = candidates.find((candidate) => candidate.sourceOffset >= sourceOffset)
      if (next) {
        const target = inlineTargetOffset(
          unit.source,
          unit.translation,
          next.label,
          next.sourceOffset,
          /^\d+$/u.test(next.label)
        )
        if (target >= 0) return target
      }
      const previous = candidates.findLast((candidate) => candidate.sourceOffset < sourceOffset)
      if (previous) {
        const target = inlineTargetOffset(
          unit.source,
          unit.translation,
          previous.label,
          previous.sourceOffset,
          /^\d+$/u.test(previous.label)
        )
        if (target >= 0) return target + previous.label.length
      }
      return -1
    }
    for (const [index, sourceOffset] of sourceOnlyOffsets) {
      const object = selected.find((candidate) => candidate.i === index),
        targetOffset = targetOffsetFor(sourceOffset)
      check(object && targetOffset >= 0, 'source-mismatch')
      region.anchors.push({
        mathGroup: true,
        sourceOnly: true,
        indices: [index],
        sourceOffset,
        targetOffset,
        label: '',
        baseline: objectBaselines.get(index),
        link: {
          left: object.bounds[0],
          bottom: object.bounds[1],
          right: object.bounds[2],
          top: object.bounds[3]
        }
      })
    }
  }
}

function measureNativeLines({
  selected,
  sourceMetrics,
  offsets,
  unit,
  region,
  document,
  nativeAccents,
  cos,
  sin,
  dropCap,
  bodySize,
  sourceBaseline,
  explicitPowers,
  bodyBaselines,
  nativePoints,
  mixedSizes,
  sourcePoint,
  sourceSize,
  proseColors,
  sourceColor,
  request,
  regions,
  replacedLegacyDegrees,
  markers,
  pageEvidence
}) {
  const { horizontalSource, objectBaselines } = sourceMetrics
  const { e, p } = document
  const { literalLatinSource, latinAccents } = nativeAccents
  const { formLabels } = request

  // Retain only complete, position-matched objects in a verbatim unchanged
  // prefix/suffix. Keep each retained run on one source line.
  const first = selected[0],
    numberedPrefix = first?.text.trim(),
    keepNumberedPrefix =
      horizontalSource &&
      offsets.get(first?.i) === 0 &&
      /^\d{1,3}\. [A-Za-z]$/u.test(numberedPrefix) &&
      unit.translation.startsWith(numberedPrefix) &&
      /^\s/u.test(unit.translation.slice(numberedPrefix.length)),
    hasInlineAnchors = region.anchors.length > 0
  const matrix = e.alloc(24)
  let firstBaseline
  region.singleLine = true
  try {
    for (const o of hasInlineAnchors || keepNumberedPrefix ? selected : []) {
      if (region.anchors.some((anchor) => anchor.indices.includes(o.i))) continue
      check(p.FPDFPageObj_GetMatrix(o.obj, matrix))
      const [a, b, , , x, y] = e.m.HEAPF32.slice(matrix / 4, matrix / 4 + 6),
        scale = Math.hypot(a, b),
        baseline = (-b * x + a * y) / scale
      o.baseline = baseline
      firstBaseline ??= baseline
      if (Math.abs(baseline - firstBaseline) >= 0.01) region.singleLine = false
    }
  } finally {
    e.free(matrix)
  }
  if (hasInlineAnchors || keepNumberedPrefix) {
    let prefix = 0,
      suffix = 0
    while (
      prefix < Math.min(unit.source.length, unit.translation.length) &&
      unit.source[prefix] === unit.translation[prefix]
    )
      prefix++
    while (
      suffix < Math.min(unit.source.length, unit.translation.length) - prefix &&
      unit.source.at(-suffix - 1) === unit.translation.at(-suffix - 1)
    )
      suffix++
    const groups = []
    let group = [],
      cursor = 0,
      aligned = true
    for (const o of selected) {
      const label = o.text.trim(),
        sourceOffset = unit.source.indexOf(label, cursor)
      if (sourceOffset < 0 || unit.source.slice(cursor, sourceOffset).trim()) {
        aligned = false
        break
      }
      cursor = sourceOffset + label.length
      const targetOffset = sourceOffset + unit.translation.length - unit.source.length,
        retainedTargetOffset = sourceOffset + label.length <= prefix ? sourceOffset : targetOffset
      const keep =
        label.length > 0 &&
        (hasInlineAnchors || (keepNumberedPrefix && o === first)) &&
        !/[\p{C}]/u.test(label) &&
        !region.anchors.some((anchor) => anchor.indices.includes(o.i)) &&
        // A regenerated partial link already owns the intersecting
        // text in both versions. Copying the unchanged native run would
        // paint that linked text twice.
        !region.anchors.some(
          (anchor) =>
            anchor.generated &&
            anchor.sourceLabel &&
            anchor.sourceIndices?.includes(o.i) &&
            (anchor.sourceLabel === anchor.label ||
              (pdfLinkLabelKey(anchor.sourceLabel)?.startsWith('supplementary-file:') &&
                pdfLinkLabelKey(anchor.sourceLabel) === pdfLinkLabelKey(anchor.label))) &&
            sourceOffset < anchor.sourceOffset + anchor.sourceLabel.length &&
            sourceOffset + label.length > anchor.sourceOffset &&
            retainedTargetOffset < anchor.targetOffset + anchor.label.length &&
            retainedTargetOffset + label.length > anchor.targetOffset
        ) &&
        (sourceOffset + label.length <= prefix ||
          (sourceOffset >= unit.source.length - suffix &&
            targetOffset >= 0 &&
            unit.translation.slice(targetOffset, targetOffset + label.length) === label))
      if (keep && group.length && Math.abs(group.at(-1).baseline - o.baseline) >= 0.01) {
        groups.push(group)
        group = []
      }
      if (keep)
        group.push({
          ...o,
          sourceOffset,
          targetOffset: retainedTargetOffset
        })
      else if (group.length) {
        groups.push(group)
        group = []
      }
    }
    if (group.length) groups.push(group)
    if (
      !aligned ||
      unit.source.slice(cursor).trim() ||
      selected.every(
        (o) =>
          region.anchors.some((anchor) => anchor.indices.includes(o.i)) ||
          groups.some((objects) => objects.some((retained) => retained.i === o.i))
      )
    )
      groups.length = 0
    for (const objects of groups) {
      const label = objects
          .map((o) => o.text)
          .join('')
          .trim(),
        sourceOffset = objects[0].sourceOffset,
        targetOffset = objects[0].targetOffset
      if (
        unit.source.slice(sourceOffset, sourceOffset + label.length) !== label ||
        unit.translation.slice(targetOffset, targetOffset + label.length) !== label
      )
        continue
      region.anchors.push({
        link: {
          left: Math.min(...objects.map((o) => o.bounds[0])),
          bottom: Math.min(...objects.map((o) => o.bounds[1])),
          right: Math.max(...objects.map((o) => o.bounds[2])),
          top: Math.max(...objects.map((o) => o.bounds[3]))
        },
        indices: objects.map((o) => o.i),
        sourceOffset,
        targetOffset,
        label,
        prose: true
      })
    }
  }
  // Literal spacing marks must keep their proved native composition.
  // Matching their extraction spelling does not authorize repainting it.
  if (literalLatinSource)
    check(
      latinAccents.every((accent) =>
        region.anchors.some(
          (anchor) => !anchor.generated && accent.indices.every((i) => anchor.indices.includes(i))
        )
      )
    )
  const completeLinkedRegion =
    region.anchors.length === 1 &&
    region.anchors[0].generated &&
    region.anchors[0].annotation &&
    region.anchors[0].sourceLabel === region.source.trim() &&
    unit.source.slice(
      region.anchors[0].sourceOffset,
      region.anchors[0].sourceOffset + region.anchors[0].sourceLabel.length
    ) === region.anchors[0].sourceLabel &&
    unit.translation.slice(
      region.anchors[0].targetOffset,
      region.anchors[0].targetOffset + region.anchors[0].label.length
    ) === region.anchors[0].label &&
    region.anchors[0].indices.length === selected.length &&
    selected.every((object) => region.anchors[0].indices.includes(object.i))
  const at = e.alloc(24)
  try {
    ;({ cos, sin, sourceBaseline, mixedSizes, sourcePoint, sourceSize, sourceColor } =
      measureProseAxes({
        selected,
        document,
        at,
        cos,
        sin,
        dropCap,
        region,
        sourceMetrics,
        bodySize,
        completeLinkedRegion,
        sourceBaseline,
        explicitPowers,
        bodyBaselines,
        nativePoints,
        mixedSizes,
        sourcePoint,
        sourceSize,
        proseColors,
        sourceColor
      }))
    // Three independent colored legend entries on a Form keep their
    // native row/style mapping. A single translated paragraph cannot.
    if (
      formLabels &&
      regions.length === 1 &&
      unit.fragments.length === 1 &&
      !region.anchors.length &&
      selected.length === 3 &&
      proseColors.size === selected.length &&
      !mixedSizes &&
      sourcePoint &&
      [...proseColors.values()].every(
        ({ color: [r, g, b] }) => Math.max(r, g, b) - Math.min(r, g, b) >= 64
      )
    ) {
      const [first, second, last] = selected.toSorted(
          (a, b) => objectBaselines.get(b.i) - objectBaselines.get(a.i)
        ),
        leading = objectBaselines.get(first.i) - objectBaselines.get(second.i),
        lastLeading = objectBaselines.get(second.i) - objectBaselines.get(last.i)
      check(
        leading < sourcePoint ||
          leading > sourcePoint * 1.6 ||
          Math.abs(leading - lastLeading) >= sourcePoint * 0.03 ||
          selected.some(
            (entry) => Math.abs(entry.bounds[0] - first.bounds[0]) >= sourcePoint * 0.1
          ),
        'unsupported-layout'
      )
    }
    check(sourceSize !== undefined, 'annotations')
    resolveNativeRows({
      mixedSizes,
      region,
      selected,
      dropCap,
      replacedLegacyDegrees,
      offsets,
      unit,
      sourceMetrics,
      bodySize,
      markers,
      explicitPowers,
      bodyBaselines,
      pageEvidence,
      nativePoints,
      sourcePoint,
      sin,
      cos
    })
    positionNativeAnchors({ region, selected, sourceSize, sourceMetrics, unit, sin, cos })
  } finally {
    e.free(at)
  }
  return { cos, sin, sourceBaseline, mixedSizes, sourcePoint, sourceSize, sourceColor }
}

function measureProseAxes({
  selected,
  document,
  at,
  cos,
  sin,
  dropCap,
  region,
  sourceMetrics,
  bodySize,
  completeLinkedRegion,
  sourceBaseline,
  explicitPowers,
  bodyBaselines,
  nativePoints,
  mixedSizes,
  sourcePoint,
  sourceSize,
  proseColors,
  sourceColor
}) {
  const { p, e } = document
  const { sizes } = sourceMetrics

  for (const o of selected) {
    // A clipped, zero-ink space can be a publisher's positioning object.
    // It owns no visible glyph and must not reject otherwise editable prose.
    if (!o.text.trim() && o.bounds[0] === o.bounds[2] && o.bounds[1] === o.bounds[3]) continue
    check(p.FPDFPageObj_GetMatrix(o.obj, at))
    const [a, b, c, d, x, y] = e.m.HEAPF32.slice(at / 4, at / 4 + 6)
    const scale = Math.hypot(a, b),
      direction = Math.round(Math.atan2(b, a) / (Math.PI / 2)),
      u = Math.round(Math.cos((direction * Math.PI) / 2)),
      v = Math.round(Math.sin((direction * Math.PI) / 2)),
      verticalScale = -v * c + u * d,
      oblique = (u * c + v * d) / verticalScale,
      uniformHorizontal = u === 1 && v === 0 && Math.abs(scale - verticalScale) <= scale * 0.001
    // Synthetic italics shear glyphs along an unchanged baseline. Measure
    // font height perpendicular to it; retain quarter-turn axes and reject
    // reflections, tilted baselines and excessive shear. A uniform horizontal
    // font transform can include a slightly stronger synthetic italic shear.
    check(
      scale > 0 &&
        verticalScale > 0 &&
        Math.abs(a / scale - u) < 0.000001 &&
        Math.abs(b / scale - v) < 0.000001 &&
        Math.abs(oblique) <= (uniformHorizontal ? 0.35 : 0.3) &&
        (cos === undefined || (cos === u && sin === v))
    )
    cos = u
    sin = v
    if (o === dropCap) {
      // A verbatim prefix may retain the initial as a native anchor.
      // Its decorative geometry never exempts its paint or clip proof.
      check(p.FPDFTextObj_GetTextRenderMode(o.obj) === 0)
      const clip = p.FPDFPageObj_GetClipPath(o.obj)
      check(clip && p.FPDFClipPath_CountPaths(clip) === -1)
    }
    for (const anchor of region.anchors) {
      if (anchor.sourceIndices?.includes(o.i)) anchor.baseline ??= -sin * x + cos * y
    }
    const retained = region.anchors.find((anchor) => anchor.indices.includes(o.i))
    if (retained?.generated && retained.baseline === undefined) {
      retained.baseline = -sin * x + cos * y
      // A full-size citation tail can be the only text on its source
      // row. Its missing prose neighbor must not turn it into a subscript.
      if (
        retained.annotation &&
        /^\d{4}[a-z]?[)）][.。]?$/u.test(retained.sourceLabel ?? '') &&
        sizes.get(o.i) >= bodySize * 0.9
      )
        retained.nativeRowBaseline = retained.baseline
    }
    if (retained && !retained.generated) {
      const baseline = -sin * x + cos * y,
        clip = p.FPDFPageObj_GetClipPath(o.obj)
      retained.baseline ??= baseline
      retained.origin = Math.min(retained.origin ?? Infinity, cos * x + sin * y)
      retained.movable =
        (retained.movable ?? true) &&
        (retained.mathGroup ||
          retained.nativeAccentIndices?.includes(o.i) ||
          // Preserve tiny publisher baseline adjustments while moving
          // the native objects together; true scripts stay distinct.
          Math.abs(retained.baseline - baseline) <= Math.min(0.1, bodySize * 0.01)) &&
        p.FPDFTextObj_GetTextRenderMode(o.obj) === 0 &&
        !!clip &&
        p.FPDFClipPath_CountPaths(clip) === -1
    }
    if (retained?.generated) {
      const clip = p.FPDFPageObj_GetClipPath(o.obj)
      check(
        p.FPDFTextObj_GetTextRenderMode(o.obj) === 0 &&
          clip &&
          p.FPDFClipPath_CountPaths(clip) === -1
      )
    }
    if (retained && !retained.prose && !completeLinkedRegion) continue
    if (o !== dropCap) sourceBaseline ??= -sin * x + cos * y
    const actualBaseline = -sin * x + cos * y,
      baseline = explicitPowers.has(o.i)
        ? bodyBaselines.reduce((nearest, value) =>
            Math.abs(value - actualBaseline) < Math.abs(nearest - actualBaseline) ? value : nearest
          )
        : actualBaseline
    if (o !== dropCap && !region.baselines.some((value) => Math.abs(value - baseline) < 0.01))
      region.baselines.push(baseline)
    if (region.anchors.some((anchor) => anchor.indices.includes(o.i)) && !completeLinkedRegion)
      continue
    if (o !== dropCap && region.anchors.length && o.text.trim())
      region.prose.push({
        index: o.i,
        y: baseline,
        right: Math.max(
          cos * o.bounds[0] + sin * o.bounds[1],
          cos * o.bounds[2] + sin * o.bounds[3]
        ),
        bottom: Math.min(
          -sin * o.bounds[0] + cos * o.bounds[1],
          -sin * o.bounds[2] + cos * o.bounds[3]
        ),
        top: Math.max(
          -sin * o.bounds[0] + cos * o.bounds[1],
          -sin * o.bounds[2] + cos * o.bounds[3]
        ),
        x: Math.min(cos * o.bounds[0] + sin * o.bounds[1], cos * o.bounds[2] + sin * o.bounds[3])
      })
    check(p.FPDFTextObj_GetTextRenderMode(o.obj) === 0)
    const clip = p.FPDFPageObj_GetClipPath(o.obj)
    // PDFium returns -1 for a valid object's empty (HasRef=false) clip path.
    // A referenced path with zero geometry may still clip text; reject it too.
    check(clip && p.FPDFClipPath_CountPaths(clip) === -1)
    check(p.FPDFTextObj_GetFontSize(o.obj, at))
    const point = explicitPowers.has(o.i) ? bodySize : e.m.HEAPF32[at / 4] * verticalScale
    check(point > 0 && point <= 100)
    nativePoints.set(o.i, point)
    mixedSizes ||= sourcePoint !== undefined && Math.abs(point - sourcePoint) >= 0.01
    sourcePoint = Math.min(sourcePoint ?? point, point)
    sourceSize = Math.max(8, sourcePoint)
    check(p.FPDFPageObj_GetFillColor(o.obj, at, at + 4, at + 8, at + 12))
    const color = Array.from(e.m.HEAPU32.slice(at / 4, at / 4 + 4))
    check(color[3] === 255)
    // A heading and its paragraph may have different fill colors. Reflow
    // uses the dominant prose color; this does not make the source unsafe.
    const key = color.join(','),
      count = (proseColors.get(key)?.count ?? 0) + o.text.trim().length
    proseColors.set(key, { color, count })
    sourceColor = [...proseColors.values()].reduce((a, b) => (a.count >= b.count ? a : b)).color
  }
  return { cos, sin, sourceBaseline, mixedSizes, sourcePoint, sourceSize, sourceColor }
}

function resolveNativeRows({
  mixedSizes,
  region,
  selected,
  dropCap,
  replacedLegacyDegrees,
  offsets,
  unit,
  sourceMetrics,
  bodySize,
  markers,
  explicitPowers,
  bodyBaselines,
  pageEvidence,
  nativePoints,
  sourcePoint,
  sin,
  cos
}) {
  const { sizes, objectBaselines } = sourceMetrics
  const { nativeFontName } = pageEvidence

  // Headings and prose can use different sizes on ordinary text lines.
  // Unmatched superscripts/subscripts introduce a second nearby baseline;
  // never flatten those scientific glyphs into body text.
  if (mixedSizes || (region.anchors.length && !region.singleLine)) {
    // Matched inline anchors own their small superscript/subscript glyphs.
    // Exclude their baselines from the prose spacing check; otherwise a
    // valid paragraph with several inline formulas is rejected as an
    // unsupported layout and the whole translated paragraph is retained.
    const proseObjects = selected.filter((o) => {
      if (o === dropCap) return false
      // Publisher thin spaces can have the superscript baseline but no
      // ink. They are not an unmatched scientific glyph or a text line.
      if (!o.text.trim() || replacedLegacyDegrees.has(o.i)) return false
      if (region.anchors.some((anchor) => anchor.indices.includes(o.i))) return false
      const sourceOffset = offsets.get(o.i),
        preceding =
          sourceOffset === undefined
            ? ''
            : (/([A-Za-z\p{Script=Greek}]+)$/u.exec(
                unit.source.slice(0, sourceOffset).replace(/(?:¯|\u0302)$/u, '')
              )?.[1] ?? ''),
        inlineScript =
          /^(?:st|nd|rd|th|[°◦]|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2})$/iu.test(o.text.trim()) ||
          ((o.text.replace(/\s/gu, '').length <= 2 || /^[a-z]=\d{1,3}$/u.test(o.text.trim())) &&
            preceding.length > 0 &&
            preceding.length <= 2)
      if (
        sizes.get(o.i) < bodySize * 0.9 &&
        inlineScript &&
        selected.some(
          (other) =>
            other !== o &&
            sizes.get(other.i) >= bodySize * 0.9 &&
            // Ordinal suffixes can sit several points above the
            // body baseline while still belonging to the same line.
            // Keep ordinary raised prose conservative.
            Math.abs(objectBaselines.get(other.i) - objectBaselines.get(o.i)) < bodySize * 0.5
        )
      ) {
        const marker = markers.find((marker) => marker.sourceIndices.includes(o.i)),
          paired =
            marker &&
            markers.some(
              (other) =>
                other.scale < 0.9 &&
                other.rise * marker.rise < 0 &&
                (other.sourceOffset + other.label.length === marker.sourceOffset ||
                  marker.sourceOffset + marker.label.length === other.sourceOffset)
            ),
          ordinal =
            /^(?:st|nd|rd|th)$/iu.test(o.text.trim()) &&
            /\d$/u.test(unit.source.slice(0, sourceOffset))
        // Unmatched two-level indices and ordinal suffixes have no
        // proven replacement. Do not silently drop their native glyphs.
        check(
          (!paired && !ordinal) ||
            explicitPowers.has(o.i) ||
            bodyBaselines.some((y) => Math.abs(y - objectBaselines.get(o.i)) < bodySize * 0.1),
          'annotations'
        )
        return false
      }
      const text = nativeMathSymbolText(o, nativeFontName(o)).trim()
      return !/^[√∛∜∫∑∏]$/u.test(text)
    })
    // Independent native runs on one body line may differ by a fraction
    // of a point. Keep every glyph in that row; do not turn harmless
    // publisher rounding into a second overlapping line or a script.
    const proseRows = []
    const tolerance = Math.min(0.1, bodySize * 0.01)
    const retainedScripts = region.anchors
      .filter((anchor) => anchor.mathGroup)
      .flatMap((anchor) =>
        selected
          .filter(
            (object) =>
              anchor.indices.includes(object.i) &&
              sizes.get(object.i) < bodySize * 0.9 &&
              Math.abs(objectBaselines.get(object.i) - anchor.baseline) > sizes.get(object.i) * 0.1
          )
          .map((object) => ({ anchor, object }))
      )
    // The metrics pass already maps proven explicit powers to their
    // body row. Their raised native baselines are not separate prose
    // rows; keep that admission policy before clustering body jitter.
    const admittedProse = proseObjects.filter((object) =>
      region.baselines.some((baseline) => Math.abs(objectBaselines.get(object.i) - baseline) < 0.01)
    )
    const positionedProse = admittedProse.map((object) => {
      // An adjacent script operator can remain generated while its
      // operand is retained. Only that native continuation belongs on
      // the anchor's body row; unrelated prose keeps its own baseline.
      const scriptOwner = retainedScripts.find(
        ({ object: script }) =>
          object.i === script.i + 1 &&
          /^[+−-]$/u.test(object.text.trim()) &&
          Math.abs(sizes.get(object.i) - sizes.get(script.i)) < 0.01 &&
          Math.abs(objectBaselines.get(object.i) - objectBaselines.get(script.i)) < tolerance &&
          object.bounds[0] >= script.bounds[2] &&
          object.bounds[0] - script.bounds[2] < sizes.get(script.i) * 0.3
      )
      const ownBaseline = objectBaselines.get(object.i)
      let expressionBaseline
      // Operators and primes inside a fenced native indexed expression
      // follow the prose baseline for row-spacing checks.
      const mark = object.text.trim()
      if (/^[+→′]$/u.test(mark)) {
        const first = object.i - (mark === '′' ? 4 : 2)
        const length = mark === '+' ? 5 : 6
        const expression = Array.from({ length }, (_, i) =>
          selected.find((entry) => entry.i === first + i)
        )
        const open = admittedProse.find((entry) => entry.i === first - 1)
        const close = admittedProse.find((entry) => entry.i === first + length)
        const spelling = expression.map((entry) => entry?.text.trim() ?? '').join('')
        const operands = [0, 1, 3, length - 1].every((index) =>
          region.anchors.some(
            (anchor) => anchor.indices.length === 1 && anchor.indices[0] === first + index
          )
        )
        const proseBaseline = open && objectBaselines.get(open.i)
        const mathBaseline = objectBaselines.get(first)
        if (
          operands &&
          /^[𝐀-𝑧]\d(?:\+[𝐀-𝑧][𝐀-𝑧\d]|→[𝐀-𝑧]′\d)$/u.test(spelling) &&
          open?.text.endsWith('(') &&
          close?.text.startsWith(')') &&
          Math.abs(objectBaselines.get(close.i) - proseBaseline) < tolerance &&
          Math.abs(mathBaseline - proseBaseline) < bodySize * 0.12 &&
          Math.abs(objectBaselines.get(first + 3) - mathBaseline) < tolerance &&
          Math.abs(ownBaseline - mathBaseline) < bodySize * (mark === '′' ? 0.18 : 0.02) &&
          open.bounds[2] < object.bounds[0] &&
          object.bounds[2] < close.bounds[0]
        )
          expressionBaseline = proseBaseline
      }
      return {
        object,
        baseline: scriptOwner?.anchor.baseline ?? expressionBaseline ?? ownBaseline
      }
    })
    for (const { object, baseline } of positionedProse.sort((a, b) => b.baseline - a.baseline)) {
      const previous = proseRows.at(-1)
      if (previous && previous.top - baseline <= tolerance) {
        previous.bottom = baseline
        previous.objects.push(object)
      } else proseRows.push({ top: baseline, bottom: baseline, objects: [object] })
    }
    // Source row spacing uses native type size; the target fit starts at least at 8 pt.
    const baselinesFit = proseRows.every(
      (row, i) =>
        !i ||
        (proseRows[i - 1].bottom - row.top >=
          (mixedSizes
            ? Math.max(
                ...proseRows[i - 1].objects.map((object) => nativePoints.get(object.i)),
                ...row.objects.map((object) => nativePoints.get(object.i))
              ) * 0.8
            : sourcePoint) -
            0.01 &&
          Math.min(
            ...proseRows[i - 1].objects.map((o) =>
              Math.min(
                -sin * o.bounds[0] + cos * o.bounds[1],
                -sin * o.bounds[2] + cos * o.bounds[3]
              )
            )
          ) >=
            Math.max(
              ...row.objects.map((o) =>
                Math.max(
                  -sin * o.bounds[0] + cos * o.bounds[1],
                  -sin * o.bounds[2] + cos * o.bounds[3]
                )
              )
            ))
    )
    check(baselinesFit, 'annotations')
  }
}

function positionNativeAnchors({ region, selected, sourceSize, sourceMetrics, unit, sin, cos }) {
  const { sizes, objectBaselines } = sourceMetrics

  // A full-size URL on its own native row is ordinary text. Since
  // anchor objects are excluded from prose baselines, their line spacing
  // must not become a scientific subscript offset during reflow.
  for (const anchor of region.anchors) {
    const nativeObjects = selected.filter((object) => anchor.indices.includes(object.i)),
      uriRows = region.anchors.filter((other) => other.annotation?.uri === anchor.annotation?.uri),
      // A complete URI may use a slightly smaller monospace face over
      // several native rows. Their matching action, spelling, size and
      // spacing prove ordinary URL lines rather than scientific scripts.
      wrappedUri =
        uriRows.length > 1 &&
        uriRows
          .map((other) => other.label)
          .join('')
          .replace(/\s/gu, '') === anchor.annotation?.uri &&
        uriRows.every(
          (other, i) => !i || Math.abs(other.baseline - uriRows[i - 1].baseline) >= sourceSize * 0.8
        ) &&
        uriRows.every((other) =>
          selected
            .filter((object) => other.indices.includes(object.i))
            .every(
              (object) =>
                sizes.get(object.i) >= sourceSize * 0.8 &&
                sizes.get(object.i) <= sourceSize + 0.01 &&
                Math.abs(sizes.get(object.i) - sizes.get(nativeObjects[0]?.i)) < 0.01
            )
        )
    anchor.completeWrappedUri = wrappedUri
    // A raised footnote introducer and its complete URI form one native
    // row. Preserve the digit's exact rise relative to that URI, rather
    // than treating the entire URL as a subscript of the preceding prose.
    const footnotes = region.anchors.filter((marker) => {
        if (
          marker === anchor ||
          marker.generated ||
          marker.annotation ||
          marker.indices.length !== 1 ||
          !/^\d{1,2}$/u.test(marker.label) ||
          marker.sourceOffset + marker.label.length > anchor.sourceOffset ||
          marker.targetOffset + marker.label.length > anchor.targetOffset ||
          unit.source
            .slice(marker.sourceOffset + marker.label.length, anchor.sourceOffset)
            .trim() ||
          unit.translation
            .slice(marker.targetOffset + marker.label.length, anchor.targetOffset)
            .trim()
        )
          return false
        const object = selected.find((object) => marker.indices.includes(object.i)),
          size = sizes.get(object?.i),
          rise = marker.baseline - anchor.baseline
        return (
          object &&
          size >= sourceSize * 0.5 &&
          size < sourceSize * 0.9 &&
          rise > sourceSize * 0.2 &&
          rise < sourceSize * 0.75 &&
          object.bounds[2] <= anchor.origin &&
          anchor.origin - object.bounds[2] <= sourceSize * 0.5 &&
          Math.abs(objectBaselines.get(object.i) - marker.baseline) < 0.01
        )
      }),
      footnote =
        anchor.label === anchor.annotation?.uri && footnotes.length === 1 ? footnotes[0] : undefined
    if (
      !anchor.generated &&
      /^https?:\/\/\S+$/u.test(anchor.annotation?.uri ?? '') &&
      anchor.annotation.uri.includes(anchor.label) &&
      [unit.source, unit.translation].every(
        (text) => text.replace(/\s/gu, '').split(anchor.annotation.uri).length === 2
      ) &&
      anchor.indices.length &&
      nativeObjects.length === anchor.indices.length &&
      nativeObjects.every(
        (object) =>
          (Math.abs(sizes.get(object.i) - sourceSize) < 0.01 || wrappedUri) &&
          Math.abs(objectBaselines.get(object.i) - anchor.baseline) < 0.01
      ) &&
      region.baselines.length &&
      region.baselines.every(
        (baseline) => Math.abs(baseline - anchor.baseline) >= sourceSize * 0.8
      ) &&
      selected
        .filter((object) => !anchor.indices.includes(object.i) && object.text.trim())
        .every((object) => {
          if (footnote?.indices.includes(object.i)) return true
          const bottom = Math.min(
              -sin * object.bounds[0] + cos * object.bounds[1],
              -sin * object.bounds[2] + cos * object.bounds[3]
            ),
            top = Math.max(
              -sin * object.bounds[0] + cos * object.bounds[1],
              -sin * object.bounds[2] + cos * object.bounds[3]
            ),
            anchorBottom = Math.min(
              -sin * anchor.link.left + cos * anchor.link.bottom,
              -sin * anchor.link.right + cos * anchor.link.top
            ),
            anchorTop = Math.max(
              -sin * anchor.link.left + cos * anchor.link.bottom,
              -sin * anchor.link.right + cos * anchor.link.top
            )
          return top <= anchorBottom || bottom >= anchorTop
        })
    ) {
      anchor.nativeRowBaseline = anchor.baseline
      if (footnote) {
        anchor.nativeUriFootnote = true
        footnote.scriptRise = footnote.baseline - anchor.baseline
        footnote.nativeRowBaseline = anchor.baseline
        footnote.nativeFootnoteRow = true
      }
    }
  }
}
