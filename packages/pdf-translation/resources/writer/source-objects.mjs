// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { objectTolerance, sourceMatches, check, boundsBetween } from './shared.mjs'
import { nativeMathSymbolText, nativeMathAlphabet } from '../math-symbols.mjs'

export function selectSourceObjects({
  nativeFragment,
  unchanged,
  unit,
  fragment,
  pageEvidence,
  document,
  planner,
  request,
  originalUnit
}) {
  const { objects, sourceRect, overhangingAccents, origin } = nativeFragment
  const { nativeFontName } = pageEvidence
  const { e, p } = document
  const { recoveredFragments, fragmentBounds } = planner
  const { units } = request

  let selected = objects.filter(
    (o) =>
      o.type === 1 &&
      o.bounds[0] < sourceRect.x + sourceRect.width &&
      o.bounds[2] > sourceRect.x &&
      o.bounds[1] < sourceRect.top &&
      o.bounds[3] > sourceRect.bottom &&
      o.bounds[0] >= sourceRect.x - objectTolerance &&
      o.bounds[2] <= sourceRect.x + sourceRect.width + objectTolerance &&
      o.bounds[3] <= sourceRect.top + objectTolerance &&
      o.bounds[1] >= sourceRect.bottom - objectTolerance
  )
  // A raised accent can enter the preceding line's font box. Its proven
  // mathematical base owns it; never claim it as neighboring prose.
  selected = selected.filter(
    (o) =>
      !overhangingAccents.some(
        (accent) =>
          accent.accentIndex === o.i && !selected.some((base) => base.i === accent.baseIndex)
      )
  )
  // PDF.js can report a fragment rectangle narrower than the complete
  // native text object (for example when a publisher draws one label in
  // a single run but the extractor clips its right side).  If the
  // intersecting object proves the fragment's complete source text, own
  // that object and use its exact ink bounds.  Never apply this to a
  // substring of a shared object: neighboring units must stay untouched.
  // Read-only recovery additionally needs numeric-font evidence or a box
  // re-read from the original PDF item; generic region overlap stays strict.
  if (
    !selected.length ||
    (unchanged && (unit.fragments.length === 1 || fragment.items?.length === 1))
  ) {
    const fragmentSource =
      fragment.items?.map((item) => item.text).join('') ??
      (unit.fragments.length === 1 ? unit.source : undefined)
    // An extensible delimiter can have an extraction box above its
    // actual ink. Use the native origin to identify the retained glyph
    // before narrowing its collision rectangle.
    const ownsTallDelimiter = (object) => {
      const [left, bottom, right, top] = object.bounds
      if (
        unit.fragments.length !== 1 ||
        fragment.items?.length !== 1 ||
        !/^[no]$/u.test(fragmentSource ?? '') ||
        !/^(?:[A-Z]{6}\+)?CMEX(?:7|8|9|10|12)$/u.test(nativeFontName(object)) ||
        top - bottom < sourceRect.height * 1.2 ||
        top - bottom < (right - left) * 2
      )
        return false
      const at = e.alloc(24)
      try {
        if (!p.FPDFPageObj_GetMatrix(object.obj, at)) return false
        const [a, b, c, d, x, y] = e.m.HEAPF32.slice(at / 4, at / 4 + 6)
        return (
          a > 0 &&
          d > 0 &&
          b === 0 &&
          c === 0 &&
          Math.abs(x - sourceRect.x) < 0.05 &&
          y >= sourceRect.bottom &&
          y <= sourceRect.top
        )
      } finally {
        e.free(at)
      }
    }
    const exact = objects.filter(
      (o) =>
        o.type === 1 &&
        o.bounds[0] >= sourceRect.x - objectTolerance &&
        o.bounds[3] <= sourceRect.top + objectTolerance &&
        o.bounds[0] < sourceRect.x + sourceRect.width &&
        o.bounds[2] > sourceRect.x &&
        o.bounds[1] < sourceRect.top &&
        o.bounds[3] > sourceRect.bottom &&
        fragmentSource &&
        (unchanged
          ? sourceMatches(fragmentSource, o.numericGlyphSource ?? o.text) &&
            (o.numericGlyphSource || recoveredFragments.has(fragment) || ownsTallDelimiter(o))
          : sourceMatches(fragmentSource, o.text))
    )
    if (exact.length === 1) {
      const object = exact[0]
      selected = [object]
      Object.assign(sourceRect, {
        x: object.bounds[0],
        bottom: object.bounds[1],
        width: object.bounds[2] - object.bounds[0],
        height: object.bounds[3] - object.bounds[1],
        top: object.bounds[3]
      })
    }
  }
  // PDFium can keep a leading punctuation mark in the same text object as
  // a paragraph whose extracted rectangle starts after that mark. Claim
  // that complete object only when the overhang is punctuation/space and
  // the remaining object text exactly proves the requested source.
  const leadingObjectPrefixes = new Map()
  if (!unchanged && !selected.length) {
    const candidate = objects.find((o) => {
      if (
        o.type !== 1 ||
        o.bounds[2] <= sourceRect.x ||
        o.bounds[0] >= sourceRect.x + sourceRect.width ||
        o.bounds[1] >= sourceRect.top ||
        o.bounds[3] <= sourceRect.bottom ||
        sourceRect.x - o.bounds[0] > Math.max(16, sourceRect.height * 1.5)
      )
        return false
      const match = /^(\s*[.,;:!?()[\]{}'"“”‘’]+\s*)/u.exec(o.text),
        fragmentSource = fragment.items?.map((item) => item.text).join('') ?? unit.source
      return match && sourceMatches(fragmentSource, o.text.slice(match[0].length))
    })
    if (candidate) {
      const match = /^(\s*[.,;:!?()[\]{}'"“”‘’]+\s*)/u.exec(candidate.text)
      if (match) {
        leadingObjectPrefixes.set(candidate.i, match[0])
        selected = [candidate]
        const right = /^[A-Za-z]{2,10},$/u.test(unit.source.trim())
          ? Math.max(sourceRect.x + sourceRect.width, candidate.bounds[2])
          : candidate.bounds[2]
        sourceRect.x = candidate.bounds[0]
        sourceRect.width = right - candidate.bounds[0]
        sourceRect.height = sourceRect.top - sourceRect.bottom
      }
    }
  }
  // PDF.js can undercount the width of a caption split into native text
  // objects. Claim complete objects only when both native rows spell the
  // exact extracted rows. The IPC rectangle still limits output fitting.
  if (
    !unchanged &&
    unit.fragments.length === 1 &&
    selected.length === 2 &&
    fragment.items?.length === 2 &&
    fragment.items[1].index === fragment.items[0].index + 1 &&
    /^Fig\. [1-9]\d*\. /u.test(unit.source) &&
    fragment.items.map((item) => item.text).join(' ') === unit.source
  ) {
    const right = sourceRect.x + sourceRect.width,
      maxRight = right + sourceRect.height * 1.25,
      overlaps = (bounds, edge) =>
        bounds[0] < edge &&
        bounds[2] > sourceRect.x &&
        bounds[1] < sourceRect.top &&
        bounds[3] > sourceRect.bottom,
      candidates = objects.filter(
        (object) =>
          overlaps(object.bounds, maxRight) &&
          (object.type !== 1 || object.text.trim() || object.bounds[1] < object.bounds[3])
      ),
      [a, b, c, d] = candidates,
      joined = (first, second) => (first.text + second.text).replace(/\s/gu, ''),
      sameRow = (first, second) =>
        Math.abs(first.bounds[3] - second.bounds[3]) <= 0.025 &&
        Math.abs(first.bounds[1] - second.bounds[1]) <= 0.025 &&
        second.bounds[0] >= first.bounds[2] &&
        second.bounds[0] - first.bounds[2] < sourceRect.height * 0.2
    const itemMatches = (row, first, second) =>
      fragment.items[row].text.replace(/\s/gu, '') === joined(first, second)
    if (
      candidates.length === 4 &&
      a === selected[0] &&
      c === selected[1] &&
      candidates.every(
        (object) =>
          object.type === 1 &&
          object.bounds.every(Number.isFinite) &&
          object.bounds[1] >= sourceRect.bottom &&
          object.bounds[3] <= sourceRect.top &&
          p.FPDFTextObj_GetFont(object.obj) === p.FPDFTextObj_GetFont(a.obj)
      ) &&
      [b, d].every(
        (object) =>
          object.bounds[0] < right && object.bounds[2] > right && object.bounds[2] <= maxRight
      ) &&
      sameRow(a, b) &&
      sameRow(c, d) &&
      a.bounds[1] > c.bounds[3] &&
      itemMatches(0, a, b) &&
      itemMatches(1, c, d)
    ) {
      const measuredRight = Math.max(b.bounds[2], d.bounds[2])
      if (
        !units.some(
          (other) =>
            other !== originalUnit &&
            other.fragments.some((neighbor) => {
              if (neighbor.pageNumber !== fragment.pageNumber) return false
              const box = fragmentBounds(neighbor)
              return overlaps([box.x, box.bottom, box.x + box.width, box.top], measuredRight)
            })
        ) &&
        !origin.links.some((link) =>
          overlaps([link.left, link.bottom, link.right, link.top], measuredRight)
        )
      ) {
        selected = candidates
        sourceRect.width = measuredRight - sourceRect.x
      }
    }
  }
  selected = recoverFragmentSelection({
    unchanged,
    unit,
    selected,
    fragment,
    nativeFragment,
    document,
    request,
    originalUnit,
    planner
  })
  return { selected, leadingObjectPrefixes }
}

function recoverFragmentSelection({
  unchanged,
  unit,
  selected,
  fragment,
  nativeFragment,
  document,
  request,
  originalUnit,
  planner
}) {
  const { sourceRect, objects, origin } = nativeFragment
  const { p } = document
  const { units } = request
  const { fragmentBounds } = planner

  // A justified paragraph can have one complete native row slightly wider
  // than PDF.js measured. Recheck the entire source before owning the overhang.
  if (!unchanged && unit.fragments.length === 1 && selected.length >= 4 && fragment.items) {
    const right = sourceRect.x + sourceRect.width,
      overhanging = objects.filter((object) => {
        const [left, bottom, edge, top] = object.bounds
        return (
          object.type === 1 &&
          Math.abs(left - sourceRect.x) <= objectTolerance &&
          bottom >= sourceRect.bottom &&
          top <= sourceRect.top &&
          edge > right + objectTolerance &&
          edge - right < (top - bottom) * 0.3 &&
          !selected.includes(object) &&
          object.text.trim().split(/\s+/u).length >= 8 &&
          fragment.items.filter(({ text }) => text === object.text.trim()).length === 1 &&
          selected.some(
            (row) =>
              p.FPDFTextObj_GetFont(row.obj) === p.FPDFTextObj_GetFont(object.obj) &&
              Math.abs(row.bounds[0] - left) <= objectTolerance &&
              Math.abs(row.bounds[2] - right) <= objectTolerance
          ) &&
          !selected.some((row) => row.bounds[1] < top && row.bounds[3] > bottom)
        )
      })
    if (overhanging.length === 1) {
      const [row] = overhanging,
        edge = row.bounds[2],
        ordered = [...selected, row].sort((a, b) => a.i - b.i),
        crosses = ([x0, y0, x1, y1]) =>
          x0 < edge && x1 > right && y0 < sourceRect.top && y1 > sourceRect.bottom
      if (
        sourceMatches(
          unit.source,
          ordered.map((object) => object.text).join(''),
          origin.verifiedHyphens(sourceRect)
        ) &&
        !objects.some((object) => !ordered.includes(object) && crosses(object.bounds)) &&
        !origin.links.some((link) => crosses([link.left, link.bottom, link.right, link.top])) &&
        !units.some(
          (other) =>
            other !== originalUnit &&
            other.fragments.some((neighbor) => {
              if (neighbor.pageNumber !== fragment.pageNumber) return false
              const box = fragmentBounds(neighbor)
              return crosses([box.x, box.bottom, box.x + box.width, box.top])
            })
        )
      ) {
        selected = ordered
        sourceRect.width = edge - sourceRect.x
      }
    }
  }
  if (!unchanged && selected.length) {
    // PDF.js font boxes can graze a neighboring formula although its actual
    // ink is separated from all owned glyphs. Trim only empty edge space;
    // never claim or delete a partial neighboring text object.
    const ink = {
      left: Math.min(...selected.map((o) => o.bounds[0])),
      right: Math.max(...selected.map((o) => o.bounds[2])),
      bottom: Math.min(...selected.map((o) => o.bounds[1])),
      top: Math.max(...selected.map((o) => o.bounds[3]))
    }
    const boundaries = [
      ...objects
        .filter(
          (object) =>
            !selected.includes(object) &&
            (object.type === 1 ||
              (object.type === 3 &&
                Math.min(
                  object.bounds[2] - object.bounds[0],
                  object.bounds[3] - object.bounds[1]
                ) <= 1))
        )
        .map((object) => ({
          bounds: object.bounds,
          required: object.type === 1,
          raster: object.type === 3
        })),
      ...units
        .filter((other) => other !== unit)
        .flatMap((other) => other.fragments)
        .filter((other) => other.pageNumber === fragment.pageNumber)
        .map((other) => {
          const box = fragmentBounds(other)
          return {
            bounds: [box.x, box.bottom, box.x + box.width, box.top],
            required: false
          }
        })
    ]
    for (const other of boundaries) {
      if (
        other.bounds[0] >= sourceRect.x + sourceRect.width ||
        other.bounds[2] <= sourceRect.x ||
        other.bounds[1] >= sourceRect.top ||
        other.bounds[3] <= sourceRect.bottom
      )
        continue
      // A tall glyph elsewhere on the line can raise the aggregate ink
      // box above a neighboring script without touching it. Admit only
      // the existing source-object tolerance, with every owned object
      // proven disjoint; generated ink must still fit the trimmed box.
      // A thin image rule may graze a font's top bound. Own the complete
      // source object as before, but fit new ink below the rule's outward
      // half-point paint pixel. Deeper crossings remain unsupported.
      const topRule =
        other.raster &&
        other.bounds[3] - other.bounds[1] <= 1 &&
        other.bounds[0] <= ink.left &&
        other.bounds[2] >= ink.right &&
        other.bounds[1] > ink.top - 0.5
      const trimTolerance =
          other.required &&
          selected.every(
            (object) =>
              object.bounds[0] >= other.bounds[2] ||
              object.bounds[2] <= other.bounds[0] ||
              object.bounds[1] >= other.bounds[3] ||
              object.bounds[3] <= other.bounds[1]
          )
            ? objectTolerance
            : -0.02,
        right = sourceRect.x + sourceRect.width,
        candidates = [
          ...(topRule || other.bounds[1] > ink.top - trimTolerance
            ? [
                {
                  ...sourceRect,
                  top: (topRule ? Math.floor(other.bounds[1] * 2) / 2 : other.bounds[1]) - 0.01
                }
              ]
            : []),
          ...(other.bounds[3] < ink.bottom + trimTolerance
            ? [{ ...sourceRect, bottom: other.bounds[3] + 0.01 }]
            : []),
          ...(other.bounds[0] > ink.right + 0.02
            ? [{ ...sourceRect, width: other.bounds[0] - 0.01 - sourceRect.x }]
            : []),
          ...(other.bounds[2] < ink.left - 0.02
            ? [
                {
                  ...sourceRect,
                  x: other.bounds[2] + 0.01,
                  width: right - other.bounds[2] - 0.01
                }
              ]
            : [])
        ].filter((candidate) => candidate.width > 0 && candidate.top > candidate.bottom)
      // Extraction boxes may overlap in whitespace. Reserve the neighbor's
      // box only when all owned ink stays inside; actual shared ink remains
      // subject to the strict global overlap guard below.
      if (!candidates.length && !other.required) continue
      check(candidates.length)
      candidates.sort((a, b) => b.width * (b.top - b.bottom) - a.width * (a.top - a.bottom))
      Object.assign(sourceRect, candidates[0])
      sourceRect.height = sourceRect.top - sourceRect.bottom
    }
  }
  return selected
}

export function measureSourceObjects({
  document,
  selected,
  unchanged,
  nativeFragment,
  pageEvidence,
  unit
}) {
  const { e, p } = document
  const { objects, page } = nativeFragment
  const { nativeFontName } = pageEvidence

  const sizes = new Map(),
    objectBaselines = new Map()
  let horizontalSource = true
  const metrics = e.alloc(24)
  try {
    for (const object of selected) {
      check(p.FPDFPageObj_GetMatrix(object.obj, metrics))
      const [a, b, c, d, x, y] = e.m.HEAPF32.slice(metrics / 4, metrics / 4 + 6)
      horizontalSource &&= a > 0 && d > 0 && Math.abs(b) < 0.000001 && Math.abs(c / d) <= 0.3
      const scale = Math.hypot(a, b)
      objectBaselines.set(object.i, (-b / scale) * x + (a / scale) * y)
      check(p.FPDFTextObj_GetFontSize(object.obj, metrics))
      sizes.set(object.i, e.m.HEAPF32[metrics / 4] * Math.hypot(a, b))
    }
  } finally {
    e.free(metrics)
  }
  // PDF.js may omit a painted solar subscript. Retain its native mass
  // when unsupported translation would remove the mark from the page.
  if (!unchanged && horizontalSource) {
    for (const mass of selected) {
      const solar = objects[mass.i + 1]
      if (solar?.type !== 1 || !/^\f *$/u.test(solar.text)) continue
      const massText = mass.text.trim(),
        point = sizes.get(mass.i),
        baseline = objectBaselines.get(mass.i),
        [left, bottom, right, top] = solar.bounds,
        width = right - left,
        massFont = nativeFontName(mass),
        terminal =
          mass === selected.at(-1) &&
          massText === 'M' &&
          / M\s*$/u.test(unit.source) &&
          /^(?:[A-Z]{6}\+)?CMMI10$/u.test(massFont) &&
          !selected.includes(solar),
        following = objects[mass.i + 2],
        compact = /^(?:[A-Z]{6}\+)?CMR8$/u.test(massFont),
        ratio =
          massText === 'm/M' &&
          /\bm\/M *\)/u.test(unit.source) &&
          /^(?:[A-Z]{6}\+)?CMMI10$/u.test(massFont) &&
          /^(?:[A-Z]{6}\+)?CMR10$/u.test(following ? nativeFontName(following) : ''),
        numeric =
          /(?:^| )\d+(?:\.\d+)? M$/u.test(massText) &&
          /\b\d+(?:\.\d+)? M *(?:[;,:.)]|stars?\b|\([A-Z][a-z]+ +(?:18|19|20)\d{2}\))/u.test(
            unit.source
          ) &&
          /^(?:[A-Z]{6}\+)?CMR(?:8|10)$/u.test(massFont),
        tail = following?.text ?? '',
        spacedTail = /^(?:stars?\b|\([A-Z][a-z]+ +(?:18|19|20)\d{2}\))/u.test(tail),
        followingGap = (following?.bounds[0] ?? right) - right,
        inline =
          (ratio || numeric) &&
          selected.includes(solar) &&
          selected.includes(following) &&
          (ratio ? tail === ')' : spacedTail || /^[;,:.)]/u.test(tail)) &&
          (ratio || nativeFontName(following) === massFont) &&
          Math.abs(objectBaselines.get(following.i) - baseline) < point * 0.03 &&
          (spacedTail
            ? solar.text.endsWith(' ') && followingGap > point * 0.32 && followingGap < point * 0.6
            : followingGap > 0 && followingGap < point * 0.25),
        solarFont = nativeFontName(solar)
      check(
        !(
          (terminal || inline) &&
          (compact ? /^(?:[A-Z]{6}\+)?CMSY6$/u : /^(?:[A-Z]{6}\+)?CMSY7$/u).test(solarFont) &&
          Math.abs(left - mass.bounds[2]) < point * (inline ? 0.15 : 0.08) &&
          bottom > baseline - point * 0.35 &&
          bottom < baseline - point * 0.1 &&
          width > point * 0.4 &&
          width < point * 0.65 &&
          Math.abs(top - bottom - width) < point * 0.08
        ),
        'unsupported-layout'
      )
    }
  }
  // Some fonts encode a small raised registration glyph in a much larger
  // em. Its ink, not that em, identifies the mark beside an unchanged brand.
  const registeredMarks = new Map(),
    ordinaryBodySize = Math.max(
      ...selected.filter((object) => object.text.trim() !== '®').map((o) => sizes.get(o.i))
    )
  if (horizontalSource && Number.isFinite(ordinaryBodySize)) {
    for (const object of selected.filter((o) => o.text.trim() === '®')) {
      const neighbors = selected.filter((other) => {
        const brand = other.text.trim().match(/[A-Za-z][A-Za-z0-9-]{1,39}$/u)?.[0],
          baseline = objectBaselines.get(other.i),
          point = sizes.get(other.i)
        if (!brand || Math.abs(point - ordinaryBodySize) >= 0.01) return false
        const label = brand + '®',
          occurrences = (text) => [...text.matchAll(new RegExp('(?<![A-Za-z0-9-])' + label, 'gu'))],
          from = occurrences(unit.source),
          to = occurrences(unit.translation)
        return (
          from.length > 0 &&
          from.length === to.length &&
          nativeMathSymbolText(object, nativeFontName(object)).trim() === '®' &&
          object.bounds[0] >= other.bounds[2] &&
          object.bounds[0] - other.bounds[2] <= point * 0.4 &&
          sizes.get(object.i) > point * 1.25 &&
          sizes.get(object.i) <= point * 2.5 &&
          object.bounds[1] >= baseline + point * 0.15 &&
          object.bounds[3] <= baseline + point * 1.05 &&
          object.bounds[3] - object.bounds[1] >= point * 0.2 &&
          object.bounds[3] - object.bounds[1] <= point * 0.65 &&
          object.bounds[2] - object.bounds[0] >= point * 0.2 &&
          object.bounds[2] - object.bounds[0] <= point * 0.7
        )
      })
      if (neighbors.length === 1) registeredMarks.set(object.i, neighbors[0])
    }
    if (registeredMarks.size) {
      const text = p.FPDFText_LoadPage(page),
        at = e.alloc(32),
        characters = new Map([...registeredMarks.keys()].map((index) => [index, []])),
        candidates = new Map(
          selected.filter((o) => registeredMarks.has(o.i)).map((o) => [o.obj, o])
        )
      check(text, 'source-mismatch')
      try {
        const count = p.FPDFText_CountChars(text)
        check(count >= 0 && count <= 100000, 'source-mismatch')
        for (let index = 0; index < count; index++) {
          const object = candidates.get(p.FPDFText_GetTextObject(text, index))
          if (!object) continue
          const code = p.FPDFText_GetUnicode(text, index),
            boxed = p.FPDFText_GetCharBox(text, index, at, at + 8, at + 16, at + 24),
            [left, right, bottom, top] = e.m.HEAPF64.slice(at / 8, at / 8 + 4)
          characters
            .get(object.i)
            .push(
              code === 174 &&
                boxed &&
                [left, bottom, right, top].every(
                  (value, i) =>
                    Number.isFinite(value) && Math.abs(value - object.bounds[i]) < 0.0001
                )
            )
        }
        for (const [index, glyphs] of characters)
          if (glyphs.length !== 1 || !glyphs[0]) registeredMarks.delete(index)
      } finally {
        e.free(at)
        p.FPDFText_ClosePage(text)
      }
    }
  }
  let bodySize = Math.max(
      ...selected.filter((o) => !registeredMarks.has(o.i)).map((o) => sizes.get(o.i))
    ),
    dropCap
  return { sizes, objectBaselines, horizontalSource, registeredMarks, bodySize, dropCap }
}

export function classifyInitial({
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
}) {
  const { sizes, horizontalSource, objectBaselines } = sourceMetrics
  const { p, e } = document
  const { page, objects, sourceRect, origin } = nativeFragment
  const { fragmentBounds } = planner
  const { units } = request

  const [capital, opening] = selected.filter((object) => object.text.trim()),
    numericInitial =
      /^[1-9]$/u.test(capital?.text.trim() ?? '') &&
      /^D\s+[a-z][A-Za-z]{2,}\b/u.test(opening?.text.trim() ?? ''),
    openingWord = numericInitial ? 'D' : opening?.text.trim().match(/^[a-z][A-Za-z]*/u)?.[0],
    openingSize = opening && sizes.get(opening.i)
  if (
    horizontalSource &&
    (/^[A-Z]$/u.test(capital?.text.trim() ?? '') || numericInitial) &&
    openingWord &&
    unit.source.trimStart().startsWith(capital.text.trim() + openingWord) &&
    sizes.get(capital.i) >= openingSize * 2 &&
    sizes.get(capital.i) <= openingSize * 5 &&
    selected.every((object) => object === capital || sizes.get(object.i) <= openingSize * 1.05)
  ) {
    const font = p.FPDFTextObj_GetFont(opening.obj),
      rows = []
    for (const object of selected) {
      if (
        object === capital ||
        !object.text.trim() ||
        p.FPDFTextObj_GetFont(object.obj) !== font ||
        Math.abs(sizes.get(object.i) - openingSize) >= 0.01
      )
        continue
      const baseline = objectBaselines.get(object.i)
      let row = rows.find((row) => Math.abs(row.baseline - baseline) < 0.02)
      if (!row) rows.push((row = { baseline, left: Infinity, top: -Infinity }))
      row.left = Math.min(row.left, object.bounds[0])
      row.top = Math.max(row.top, object.bounds[3])
    }
    rows.sort((left, right) => right.baseline - left.baseline)
    const replannedInitial =
      numericInitialProof?.page === page &&
      numericInitialProof.fragment === fragment &&
      numericInitialProof.capital === capital.obj &&
      numericInitialProof.font === font &&
      numericInitialProof.source === unit.source
    let numericReturn = replannedInitial ? rows[2] : undefined
    const next = unit.fragments[index + 1]
    if (numericInitial && rows.length === 2 && next?.pageNumber === fragment.pageNumber) {
      const box = fragmentBounds(next),
        intersects = (object) =>
          object.bounds[0] < box.x + box.width &&
          object.bounds[2] > box.x &&
          object.bounds[1] < box.top &&
          object.bounds[3] > box.bottom,
        contained = (object) =>
          object.bounds[0] >= box.x - 0.05 &&
          object.bounds[2] <= box.x + box.width + 0.05 &&
          object.bounds[1] >= box.bottom - 0.05 &&
          object.bounds[3] <= box.top + 0.05,
        text = objects.filter(
          (object) => object.type === 1 && object.text.trim() && intersects(object)
        ),
        complete = text.filter(contained)
      // The next complete owned fragment can overlap this initial's em box.
      // Only these already-selected native objects may cross its boundary.
      if (
        Math.abs(box.x - sourceRect.x) <= 0.5 &&
        Math.abs(box.x + box.width - sourceRect.x - sourceRect.width) <= openingSize * 0.25 &&
        box.top <= sourceRect.top &&
        box.bottom < sourceRect.bottom &&
        Array.isArray(next.items) &&
        next.items.length > 0 &&
        next.items.length <= 500 &&
        next.items.every(
          (item, at, items) =>
            Number.isSafeInteger(item.index) &&
            item.index >= 0 &&
            typeof item.text === 'string' &&
            (!at || item.index > items[at - 1].index)
        ) &&
        text.every((object) => contained(object) || selected.includes(object)) &&
        sourceMatches(
          next.items.map((item) => item.text).join(''),
          complete.map((object) => object.text).join(''),
          origin.verifiedHyphens(box)
        )
      ) {
        const candidates = readInitialCandidates(complete)
        if (
          candidates.length === complete.filter((object) => !selected.includes(object)).length &&
          candidates.length
        ) {
          const highest = Math.max(...candidates.map((candidate) => candidate.baseline)),
            first = candidates.filter((candidate) => Math.abs(candidate.baseline - highest) < 0.02)
          if (
            first.every(
              ({ object, size }) =>
                p.FPDFTextObj_GetFont(object.obj) === font && Math.abs(size - openingSize) < 0.01
            )
          )
            numericReturn = {
              baseline: highest,
              left: Math.min(...first.map(({ object }) => object.bounds[0])),
              top: Math.max(...first.map(({ object }) => object.bounds[3]))
            }
        }
      }
    }
    const insetCount = numericInitial ? 2 : 3,
      inset = rows.slice(0, insetCount),
      following = numericInitial ? numericReturn : rows[3]
    // A decorative initial spans indented lines of one native font.
    // A following owned line resumes below all capital ink. This
    // identifies a drop cap without reclassifying a heading or a formula.
    if (
      inset.length === insetCount &&
      following &&
      inset.every(
        (row, index) =>
          row.left >= capital.bounds[2] - 0.05 &&
          Math.abs(row.left - inset[0].left) <= openingSize * 0.2 &&
          (!index ||
            (inset[index - 1].baseline - row.baseline >= openingSize * 0.9 &&
              inset[index - 1].baseline - row.baseline <= openingSize * 1.6))
      ) &&
      capital.bounds[3] >= inset[0].baseline + openingSize * 0.4 &&
      capital.bounds[1] <= inset.at(-1).baseline + openingSize * 0.1 &&
      (!numericInitial ||
        (inset.at(-1).baseline - following.baseline >= openingSize * 0.9 &&
          inset.at(-1).baseline - following.baseline <= openingSize * 1.6)) &&
      following.top < capital.bounds[1] &&
      Math.abs(following.left - capital.bounds[0]) <= openingSize * 0.25
    ) {
      if (numericInitial && !replannedInitial) {
        // Replan this proven initial and its overlapping owned return fragment
        // once, so their shared native line is neither foreign ink nor counted twice.
        if (
          !numericInitialProof &&
          index === 0 &&
          Array.isArray(fragment.items) &&
          fragment.items.length > 0 &&
          fragment.items.length <= 500 &&
          next?.items?.length
        ) {
          const a = fragment.rect,
            b = next.rect,
            merged = {
              pageNumber: fragment.pageNumber,
              rect: {
                x: Math.min(a.x, b.x),
                y: Math.min(a.y, b.y),
                width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
                height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y)
              },
              items: [...fragment.items, ...next.items]
            },
            box = fragmentBounds(merged),
            overlaps = (bounds) =>
              bounds[0] < box.x + box.width &&
              bounds[2] > box.x &&
              bounds[1] < box.top &&
              bounds[3] > box.bottom,
            contained = (object) =>
              object.bounds[0] >= box.x - 0.05 &&
              object.bounds[2] <= box.x + box.width + 0.05 &&
              object.bounds[1] >= box.bottom - 0.05 &&
              object.bounds[3] <= box.top + 0.05,
            paint = objects.filter((object) => overlaps(object.bounds)),
            text = paint.filter((object) => object.type === 1 && object.text.trim())
          if (
            a.y + a.height > b.y &&
            merged.items.every(
              (item, at, items) =>
                Number.isSafeInteger(item.index) &&
                item.index >= 0 &&
                typeof item.text === 'string' &&
                (!at || item.index > items[at - 1].index)
            ) &&
            paint.every((object) => object.type === 1) &&
            text.every(contained) &&
            sourceMatches(
              merged.items.map((item) => item.text).join(''),
              text.map((object) => object.text).join(''),
              origin.verifiedHyphens(box)
            ) &&
            !units.some(
              (other) =>
                other !== originalUnit &&
                other.fragments.some((other) => {
                  if (other.pageNumber !== fragment.pageNumber) return false
                  const bounds = fragmentBounds(other)
                  return overlaps([bounds.x, bounds.bottom, bounds.x + bounds.width, bounds.top])
                })
            )
          )
            return {
              retriedRegions: planUnit(
                { ...unit, fragments: [merged, ...unit.fragments.slice(2)] },
                {
                  suppressedLinks,
                  originalUnit,
                  numericInitialProof: {
                    page,
                    fragment: merged,
                    capital: capital.obj,
                    font,
                    source: unit.source
                  }
                }
              )
            }
        }
      } else {
        dropCap = capital
        bodySize = openingSize
      }
    }
  }
  return { dropCap, bodySize }

  function readInitialCandidates(complete) {
    const metrics = e.alloc(24),
      candidates = []
    try {
      for (const object of complete.filter((object) => !selected.includes(object))) {
        if (!p.FPDFPageObj_GetMatrix(object.obj, metrics)) break
        const [a, b, c, d, , baseline] = e.m.HEAPF32.slice(metrics / 4, metrics / 4 + 6)
        if (
          a <= 0 ||
          a !== d ||
          b !== 0 ||
          c !== 0 ||
          !p.FPDFTextObj_GetFontSize(object.obj, metrics)
        )
          break
        candidates.push({ object, baseline, size: e.m.HEAPF32[metrics / 4] * a })
      }
    } finally {
      e.free(metrics)
    }
    return candidates
  }
}

export function matchRegionSource({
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
}) {
  const { sizes, horizontalSource, objectBaselines } = sourceMetrics
  const { nativeFontName } = pageEvidence
  const {
    rawLegacyRelations,
    negatedEqualities,
    expectsPlanckSymbol,
    unchangedTransposeIndices,
    latinAccents,
    latinText,
    accents
  } = nativeAccents
  const { zeroInkPositioningMarkers } = nativeFragment

  selected = selected.map((object) => {
    const literal = object.text.trim()
    const nonMember = literal === '<'
    const symbol = nonMember ? '∉' : literal === '6' ? '⩽' : literal === '>' ? '⩾' : ''
    const font = nonMember ? /^(?:[A-Z]{6}\+)?txsyc$/u : /^(?:[A-Z]{6}\+)?MSAM10$/u
    const [width, height] = nonMember ? [0.432, 0.717] : [0.611, 0.772]
    const point = sizes.get(object.i),
      [x0, y0, x1, y1] = object.bounds
    if (
      !symbol ||
      !fragment.items?.some(({ text }) => text === symbol) ||
      !font.test(nativeFontName(object)) ||
      !(point > 0) ||
      Math.abs((x1 - x0) / point - width) > 0.002 ||
      Math.abs((y1 - y0) / point - height) > 0.002
    )
      return object
    rawLegacyRelations.set(object.i, object.text)
    return { ...object, text: object.text.replace(literal, symbol) }
  })
  const matchingObjects = selected.map((native) => {
    const fontName = nativeFontName(native)
    const mathText =
      native.text.trim() === '6' && negatedEqualities.some(({ indices }) => indices[0] === native.i)
        ? '\u0338'
        : nativeMathSymbolText(native, fontName, expectsPlanckSymbol)
    // A numeric glyph name proves the reader's spelling, not the glyph's
    // meaning. Preserve the complete unit instead of repainting an alias.
    check(unchanged || !native.numericGlyphSource, 'unsupported-layout')
    const object = {
      ...native,
      text:
        native.numericGlyphSource ??
        (leadingObjectPrefixes.has(native.i)
          ? native.text.slice(leadingObjectPrefixes.get(native.i).length)
          : zeroInkPositioningMarkers.has(native.i)
            ? ''
            : unchangedTransposeIndices.includes(native.i)
              ? 'ᵀ'
              : latinAccents.some((accent) => accent.indices.includes(native.i))
                ? latinText.get(native.i)
                : mathText)
    }

    const accent = [...accents, ...fractions].find((candidate) =>
      candidate.indices.includes(object.i)
    )
    // Legacy math-symbol fonts can expose delimiter/relation slots as
    // ordinary Latin letters (e.g. TeX-matha's p/q/P/r). An unchanged
    // extracted spelling is not a semantic proof for repainting them.
    // Keep the complete source unit unless an existing native resolver
    // proves this whole object; ordinary prose/italic math fonts are exempt.
    check(
      unchanged ||
        accent ||
        nativeMathAlphabet(native, fontName) ||
        mathText !== native.text ||
        !/^(?:[A-Z]{6}\+)?(?:TeX-math[a-z]*|CMSY|CMEX)(?:5|6|7|8|9|10|12)$/u.test(fontName) ||
        !/[A-Za-z0-9]/u.test(native.text),
      'unsupported-layout'
    )
    return accent
      ? {
          ...object,
          text:
            object.i === (accent.textIndices ?? accent.indices)[0]
              ? (accent.sourceLabel ?? accent.label)
              : ''
        }
      : object
  })
  // The prime can straddle a decimal dot even when the native stream paints the dot first.
  let reorderedAngularDecimal = false
  if (
    !unchanged &&
    horizontalSource &&
    unit.fragments.length === 1 &&
    /^Fig(?:ure)?\.?\s+\d+\.\s/u.test(unit.source) &&
    unit.source.includes('′′.')
  ) {
    for (let i = 2; i < matchingObjects.length - 1; i++) {
      const [integer, decimal, prime, fraction] = matchingObjects.slice(i - 2, i + 2)
      const point = sizes.get(integer.i)
      if (
        !/\d$/u.test(integer.text) ||
        decimal.text !== '.' ||
        prime.text !== '′′' ||
        !/^\d/u.test(fraction.text) ||
        !/^(?:[A-Z]{6}\+)?CMSY(?:5|6|7|8|9|10|12)$/u.test(nativeFontName(prime)) ||
        sizes.get(prime.i) < point * 0.5 ||
        sizes.get(prime.i) >= point * 0.85 ||
        objectBaselines.get(prime.i) - objectBaselines.get(integer.i) <= point * 0.2 ||
        objectBaselines.get(prime.i) - objectBaselines.get(integer.i) >= point * 0.6 ||
        objectBaselines.get(integer.i) !== objectBaselines.get(decimal.i) ||
        objectBaselines.get(integer.i) !== objectBaselines.get(fraction.i) ||
        prime.bounds[0] < integer.bounds[2] ||
        prime.bounds[0] - integer.bounds[2] > point * 0.2 ||
        decimal.bounds[0] <= prime.bounds[0] ||
        decimal.bounds[2] >= prime.bounds[2] ||
        prime.bounds[2] >= fraction.bounds[0]
      )
        continue
      matchingObjects.splice(i - 1, 2, prime, decimal)
      reorderedAngularDecimal = true
    }
  }
  const occupiedSource = selected.map((object) => object.bounds)
  const sourceInk =
    horizontalSource && selected.length
      ? boundsBetween(
          [
            Math.min(...occupiedSource.map((box) => box[0])) - 0.01,
            Math.min(...occupiedSource.map((box) => box[1])) - 0.01
          ],
          [
            Math.max(...occupiedSource.map((box) => box[2])) + 0.01,
            Math.max(...occupiedSource.map((box) => box[3])) + 0.01
          ]
        )
      : undefined
  return { matchingObjects, reorderedAngularDecimal, occupiedSource, sourceInk, selected }
}

export function recordUnchangedRegion({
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
}) {
  const { snapshot, sourceRect, origin } = nativeFragment
  const { p, e } = document
  const { nestedActualTextSources } = pageEvidence

  // Read-only fragments may be part of a larger object or nested in a Form.
  // Verify the visible region without requiring ownership to delete it.
  const text = snapshot.readTextPage()
  check(text, 'source-mismatch')
  let at
  try {
    const args = [
      text,
      sourceRect.x,
      sourceRect.top,
      sourceRect.x + sourceRect.width,
      sourceRect.bottom
    ]
    const count = p.FPDFText_GetBoundedText(...args, 0, 0)
    check(Number.isInteger(count) && count > 0 && count <= 100000, 'source-mismatch')
    at = e.alloc((count + 1) * 2)
    check(p.FPDFText_GetBoundedText(...args, at, count + 1) === count + 1, 'source-mismatch')
    const boundedSource = Buffer.from(e.m.HEAPU8.slice(at, at + count * 2)).toString('utf16le'),
      nested = (nestedActualTextSources.get(fragment.pageNumber) ?? []).filter(
        (object) =>
          object.bounds[0] >= sourceRect.x - 0.05 &&
          object.bounds[2] <= sourceRect.x + sourceRect.width + 0.05 &&
          object.bounds[1] >= sourceRect.bottom - 0.05 &&
          object.bounds[3] <= sourceRect.top + 0.05
      )
    regions.push({
      fragment,
      rect: sourceRect,
      source: boundedSource,
      // Require the entire bounded native spelling before substituting
      // independently verified marks; no partial/neighbor text is omitted.
      nestedSource:
        !selected.length &&
        nested.length &&
        sourceMatches(boundedSource, nested.map((object) => object.original).join(''))
          ? nested.map((object) => object.text).join('')
          : undefined,
      objectSource: matchingObjects.map((o) => o.text).join(''),
      sourceObjects: matchingObjects,
      containedSource: matchingObjects
        .filter(
          (o) =>
            o.bounds[0] >= sourceRect.x - objectTolerance &&
            o.bounds[2] <= sourceRect.x + sourceRect.width + objectTolerance &&
            o.bounds[3] <= sourceRect.top + 0.05 &&
            o.bounds[1] >= sourceRect.bottom - 0.05
        )
        .map((o) => o.text)
        .join(''),
      objectIndices: selected.map((o) => o.i),
      collisionRect:
        // Each read-only fragment still participates in the aggregate source
        // proof below; an exact complete native run also proves its ink bounds.
        sourceMatches(
          unit.fragments.length === 1
            ? unit.source
            : Buffer.from(e.m.HEAPU8.slice(at, at + count * 2)).toString('utf16le'),
          matchingObjects.map((o) => o.text).join(''),
          origin.verifiedHyphens(sourceRect)
        )
          ? sourceInk
          : undefined,
      unchanged
    })
  } finally {
    if (at) e.free(at)
  }
}
