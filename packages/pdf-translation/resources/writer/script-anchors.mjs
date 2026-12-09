// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { nativeMathSymbolText, nativeMathAlphabet } from '../math-symbols.mjs'
import {
  resolveExplicitScriptIndices,
  resolveExplicitPowerIndices,
  resolveOrdinalSuffixIndices,
  resolveExplicitTransposeIndices,
  resolveNestedScriptGroups,
  resolveScientificScriptSpans
} from '../scientific-scripts.mjs'
import { check, inlineTargetOffset } from './shared.mjs'

export function attachScriptAnchors({
  selected,
  region,
  sourceMetrics,
  offsets,
  pageEvidence,
  unit,
  bodyBaselines,
  bodySize
}) {
  const { objectBaselines, sizes } = sourceMetrics
  const { nativeFontName } = pageEvidence

  const markers = selected
    .filter((o) => !region.anchors.some((a) => a.indices.includes(o.i)))
    .map((o) => {
      const baseline = objectBaselines.get(o.i),
        sourceOffset = offsets.get(o.i),
        nativeLabel = nativeMathSymbolText(o, nativeFontName(o)).trim(),
        spelling = unit.source.slice(sourceOffset, sourceOffset + nativeLabel.length),
        // PDFium and PDF.js can use different same-width mu spellings.
        nativeAlias =
          Number.isSafeInteger(sourceOffset) &&
          sourceOffset >= 0 &&
          spelling.length === nativeLabel.length &&
          spelling !== nativeLabel &&
          spelling.replaceAll('µ', 'μ') === nativeLabel.replaceAll('µ', 'μ')
      const closest = bodyBaselines.reduce(
        (nearest, y) => (Math.abs(y - baseline) < Math.abs(nearest - baseline) ? y : nearest),
        bodyBaselines[0]
      )
      return {
        sourceOffset,
        label: nativeAlias ? spelling : nativeLabel,
        nativeAlias,
        fontName: nativeFontName(o),
        baseline,
        scale: sizes.get(o.i) / bodySize,
        rise: baseline - closest,
        bounds: [...o.bounds],
        sourceIndices: [o.i]
      }
    })
  region.nativeScriptMarkers = markers
  // A legacy font may expose the painted dash of a linked numeric range
  // as a letter. Move the original thin glyph, not a newly typeset letter.
  for (const marker of markers) {
    if (marker.label !== 'e') continue
    const [left, bottom, right, top] = marker.bounds,
      h = top - bottom,
      w = right - left,
      point = sizes.get(marker.sourceIndices[0])
    if (!(point > 0 && h > 0 && h < point * 0.13 && w > h * 5 && w < point * 1.5)) continue
    const lo = region.anchors.find(
        (a) =>
          a.annotation?.internalDestination &&
          a.sourceOffset + a.label.length === marker.sourceOffset &&
          /^\d{1,4}$/u.test(a.label)
      ),
      hi = region.anchors.find(
        (a) =>
          a.annotation?.internalDestination &&
          a.sourceOffset === marker.sourceOffset + 1 &&
          /^\d{1,4}$/u.test(a.label)
      )
    if (
      !lo ||
      !hi ||
      Number(lo.label) >= Number(hi.label) ||
      hi.targetOffset !== lo.targetOffset + lo.label.length + 1 ||
      lo.link.right > left + 0.1 ||
      hi.link.left < right - 0.1 ||
      Math.abs(lo.link.bottom - hi.link.bottom) > 0.1 ||
      bottom < Math.max(lo.link.bottom, hi.link.bottom) ||
      top > Math.min(lo.link.top, hi.link.top)
    )
      continue
    const range = `[${lo.label}e${hi.label}]`
    if (
      !unit.source.startsWith(range, lo.sourceOffset - 1) ||
      !unit.translation.startsWith(range, lo.targetOffset - 1) ||
      unit.source.split(range).length !== 2 ||
      unit.translation.split(range).length !== 2
    )
      continue
    region.anchors.push({
      indices: marker.sourceIndices,
      sourceOffset: marker.sourceOffset,
      targetOffset: hi.targetOffset - 1,
      label: marker.label,
      needsInlineReflow: true,
      baseline: marker.baseline,
      link: { left, bottom, right, top }
    })
  }
  region.nativeScriptBodySize = bodySize
  // Geometry-proven exponents are explicit in the admitted source (10⁵).
  // A translation may spell out the equivalent count, so those glyphs can
  // be replaced with the prose rather than requiring an unchanged "5".
  const explicitPowers = new Set(
    markers
      .filter((marker) => {
        const raised = unit.source.slice(
          marker.sourceOffset,
          marker.sourceOffset + marker.label.length
        )
        return (
          marker.scale < 0.9 &&
          marker.rise > bodySize * 0.2 &&
          /^[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2}$/u.test(raised) &&
          raised.normalize('NFKC') === marker.label &&
          /\d\s*[×·]\s*10$/u.test(unit.source.slice(0, marker.sourceOffset))
        )
      })
      .flatMap((marker) => marker.sourceIndices)
  )
  const explicitScripts = new Set(
    resolveExplicitScriptIndices(unit.source, unit.translation, markers, bodySize)
  )
  for (const index of explicitScripts) explicitPowers.add(index)
  const powerIndices = new Set(
    resolveExplicitPowerIndices(unit.source, unit.translation, markers, bodySize)
  )
  const powers = (text) => [
    ...text.matchAll(
      /(?<![A-Za-z\p{Script=Greek}\d])\d{1,4}(⁻[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2})(?![A-Za-z\p{Script=Greek}\d⁻⁰¹²³⁴⁵⁶⁷⁸⁹])/gu
    )
  ]
  for (const power of powers(unit.source)) {
    const from = powers(unit.source).filter((match) => match[0] === power[0]),
      to = powers(unit.translation).filter((match) => match[0] === power[0]),
      start = power.index + power[0].length - power[1].length,
      bases = markers.filter(
        (marker) =>
          marker.sourceOffset <= power.index &&
          marker.sourceOffset + marker.label.length === start &&
          marker.scale >= 0.9 &&
          Math.abs(marker.rise) < 0.01 &&
          unit.source.slice(marker.sourceOffset, start) === marker.label
      ),
      base = bases[0],
      parts = markers.filter(
        (marker) =>
          marker.sourceOffset >= start && marker.sourceOffset < power.index + power[0].length
      )
    if (
      bases.length !== 1 ||
      !parts.length ||
      from.length !== to.length ||
      !parts.every((marker) => marker.sourceIndices.every((i) => powerIndices.has(i)))
    )
      continue
    // The decimal base can end a fully owned prose object. Its body text
    // is regenerated; retain only the complete, geometry-proven exponent
    // beside that generated base, without copying the shared prose run.
    const scriptOnly = base.sourceOffset < power.index,
      indices = (scriptOnly ? parts : [base, ...parts]).flatMap((marker) => marker.sourceIndices),
      objects = selected.filter((object) => indices.includes(object.i)),
      target = to[from.findIndex((match) => match.index === power.index)]
    region.anchors.push({
      mathGroup: true,
      indices,
      sourceOffset: scriptOnly ? start : power.index,
      targetOffset: target.index + (scriptOnly ? power[0].length - power[1].length : 0),
      label: scriptOnly ? power[1] : power[0],
      needsInlineReflow: scriptOnly,
      baseline: objectBaselines.get(base.sourceIndices[0]),
      link: {
        left: Math.min(...objects.map((object) => object.bounds[0])),
        bottom: Math.min(...objects.map((object) => object.bounds[1])),
        right: Math.max(...objects.map((object) => object.bounds[2])),
        top: Math.max(...objects.map((object) => object.bounds[3]))
      }
    })
    for (const i of indices) powerIndices.delete(i)
  }
  for (const index of powerIndices) explicitPowers.add(index)
  if (unit.translation !== unit.source)
    for (const index of resolveOrdinalSuffixIndices(unit.source, markers, bodySize))
      explicitPowers.add(index)
  for (const index of resolveExplicitTransposeIndices(unit.source, unit.translation, markers))
    explicitPowers.add(index)
  for (const group of resolveNestedScriptGroups(unit.source, unit.translation, markers)) {
    const objects = selected.filter((object) => group.sourceIndices.includes(object.i))
    region.anchors.push({
      mathGroup: true,
      indices: group.sourceIndices,
      sourceOffset: group.sourceOffset,
      targetOffset: group.targetOffset,
      label: group.label,
      sourceLabel: group.sourceLabel,
      baseline: objectBaselines.get(group.baselineIndex ?? group.sourceIndices[0]),
      needsInlineReflow: group.needsInlineReflow,
      link: {
        left: Math.min(...objects.map((object) => object.bounds[0])),
        bottom: Math.min(...objects.map((object) => object.bounds[1])),
        right: Math.max(...objects.map((object) => object.bounds[2])),
        top: Math.max(...objects.map((object) => object.bounds[3]))
      }
    })
  }
  attachScriptGroups({
    sourceMetrics,
    selected,
    offsets,
    unit,
    bodySize,
    region,
    markers,
    explicitScripts,
    explicitPowers
  })
  // Translated academic degrees no longer share the source's identifier
  // (PhD2). Map the complete author-footnote sequence only when native
  // geometry proves every marker and the target keeps every label in order.
  const authorFootnotes = markers.filter(
    (marker) =>
      marker.scale < 0.9 &&
      marker.rise > bodySize * 0.2 &&
      /^\d{1,2}[*†‡]?$/u.test(marker.label) &&
      /\b(?:MM|MD|PhD|MSc|BSc)$/u.test(unit.source.slice(0, marker.sourceOffset))
  )
  const translatedFootnotes = [...unit.translation.matchAll(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+[*†‡]?/gu)]
  if (
    authorFootnotes.length >= 2 &&
    authorFootnotes.length === translatedFootnotes.length &&
    authorFootnotes.every(
      (marker, index) => translatedFootnotes[index][0].normalize('NFKC') === marker.label
    )
  ) {
    for (const [index, marker] of authorFootnotes.entries()) {
      if (region.anchors.some((anchor) => anchor.indices.includes(marker.sourceIndices[0])))
        continue
      const object = selected.find((value) => value.i === marker.sourceIndices[0])
      region.anchors.push({
        link: {
          left: object.bounds[0],
          bottom: object.bounds[1],
          right: object.bounds[2],
          top: object.bounds[3]
        },
        indices: marker.sourceIndices,
        sourceOffset: marker.sourceOffset,
        targetOffset: translatedFootnotes[index].index,
        label: translatedFootnotes[index][0]
      })
    }
  }
  return { markers, explicitPowers, explicitScripts }
}

function attachScriptGroups({
  sourceMetrics,
  selected,
  offsets,
  unit,
  bodySize,
  region,
  markers,
  explicitScripts,
  explicitPowers
}) {
  const { horizontalSource, sizes, objectBaselines } = sourceMetrics

  // Two successive lowered levels cannot be represented by the flat
  // generated-script fallback. Keep the source unless a native group owns
  // the complete chain, including objects already claimed by an anchor.
  if (horizontalSource)
    for (let index = 0; index + 2 < selected.length; index++) {
      const chain = selected.slice(index, index + 3),
        [base, lower, inner] = chain,
        labels = chain.map((object) => object.text.trim()),
        start = offsets.get(base.i),
        label = labels.join(''),
        points = chain.map((object) => sizes.get(object.i)),
        baselines = chain.map((object) => objectBaselines.get(object.i)),
        boundary = /[\p{Script=Latin}\p{Script=Greek}\p{N}\p{M}_′″‴'<>≤≥\u{1d400}-\u{1d7ff}]/u
      if (
        !/^[A-Za-z\p{Script=Greek}]$/u.test(labels[0]) ||
        !/^[A-Za-z\p{Script=Greek}\d]$/u.test(labels[1]) ||
        !/^[<>≤≥]?[A-Za-z\p{Script=Greek}\d]$/u.test(labels[2]) ||
        !Number.isInteger(start) ||
        start < 0 ||
        offsets.get(lower.i) !== start + labels[0].length ||
        offsets.get(inner.i) !== start + labels[0].length + labels[1].length ||
        unit.source.slice(start, start + label.length) !== label ||
        boundary.test([...unit.source.slice(0, start)].at(-1) ?? '') ||
        boundary.test([...unit.source.slice(start + label.length)][0] ?? '') ||
        lower.i !== base.i + 1 ||
        inner.i !== lower.i + 1 ||
        ![...points, ...baselines].every(Number.isFinite) ||
        points[0] < bodySize * 0.9 ||
        points[0] > bodySize * 1.1 ||
        !chain.every(
          (object) =>
            object.bounds.length === 4 &&
            object.bounds.every(Number.isFinite) &&
            object.bounds[0] < object.bounds[2] &&
            object.bounds[1] < object.bounds[3]
        ) ||
        ![1, 2].every((part) => {
          const previous = chain[part - 1],
            current = chain[part],
            drop = baselines[part - 1] - baselines[part],
            point = points[part - 1]
          return (
            points[part] >= point * 0.5 &&
            points[part] < point * 0.85 &&
            drop >= point * 0.05 &&
            drop <= point * 0.35 &&
            current.bounds[0] > previous.bounds[0] &&
            current.bounds[0] >= previous.bounds[2] - point * 0.2 &&
            current.bounds[0] <= previous.bounds[2] + point * 0.3 &&
            current.bounds[3] > previous.bounds[1]
          )
        })
      )
        continue
      check(
        region.anchors.some(
          (anchor) =>
            anchor.mathGroup &&
            !anchor.generated &&
            chain.every((object) => anchor.indices.includes(object.i))
        ),
        'unsupported-layout'
      )
    }
  // A proven paired native stack must not degrade to flat prose when
  // the target changes its token or occurrence count.
  for (const group of resolveNestedScriptGroups(unit.source, unit.source, markers)) {
    // The same paired math atom can appear as pᵢ^ε in the translation.
    // Only use the explicit spelling when the existing native stack
    // proof identifies both original script levels.
    if (/^[A-Za-z]\p{Script=Greek}i$/u.test(group.label)) {
      const [base, upper, lower] = group.sourceIndices.map((index) =>
        markers.find((marker) => marker.sourceIndices.includes(index))
      )
      if (base?.sourceIndices[0] === group.baselineIndex && upper?.rise > 0 && lower?.rise < 0) {
        const pattern = new RegExp(
          '(?<![A-Za-z\\p{Script=Greek}\\p{N}_])' +
            base.label +
            'ᵢ' +
            '\\^(?:' +
            upper.label +
            '|\\(' +
            upper.label +
            '\\))' +
            '(?![A-Za-z\\p{Script=Greek}\\p{N}_^])',
          'gu'
        )
        if (
          unit.source.split(group.label).length === 2 &&
          [...unit.translation.matchAll(pattern)].length === 1
        )
          for (const index of [upper.sourceIndices[0], lower.sourceIndices[0]]) {
            explicitScripts.add(index)
            explicitPowers.add(index)
          }
      }
    }
    const scripts = group.sourceIndices.filter((index) => index !== group.baselineIndex)
    if (scripts.length && scripts.every((index) => explicitScripts.has(index))) continue
    if (
      group.scriptOnly ||
      group.indexedProduct ||
      group.nativeScriptGroup ||
      (group.baselineIndex === group.sourceIndices[0] &&
        ((group.sourceIndices.length === 3 &&
          /^[A-Za-z\p{Script=Greek}][A-Za-z\p{Script=Greek}\d]{2,7}$/u.test(group.label)) ||
          (group.sourceIndices.length === 2 &&
            /^[A-Za-z\p{Script=Greek}][+−]$/u.test(group.label))))
    )
      check(
        region.anchors.some(
          (anchor) =>
            anchor.mathGroup &&
            !anchor.generated &&
            anchor.sourceOffset === group.sourceOffset &&
            anchor.indices.length === group.sourceIndices.length &&
            group.sourceIndices.every((index) => anchor.indices.includes(index))
        ),
        'unsupported-layout'
      )
  }
  for (const span of resolveScientificScriptSpans(
    unit.source,
    unit.translation,
    markers.filter(
      (marker) =>
        !region.anchors.some((anchor) =>
          marker.sourceIndices.some((index) => anchor.indices.includes(index))
        )
    )
  )) {
    const original = selected.find((o) => o.i === span.sourceIndices[0])
    region.anchors.push({
      generated: true,
      scale: span.scale,
      scriptRise: span.rise,
      link: {
        left: original.bounds[0],
        bottom: original.bounds[1],
        right: original.bounds[2],
        top: original.bounds[3]
      },
      indices: span.sourceIndices,
      sourceOffset: span.sourceOffsets[0],
      targetOffset: span.start,
      label: unit.translation.slice(span.start, span.end),
      baseline: objectBaselines.get(original.i),
      movable: true
    })
  }
  // A newly recognized compound index must keep its complete exact token.
  for (const span of resolveScientificScriptSpans(
    unit.source,
    unit.source,
    markers.filter(
      (marker) =>
        !region.anchors.some(
          (anchor) =>
            anchor.mathGroup && marker.sourceIndices.some((index) => anchor.indices.includes(index))
        )
    )
  )) {
    const label = unit.source.slice(span.start, span.end)
    if (!label.includes(':') && !/^\([^()]*,[^()]*\)$/u.test(label)) continue
    check(
      region.anchors.some(
        (anchor) =>
          anchor.generated &&
          anchor.label === label &&
          anchor.indices.length === span.sourceIndices.length &&
          span.sourceIndices.every((index) => anchor.indices.includes(index))
      )
    )
  }
  // A reconciled native script must acquire script typography or retain
  // its source paragraph; an unmatched alias must never become flat prose.
  for (const marker of markers)
    if (
      marker.nativeAlias &&
      marker.scale >= 0.5 &&
      marker.scale < 0.85 &&
      Math.abs(marker.rise) > bodySize * 0.08 &&
      Math.abs(marker.rise) < bodySize * 0.6
    )
      check(
        region.anchors.some(
          (anchor) =>
            marker.sourceIndices.every((index) => anchor.indices.includes(index)) &&
            ((anchor.mathGroup && !anchor.generated) ||
              (anchor.generated && anchor.movable && Number.isFinite(anchor.scriptRise)))
        ),
        'unsupported-layout'
      )
}

export function attachAngularSymbols({
  sourceMetrics,
  unit,
  selected,
  offsets,
  bodySize,
  region,
  markers,
  reorderedAngularDecimal
}) {
  const { horizontalSource, objectBaselines, sizes } = sourceMetrics

  // Some geometry PDFs typeset degrees as a raised lowercase o.
  // Prove the attached native glyphs and exact target magnitudes before reflow.
  const replacedLegacyDegrees = new Set()
  if (
    horizontalSource &&
    unit.fragments.length === 1 &&
    /∠[A-Z][A-Z0-9]*\s*=\s*\d{1,3}o\b/u.test(unit.source)
  ) {
    const angles = (text) => [
      ...text.matchAll(/(?<![\p{L}\p{N}.])([0-9]{1,3})([o°])(?![\p{L}\p{N}])/gu)
    ]
    const from = angles(unit.source),
      to = angles(unit.translation)
    if (
      from.length === to.length &&
      from.every((value, i) => value[1] === to[i][1] && value[2] === 'o')
    ) {
      const degrees = from.map((value) => {
        const offset = value.index + value[1].length,
          i = selected.findIndex((object) => offsets.get(object.i) === offset),
          letter = selected[i],
          number = selected[i - 1],
          rise = objectBaselines.get(letter?.i) - objectBaselines.get(number?.i)
        if (
          letter?.text.trim() !== 'o' ||
          !number ||
          number.i + 1 !== letter.i ||
          !number.text.trimEnd().endsWith(value[1]) ||
          offsets.get(number.i) + number.text.trimEnd().length !== offset ||
          sizes.get(number.i) < bodySize * 0.9 ||
          sizes.get(letter.i) < bodySize * 0.5 ||
          sizes.get(letter.i) >= bodySize * 0.8 ||
          !(rise > bodySize * 0.25 && rise < bodySize * 0.45) ||
          letter.bounds[0] < number.bounds[2] - 0.01 ||
          letter.bounds[0] - number.bounds[2] >= bodySize * 0.12 ||
          region.anchors.some((anchor) => anchor.indices.includes(letter.i))
        )
          return
        return { letter, offset, rise }
      })
      if (degrees.every(Boolean))
        for (const [i, { letter, offset, rise }] of degrees.entries()) {
          if (to[i][2] === '°') {
            replacedLegacyDegrees.add(letter.i)
            continue
          }
          const [left, bottom, right, top] = letter.bounds
          region.anchors.push({
            indices: [letter.i],
            sourceOffset: offset,
            targetOffset: to[i].index + to[i][1].length,
            label: 'o',
            needsInlineReflow: true,
            scriptRise: rise,
            link: { left, bottom, right, top }
          })
        }
    }
  }
  // Keep the original raised prime glyphs only with proven angular quantities.
  if (horizontalSource && unit.source.includes('′')) {
    const pairs = (text) => [
        ...text.matchAll(/(?<![A-Za-z\p{N}.,′])(\d{1,4})(′{1,2})\s*×\s*(\d{1,4})\2(?![\p{N}′])/gu)
      ],
      decimals = (text) => [
        ...text.matchAll(/(?<![A-Za-z\p{N}.,′])(\d{1,4}\.\d{1,4})′′(?![\p{N}′])/gu)
      ],
      from = pairs(unit.source),
      to = pairs(unit.translation),
      [source] = from,
      [target] = to,
      paired =
        from.length === 1 &&
        to.length === 1 &&
        source[1] === target[1] &&
        source[2] === target[2] &&
        source[3] === target[3],
      singleAngles = (text) => [
        ...text.matchAll(/(?<![A-Za-z\p{N}.,′])(\d{1,4}(?:\.\d{1,4})?)′′(?![\p{N}′])/gu)
      ],
      singleSource = !from.length && singleAngles(unit.source),
      singleTarget = !to.length && singleAngles(unit.translation),
      single =
        singleSource?.length === 1 &&
        singleTarget?.length === 1 &&
        singleSource[0][1] === singleTarget[0][1] &&
        /\b(?:distance|separation) (?:of |is )?(?:less than |more than |about )?$/u.test(
          unit.source.slice(0, singleSource[0].index)
        )
    if (paired || single) {
      const offsetsInPair = (match) => [
          match.index + match[1].length,
          match.index + match[0].length - match[2].length
        ],
        offset = (match) => match.index + match[1].length,
        values = paired ? [source[1], source[3]] : [singleSource[0][1]],
        suffixes = paired ? [source[2], source[2]] : ['′′'],
        sourceOffsets = paired ? offsetsInPair(source) : [offset(singleSource[0])],
        targetOffsets = paired ? offsetsInPair(target) : [offset(singleTarget[0])],
        sourceDecimals = decimals(unit.source),
        targetDecimals = decimals(unit.translation)
      if (
        paired &&
        sourceDecimals.length === 1 &&
        targetDecimals.length === 1 &&
        sourceDecimals[0][1] === targetDecimals[0][1]
      ) {
        const [decimal] = sourceDecimals,
          [translatedDecimal] = targetDecimals
        values.push(decimal[1])
        suffixes.push('′′')
        sourceOffsets.push(decimal.index + decimal[1].length)
        targetOffsets.push(translatedDecimal.index + translatedDecimal[1].length)
      }
      const primes = sourceOffsets.map((offset, index) => {
          const prime = markers.find((marker) => marker.sourceOffset === offset)
          if (
            !prime ||
            prime.label !== suffixes[index] ||
            !/^(?:[A-Z]{6}\+)?CMSY(?:5|6|7|8|9|10|12)$/u.test(prime.fontName) ||
            prime.scale < 0.5 ||
            prime.scale >= 0.85 ||
            prime.rise <= bodySize * 0.2 ||
            prime.rise >= bodySize * 0.6 ||
            region.anchors.some((anchor) => anchor.indices.includes(prime.sourceIndices[0]))
          )
            return
          const number = selected.find((object) => object.i === prime.sourceIndices[0] - 1)
          if (
            number &&
            sizes.get(number.i) >= bodySize * 0.9 &&
            offsets.get(number.i) + number.text.trim().length === offset &&
            number.text.trimEnd().endsWith(values[index]) &&
            Math.abs(objectBaselines.get(number.i) - (prime.baseline - prime.rise)) < 0.01 &&
            prime.bounds[0] >= number.bounds[2] - bodySize * 0.1 &&
            prime.bounds[0] <= number.bounds[2] + bodySize * 0.2
          )
            return prime
        }),
        [first, second] = primes
      if (
        first &&
        (single ||
          (second &&
            first.fontName === second.fontName &&
            first.bounds[2] < second.bounds[0] &&
            Math.abs(first.baseline - second.baseline) < 0.01 &&
            Math.abs(first.rise - second.rise) < 0.01))
      )
        for (const [index, prime] of primes.entries()) {
          if (!prime) continue
          const [left, bottom, right, top] = prime.bounds
          region.anchors.push({
            indices: prime.sourceIndices,
            sourceOffset: sourceOffsets[index],
            targetOffset: targetOffsets[index],
            label: prime.label,
            needsInlineReflow: true,
            scriptRise: prime.rise,
            link: { left, bottom, right, top }
          })
        }
    }
  }
  // Every original magnitude and its native suffix must survive in the same order.
  if (reorderedAngularDecimal) {
    const angular = (text) => [
      ...text.matchAll(
        /(?<![A-Za-z\p{N}.,′])(\d{1,4}(?:\.\d{1,4})?)′′(?:\.\s*\d{1,4})?(?![\p{N}′])/gu
      )
    ]
    const sourceAngles = angular(unit.source),
      targetAngles = angular(unit.translation)
    const full = (matches) => matches.map(([text]) => text.replace(/\s/gu, '')).join('\0')
    check(sourceAngles.length >= 2 && full(sourceAngles) === full(targetAngles))
    const angularAnchors = []
    for (const [index, match] of sourceAngles.entries()) {
      const sourceOffset = match.index + match[1].length,
        targetOffset = targetAngles[index].index + targetAngles[index][1].length,
        prime = markers.find((marker) => marker.sourceOffset === sourceOffset)
      if (
        !prime ||
        prime.label !== '′′' ||
        !/^(?:[A-Z]{6}\+)?CMSY(?:5|6|7|8|9|10|12)$/u.test(prime.fontName) ||
        prime.scale < 0.5 ||
        prime.scale >= 0.85 ||
        prime.rise <= bodySize * 0.2 ||
        prime.rise >= bodySize * 0.6 ||
        region.anchors.some((anchor) => anchor.indices.includes(prime.sourceIndices[0]))
      )
        break
      let number = selected.find((object) => object.i === prime.sourceIndices[0] - 1)
      if (number?.text === '.' && /^\d+′′\./u.test(match[0]))
        number = selected.find((object) => object.i === prime.sourceIndices[0] - 2)
      if (
        !number ||
        !number.text.trimEnd().endsWith(match[1].split('.').at(-1)) ||
        offsets.get(number.i) + number.text.trim().length !== sourceOffset ||
        sizes.get(number.i) < bodySize * 0.9 ||
        Math.abs(objectBaselines.get(number.i) - (prime.baseline - prime.rise)) >= 0.01 ||
        prime.bounds[0] < number.bounds[2] - bodySize * 0.1 ||
        prime.bounds[0] > number.bounds[2] + bodySize * 0.2
      )
        break
      const [left, bottom, right, top] = prime.bounds
      angularAnchors.push({
        indices: prime.sourceIndices,
        sourceOffset,
        targetOffset,
        label: prime.label,
        needsInlineReflow: true,
        scriptRise: prime.rise,
        link: { left, bottom, right, top }
      })
    }
    check(angularAnchors.length === sourceAngles.length)
    region.anchors.push(...angularAnchors)
  }
  return replacedLegacyDegrees
}

export function attachNativeSymbols({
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
}) {
  const { nativeFontName } = pageEvidence
  const { face } = fontSet
  const { registeredMarks, sizes } = sourceMetrics

  let privateSymbolOrderMatches, ketOrderMatches
  for (const object of selected) {
    // Repaint a proved explicit script as one expression. Retaining an
    // individual native sign can reintroduce a break inside it.
    if (explicitScripts.has(object.i)) continue
    const label = object.text.trim(),
      sourceOffset = offsets.get(object.i),
      marker = markers.find((value) => value.sourceIndices.includes(object.i)),
      nativeAlphabet = nativeMathAlphabet(object, nativeFontName(object)),
      // An owned math-font run may include an ellipsis/comma with its
      // letter. Keep the complete run only with exact target identity.
      mathematicalRun =
        /^[ℑℜ]$/u.test(label) ||
        (/^[\u{1D400}-\u{1D7CB}\d., ()]+$/u.test(label) && /[\u{1D400}-\u{1D7CB}]/u.test(label)),
      loweredIndexOperator =
        /^[+−-](?:\d{1,2})?$/u.test(label) &&
        marker?.scale > 0.6 &&
        marker.scale < 0.9 &&
        marker.rise < -bodySize * 0.08 &&
        marker.rise > -bodySize * 0.4 &&
        /[\u{1D400}-\u{1D7CB}]$/u.test(unit.source.slice(0, sourceOffset)) &&
        /^(?:\d{1,2}|[\u{1D400}-\u{1D7CB}])/u.test(unit.source.slice(sourceOffset + 1)),
      // Legacy CMSY encodings can expose relation glyphs as control codes.
      // Preserve the complete, owned native object only with exact target
      // identity; never delete the control or guess its Unicode meaning.
      nativeEncodedSymbol =
        /^(?:[A-Z]{6}\+)?CMSY(?:5|6|7|8|9|10|12)$/u.test(nativeFontName(object)) &&
        /[^\P{Cc}\s]/u.test(label) &&
        /^[\p{Sm}\p{Cc}\s]+$/u.test(label) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1],
      // Windows Symbol private-use codes keep their existing painter and
      // encoding when the complete source object and target order agree.
      nativePrivateSymbol =
        /^(?:[A-Z]{6}\+)?SymbolMT$/u.test(nativeFontName(object)) &&
        /^[\uf020-\uf0ff]+$/u.test(label) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1],
      // Some CMSY objects paint the slash and its relation together.
      // Keep that complete native run only; a detached combining mark
      // or a reordered target is not a rendering substitute.
      nativeNegatedRelation =
        /^(?:[A-Z]{6}\+)?CMSY(?:5|6|7|8|9|10|12)$/u.test(nativeFontName(object)) &&
        /^\u0338[∼∈]$/u.test(label) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1],
      // CMMI10 can expose a standalone rho glyph as a combining code point.
      // Keep its original painter when the same function call survives.
      legacyRhoArgument =
        label === '\u033a' &&
        sourceOffset !== undefined &&
        /^(?:[A-Z]{6}\+)?CMMI10$/u.test(nativeFontName(object)) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1] &&
        !/[\p{L}\p{N}\p{M}]/u.test(unit.source[sourceOffset - 1] ?? '')
          ? /^\s*\(([A-Za-z][A-Za-z0-9]*)\)/u.exec(
              unit.source.slice(sourceOffset + label.length)
            )?.[1]
          : undefined,
      // The math font can paint both operands and the smile relation in one object.
      nativeSmileRelation =
        /^[A-Za-z] ⌣ [A-Za-z]$/u.test(label) &&
        /^(?:[A-Z]{6}\+)?CMMI10$/u.test(nativeFontName(object)) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1],
      // Keep the whole native ket when the target face lacks the closing glyph.
      nativeKet =
        /^\|[01+−]⟩$/u.test(label) &&
        /^(?:[A-Z]{6}\+)?LibertinusMath-Regular$/u.test(nativeFontName(object)) &&
        !face.hasGlyphForCodePoint('⟩'.codePointAt(0)) &&
        object.bounds[2] > object.bounds[0] &&
        object.bounds[3] > object.bounds[1],
      nativeSymbol =
        nativeKet ||
        nativeSmileRelation ||
        Boolean(legacyRhoArgument) ||
        nativeNegatedRelation ||
        // Some math fonts paint approximation and minus together in one
        // text object. Keep that object with the same signed magnitude.
        (label === '∼ −' &&
          /^(?:[A-Z]{6}\+)?(?:CMSY(?:5|6|7|8|9|10|12)|Symbol(?:MT)?)$/u.test(
            nativeFontName(object)
          )) ||
        nativeAlphabet ||
        mathematicalRun ||
        loweredIndexOperator ||
        nativeEncodedSymbol ||
        nativePrivateSymbol ||
        registeredMarks.has(object.i) ||
        ((/^[\p{L}\p{Sm}\p{So}⟨⟩⌈⌉⌊⌋]$/u.test(label) ||
          /^[\p{Sm}]\s*[A-Za-z\p{Script=Greek}]$/u.test(label) ||
          /^[⌋⌉]\s*[<=>≤≥]$/u.test(label)) &&
          (!face.hasGlyphForCodePoint(label.codePointAt(0)) ||
            // A raised standalone symbol keeps its original glyph even if
            // the target font supports that Unicode code point. Its native
            // font encoding and script position belong to the source PDF.
            (/^[\p{Sm}\p{So}]$/u.test(label) &&
              marker?.scale < 0.9 &&
              marker.rise > bodySize * 0.2 &&
              marker.rise < bodySize * 0.75)))
    if (
      (!nativeSymbol && sizes.get(object.i) >= bodySize * 0.9) ||
      region.anchors.some((anchor) => anchor.indices.includes(object.i))
    )
      continue
    if (
      sourceOffset === undefined ||
      (!nativeSymbol && !/^(?:[\d,.;:–−-]+|[*∗†‡#]+)$/u.test(label))
    )
      continue
    let targetOffset = inlineTargetOffset(
      unit.source,
      unit.translation,
      label,
      sourceOffset,
      /^\d+$/u.test(label)
    )
    if (registeredMarks.has(object.i)) {
      const brand = registeredMarks
          .get(object.i)
          .text.trim()
          .match(/[A-Za-z][A-Za-z0-9-]{1,39}$/u)[0],
        brandOffset = sourceOffset - brand.length,
        occurrences = (text) => [
          ...text.matchAll(new RegExp('(?<![A-Za-z0-9-])' + brand + '®', 'gu'))
        ],
        from = occurrences(unit.source),
        to = occurrences(unit.translation),
        occurrence = from.findIndex((match) => match.index === brandOffset)
      check(
        unit.source.slice(brandOffset, sourceOffset + 1) === brand + '®' &&
          occurrence >= 0 &&
          from.length === to.length,
        'annotations'
      )
      targetOffset = to[occurrence].index + brand.length
    }
    const fencedAlphabet = nativeAlphabet && /^\|[A-Z]\|$/u.test(label)
    const completeSymbol = (text, offset) =>
      fencedAlphabet
        ? text[offset - 1] !== '|' && text[offset + label.length] !== '|'
        : !/[A-Za-z\p{Script=Greek}]$/u.test(label) ||
          !/[A-Za-z\p{Script=Greek}]/u.test(text[offset + label.length] ?? '')
    if (
      nativeSymbol &&
      targetOffset >= 0 &&
      (!completeSymbol(unit.translation, targetOffset) ||
        (fencedAlphabet && !completeSymbol(unit.source, sourceOffset)))
    )
      targetOffset = -1
    if (
      targetOffset < 0 &&
      nativeSymbol &&
      label !== '∼ −' &&
      !(label === '∼' && /\d%?\s*∼\s*\d/u.test(unit.source))
    ) {
      // Identical unsupported relation signs can occur in several formulas.
      // Preserve complete native objects in source order only when every
      // exact occurrence survives; never substitute a different glyph.
      const occurrences = (text) => [
        ...text.matchAll(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gu'))
      ]
      const unclaimed = (text, target) =>
        occurrences(text).filter(
          ({ index }) =>
            completeSymbol(text, index) &&
            !region.anchors.some((anchor) => {
              if (!anchor.enclosedFraction) return false
              const start = target ? anchor.targetOffset : anchor.sourceOffset
              const length = target ? anchor.label.length : anchor.sourceLabel.length
              return index >= start && index < start + length
            })
        )
      const from = unclaimed(unit.source, false),
        to = unclaimed(unit.translation, true)
      const occurrence = from.findIndex((match) => match.index === sourceOffset)
      if (occurrence >= 0 && from.length === to.length) targetOffset = to[occurrence].index
    }
    if (legacyRhoArgument)
      check(
        targetOffset >= 0 &&
          !/[\p{L}\p{N}\p{M}]/u.test(unit.translation[targetOffset - 1] ?? '') &&
          /^\s*[（(]([A-Za-z][A-Za-z0-9]*)[）)]/u.exec(
            unit.translation.slice(targetOffset + label.length)
          )?.[1] === legacyRhoArgument,
        'annotations'
      )
    // Publisher-encoded glyphs require exact source identity. If the target
    // changes or ambiguously duplicates them, retain the verified paragraph.
    if (nativePrivateSymbol) {
      privateSymbolOrderMatches ??=
        unit.source.replace(/[^\uf020-\uf0ff]/gu, '') ===
        unit.translation.replace(/[^\uf020-\uf0ff]/gu, '')
      check(privateSymbolOrderMatches, 'annotations')
    }
    if (nativeKet) {
      const kets = /\|[01+−]⟩/gu
      ketOrderMatches ??=
        (unit.source.match(kets) ?? []).join(' ') === (unit.translation.match(kets) ?? []).join(' ')
      check(ketOrderMatches && targetOffset >= 0, 'annotations')
    }
    if (
      nativeAlphabet ||
      nativeEncodedSymbol ||
      nativePrivateSymbol ||
      nativeNegatedRelation ||
      mathematicalRun ||
      loweredIndexOperator
    )
      check(
        targetOffset >= 0 &&
          (!nativeAlphabet ||
            (!/[A-Za-z\p{Script=Greek}]/u.test(unit.source[sourceOffset - 1] ?? '') &&
              !/[A-Za-z\p{Script=Greek}]/u.test(unit.translation[targetOffset - 1] ?? ''))),
        'annotations'
      )
    let targetLabel = label
    if (
      targetOffset < 0 &&
      /^\d{1,2}$/u.test(label) &&
      marker?.scale < 0.9 &&
      marker.rise > bodySize * 0.2
    ) {
      // Unicode superscript spelling may describe the same native raised
      // footnote. Normalize only digit glyphs so target offsets stay exact,
      // and retain the ordinary occurrence/identity ambiguity checks.
      const equivalent = unit.translation.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, (digit) =>
          digit.normalize('NFKC')
        ),
        sourceEquivalent = unit.source.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, (digit) => digit.normalize('NFKC'))
      const raisedOffset = inlineTargetOffset(
        sourceEquivalent,
        equivalent,
        label,
        sourceOffset,
        true
      )
      const raised = unit.translation.slice(raisedOffset, raisedOffset + label.length)
      if (
        raisedOffset >= 0 &&
        /^[⁰¹²³⁴⁵⁶⁷⁸⁹]+$/u.test(raised) &&
        raised.normalize('NFKC') === label
      ) {
        targetOffset = raisedOffset
        targetLabel = raised
      }
    }
    if (
      targetOffset < 0 ||
      unit.translation.slice(targetOffset, targetOffset + targetLabel.length) !== targetLabel
    )
      continue
    region.anchors.push({
      link: {
        left: object.bounds[0],
        bottom: object.bounds[1],
        right: object.bounds[2],
        top: object.bounds[3]
      },
      indices: [object.i],
      sourceOffset,
      targetOffset,
      label: targetLabel,
      registeredBrand: registeredMarks.has(object.i),
      needsInlineReflow:
        nativeKet ||
        nativeSmileRelation ||
        (/^[°◦]$/u.test(label) &&
          marker?.scale < 0.9 &&
          marker.rise > bodySize * 0.2 &&
          /\d/u.test(unit.source[sourceOffset - 1] ?? '') &&
          /\d/u.test(unit.translation[targetOffset - 1] ?? '')),
      nativeAlphabet
    })
  }
}
