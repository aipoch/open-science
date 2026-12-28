// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { createPageEvidence } from './page-evidence.mjs'
import {
  objectTolerance,
  check,
  boundsBetween,
  sourceMatches,
  diagnoseRetention,
  regionsOverlap,
  writerLocation,
  presentationText,
  normalized,
  objectSourceOffsets
} from './shared.mjs'
import { splitSharedTextRuns, recoverOverprintedTextSources } from '../shared-text-runs.mjs'
import { proveNumericGlyphSources } from '../numeric-glyphs.mjs'
import { resolveNativeMathAccents } from '../math-accents.mjs'
import { createSourceFragmentRecovery } from '../source-fragments.mjs'
import { planUnitRegions } from './regions.mjs'
import { nativeReadingOrder, nativeHyphenatedText } from '../reading-order.mjs'
import { fitTranslation } from './line-fitting.mjs'

export async function planDocument(request, document, fontSet) {
  const { pages } = request
  const { geometry } = document
  const fragmentBounds = (fragment) => {
    const size = pages[fragment.pageNumber - 1],
      r = fragment.rect,
      origin = geometry[fragment.pageNumber - 1]
    check(size && origin)
    return boundsBetween(
      origin.toPdf(r.x * size.width, r.y * size.height),
      origin.toPdf((r.x + r.width) * size.width, (r.y + r.height) * size.height)
    )
  }
  const pageEvidence = createPageEvidence(request, document, fragmentBounds)
  const { overlapsGraphic, applyActualTextSources } = pageEvidence
  const planner = createPagePlanner(request, document, pageEvidence, fragmentBounds)
  const { linkFits, plans, linkRect, omissionsByUnit } = planner
  await planTranslations({ fontSet, request, planner, document, pageEvidence })
  return { overlapsGraphic, applyActualTextSources, linkFits, plans, linkRect, omissionsByUnit }
}

function createPagePlanner(request, document, pageEvidence, fragmentBounds) {
  const { units, allowLinkOmission } = request
  const { geometry, p, input, e, nativePages } = document
  const { nativeFontName, recoverActualTextSources, proveAsciiHyphens } = pageEvidence

  // Existing publisher hit padding may exceed a tightly extracted text line.
  // Preserve only that original vertical envelope; moving it must never cover
  // additional neighboring ink. Glyph layout still uses the unchanged region.
  const linkFits = (rect, anchor, link) => {
    const tolerance = anchor.annotation ? objectTolerance : 0.001
    const bottom = anchor.overhang
      ? Math.min(rect.bottom - tolerance, anchor.annotation.bottom)
      : rect.bottom - tolerance
    const top = anchor.overhang
      ? Math.max(rect.top + tolerance, anchor.annotation.top)
      : rect.top + tolerance
    return (
      link.left >= rect.x - tolerance &&
      link.right <= rect.x + rect.width + tolerance &&
      link.bottom >= bottom - (anchor.overhang ? 0.001 : 0) &&
      link.top <= top + (anchor.overhang ? 0.001 : 0) &&
      (!anchor.overhang ||
        anchor.overhang.every(([left, low, right, high]) => {
          const x0 = Math.max(left, link.left),
            x1 = Math.min(right, link.right),
            y0 = Math.max(low, link.bottom),
            y1 = Math.min(high, link.top)
          return (
            x1 - x0 <= 0.01 ||
            y1 - y0 <= 0.01 ||
            (x0 >= anchor.annotation.left - 0.01 &&
              x1 <= anchor.annotation.right + 0.01 &&
              y0 >= anchor.annotation.bottom - 0.01 &&
              y1 <= anchor.annotation.top + 0.01)
          )
        }))
    )
  }
  const plans = []
  const recoveredFragments = new WeakSet()
  const retainedSourceRegions = (unit) => {
    // Even an unverified region owns its original space: neighboring replacements
    // must not delete objects that extend into it through the glyph tolerance.
    return unit.fragments.map((fragment) => ({
      fragment,
      rect: fragmentBounds(fragment),
      unchanged: true,
      unit
    }))
  }
  // Planning does not mutate page geometry. Reuse one live page and its object
  // snapshot, closing it on page changes and before the independent mutation pass.
  let planningSnapshot
  const closePlanningPage = () => {
    if (!planningSnapshot) return
    if (planningSnapshot.textPage) p.FPDFText_ClosePage(planningSnapshot.textPage)
    p.FPDF_ClosePage(planningSnapshot.page)
    planningSnapshot = undefined
  }
  const planningPage = (number) => {
    if (planningSnapshot?.number === number) return planningSnapshot
    closePlanningPage()
    const page = p.FPDF_LoadPage(input.doc, number - 1)
    check(page)
    try {
      const replacementRegions = units
        .filter((unit) => unit.source !== unit.translation)
        .flatMap((unit) => unit.fragments)
        .filter((fragment) => fragment.pageNumber === number)
        .map((fragment) => ({
          ...fragmentBounds(fragment),
          sourceItems: fragment.items?.map((item) => item.text) ?? []
        }))
      const objects = splitSharedTextRuns(
        e,
        input.doc,
        page,
        [
          ...replacementRegions,
          ...geometry[number - 1].links
            .filter(
              (link) =>
                link.wholeRegion &&
                replacementRegions.some(
                  (region) =>
                    link.left >= region.x &&
                    link.right <= region.x + region.width &&
                    (link.bottom + link.top) / 2 >= region.bottom &&
                    (link.bottom + link.top) / 2 <= region.top
                )
            )
            .map((link) => ({
              x: link.left,
              width: link.right - link.left,
              bottom: link.bottom,
              top: link.top,
              nativeCitation: true
            }))
        ],
        nativeFontName
      )
      const { sources: overprintedSources, groups: overprintGroups } =
        recoverOverprintedTextSources(e, page, objects)
      for (const object of objects) object.text = overprintedSources.get(object.obj) ?? object.text
      const numericGlyphSources = proveNumericGlyphSources(
        e,
        page,
        nativePages[number - 1].node.Resources(),
        objects
      )
      for (const object of objects) object.numericGlyphSource = numericGlyphSources.get(object.obj)
      recoverActualTextSources(number, objects, page)
      proveAsciiHyphens(page, objects)
      // Some publishers serialize an invisible discretionary hyphen as its own
      // text object. PDF.js omits it, while PDFium exposes U+00AD beside the real
      // hyphen or U+200B between words. Repeated U+200C can likewise be an
      // empty publisher positioning run omitted by PDF.js. Prove the complete native object and every
      // character have zero ink; any merged space also requires an empty bitmap.
      // Painted/merged letters
      // and unknown controls cannot use this source-matching exemption.
      const zeroInkPositioningMarkers = new Set()
      const candidates = new Map(
        objects
          .filter(
            (o) =>
              o.type === 1 &&
              /^\s*(?:[\u00ad\u200b]|\u200c{1,8})\s*$/u.test(o.text) &&
              o.bounds.every(Number.isFinite) &&
              o.bounds[1] === o.bounds[3]
          )
          .map((o) => [o.obj, o])
      )
      if (candidates.size) {
        readPositioningMarks(page, candidates, objects, zeroInkPositioningMarkers)
      }
      const overhangingAccents = objects.some((o) => o.type === 1 && /^[¯˜]$/u.test(o.text.trim()))
        ? resolveNativeMathAccents(
            objects
              .filter((o) => o.type === 1)
              .map((o) => ({
                ...o,
                fontName: nativeFontName(o)
              }))
          ).filter((accent) => /^[¯˜]$/u.test(objects[accent.accentIndex]?.text.trim() ?? ''))
        : []
      planningSnapshot = {
        number,
        page,
        objects,
        overhangingAccents,
        zeroInkPositioningMarkers,
        overprintGroups,
        textPage: 0,
        readTextPage() {
          if (!this.textPage) this.textPage = p.FPDFText_LoadPage(page)
          return this.textPage
        }
      }
      return planningSnapshot
    } catch (error) {
      p.FPDF_ClosePage(page)
      throw error
    }

    function readPositioningMarks(page, candidates, objects, zeroInkPositioningMarkers) {
      const text = p.FPDFText_LoadPage(page),
        at = e.alloc(32),
        characters = new Map()
      check(text, 'source-mismatch')
      try {
        const count = p.FPDFText_CountChars(text)
        check(count >= 0 && count <= 100000, 'source-mismatch')
        for (let i = 0; i < count; i++) {
          const object = candidates.get(p.FPDFText_GetTextObject(text, i))
          if (!object) continue
          const entries = characters.get(object.i) ?? []
          const code = p.FPDFText_GetUnicode(text, i),
            char = String.fromCodePoint(code)
          const boxed = p.FPDFText_GetCharBox(text, i, at, at + 8, at + 16, at + 24)
          const [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
          entries.push({
            char,
            valid:
              boxed &&
              (code === 173 || code === 8203 || code === 8204 || /^\s$/u.test(char)) &&
              bottom === top &&
              bottom === object.bounds[1] &&
              left >= object.bounds[0] &&
              right <= object.bounds[2]
          })
          characters.set(object.i, entries)
        }
        for (const [index, entries] of characters) {
          const object = objects[index]
          if (!entries.every((x) => x.valid)) continue
          const characters = entries.map((x) => x.char).join('')
          // PDFium can append inferred whitespace to a positioning object.
          // Admit it only when both native bounds are one point and every
          // actual character is the same independently measured empty marker.
          if (
            /^[\u00ad\u200b]$/u.test(object.text.trim()) &&
            object.bounds[0] === object.bounds[2] &&
            characters.trim() === object.text.trim()
          ) {
            zeroInkPositioningMarkers.add(index)
            continue
          }
          if (characters !== object.text) continue
          // A thin space may share the same zero-height positioning object.
          // Its complete native character boxes and rendered alpha must prove
          // that no painted glyph is being omitted from source matching.
          const bitmap = p.FPDFTextObj_GetRenderedBitmap(input.doc, page, object.obj, 4)
          if (!bitmap) continue
          try {
            const width = p.FPDFBitmap_GetWidth(bitmap),
              height = p.FPDFBitmap_GetHeight(bitmap),
              stride = p.FPDFBitmap_GetStride(bitmap),
              buffer = p.FPDFBitmap_GetBuffer(bitmap)
            if (
              width > 0 &&
              height > 0 &&
              stride >= width * 4 &&
              stride * height < 1048576 &&
              !e.m.HEAPU8.slice(buffer, buffer + stride * height).some((v, i) => i % 4 === 3 && v)
            )
              zeroInkPositioningMarkers.add(index)
          } finally {
            p.FPDFBitmap_Destroy(bitmap)
          }
        }
      } finally {
        e.free(at)
        p.FPDFText_ClosePage(text)
      }
    }
  }
  const linkRect = ({ left, bottom, right, top }) => [left, bottom, right, top]
  const linkBelongsTo = (link, rect) => {
    const center = (link.bottom + link.top) / 2
    return (
      link.left >= rect.x - objectTolerance &&
      link.right <= rect.x + rect.width + objectTolerance &&
      center > rect.bottom &&
      center < rect.top
    )
  }
  const omissionsByUnit = new Map()
  const planningLinkFor = (link, rect) =>
    allowLinkOmission && !link.hasVisibleAppearance && linkBelongsTo(link, rect) ? link : undefined
  return {
    linkFits,
    plans,
    recoveredFragments,
    fragmentBounds,
    retainedSourceRegions,
    closePlanningPage,
    planningPage,
    linkRect,
    linkBelongsTo,
    omissionsByUnit,
    planningLinkFor
  }
}

async function planTranslations({ fontSet, request, planner, document, pageEvidence }) {
  const {
    pages,
    units,
    preserveUnsupported,
    dropLinks,
    allowLinkOmission,
    data,
    preserveUnmatched
  } = request
  const {
    fragmentBounds,
    planningPage,
    recoveredFragments,
    linkRect,
    linkBelongsTo,
    omissionsByUnit,
    retainedSourceRegions,
    plans,
    closePlanningPage
  } = planner
  const { geometry } = document
  const { nativeFontName } = pageEvidence

  const planUnit = (unit, { suppressedLinks, numericInitialProof, originalUnit = unit } = {}) => {
    return planUnitLayout({
      unit,
      fontSet,
      request,
      planner,
      document,
      pageEvidence,
      originalUnit,
      numericInitialProof,
      planUnit,
      suppressedLinks
    })
  }
  const pinnedSymbolSuffix = (unit) => {
    // A line may start inside a formula whose base is owned elsewhere. Keep the
    // exact publisher-encoded prefix in place and fit only its trailing prose.
    const [fragment] = unit.fragments
    if (!preserveUnsupported || unit.fragments.length !== 1 || !fragment.items?.length) return
    const [script, slash, differential, symbol, prose] = fragment.items.map((item) => item.text)
    if (
      !/^[a-z]{2,8}$/u.test(script ?? '') ||
      slash !== '/' ||
      differential !== 'd' ||
      !/^[\uf020-\uf0ff]$/u.test(symbol ?? '') ||
      !/^, [A-Za-z]/u.test(prose ?? '')
    )
      return
    const prefix = script + slash + differential + symbol,
      source = unit.source.slice(prefix.length),
      translation = unit.translation.slice(prefix.length)
    if (
      !unit.source.startsWith(prefix) ||
      !unit.translation.startsWith(prefix) ||
      !/^, [A-Za-z]/u.test(source) ||
      !/^[,，]\s*\p{L}/u.test(translation) ||
      /[\uf020-\uf0ff]/u.test(source + translation)
    )
      return
    const rect = fragmentBounds(fragment),
      right = rect.x + rect.width,
      pageWidth = pages[fragment.pageNumber - 1].width,
      origin = geometry[fragment.pageNumber - 1],
      [originX, originY] = origin.toPdf(0, 0),
      [stepX, stepY] = origin.toPdf(1, 0)
    if (stepX - originX !== 1 || stepY !== originY) return
    const { objects } = planningPage(fragment.pageNumber),
      intersecting = objects.filter(
        (object) =>
          object.type === 1 &&
          object.bounds[0] < right &&
          object.bounds[2] > rect.x &&
          object.bounds[1] < rect.top &&
          object.bounds[3] > rect.bottom
      ),
      [base, subscript, divide, derivative, terminal, body] = intersecting,
      symbolFont = /^(?:[A-Z]{6}\+)?SymbolMT$/u
    if (
      !body ||
      !/^[\uf020-\uf0ff]$/u.test(base.text.trim()) ||
      !symbolFont.test(nativeFontName(base)) ||
      nativeFontName(base) !== nativeFontName(terminal) ||
      [subscript, divide, derivative, terminal].some(
        (object, index) => object.text.trim() !== fragment.items[index].text
      ) ||
      terminal.bounds[2] <= terminal.bounds[0] ||
      base.bounds[0] >= rect.x - objectTolerance ||
      base.bounds[2] <= subscript.bounds[0] ||
      base.bounds[3] <= subscript.bounds[3] ||
      !sourceMatches(
        unit.source,
        intersecting
          .slice(1)
          .map((object) => object.text)
          .join('')
      )
    )
      return
    const cut =
      Math.max(...[base, subscript, divide, derivative, terminal].map((o) => o.bounds[2])) + 0.01
    if (
      cut <= rect.x ||
      cut >= right ||
      body.bounds[0] < cut - objectTolerance ||
      body.bounds[2] <= cut
    )
      return
    const x = (cut - originX) / pageWidth
    return {
      ...unit,
      source,
      translation,
      fragments: [
        {
          ...fragment,
          items: fragment.items.slice(4),
          rect: { ...fragment.rect, x, width: fragment.rect.x + fragment.rect.width - x }
        }
      ]
    }
  }
  const requestedDrops = dropLinks.flatMap(({ pageNumber, index, rect }) => {
    const link = geometry[pageNumber - 1]?.links[index]
    return link &&
      !link.hasVisibleAppearance &&
      linkRect(link).every((value, i) => Math.abs(value - rect[i]) <= 0.001)
      ? [link]
      : []
  })
  const planWithLinks = (unit) => {
    if (!allowLinkOmission || unit.source === unit.translation) return planUnit(unit)
    const suppressedLinks = new Set()
    for (const link of requestedDrops)
      if (
        unit.fragments.some(
          (fragment) =>
            fragment.pageNumber === link.pageNumber && linkBelongsTo(link, fragmentBounds(fragment))
        )
      )
        suppressedLinks.add(link)
    for (;;) {
      try {
        const regions = planUnit(unit, { suppressedLinks })
        if (suppressedLinks.size) omissionsByUnit.set(unit, [...suppressedLinks])
        return regions
      } catch (error) {
        const planningLink = error.omittableLink
        // Only waive a link that failed its own mapping. Other native glyph,
        // ownership and geometry checks still have to pass for the unit.
        if (
          error.failure?.code !== 'annotations' ||
          !planningLink ||
          suppressedLinks.has(planningLink) ||
          suppressedLinks.size >= 8
        )
          throw error
        suppressedLinks.add(planningLink)
      }
    }
  }
  const fragmentRecovery = createSourceFragmentRecovery(data, pages)
  const recoverablePlanningFailures = new Set([
    'annotations',
    'overflow',
    'unsupported-layout',
    'source-mismatch',
    'font'
  ])
  const planWithRecovery = async (unit) => {
    try {
      return planWithLinks(unit)
    } catch (error) {
      if (error.failure?.code === 'unsupported-layout') {
        try {
          const suffix = pinnedSymbolSuffix(unit)
          if (suffix) return planUnit(suffix, { originalUnit: unit })
        } catch (suffixError) {
          if (!recoverablePlanningFailures.has(suffixError.failure?.code)) throw suffixError
        }
      }
      return recoverOriginalRegions(unit, error)
    }
  }
  async function recoverOriginalRegions(unit, error) {
    // Retry only this region as unchanged, through the same source/geometry preflight.
    // Invalid input and failures after page mutation still fail closed.
    const canPreserveOriginal =
      preserveUnmatched || unit.fragments.length > 2 || /^[\d\s,.;:–—-]+$/u.test(unit.source.trim())
    if (!preserveUnsupported || !recoverablePlanningFailures.has(error.failure?.code)) throw error
    // A table cell may occupy only part of a native text object. Verify its
    // bounded text before preserving it; a mismatched source still fails below.
    let regions
    try {
      regions = planUnit({ ...unit, translation: unit.source })
    } catch (fallbackError) {
      if (fallbackError.failure?.code === 'source-mismatch') {
        const recovered = await fragmentRecovery.recover(unit)
        if (recovered) {
          for (const fragment of recovered.fragments)
            if (!unit.fragments.includes(fragment)) recoveredFragments.add(fragment)
          try {
            const recoveredRegions = planUnit({ ...recovered, translation: unit.source })
            if (unit.source !== unit.translation)
              diagnoseRetention(unit, error.failure.code, 'planning')
            return recoveredRegions
          } catch (recoveryError) {
            if (recoveryError.failure?.code !== 'source-mismatch') throw recoveryError
          }
        }
      }
      // Some publishers split one paragraph into multiple linked fragments;
      // PDFium cannot verify that aggregate as one unchanged region. Leave that
      // region untouched while retaining strict source checks for single regions.
      if (fallbackError.failure?.code !== 'source-mismatch' || !canPreserveOriginal) {
        throw fallbackError
      }
      regions = retainedSourceRegions(unit)
    }
    diagnoseRetention(unit, error.failure.code, 'planning')
    return regions
  }
  try {
    for (const unit of units) plans.push(...(await planWithRecovery(unit)))
  } finally {
    closePlanningPage()
    await fragmentRecovery.close()
  }
  if (preserveUnsupported) {
    // Dense table rows may have overlapping extraction boxes. Keep both complete
    // verified units when their output regions overlap, even if both were translated;
    // do this before page mutation, including every fragment of a joined unit.
    let retained
    do {
      retained = new Set()
      for (const plan of plans) {
        if (plan.unchanged) continue
        if (plans.some((other) => other !== plan && regionsOverlap(other, plan)))
          retained.add(plan.unit)
      }
      for (const plan of plans)
        if (retained.has(plan.unit)) {
          plan.unchanged = true
          diagnoseRetention(plan.unit, 'multi-region', 'ownership')
        }
    } while (retained.size)
  }
}

function planUnitLayout({
  unit,
  fontSet,
  request,
  planner,
  document,
  pageEvidence,
  originalUnit,
  numericInitialProof,
  planUnit,
  suppressedLinks
}) {
  const { normalizeOutputGlyphs } = fontSet
  const { pages } = request
  const { fragmentBounds, planningPage } = planner
  const { geometry, e } = document

  writerLocation.pageNumber = unit.fragments[0]?.pageNumber
  const unchanged =
    unit.source === unit.translation ||
    presentationText(unit.source) === presentationText(unit.translation)
  // Model line wrapping is presentation whitespace within an extracted unit.
  // Reflow it to the available PDF region without changing the saved answer.
  if (!unchanged)
    unit = {
      ...unit,
      // Format controls such as WORD JOINER are extraction artifacts. They
      // carry no visible content and are absent from the bundled output font.
      translation: normalizeOutputGlyphs(
        unit.translation
          .replace(/[\r\n]+/gu, ' ')
          .replace(/\p{Cf}/gu, '')
          // CJK labels do not require Latin word spacing around an operator.
          // Remove only whitespace; the saved wording and symbols stay intact.
          .replace(/(\p{Script=Han}) +([+−×÷=]) +(?=\p{Script=Han})/gu, '$1$2'),
        unit.source
      )
    }
  const accentSpelling = inspectAccentSpelling(unit, unchanged, fontSet)

  // A semantic paragraph may arrive as one fragment per publisher line. Treat
  // consecutive, aligned rows as one owned region so a wrapped native citation
  // is not pinned to two different regions. Keep columns, pages, gaps and rows
  // with intervening native objects separate; the normal native source,
  // ownership and collision checks still verify the resulting rectangle.
  const fragments = []
  for (const fragment of unit.fragments) {
    const previous = fragments.at(-1),
      a = previous?.rect,
      b = fragment.rect,
      page = pages[fragment.pageNumber - 1],
      gap = a ? b.y - a.y - a.height : Infinity
    if (
      previous?.pageNumber === fragment.pageNumber &&
      // Merging must preserve the declared IPC left edge for every row;
      // a genuine inset is not serialization rounding or available space.
      Math.abs(a.x - b.x) * page.width <= 0.001 &&
      // Empty space beside a short tail is not declared output capacity.
      Math.abs(a.x + a.width - b.x - b.width) * page.width <= 0.5 &&
      gap >= -0.05 / page.height &&
      gap <= Math.min(a.height, b.height) * 0.5
    ) {
      const left = Math.min(a.x, b.x),
        merged = {
          pageNumber: fragment.pageNumber,
          rect: {
            x: left,
            y: a.y,
            width: Math.max(a.x + a.width, b.x + b.width) - left,
            height: b.y + b.height - a.y
          },
          ...(previous.items?.length && fragment.items?.length
            ? { items: [...previous.items, ...fragment.items] }
            : {})
        },
        bounds = fragmentBounds(merged),
        owned = [fragmentBounds(previous), fragmentBounds(fragment)],
        overlaps = (object, rect) =>
          object.bounds[0] < rect.x + rect.width &&
          object.bounds[2] > rect.x &&
          object.bounds[1] < rect.top &&
          object.bounds[3] > rect.bottom
      // Rectangles are the IPC contract: prove the new gap against actual native
      // objects instead of depending on optional renderer extraction-item IDs.
      if (
        planningPage(fragment.pageNumber).objects.some(
          (object) => overlaps(object, bounds) && !owned.some((rect) => overlaps(object, rect))
        ) ||
        geometry[fragment.pageNumber - 1].links.some((link) => {
          const object = { bounds: [link.left, link.bottom, link.right, link.top] }
          return overlaps(object, bounds) && !owned.some((rect) => overlaps(object, rect))
        })
      )
        fragments.push(fragment)
      else fragments[fragments.length - 1] = merged
    } else fragments.push(fragment)
  }
  unit = { ...unit, fragments }
  const regions = []
  const retriedRegions = planUnitRegions({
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
  })
  if (retriedRegions) return retriedRegions
  if (unchanged) {
    // Tiny nested/form text objects may be returned by PDFium together with
    // an adjacent glyph. Since this unit is unchanged, retaining the whole
    // verified box is safe when the requested source is still present in the
    // bounded text and there is no owned object to delete.
    if (
      regions.length === 1 &&
      !regions[0].objectIndices.length &&
      normalized(regions[0].source).join('').endsWith(normalized(unit.source).join(''))
    ) {
      return [{ ...regions[0], verifiedObjects: false }]
    }
    // A fragmented paragraph can require object text in one region (e.g. an
    // independently proven math accent) and a bounded read in another (e.g.
    // punctuation sharing a larger object). Match exact source prefixes across
    // regions; never accept a character multiset or skip mismatched text.
    const proofs = extendSourceProofs(regions, geometry, unit, e, planningPage)
    const proof = proofs.get(unit.source.length)
    check(proof, 'source-mismatch')
    return regions.map((region, index) => ({ ...region, verifiedObjects: proof[index] }))
  }
  validateRegionOwnership({ unit, regions, document, request, planner })
  return fitTranslation({ unit, fontSet, accentSpelling, regions, planner, request, originalUnit })
}

function extendSourceProofs(regions, geometry, unit, e, planningPage) {
  let proofs = new Map([[0, []]])
  for (const [regionIndex, region] of regions.entries()) {
    const next = new Map(),
      verifiedHyphens = geometry[region.fragment.pageNumber - 1].verifiedHyphens(region.rect)
    for (const [cursor, proof] of proofs) {
      for (const [text, verifiedObjects, sourceObjects] of [
        [region.objectSource, true, region.sourceObjects],
        [region.containedSource, true],
        [region.nestedSource, false],
        [region.source, false]
      ]) {
        if (!text?.trim()) continue
        const aligned = objectSourceOffsets(
          unit.source.slice(cursor),
          sourceObjects ?? [{ i: 0, text }],
          verifiedHyphens,
          true,
          false,
          regionIndex < regions.length - 1
        )
        if (!aligned.endOffset) continue
        const end = cursor + aligned.endOffset
        if (!next.has(end)) next.set(end, [...proof, verifiedObjects])
      }
    }
    if (!next.size || (regionIndex === regions.length - 1 && !next.has(unit.source.length))) {
      const text = nativeReadingOrder(
        e,
        planningPage(region.fragment.pageNumber).page,
        region.rect,
        new Set(region.sourceObjects?.map((object) => object.obj))
      )
      if (text) {
        for (const [cursor, proof] of proofs) {
          const aligned = objectSourceOffsets(
            unit.source.slice(cursor),
            [{ i: 0, text }],
            verifiedHyphens,
            true
          )
          if (aligned.endOffset) next.set(cursor + aligned.endOffset, [...proof, false])
        }
      }
    }
    if (!next.size || (regionIndex === regions.length - 1 && !next.has(unit.source.length))) {
      const snapshot = planningPage(region.fragment.pageNumber)
      const text = nativeHyphenatedText(
        e,
        snapshot.page,
        region.rect,
        new Set([...snapshot.zeroInkPositioningMarkers].map((index) => snapshot.objects[index].obj))
      )
      if (text)
        for (const [cursor, proof] of proofs) {
          const aligned = objectSourceOffsets(
            unit.source.slice(cursor),
            [{ i: 0, text }],
            true,
            true
          )
          if (aligned.endOffset) next.set(cursor + aligned.endOffset, [...proof, false])
        }
    }
    check(next.size > 0 && next.size <= 128, 'source-mismatch')
    proofs = next
  }
  return proofs
}

function inspectAccentSpelling(unit, unchanged, fontSet) {
  const { doubleAcuteWord } = fontSet

  // Repeated copies of the same name still require one native accent proof per occurrence.
  const acuteWord = /(?<![\p{Script=Latin}\p{M}])[A-Za-z]+´ı[A-Za-z]+(?![\p{Script=Latin}\p{M}])/gu,
    fromAcute = unit.source.includes('´ı') ? [...unit.source.matchAll(acuteWord)] : [],
    toAcute = !unchanged && fromAcute.length ? [...unit.translation.matchAll(acuteWord)] : [],
    acuteName = fromAcute[0]?.[0],
    carriedAcute =
      fromAcute.length === toAcute.length &&
      fromAcute.every((word) => word[0] === acuteName) &&
      toAcute.every((word) => word[0] === acuteName)
        ? toAcute
        : [],
    acuteOffsets = new Set(carriedAcute.map((word) => word.index + word[0].indexOf('´ı'))),
    provedAcute = new Set()
  const doubleAcuteSource = unit.source.match(doubleAcuteWord) ?? [],
    doubleAcuteTarget =
      !unchanged && doubleAcuteSource.length ? [...unit.translation.matchAll(doubleAcuteWord)] : [],
    carriedDoubleAcute =
      doubleAcuteSource.length === doubleAcuteTarget.length &&
      doubleAcuteSource.every((word) => word === doubleAcuteSource[0]) &&
      doubleAcuteTarget.every((word) => word[0] === doubleAcuteSource[0])
        ? doubleAcuteSource[0]
        : undefined,
    doubleAcuteOffsets = new Set(
      doubleAcuteTarget.map((word) => word.index + word[0].indexOf('˝'))
    ),
    provedDoubleAcute = new Set()
  return {
    acuteWord,
    acuteName,
    carriedAcute,
    acuteOffsets,
    provedAcute,
    doubleAcuteSource,
    carriedDoubleAcute,
    doubleAcuteOffsets,
    provedDoubleAcute
  }
}

function validateRegionOwnership({ unit, regions, document, request, planner }) {
  const { geometry, e, p } = document
  const { pages, units } = request
  const { planningPage } = planner

  check(
    sourceMatches(
      unit.source,
      regions.map((r) => r.matchingSource ?? r.source).join(''),
      regions.every((r) => geometry[r.fragment.pageNumber - 1].verifiedHyphens(r.rect))
    ),
    'source-mismatch'
  )
  // A merged label column must not flow independently of neighboring numeric
  // rows. Two aligned values in one adjacent column establish the risk; retain
  // the verified original until cell-level translations can preserve row identity.
  for (const region of regions) {
    if (region.baselines.length < 2) continue
    const localPoint = (x, y) => [region.cos * x + region.sin * y, -region.sin * x + region.cos * y]
    const size = pages[region.fragment.pageNumber - 1],
      origin = geometry[region.fragment.pageNumber - 1]
    const values = units
      .filter(
        (other) =>
          other !== unit && /\d/.test(other.source) && /^[\d\s.,%()+−–\-=:]+$/u.test(other.source)
      )
      .flatMap((other) =>
        other.fragments.filter((fragment) => fragment.pageNumber === region.fragment.pageNumber)
      )
      .map(({ rect: r }) => {
        const box = boundsBetween(
          origin.toPdf(r.x * size.width, r.y * size.height),
          origin.toPdf((r.x + r.width) * size.width, (r.y + r.height) * size.height)
        )
        return boundsBetween(localPoint(box.x, box.bottom), localPoint(box.x + box.width, box.top))
      })
      .filter(
        (box) => box.x >= region.local.x + region.local.width || box.x + box.width <= region.local.x
      )
      .map((box) => ({
        box,
        row: region.baselines.findIndex(
          (baseline) => Math.abs((box.bottom + box.top) / 2 - baseline) < region.sourceSize * 0.75
        )
      }))
      .filter(({ row }) => row >= 0)
    // Distance alone cannot distinguish a sparse table from another column.
    // A plotted curve between the columns provides independent graphic content;
    // plain whitespace, rectangular cell borders and straight rules do not.
    const plots = []
    if (values.length > 1) {
      const { objects } = planningPage(region.fragment.pageNumber),
        at = e.alloc(24)
      try {
        const paths = objects.flatMap((object) => {
          if (object.type === 2) return [object]
          if (object.type !== 5) return []
          const parent = boundsBetween(
            localPoint(object.bounds[0], object.bounds[1]),
            localPoint(object.bounds[2], object.bounds[3])
          )
          // Ticks inside an independently placed plotted Form belong to that
          // figure, not to a prose/table column outside the Form.
          if (
            parent.x < region.local.x + region.local.width &&
            parent.x + parent.width > region.local.x
          )
            return []
          check(p.FPDFPageObj_GetIsActive(object.obj, at))
          if (!e.m.HEAP32[at / 4]) return []
          check(p.FPDFPageObj_GetMatrix(object.obj, at))
          const outer = Array.from(e.m.HEAPF32.slice(at / 4, at / 4 + 6)),
            children = []
          for (let index = 0; index < p.FPDFFormObj_CountObjects(object.obj); index++) {
            const obj = p.FPDFFormObj_GetObject(object.obj, index)
            if (p.FPDFPageObj_GetType(obj) === 2)
              children.push({ obj, bounds: e.bounds(obj), parent, outer })
          }
          return children
        })
        collectBentPlotPaths(paths, localPoint, region, at, plots)
      } finally {
        e.free(at)
      }
    }
    const separatedByPlot = (a, b) => {
      if (
        plots.some(
          ({ parent }) =>
            parent &&
            [a.box, b.box].every(
              (box) =>
                box.x >= parent.x - objectTolerance &&
                box.x + box.width <= parent.x + parent.width + objectTolerance &&
                box.bottom >= parent.bottom - objectTolerance &&
                box.top <= parent.top + objectTolerance
            )
        )
      )
        return true
      const left =
          Math.min(a.box.x, b.box.x) >= region.local.x + region.local.width
            ? region.local.x + region.local.width
            : Math.max(a.box.x + a.box.width, b.box.x + b.box.width),
        right =
          Math.min(a.box.x, b.box.x) >= region.local.x + region.local.width
            ? Math.min(a.box.x, b.box.x)
            : region.local.x,
        between = plots.filter((box) => box.x > left && box.x + box.width < right)
      return (
        between.length > 0 &&
        Math.min(...between.map((box) => box.bottom)) <=
          Math.min(a.box.bottom, b.box.bottom) + region.sourceSize &&
        Math.max(...between.map((box) => box.top)) >=
          Math.max(a.box.top, b.box.top) - region.sourceSize
      )
    }
    check(
      !values.some((a, index) =>
        values
          .slice(index + 1)
          .some(
            (b) =>
              a.row !== b.row &&
              a.box.x < b.box.x + b.box.width &&
              b.box.x < a.box.x + a.box.width &&
              !separatedByPlot(a, b)
          )
      )
    )
  }

  function collectBentPlotPaths(paths, localPoint, region, at, plots) {
    for (const object of paths) {
      const [oa, ob, oc, od, ox, oy] = object.outer ?? [1, 0, 0, 1, 0, 0],
        toLocal = (x, y) => localPoint(oa * x + oc * y + ox, ob * x + od * y + oy),
        box = boundsBetween(
          toLocal(object.bounds[0], object.bounds[1]),
          toLocal(object.bounds[2], object.bounds[3])
        )
      if (box.width < region.sourceSize || box.top - box.bottom < region.sourceSize / 2) continue
      const clip = p.FPDFPageObj_GetClipPath(object.obj)
      if (!clip || p.FPDFClipPath_CountPaths(clip) !== -1) continue
      check(p.FPDFPageObj_GetIsActive(object.obj, at))
      if (!e.m.HEAP32[at / 4]) continue
      check(p.FPDFPath_GetDrawMode(object.obj, at, at + 4))
      if (!e.m.HEAP32[at / 4 + 1]) continue
      check(p.FPDFPageObj_GetStrokeColor(object.obj, at, at + 4, at + 8, at + 12))
      if (!e.m.HEAPU32[at / 4 + 3]) continue
      check(p.FPDFPageObj_GetMatrix(object.obj, at))
      const [a, b, c, d] = e.m.HEAPF32.slice(at / 4, at / 4 + 4)
      let previous,
        first,
        bent = false
      for (let i = 0; i < p.FPDFPath_CountSegments(object.obj); i++) {
        const segment = p.FPDFPath_GetPathSegment(object.obj, i),
          type = p.FPDFPathSegment_GetType(segment)
        check(p.FPDFPathSegment_GetPoint(segment, at, at + 4))
        const point = Array.from(e.m.HEAPF32.slice(at / 4, at / 4 + 2))
        if (previous && type === 0) {
          const dx = point[0] - previous[0],
            dy = point[1] - previous[1],
            tx = a * dx + c * dy,
            ty = b * dx + d * dy,
            [x, y] = localPoint(oa * tx + oc * ty, ob * tx + od * ty),
            length = Math.hypot(x, y)
          if (Math.abs(x) > 0.1 && Math.abs(y) > 0.1) {
            const direction = [x / length, y / length]
            if (first && Math.abs(first[0] * direction[1] - first[1] * direction[0]) > 0.05)
              bent = true
            first ??= direction
          }
        }
        previous = type === 0 || type === 2 ? point : undefined
      }
      if (bent) plots.push({ ...box, parent: object.parent })
    }
  }
}
