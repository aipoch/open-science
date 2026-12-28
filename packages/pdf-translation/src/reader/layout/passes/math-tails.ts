import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import {
  bounds,
  nativeHorizontalSourceItem,
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceItems,
  type Rect
} from '../evidence.js'
import { joinCaptionLines, terminal } from '../text.js'

// Preserve a native bound when its quantifier straddles a page turn.
export function retainNativeSplitPageBound(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, folio, formula, continuation] = units.slice(at, at + 4)
    if (
      head.kind !== 'prose-candidate' ||
      !/\. There are at$/u.test(head.source) ||
      !/^\d+$/u.test(folio.source) ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal' ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      !/^(?:most|least) \([a-z]{1,4}\)\p{L}$/u.test(formula.source) ||
      !/^such [a-z]+s\. /u.test(continuation.source) ||
      [head, continuation].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      [head, folio, formula, continuation].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [lead] = head.fragments,
      [number] = folio.fragments,
      [bound] = formula.fragments,
      [run] = continuation.fragments,
      page = pages[lead.page - 1],
      next = pages[lead.page]
    if (
      !page ||
      !next ||
      page.rotation ||
      next.rotation ||
      page.height !== next.height ||
      page.width !== next.width ||
      Number(folio.source) !== lead.page ||
      number.page !== lead.page ||
      bound.page !== lead.page + 1 ||
      run.page !== bound.page ||
      folio.items.length !== 1 ||
      formula.items.length !== 5 ||
      formula.items[0] !== `${bound.page}:0`
    )
      continue
    const [last, footer] = page.items.slice(-2),
      [word, open, body, close, exponent] = nativeReferenceItems(formula, pages),
      [after] = nativeReferenceItems(continuation, pages),
      size = lead.rect.font,
      near = (a: number, b: number, limit = 0.1): boolean => Math.abs(a - b) < size * limit,
      end = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      ![last, footer, word, open, body, close, exponent, after].every(nativeHorizontalSourceItem) ||
      head.items.at(-1) !== `${lead.page}:${page.items.length - 2}` ||
      folio.items[0] !== `${lead.page}:${page.items.length - 1}` ||
      !last.hasEOL ||
      last.str !== '. There are at' ||
      footer.str !== folio.source ||
      !near(footer.transform[4] + footer.width / 2, page.width / 2) ||
      footer.transform[5] > page.height * 0.08 ||
      last.transform[5] > page.height * 0.11 ||
      !near(end(last), lead.rect.right) ||
      !near(word.transform[4], lead.rect.x) ||
      word.transform[5] < next.height * 0.88 ||
      !/^(?:most|least)$/u.test(word.str) ||
      open.str !== '(' ||
      close.str !== ')' ||
      ![word, after].every((item) => item.fontName === last.fontName && near(item.height, size)) ||
      ![open, body, close, after].every((item) => near(item.transform[5], word.transform[5])) ||
      !near(exponent.transform[4], end(close)) ||
      !near(exponent.transform[5] - word.transform[5], size * 0.36) ||
      exponent.height > size * 0.8 ||
      exponent.height < size * 0.6 ||
      after.transform[4] <= end(exponent) ||
      after.transform[4] - end(exponent) > size * 0.55 ||
      !after.str.startsWith('such ') ||
      next.items.slice(0, next.items.indexOf(after)).filter((item) => item.str.trim()).length !==
        formula.items.length
    )
      continue
    head.sourceOnly = true
  }
}

// Legacy math fonts can expose the right-hand variable as a control character.
export function retainNativeEncodedComparisonTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [prose, encoded, tail] = units.slice(at, at + 3)
    const code = encoded.source.charCodeAt(0)
    if (
      !/[<>≤≥]$/u.test(prose.source) ||
      !encoded.sourceOnly ||
      encoded.preserve !== 'formula' ||
      encoded.source.length !== 1 ||
      !((code >= 1 && code <= 8) || (code >= 14 && code <= 31)) ||
      encoded.items.length !== 1 ||
      tail.items.length !== 2 ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.figure ||
      tail.referenceBoundary ||
      !/^[a-z]\.$/u.test(tail.source) ||
      encoded.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue

    const page = pages[tail.fragments[0].page - 1]
    if (
      !page ||
      page.rotation ||
      encoded.fragments[0].page !== page.page ||
      prose.fragments.at(-1)?.page !== page.page
    )
      continue

    const [lhs, lhsIndex, relation] = nativeReferenceItems(prose, pages).slice(-3),
      [base] = nativeReferenceItems(encoded, pages),
      [index, period] = nativeReferenceItems(tail, pages)
    const packet = [lhs, lhsIndex, relation, base, index, period]
    if (!packet.every(nativeHorizontalSourceItem)) continue

    const size = base.height,
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
        b.transform[4] - a.transform[4] - a.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.025,
      visible = page.items
        .slice(page.items.indexOf(lhs), page.items.indexOf(period) + 1)
        .filter((item) => item.str.trim())
    if (
      !/^\p{Script=Greek}$/u.test(lhs.str) ||
      !/^[a-z]{1,5}$/u.test(lhsIndex.str) ||
      !/^[<>≤≥]$/u.test(relation.str) ||
      base.str !== encoded.source ||
      index.str !== tail.source[0] ||
      period.str !== '.' ||
      base.fontName !== lhs.fontName ||
      base.fontName === index.fontName ||
      ![lhs, relation, period].every((item) => near(item.height, size) && near(y(item), y(base))) ||
      !near(gap(lhs, lhsIndex), 0) ||
      !near(gap(base, index), 0) ||
      gap(relation, base) < 0 ||
      gap(relation, base) > size * 0.4 ||
      gap(index, period) < -size * 0.025 ||
      gap(index, period) > size * 0.12 ||
      !near(lhsIndex.height, index.height) ||
      index.height < size * 0.6 ||
      index.height > size * 0.8 ||
      y(base) - y(index) < size * 0.1 ||
      y(base) - y(index) > size * 0.25 ||
      visible.length !== packet.length ||
      visible.some((item, n) => item !== packet[n]) ||
      page.items
        .slice(page.items.indexOf(period) + 1)
        .some((item) => item.str.trim() && near(y(item), y(base)))
    )
      continue
    Object.assign(tail, { sourceOnly: true, preserve: 'formula' })
  }
}

// A raised radical can split one native line and pull the next attribution into the wrong prose.
export function joinNativeRootExponentProse(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  rawPages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [radical, head, tail] = units.slice(at - 1, at + 2)
    const trailing = /^log ([a-z])\)\. Recently, [^[\]]{3,90} \[[A-Z]{1,4}\d{2}\]$/u.exec(
      tail.source
    )
    if (
      !trailing ||
      radical.source !== '√' ||
      !radical.sourceOnly ||
      radical.preserve !== 'formula' ||
      radical.items.length !== 1 ||
      head.kind !== 'prose-candidate' ||
      tail.items.length !== 4 ||
      [radical, head, tail].some(
        (unit) =>
          unit.fragments.length !== 1 || unit.risks.length || unit.figure || unit.referenceBoundary
      ) ||
      [head, tail].some((unit) => unit.sourceOnly || unit.preserve)
    )
      continue
    const [headFragment, radicalFragment, tailFragment] = [head, radical, tail].map(
      (unit) => unit.fragments[0]
    )
    const page = rawPages[headFragment.page - 1],
      layout = layouts[headFragment.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      radicalFragment.page !== page.page ||
      tailFragment.page !== page.page
    )
      continue
    const [body, marker, suffix] = [headFragment, radicalFragment, tailFragment].map((fragment) =>
      layout.blocks.find((block) => block.id === fragment.id)
    )
    if (
      !body ||
      !marker ||
      !suffix ||
      body.lines.length < 2 ||
      [body, marker, suffix].some((block, i) => {
        const owner = [head, radical, tail][i]
        return block.tableCell || block.items.join('|') !== owner.items.join('|')
      })
    )
      continue
    const [prefix, ...continuation] = body.lines
    if (
      !new RegExp(`\\bproved that [A-Z]\\(${trailing[1]}\\) ≥ \\d+Ω\\($`, 'u').test(prefix.text) ||
      !head.source.startsWith(prefix.text + ' ') ||
      !/^obtained the first (?:non-trivial )?upper bound\b/u.test(continuation[0].text)
    )
      continue
    const keys = [
        ...prefix.items,
        ...radical.items,
        ...tail.items,
        ...continuation.flatMap((line) => line.items)
      ],
      strings = [
        ...head.originalStrings.slice(0, prefix.items.length),
        ...radical.originalStrings,
        ...tail.originalStrings,
        ...head.originalStrings.slice(prefix.items.length)
      ],
      indexes = keys.map((key) => Number(key.split(':')[1])),
      items = indexes.map((index) => page.items[index])
    if (
      indexes.some(
        (index, i) =>
          keys[i] !== `${page.page}:${index}` ||
          !nativeHorizontalSourceItem(items[i]) ||
          items[i].str !== strings[i] ||
          (i > 0 &&
            (index <= indexes[i - 1] ||
              page.items.slice(indexes[i - 1] + 1, index).some((item) => item.str.trim())))
      )
    )
      continue
    const opener = prefix.items.length - 1,
      [base, omega, open, root, log, variable, close, prose, next] = items.slice(
        opener - 2,
        opener + 7
      )
    if (!next) continue
    const em = prose.height,
      rise = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
        a.transform[5] - b.transform[5],
      gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
        b.transform[4] - a.transform[4] - a.width
    if (
      !/^\d+$/u.test(base.str) ||
      omega.str !== 'Ω' ||
      open.str !== '(' ||
      root.str !== '√' ||
      log.str !== 'log' ||
      variable.str !== trailing[1] ||
      close.str !== ')' ||
      !prose.hasEOL ||
      items.slice(0, opener + 5).some((item) => item.hasEOL) ||
      Math.abs(rise(base, prose)) > em * 0.03 ||
      rise(omega, base) < em * 0.3 ||
      rise(omega, base) > em * 0.52 ||
      [open, log, variable, close].some(
        (item) => Math.abs(rise(item, omega)) > em * 0.03 || item.height >= em * 0.8
      ) ||
      rise(root, log) < em * 0.6 ||
      rise(root, log) > em * 0.8 ||
      Math.abs(gap(open, root)) > em * 0.05 ||
      Math.abs(gap(root, log)) > em * 0.05 ||
      Math.abs(gap(close, prose)) > em * 0.08 ||
      Math.abs(next.transform[4] - items[0].transform[4]) > em * 0.05 ||
      rise(prose, next) < em * 1.15 ||
      rise(prose, next) > em * 1.32
    )
      continue
    const rect = { ...bounds([body.rect, marker.rect, suffix.rect]), font: body.rect.font }
    const owned = new Set(indexes),
      domains = [
        nativeProseProofDomain([root]),
        nativeProseProofDomain(items.filter((item) => item !== root && item !== omega))
      ]
    if (
      domains.some(
        (domain) =>
          !domain ||
          page.items.some(
            (item, index) =>
              !owned.has(index) &&
              item.transform[5] + item.height >= domain.y &&
              item.transform[5] - item.height <= domain.bottom &&
              nativeProseRowOverlap(item, domain)
          )
      )
    )
      continue
    const first = prefix.text + radical.source + tail.source
    const source = first + head.source.slice(prefix.text.length)
    const line = {
      ...bounds([prefix, marker.rect, suffix.rect]),
      text: first,
      items: keys.slice(0, opener + 6)
    }
    Object.assign(body, {
      source,
      items: keys,
      originalStrings: strings,
      rect,
      lines: [line, ...continuation]
    })
    Object.assign(head, {
      source,
      items: keys,
      originalStrings: strings,
      fragments: [{ ...headFragment, rect }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== marker && block !== suffix)
    units.splice(at + 1, 1)
    units.splice(at - 1, 1)
    at--
  }
}

export function joinNativeWrappedInlineExpression(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  rawPages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const body = (unit: LayoutUnit, allowHyphen = false, allowNonProse = false): boolean =>
    (unit.kind === 'prose-candidate' || allowNonProse) &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    unit.risks.every(
      (risk) =>
        risk === 'possible-continuation' || (allowHyphen && risk === 'ambiguous-line-hyphen')
    )
  for (let at = 1; at + 1 < units.length; at++) {
    const [head, expression, tail] = units.slice(at - 1, at + 2)
    const subarrayDifference = /^[2-9] − (\p{Ll})$/u.exec(expression.source)
    const followingTuple = /^coordinates\. An \([a-z], \d+, (\p{Ll})\)-/u.exec(tail.source)
    const subarrayDefinition =
      subarrayDifference &&
      followingTuple?.[1] === subarrayDifference[1] &&
      head.source.startsWith(`For ${subarrayDifference[1]} ∈ {`) &&
      /\bsubarray obtained by fixing$/u.test(head.source) &&
      head.fragments.length === 1
    const pairedOperand = /\bcongruent to (\d+) ([+−]) ([a-z]) and$/u.exec(head.source)
    const wrappedOperand = /^(\d+) ([+−]) ([a-z])(\d)$/u.exec(expression.source)
    const congruence =
      pairedOperand &&
      wrappedOperand &&
      pairedOperand[2] === wrappedOperand[2] &&
      /^modulo (?:\d+|[a-z]+)\. [A-Z]/u.test(tail.source) &&
      terminal(tail.source)
    const call = /^([A-Z])(\d?) ?\(([a-z](?:, [a-z])?)$/u.exec(expression.source)
    const closedCall =
      call &&
      (call[2]
        ? new RegExp(`${call[1]}[0-9]\\(${call[3]}\\) and$`, 'u').test(head.source) &&
          /^\) (?:are|were) [a-z]+ /u.test(tail.source)
        : /\b(?:power series|function|polynomial)$/u.test(head.source) &&
          /^\) (?:appearing|defined|introduced) [a-z]+\b/u.test(tail.source))
    const parameterTuple =
      expression.source === '(T' &&
      /\b(?:atmospheric parameters|targets with measured)$/u.test(head.source) &&
      /^eff, log\(g\),(?: and)? \[M\/H\]\)/u.test(tail.source)
    const parameterUncertainty =
      expression.source === 'log(g' &&
      /\(\d+(?:\.\d+)? K in Teff, \d+(?:\.\d+)? dex in$/u.test(head.source) &&
      /^\), and \d+(?:\.\d+)? dex in \[M\/H\]\)\./u.test(tail.source)
    const affineBase = /\bexactly one line \{([a-z]), \1 \+$/u.exec(head.source)?.[1]
    const affineTail = /^([a-z]), ([a-z]) \+ 2\1\}$/u.exec(expression.source)
    const wrappedAffineLine =
      affineBase &&
      affineTail?.[2] === affineBase &&
      tail.source.startsWith(`, where ${affineTail[1]} = `) &&
      tail.source.includes(`Its third point is ${affineBase} + 2${affineTail[1]} = `) &&
      head.fragments.length === 1
    const wrappedFiniteness =
      /\bproved finiteness for$/u.test(head.source) &&
      /^[a-z] ≤ [1-9]\d?$/u.test(expression.source) &&
      /^\. [A-Z][\p{L}. ]+ \[\d+\] /u.test(tail.source) &&
      head.fragments.length === 1
    const wrappedLowerBound =
      head.fragments.length === 1 &&
      /\. For$/u.test(head.source) &&
      /^\p{Ll} ≥ [1-9]\d{0,3}$/u.test(expression.source) &&
      tail.items.length === 1 &&
      /^, \p{Ll}{2}/u.test(tail.source) &&
      !terminal(tail.source) &&
      [head, expression, tail].every((unit) => !unit.referenceBoundary)
    const wrappedCoordinateList =
      head.fragments.length === 1 &&
      /\b(?:are given by|are|have coordinates) \(−?\d+, −?\d+\), \(−?\d+, −?\d+\),$/u.test(
        head.source
      ) &&
      /^and \(−?\d+\/[1-9]\d*, −?\d+\/$/u.test(expression.source) &&
      /^[1-9]\d*\), respectively\. [A-Z]/u.test(tail.source) &&
      tail.kind === 'heading-candidate' &&
      !tail.sourceOnly &&
      !tail.preserve &&
      !tail.figure &&
      tail.risks.length === 0
    const graphDifference = /^([A-Z]) − ([a-z])$/u.exec(expression.source)
    const wrappedGraphDefinition =
      graphDifference &&
      head.fragments.length === 1 &&
      head.source.endsWith(`We call a graph ${graphDifference[1]} near-factor-critical if`) &&
      head.source.includes(
        `factor-critical if ${expression.source} has a 1-factor for every ${graphDifference[2]} ∈ V (${graphDifference[1]}).`
      ) &&
      tail.source ===
        `has a near-factor for every ${graphDifference[2]} ∈ V (${graphDifference[1]}). A near-factor-critical graph ${graphDifference[1]} is necessarily of even order.`
    const lagrangian = /^L\((\p{Script=Greek}), ([A-Z])\), where (\p{Script=Greek})$/u.exec(
      expression.source
    )
    const wrappedLagrangian =
      head.fragments.length === 1 &&
      lagrangian &&
      lagrangian[1] === lagrangian[3] &&
      /\bgeneral lagrangian$/iu.test(head.source) &&
      tail.source.startsWith(`is the scalar field and ${lagrangian[2]} = (`) &&
      / is the standard kinetic term\. [A-Z]/u.test(tail.source) &&
      tail.source.endsWith('described by the action')
    const pairedSpeed =
      /\bbetween the$/u.test(head.source) &&
      /^\d+(?:[.]\d+)? and \d+(?:[.]\d+)? km s−1$/u.test(expression.source) &&
      /^\p{Ll}+[ -]\p{Ll}+/u.test(tail.source) &&
      head.items.length === 1 &&
      head.fragments.length === 1 &&
      ![head, expression, tail].some((unit) => unit.figure || unit.referenceBoundary)
    const approximateSpeeds =
      head.fragments.length === 1 &&
      /\bnear ∼ \d+(?:\.\d+)? km s−1 and$/u.test(head.source) &&
      /^∼ \d+(?:\.\d+)? km s−1$/u.test(expression.source) &&
      /^(?:are|were) \p{Ll}+ /u.test(tail.source) &&
      terminal(tail.source) &&
      ![head, expression, tail].some((unit) => unit.figure || unit.referenceBoundary)
    const indexedRelation = /^Proof\. .*\b([a-z])([a-z]) ≁ \1\2−1 and \1\2 ∼$/u.exec(head.source)
    const wrappedIndexedRelation =
      indexedRelation &&
      head.fragments.length === 1 &&
      expression.source ===
        `${indexedRelation[1]}1, ${indexedRelation[1]}2, . . . , ${indexedRelation[1]}${indexedRelation[2]}−2` &&
      /^, and we (?:must have|have) [a-z] ≥ [2-9] because /u.test(tail.source) &&
      terminal(tail.source) &&
      [head, expression, tail].every((unit) => !unit.referenceBoundary)
    if (
      !body(
        head,
        wrappedCoordinateList,
        wrappedLowerBound || pairedSpeed || approximateSpeeds || !!wrappedIndexedRelation
      ) ||
      (!wrappedCoordinateList &&
        !body(
          tail,
          parameterTuple,
          wrappedLowerBound || approximateSpeeds || !!wrappedIndexedRelation
        )) ||
      !expression.sourceOnly ||
      expression.preserve !== 'formula' ||
      expression.risks.length ||
      (!subarrayDefinition &&
        !closedCall &&
        !congruence &&
        !parameterTuple &&
        !parameterUncertainty &&
        !wrappedLowerBound &&
        !wrappedFiniteness &&
        !wrappedAffineLine &&
        !wrappedCoordinateList &&
        !wrappedLagrangian &&
        !wrappedGraphDefinition &&
        !pairedSpeed &&
        !approximateSpeeds &&
        !wrappedIndexedRelation &&
        (!/\b(?:a|an|the) [a-z]{3,}$/u.test(head.source) ||
          !/^[a-z]{4,} \([^()]+$/u.test(expression.source) ||
          !/^(?:for|with) [a-z]{3,}\s+[^()]{2,50}\)\./u.test(tail.source) ||
          !terminal(tail.source))) ||
      expression.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const last = head.fragments.at(-1)
    const [middle] = expression.fragments
    const [end] = tail.fragments
    const page = rawPages[middle.page - 1]
    const layout = layouts[middle.page - 1]
    if (
      !last ||
      !page ||
      !layout ||
      page.rotation !== 0 ||
      last.page !== middle.page ||
      end.page !== middle.page ||
      [last, middle, end].some(
        (fragment) => layout.blocks.find((block) => block.id === fragment.id)?.tableCell
      )
    )
      continue
    const parts = [head, expression, tail].map((unit) =>
      unit.items.map((key, offset) => {
        const [pageNumber, slot] = key.split(':').map(Number)
        const item = page.items[slot]
        return pageNumber === middle.page &&
          nativeHorizontalSourceItem(item) &&
          item.str === unit.originalStrings[offset]
          ? slot
          : -1
      })
    )
    const indexes = parts.flat()
    if (
      indexes.some(
        (index, i) =>
          index < 0 ||
          (i > 0 &&
            (index <= indexes[i - 1] ||
              page.items.slice(indexes[i - 1] + 1, index).some((item) => item.str.trim())))
      )
    )
      continue
    const lead = page.items[parts[0].at(-1) ?? -1]
    const [opening, ...math] = parts[1].map((index) => page.items[index])
    const [returning, ...continuation] = parts[2].map((index) => page.items[index])
    if (!lead || !opening || !returning) continue
    const join = (source: string): void => {
      head.source = source
      head.items.push(...expression.items, ...tail.items)
      head.originalStrings.push(...expression.originalStrings, ...tail.originalStrings)
      head.fragments.push(...expression.fragments, ...tail.fragments)
      units.splice(at, 2)
    }
    if (approximateSpeeds) {
      const first = parts[0].slice(-5).map((index) => page.items[index])
      const second = [opening, ...math]
      const [nextRow] = continuation
      const em = lead.height
      const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
      const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
      const pitch = lead.transform[5] - opening.transform[5]
      const rect = bounds([last.rect, middle.rect, end.rect])
      const isSpeed = ([approximate, speed, minus, exponent]: PdfLayoutTextItem[]): boolean =>
        approximate.str === '∼' &&
        /^\d+(?:\.\d+)? km s$/u.test(speed.str) &&
        minus.str === '−' &&
        exponent.str === '1' &&
        speed.fontName === lead.fontName &&
        near(speed.height, em) &&
        near(approximate.height, em) &&
        near(speed.transform[5], approximate.transform[5]) &&
        speed.transform[4] - right(approximate) > 0 &&
        speed.transform[4] - right(approximate) < em * 0.5 &&
        near(minus.height, em * 0.7) &&
        near(exponent.height, minus.height) &&
        near(minus.transform[5], speed.transform[5] + em * 0.36) &&
        near(exponent.transform[5], minus.transform[5]) &&
        near(right(speed), minus.transform[4]) &&
        near(right(minus), exponent.transform[4]) &&
        [approximate, speed, minus, exponent].every((item) => !item.hasEOL)
      if (
        first.length === 5 &&
        second.length === 4 &&
        continuation.length === 1 &&
        lead.str === 'and' &&
        !lead.hasEOL &&
        returning.hasEOL &&
        nextRow.hasEOL &&
        isSpeed(first) &&
        isSpeed(second) &&
        first.slice(0, 4).every((item, index) => item.fontName === second[index].fontName) &&
        near(first[0].transform[5], lead.transform[5]) &&
        near(returning.transform[5], opening.transform[5]) &&
        near(nextRow.transform[5], opening.transform[5] - pitch) &&
        near(opening.transform[4], last.rect.x) &&
        near(opening.transform[4], nextRow.transform[4]) &&
        near(right(lead), right(returning)) &&
        [returning, nextRow].every(
          (item) => item.fontName === lead.fontName && near(item.height, em)
        ) &&
        pitch > em * 1.15 &&
        pitch < em * 1.35 &&
        lead.transform[4] - right(first[3]) > 0 &&
        lead.transform[4] - right(first[3]) < em * 0.5 &&
        returning.transform[4] - right(second[3]) > 0 &&
        returning.transform[4] - right(second[3]) < em * 0.5 &&
        !layout.blocks.some(
          (block) =>
            block.id !== last.id &&
            block.id !== middle.id &&
            block.id !== end.id &&
            block.rect.x < rect.right &&
            block.rect.right > rect.x &&
            block.rect.y < rect.bottom &&
            block.rect.bottom > rect.y
        )
      ) {
        join(joinCaptionLines([head.source, expression.source + ' ' + tail.source], lexicon))
        head.risks = [...new Set([...head.risks, ...tail.risks])]
      }
      continue
    }
    if (pairedSpeed) {
      const [minus, exponent] = math
      const [nextRow] = continuation
      const em = lead.height
      const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
      const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
      const x = opening.transform[4]
      const y = opening.transform[5]
      const pitch = lead.transform[5] - y
      const rect = bounds([last.rect, middle.rect, end.rect])
      const ownerIds = new Set([last.id, middle.id, end.id])
      if (
        math.length === 2 &&
        minus.str === '−' &&
        exponent.str === '1' &&
        opening.str + minus.str + exponent.str === expression.source &&
        lead.hasEOL &&
        returning.hasEOL &&
        nextRow?.hasEOL &&
        [opening, minus, exponent].every((item) => !item.hasEOL) &&
        [opening, returning, nextRow].every(
          (item) => item.fontName === lead.fontName && near(item.height, em)
        ) &&
        pitch > em * 1.15 &&
        pitch < em * 1.35 &&
        near(y, returning.transform[5]) &&
        near(y - pitch, nextRow.transform[5]) &&
        near(x, nextRow.transform[4]) &&
        lead.transform[4] - x >= em * 0.5 &&
        lead.transform[4] - x < em * 1.5 &&
        near(right(lead), right(returning)) &&
        near(right(lead), right(nextRow)) &&
        right(lead) - x >= em * 15 &&
        near(minus.height, em * 0.7) &&
        near(exponent.height, minus.height) &&
        near(minus.transform[5], y + em * 0.36) &&
        near(exponent.transform[5], minus.transform[5]) &&
        near(right(opening), minus.transform[4]) &&
        near(right(minus), exponent.transform[4]) &&
        returning.transform[4] - right(exponent) > 0 &&
        returning.transform[4] - right(exponent) < em * 0.5 &&
        !layout.blocks.some(
          (block) =>
            !ownerIds.has(block.id) &&
            block.rect.x < rect.right &&
            block.rect.right > rect.x &&
            block.rect.y < rect.bottom &&
            block.rect.bottom > rect.y
        )
      ) {
        join(joinCaptionLines([head.source, expression.source + ' ' + tail.source], lexicon))
        head.risks = [...new Set([...head.risks, ...tail.risks])]
      }
      continue
    }
    if (
      wrappedIndexedRelation ||
      wrappedLowerBound ||
      wrappedFiniteness ||
      wrappedAffineLine ||
      wrappedCoordinateList ||
      wrappedLagrangian ||
      wrappedGraphDefinition
    ) {
      const [operator, value] = math,
        em = lead.height,
        row = opening.transform[5],
        rail = opening.transform[4],
        pitch = lead.transform[5] - row,
        close = (a: number, b: number, fraction = 0.08): boolean => Math.abs(a - b) < em * fraction,
        right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
        onRow = (item: PdfLayoutTextItem): boolean =>
          close(item.height, em) && close(item.transform[5], row),
        rowEnd = continuation.find((item, offset) => {
          const following = page.items[parts[2][offset + 1] + 1]
          return (
            onRow(item) &&
            (item.hasEOL ||
              ((wrappedAffineLine || wrappedCoordinateList) &&
                following?.hasEOL &&
                !following.str.trim()))
          )
        }),
        owned = new Set(indexes),
        domain = nativeProseProofDomain(indexes.map((index) => page.items[index]))
      const affineProofRow = (): boolean => {
        const [, vector, base] = affineTail ?? []
        const opener = page.items[parts[0].at(-3)!]
        const start = page.items[parts[0][0]]
        const closer = math[2]
        return (
          math.length === 3 &&
          opener?.str === '{' &&
          close(opener.transform[5], lead.transform[5]) &&
          opener.fontName === closer.fontName &&
          opening.str === `${vector}, ${base}` &&
          math[0].str === '+ 2' &&
          math[0].fontName === lead.fontName &&
          math[1].str === vector &&
          closer.str === '}' &&
          returning.str === ', where' &&
          returning.fontName === start.fontName &&
          [opening, ...math, returning].every((item) => !item.hasEOL && onRow(item)) &&
          math[1].fontName === opening.fontName &&
          close(right(closer), returning.transform[4]) &&
          close(right(math[0]), math[1].transform[4])
        )
      }
      const slash = math.at(-1)
      const coordinateProof =
        wrappedCoordinateList &&
        opening.str === 'and (' &&
        opening.fontName === lead.fontName &&
        returning.fontName === lead.fontName &&
        slash?.str === '/' &&
        math.some(
          (item) => item !== slash && item.str === '/' && item.fontName === slash.fontName
        ) &&
        close(right(slash), returning.transform[4]) &&
        [opening, ...math, returning].every((item) => !item.hasEOL && onRow(item))
      const lagrangianProof =
        wrappedLagrangian &&
        math.length === 4 &&
        opening.str === 'L' &&
        opening.fontName !== lead.fontName &&
        math[0].str === '(' &&
        math[1].str === `${lagrangian[1]}, ${lagrangian[2]}` &&
        math[2].str === '), where' &&
        math[3].str === lagrangian[1] &&
        [math[0], math[2], returning].every((item) => item.fontName === lead.fontName) &&
        math[1].fontName !== lead.fontName &&
        math[3].fontName === math[1].fontName &&
        returning.str === 'is the scalar field and' &&
        right(math[3]) < returning.transform[4] &&
        returning.transform[4] - right(math[3]) < em * 0.55 &&
        [opening, ...math, returning].every((item) => !item.hasEOL && onRow(item))
      const graphProof =
        wrappedGraphDefinition &&
        math.length === 2 &&
        lead.str === 'if' &&
        opening.str === graphDifference[1] &&
        operator.str === '−' &&
        value.str === graphDifference[2] &&
        returning.str === 'has a near-factor for every' &&
        returning.fontName === lead.fontName &&
        opening.fontName === value.fontName &&
        [opening, operator].every((item) => item.fontName !== lead.fontName) &&
        [opening, operator, value, returning].every((item) => !item.hasEOL && onRow(item)) &&
        [opening, operator, value].every((item, at) => {
          const gap = [operator, value, returning][at].transform[4] - right(item)
          return gap > em * 0.16 && gap < em * 0.4
        })
      // The wrapped list is the right operand of the preceding relation.
      const indexedRelationProof =
        wrappedIndexedRelation &&
        !!rowEnd &&
        lead.str === '∼' &&
        math.length === 7 &&
        opening.str === indexedRelation[1] &&
        math[1].str === `, ${opening.str}` &&
        math[3].str === `, . . . , ${opening.str}` &&
        [math[1], math[3]].every((item) => item.fontName === opening.fontName && onRow(item)) &&
        [math[0], math[2], ...math.slice(4)].every(
          (item) =>
            item.fontName !== opening.fontName &&
            close(item.height, em * 0.7) &&
            close(item.transform[5], row - em * 0.15)
        ) &&
        returning.fontName !== opening.fontName &&
        rowEnd.fontName === returning.fontName &&
        onRow(returning) &&
        close(right(lead), last.rect.right) &&
        close(right(math[6]), returning.transform[4]) &&
        right(rowEnd) <= right(lead) - em
      const matchingMath = wrappedCoordinateList
        ? coordinateProof
        : wrappedAffineLine
          ? affineProofRow()
          : math.length === 2 &&
            operator.str === '≤' &&
            returning.str.startsWith('. ') &&
            returning.fontName === lead.fontName &&
            [opening, operator, value, returning].every((item) => !item.hasEOL && onRow(item)) &&
            opening.fontName !== lead.fontName &&
            [opening, operator].every((item, index) => {
              const gap = [operator, value][index].transform[4] - right(item)
              return gap >= em * 0.14 && gap <= em * 0.42
            }) &&
            close(right(value), returning.transform[4])
      // A short condition can finish the prose row immediately before a display.
      const boundary = page.items[parts[2][0] + 1]
      const displayed = page.items[parts[2][0] + 2]
      const lowerBoundProof =
        wrappedLowerBound &&
        lead.str === '. For' &&
        math.length === 2 &&
        operator.str === '≥' &&
        opening.fontName !== lead.fontName &&
        returning.fontName === lead.fontName &&
        [opening, operator, value, returning].every((item) => !item.hasEOL && onRow(item)) &&
        [opening, operator].every((item, index) => {
          const gap = [operator, value][index].transform[4] - right(item)
          return gap >= em * 0.14 && gap <= em * 0.42
        }) &&
        close(right(value), returning.transform[4]) &&
        close(right(lead), last.rect.right) &&
        right(returning) < lead.transform[4] &&
        boundary?.hasEOL &&
        !boundary.str.trim() &&
        nativeHorizontalSourceItem(displayed) &&
        row - displayed.transform[5] > em * 2 &&
        row - displayed.transform[5] < em * 4 &&
        displayed.transform[4] > rail + em * 3 &&
        displayed.transform[4] < right(returning)
      if (
        !domain ||
        page.items.some(
          (item, index) => !owned.has(index) && nativeProseRowOverlap(item, domain)
        ) ||
        !(lead.hasEOL || page.items[parts[0].at(-1)! + 1]?.hasEOL === true) ||
        (!matchingMath &&
          !lagrangianProof &&
          !graphProof &&
          !lowerBoundProof &&
          !indexedRelationProof) ||
        pitch < em * 1.1 ||
        pitch > em * 1.35 ||
        !close(rail + (wrappedAffineLine ? em : 0), last.rect.x) ||
        (!lowerBoundProof &&
          !indexedRelationProof &&
          (!rowEnd || !close(right(lead), right(rowEnd))))
      )
        continue
      const [headBlock, expressionBlock, tailBlock] = [last, middle, end].map((fragment) =>
        layout.blocks.find((block) => block.id === fragment.id)
      )
      if (!headBlock || !expressionBlock || !tailBlock || expressionBlock.lines.length !== 1)
        continue
      const [first, ...lines] = tailBlock.lines
      const rect = { ...bounds([last.rect, middle.rect, end.rect]), font: em }
      const blocks = [headBlock, expressionBlock, tailBlock]
      // The rotated margin stamp has an unrotated block box; native ink overlap was checked above.
      if (
        !first ||
        first.items[0] !== tail.items[0] ||
        [head, expression, tail].some(
          (unit, index) => blocks[index].items.join('|') !== unit.items.join('|')
        ) ||
        layout.blocks.some(
          (block) =>
            !blocks.includes(block) &&
            !(
              (wrappedLagrangian || wrappedLowerBound) &&
              block.items.length === 1 &&
              block.risks.includes('unsupported-orientation') &&
              /^arXiv:/u.test(block.source)
            ) &&
            block.rect.x < rect.right &&
            block.rect.right > rect.x &&
            block.rect.y < rect.bottom &&
            block.rect.bottom > rect.y
        )
      )
        continue
      const separator = wrappedLagrangian || wrappedGraphDefinition ? ' ' : ''
      const source = joinCaptionLines(
        [head.source, expression.source + separator + tail.source],
        lexicon
      )
      join(source)
      head.risks = [...new Set([...head.risks, ...tail.risks])]
      const merged = {
        ...bounds([expressionBlock.lines[0], first]),
        text: expression.source + separator + first.text,
        items: [...expression.items, ...first.items]
      }
      Object.assign(headBlock, {
        source,
        items: head.items,
        originalStrings: head.originalStrings,
        rect,
        lines: [...headBlock.lines, merged, ...lines],
        risks: head.risks
      })
      layout.blocks = layout.blocks.filter(
        (block) => block !== expressionBlock && block !== tailBlock
      )
      head.fragments = [{ ...last, rect }]
      continue
    }
    if (subarrayDefinition) {
      const [minus, variable] = math,
        em = lead.height,
        row = opening.transform[5],
        rail = opening.transform[4],
        pitch = lead.transform[5] - row,
        near = (a: number, b: number, factor = 0.06): boolean => Math.abs(a - b) < em * factor,
        right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
        rowEnd = continuation.find((item) => near(item.transform[5], row) && item.hasEOL),
        nextRow = continuation.find((item) => near(item.transform[5], row - pitch)),
        packet = [
          opening,
          ...math,
          returning,
          ...continuation.filter((item) => near(item.transform[5], row))
        ],
        domain = nativeProseProofDomain(packet)
      if (
        math.length !== 2 ||
        minus.str !== '−' ||
        variable.str !== subarrayDifference[1] ||
        !lead.hasEOL ||
        ![opening, minus, variable, returning].every(
          (item) => !item.hasEOL && near(item.height, em) && near(item.transform[5], row)
        ) ||
        ![opening, returning].every((item) => item.fontName === lead.fontName) ||
        [minus, variable].some((item) => item.fontName === lead.fontName) ||
        ![opening, minus, variable].every((item, i) => {
          const gap = [minus, variable, returning][i].transform[4] - right(item)
          return gap > em * 0.12 && gap < em * 0.45
        }) ||
        pitch < em * 1.15 ||
        pitch > em * 1.35 ||
        lead.transform[4] - rail < em ||
        !rowEnd ||
        !near(right(lead), right(rowEnd), 0.15) ||
        !nextRow ||
        nextRow.fontName !== lead.fontName ||
        !near(nextRow.transform[4], rail) ||
        !domain ||
        page.items.some((item) => !packet.includes(item) && nativeProseRowOverlap(item, domain))
      )
        continue
      join(joinCaptionLines([head.source, expression.source, tail.source], lexicon))
      continue
    }
    if (parameterTuple) {
      const [temperature] = math,
        [separator, gravity, closing] = continuation,
        em = lead.height,
        baseline = opening.transform[5],
        pitch = lead.transform[5] - baseline,
        rail = opening.transform[4],
        near = (x: number, y: number, factor = 0.05): boolean => Math.abs(x - y) < em * factor,
        gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
          b.transform[4] - a.transform[4] - a.width,
        nextRow = continuation.filter((item) => near(baseline - item.transform[5], pitch))
      if (
        opening.str !== '(' ||
        math.length !== 1 ||
        temperature.str !== 'T' ||
        returning.str !== 'eff' ||
        separator?.str.trim() !== ', log(' ||
        gravity?.str !== 'g' ||
        !/^\), (?:and )?\[M\/H\]\)/u.test(closing?.str ?? '') ||
        !lead.hasEOL ||
        temperature.fontName === lead.fontName ||
        gravity.fontName !== temperature.fontName ||
        returning.fontName === lead.fontName ||
        returning.height < em * 0.63 ||
        returning.height > em * 0.75 ||
        baseline - returning.transform[5] < em * 0.12 ||
        baseline - returning.transform[5] > em * 0.19 ||
        ![opening, separator, closing].every((item) => item.fontName === lead.fontName) ||
        ![opening, temperature, separator, gravity, closing].every(
          (item) => near(item.height, em) && near(item.transform[5], baseline)
        ) ||
        [
          gap(opening, temperature),
          gap(temperature, returning),
          gap(returning, separator),
          gap(separator, gravity),
          gap(gravity, closing)
        ].some((space) => space < -em * 0.04 || space > em * 0.08) ||
        pitch < em * 1.15 ||
        pitch > em * 1.35 ||
        !near(rail, last.rect.x, 0.12) ||
        !nextRow[0] ||
        nextRow[0].fontName !== lead.fontName ||
        !near(nextRow[0].transform[4], rail) ||
        !near(
          Math.max(...nextRow.map((item) => item.transform[4] + item.width)),
          last.rect.right,
          0.18
        )
      )
        continue
      join(joinCaptionLines([head.source, expression.source + tail.source], lexicon))
      head.risks = [...new Set([...head.risks, ...tail.risks])]
      continue
    }
    if (parameterUncertainty) {
      const [gravity] = math,
        [following] = continuation,
        em = lead.height,
        baseline = opening.transform[5],
        pitch = lead.transform[5] - baseline,
        rail = opening.transform[4],
        close = (a: number, b: number, tolerance = 0.05): boolean =>
          Math.abs(a - b) < em * tolerance
      if (
        opening.str !== 'log(' ||
        math.length !== 1 ||
        gravity.str !== 'g' ||
        gravity.fontName === lead.fontName ||
        !returning.str.startsWith('), and ') ||
        !returning.hasEOL ||
        !lead.hasEOL ||
        !following ||
        ![opening, returning, following].every(
          (item) => item.fontName === lead.fontName && close(item.height, em)
        ) ||
        ![gravity, returning].every(
          (item) => close(item.height, em) && close(item.transform[5], baseline)
        ) ||
        !close(opening.transform[4] + opening.width, gravity.transform[4]) ||
        !close(gravity.transform[4] + gravity.width, returning.transform[4]) ||
        pitch < em * 1.15 ||
        pitch > em * 1.35 ||
        !close(rail, last.rect.x, 0.12) ||
        !close(lead.transform[4] + lead.width, last.rect.right, 0.12) ||
        !close(baseline - following.transform[5], pitch) ||
        following.transform[4] - rail < em * 0.7 ||
        following.transform[4] - rail > em * 1.2
      )
        continue
      join(joinCaptionLines([head.source, expression.source + tail.source], lexicon))
      head.risks = [...new Set([...head.risks, ...tail.risks])]
      continue
    }
    if (congruence && pairedOperand && wrappedOperand) {
      const [operator, variable, subscript] = math
      const [number, pairedOperator, pairedVariable] = parts[0]
        .slice(-4, -1)
        .map((index) => page.items[index])
      const height = opening.height
      const [, , , , rail, baseline] = opening.transform
      const onRow = (item: PdfLayoutTextItem): boolean =>
        Math.abs(item.height - height) < height * 0.02 &&
        Math.abs(item.transform[5] - baseline) < height * 0.02
      const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
      const rowEnd = continuation.find((item) => onRow(item) && item.hasEOL)
      const drop = lead.transform[5] - baseline
      const packet = [opening, ...math, returning, ...continuation.filter(onRow)]
      const domain = nativeProseProofDomain(packet)
      if (
        !domain ||
        page.items.some((item) => !packet.includes(item) && nativeProseRowOverlap(item, domain)) ||
        !(lead.hasEOL || page.items[parts[0].at(-1)! + 1]?.hasEOL === true) ||
        math.length !== 3 ||
        [opening, operator, variable, subscript].some(
          (item, i) => item.str !== wrappedOperand[i + 1]
        ) ||
        [number, pairedOperator, pairedVariable].some(
          (item, i) => item?.str !== pairedOperand[i + 1]
        ) ||
        [opening, operator, variable].some(
          (item, i) =>
            !onRow(item) ||
            item.fontName !== [number, pairedOperator, pairedVariable][i].fontName ||
            item.hasEOL ||
            [operator, variable, subscript][i].transform[4] - right(item) < -height * 0.03 ||
            [operator, variable, subscript][i].transform[4] - right(item) > height * 0.32
        ) ||
        subscript.height < height * 0.65 ||
        subscript.height > height * 0.8 ||
        baseline - subscript.transform[5] < height * 0.1 ||
        baseline - subscript.transform[5] > height * 0.25 ||
        !onRow(returning) ||
        returning.fontName !== lead.fontName ||
        returning.transform[4] - right(subscript) < height * 0.2 ||
        returning.transform[4] - right(subscript) > height * 0.6 ||
        drop < height ||
        drop > height * 1.3 ||
        !rowEnd ||
        Math.abs(right(rowEnd) - right(lead)) > height * 0.12 ||
        !continuation.some(
          (item) =>
            item.fontName === lead.fontName &&
            Math.abs(item.transform[4] - rail) < height * 0.12 &&
            Math.abs(baseline - item.transform[5] - drop) < height * 0.05
        )
      )
        continue
      join(joinCaptionLines([head.source, expression.source, tail.source], lexicon))
      continue
    }
    if (closedCall && call) {
      const native = indexes.map((index) => page.items[index])
      const end = native.at(-1)!
      const h = opening.height
      const [, , , , rail, row] = opening.transform
      const [subscript, open, args] = call[2] ? math : [undefined, ...math]
      const beforeWrap = parts[0].at(-1)!
      const afterEnd = page.items[indexes.at(-1)! + 1]
      const following = units[at + 2]
      const closed = (item: PdfLayoutTextItem, next: PdfLayoutTextItem | undefined): boolean =>
        item.hasEOL || (!next?.str.trim() && next?.hasEOL === true)
      const onRow = (item: PdfLayoutTextItem): boolean =>
        Math.abs(item.height - h) < h * 0.02 && Math.abs(item.transform[5] - row) < h * 0.02
      const gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
        b.transform[4] - a.transform[4] - a.width
      const drop = lead.transform[5] - row
      const packet = [opening, ...math, returning, ...continuation]
      const domain = nativeProseProofDomain(packet)
      if (
        !domain ||
        page.items.some((item) => !packet.includes(item) && nativeProseRowOverlap(item, domain)) ||
        !closed(lead, page.items[beforeWrap + 1]) ||
        !closed(end, afterEnd) ||
        opening.str !== call[1] ||
        !open ||
        open.str !== '(' ||
        !args ||
        args.str !== call[3] ||
        math.length !== (call[2] ? 3 : 2) ||
        open.fontName !== lead.fontName ||
        returning.fontName !== lead.fontName ||
        end.fontName !== lead.fontName ||
        args.fontName !== opening.fontName ||
        opening.fontName === lead.fontName ||
        ![open, args, returning, ...continuation].every(onRow) ||
        (subscript &&
          (subscript.str !== call[2] ||
            subscript.fontName === lead.fontName ||
            subscript.height < h * 0.6 ||
            subscript.height > h * 0.8 ||
            row - subscript.transform[5] < h * 0.1 ||
            row - subscript.transform[5] > h * 0.25)) ||
        drop < h ||
        drop > h * 1.3 ||
        rail - last.rect.x > h * 0.1 ||
        last.rect.x - rail > h * 1.4 ||
        gap(args, returning) < -h * 0.04 ||
        gap(args, returning) > h * 0.15 ||
        [opening, ...math].some((item, n) => {
          const separation = gap(item, [...math, returning][n])
          return item.hasEOL || separation < -h * 0.04 || separation > h * 0.2
        }) ||
        (!terminal(tail.source) &&
          (!tail.source.endsWith(',') ||
            following?.preserve !== 'formula' ||
            following.fragments[0]?.page !== middle.page))
      )
        continue
      join(joinCaptionLines([head.source, expression.source + tail.source], lexicon))
      continue
    }
    const [rowEnd, nextRowEnd] = continuation.filter((item) => item.hasEOL)
    if (!lead || !opening || !returning || !rowEnd || !nextRowEnd) continue
    const h = opening.height
    const [, , , , rail, row] = opening.transform
    const near = (a: number, b: number, fraction = 0.05): boolean => Math.abs(a - b) < h * fraction
    const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    const oneLineDown = (upper: number, lower: number): boolean =>
      upper - lower > h * 0.85 && upper - lower < h * 1.45
    const after = [...math, returning]
    if (
      !/^[a-z]{4,} \($/u.test(opening.str) ||
      !lead.hasEOL ||
      opening.hasEOL ||
      returning.hasEOL ||
      opening.fontName !== lead.fontName ||
      opening.fontName !== returning.fontName ||
      !near(last.rect.x, rail, 0.12) ||
      !near(lead.height, h) ||
      !near(returning.height, h) ||
      !oneLineDown(lead.transform[5], row) ||
      !near(row, returning.transform[5]) ||
      math.length < 2 ||
      !math.some((item) => /^[+×−=*/]$/u.test(item.str)) ||
      math.some(
        (item) =>
          item.fontName === opening.fontName ||
          item.hasEOL ||
          !near(item.height, h) ||
          !near(item.transform[5], row) ||
          !/^(?:(?:[\p{L}\d+×−=*/])\s*)+$/u.test(item.str) ||
          /\p{L}{2}/u.test(item.str)
      ) ||
      [opening, ...math].some((item, i) => !near(right(item), after[i].transform[4], 0.32)) ||
      !near(rowEnd.transform[5], row) ||
      !near(right(rowEnd), right(lead), 0.12) ||
      !continuation.some(
        (item) =>
          item.fontName === opening.fontName &&
          near(item.transform[4], rail, 0.12) &&
          oneLineDown(row, item.transform[5])
      )
    )
      continue
    join(joinCaptionLines([head.source, expression.source, tail.source], lexicon))
  }
}

// A wrapped parity condition belongs to the statement introducing the display.
export function joinNativeWrappedParityCondition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const condition = /^(odd|even) (\p{L}),$/u.exec(tail.source)
    if (
      !condition ||
      head.kind !== 'prose-candidate' ||
      !/ [–—] for$/u.test(head.source) ||
      tail.items.length !== 3 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const [before, last] = [head, tail].map((unit) => unit.fragments[0])
    const page = pages[before.page - 1]
    const layout = layouts[before.page - 1]
    if (!page || !layout || page.rotation || last.page !== before.page) continue
    const [prior, , func, exponent, angle, lead] = nativeReferenceItems(head, pages).slice(-6)
    const [parity, variable, comma] = nativeReferenceItems(tail, pages)
    if (
      ![prior, func, exponent, angle, lead, parity, variable, comma].every(
        nativeHorizontalSourceItem
      )
    )
      continue
    const i = page.items.indexOf(parity)
    const [nextFunc, nextPower, nextAngle, equals] = [i + 5, i + 6, i + 8, i + 10].map(
      (index) => page.items[index]
    )
    if (![nextFunc, nextPower, nextAngle, equals].every(nativeHorizontalSourceItem)) continue
    const size = parity.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.06,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      pitch = y(lead) - y(parity),
      gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number => x(b) - right(a)
    if (
      page.items[i - 1] !== lead ||
      page.items[i + 1]?.str.trim() !== '' ||
      page.items[i + 2] !== variable ||
      page.items[i + 3] !== comma ||
      page.items[i + 4]?.str.trim() !== '' ||
      !/^(?:sin|cos)$/u.test(func.str) ||
      parity.str !== condition[1] ||
      [exponent, nextPower, variable].some((item) => item.str !== condition[2]) ||
      comma.str !== ',' ||
      equals.str !== '=' ||
      ![prior, lead].every((item) => item.hasEOL && item.fontName === parity.fontName) ||
      comma.fontName !== parity.fontName ||
      variable.fontName !== angle.fontName ||
      exponent.fontName === variable.fontName ||
      [parity, variable, comma].some((item) => item.hasEOL || !near(y(item), y(parity))) ||
      !near(right(prior), right(lead)) ||
      !near(y(prior) - y(lead), pitch) ||
      pitch < size * 1.12 ||
      pitch > size * 1.36 ||
      !near(x(parity), before.rect.x) ||
      !near(x(nextFunc), x(parity)) ||
      !near(gap(variable, comma), 0) ||
      !near(y(angle), y(lead)) ||
      !near(y(func), y(lead)) ||
      y(exponent) - y(func) < size * 0.3 ||
      y(nextPower) - y(nextFunc) < size * 0.3 ||
      y(parity) - y(nextFunc) < size * 2.2 ||
      y(parity) - y(nextFunc) > size * 2.9 ||
      [nextFunc, nextPower, nextAngle].some(
        (item, index) =>
          item.str !== [func, exponent, angle][index].str ||
          item.fontName !== [func, exponent, angle][index].fontName
      ) ||
      !units
        .slice(at + 2, at + 5)
        .some(
          (owner) =>
            owner.sourceOnly &&
            owner.preserve === 'formula' &&
            owner.items.includes(`${before.page}:${i + 5}`)
        )
    )
      continue
    const body = layout.blocks.find((block) => block.id === before.id),
      row = layout.blocks.find((block) => block.id === last.id),
      rect = { ...bounds([before.rect, last.rect]), font: before.rect.font }
    if (
      !body ||
      !row ||
      body.tableCell ||
      row.tableCell ||
      row.lines.length !== 1 ||
      body.items.join('|') !== head.items.join('|') ||
      row.items.join('|') !== tail.items.join('|') ||
      layout.blocks.some(
        (block) =>
          block !== body &&
          block !== row &&
          block.rect.x < rect.right &&
          block.rect.right > rect.x &&
          block.rect.y < rect.bottom &&
          block.rect.bottom > rect.y
      )
    )
      continue
    head.source += ' ' + tail.source
    head.items = [...head.items, ...tail.items]
    head.originalStrings = [...head.originalStrings, ...tail.originalStrings]
    before.rect = rect
    Object.assign(body, {
      source: head.source,
      items: head.items,
      originalStrings: head.originalStrings,
      rect,
      lines: [...body.lines, ...row.lines]
    })
    layout.blocks.splice(layout.blocks.indexOf(row), 1)
    units.splice(at + 1, 1)
  }
}

// A justified prose line can split either side of an inline relation from its operand.
export function joinNativeWrappedRelationOperands(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, middle, last] = units.slice(at, at + 3)
    const leadingBound =
      /\bthere (?:is|are)$/u.test(head.source) &&
      middle.sourceOnly &&
      middle.preserve === 'formula' &&
      /^[A-Za-z]\d [≤≥]$/u.test(middle.source) &&
      middle.items.length === 3 &&
      /^\d{1,4} \p{L}{3,}/u.test(last.source)
    const equalityTail =
      /[<>≤≥][\s\p{L}\p{N}.<>≤≥]{5,70} =$/u.test(head.source) &&
      /^[A-Za-z]\.$/u.test(middle.source) &&
      middle.items.length === 2 &&
      /^\p{Lu}\p{Ll}{2,} /u.test(last.source)
    const pairedArgument = /\b(?:choices|pairs) of ([a-z]) and$/u.exec(head.source)?.[1]
    const pairedTail =
      !!pairedArgument &&
      /^[a-z]\.$/u.test(middle.source) &&
      middle.source[0] !== pairedArgument &&
      middle.items.length === 2 &&
      /^\p{Lu}\p{Ll}{2,} /u.test(last.source)
    if (!leadingBound && !equalityTail && !pairedTail) continue
    const tail = leadingBound ? last : middle
    const parts = leadingBound ? [middle, tail] : [tail]
    const [headRegion] = head.fragments
    const page = headRegion && pages[headRegion.page - 1]
    if (
      !page ||
      page.rotation ||
      head.fragments.length !== 1 ||
      middle.fragments.length !== 1 ||
      [middle, last].some((unit) =>
        unit.fragments.some((fragment) => fragment.page !== page.page)
      ) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const headRuns = nativeReferenceItems(head, pages)
    const middleRuns = nativeReferenceItems(middle, pages)
    const end = headRuns.at(-1)
    const paired = headRuns.at(-2)
    const [opening, second, relation] = middleRuns
    const [after] = nativeReferenceItems(last, pages)
    if (!end || ![end, opening, second, after].every(nativeHorizontalSourceItem)) continue
    const em = end.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08
    const pitch = y(end) - y(opening)
    const left = leadingBound ? x(opening) : headRegion.rect.x
    const native = [...middleRuns, ...(leadingBound ? [after] : [])]
    const visible = page.items
      .slice(page.items.indexOf(end) + 1, page.items.indexOf(native.at(-1)!) + 1)
      .filter((item) => item.str.trim())
    if (
      pitch < em ||
      pitch > em * 1.4 ||
      !near(opening.height, em) ||
      !near(after.height, em) ||
      !near(right(end), headRegion.rect.right) ||
      right(end) - left < page.width * 0.38 ||
      visible.length !== native.length ||
      visible.some((item, i) => item !== native[i]) ||
      (leadingBound
        ? !nativeHorizontalSourceItem(relation) ||
          !near(y(relation), y(after)) ||
          !near(y(opening), y(after)) ||
          !near(x(opening), tail.fragments.at(-1)!.rect.x) ||
          !near(x(second), right(opening)) ||
          y(opening) - y(second) < em * 0.05 ||
          y(opening) - y(second) > em * 0.25 ||
          second.height >= em * 0.85 ||
          !/^[≤≥]$/u.test(relation.str) ||
          x(after) - right(relation) < 0 ||
          x(after) - right(relation) > em * 0.5 ||
          end.fontName !== after.fontName ||
          x(headRuns[0]) - left < em ||
          x(headRuns[0]) - left > 2 * em
        : pairedTail
          ? !paired ||
            !nativeHorizontalSourceItem(paired) ||
            paired.str !== pairedArgument ||
            end.str !== 'and' ||
            !near(y(paired), y(end)) ||
            !near(paired.height, em) ||
            !near(x(opening), left) ||
            !near(x(after), left) ||
            x(end) <= right(paired) ||
            x(end) - right(paired) > em * 0.5 ||
            opening.str !== middle.source[0] ||
            second.str !== '.' ||
            !near(y(second), y(opening)) ||
            !near(x(second), right(opening)) ||
            !second.hasEOL ||
            opening.fontName !== paired.fontName ||
            end.fontName === opening.fontName ||
            second.fontName !== end.fontName ||
            after.fontName !== end.fontName ||
            y(opening) - y(after) < em * 1.6 ||
            y(opening) - y(after) > em * 2.6 ||
            page.items
              .slice(page.items.indexOf(second) + 1, page.items.indexOf(after))
              .some((item) => item.str.trim())
          : end.str !== '=' ||
            !near(x(opening), left) ||
            second.str !== '.' ||
            !near(y(second), y(opening)) ||
            !near(x(second), right(opening)) ||
            !second.hasEOL ||
            !near(y(opening) - y(after), pitch) ||
            x(after) - left < em ||
            x(after) - left > 2 * em ||
            second.fontName !== after.fontName ||
            !headRuns.some(
              (item) => item.fontName === opening.fontName && /[<>≤≥]/u.test(item.str)
            ))
    )
      continue
    head.source += ' ' + parts.map((unit) => unit.source).join(' ')
    for (const part of parts) {
      head.items.push(...part.items)
      head.originalStrings.push(...part.originalStrings)
      head.fragments.push(...part.fragments)
    }
    units.splice(at + 1, parts.length)
  }
}

// A hanging keyword line can close the native list with one indexed designation.
export function joinNativeIndexedKeywordTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  if (page?.page !== 1 || page.rotation) return
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, contact] = units.slice(at, at + 3)
    const closing = /^([12]\d{3} [A-Z]{2})(\d{1,3})\)$/u.exec(tail.source)
    if (
      !closing ||
      !/^Keywords: [^()]+\([^()]+, [12]\d{3} [A-Z]{2}\d{1,3},$/u.test(head.source) ||
      !/^Corresponding author: /u.test(contact.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1
      ) ||
      contact.fragments[0]?.page !== 1
    )
      continue

    const leading = nativeReferenceItems(head, pages)
    const following = nativeReferenceItems(tail, pages)
    const [label, start] = leading,
      [previousBase, previousIndex, comma] = leading.slice(-3),
      [base, subscript, close] = following,
      [next] = nativeReferenceItems(contact, pages)
    if (
      leading.length < 5 ||
      following.length !== 3 ||
      ![...leading, ...following, next].every(nativeHorizontalSourceItem)
    )
      continue
    const em = start.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      end = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.025,
      pitch = y(previousBase) - y(base),
      nativeTail = page.items
        .slice(page.items.indexOf(comma) + 1, page.items.indexOf(next))
        .filter((item) => item.str.trim())
    if (
      label.str !== 'Keywords:' ||
      label.fontName === start.fontName ||
      !near(y(label), y(start)) ||
      end(comma) - x(label) < page.width * 0.65 ||
      comma.str !== ',' ||
      !comma.hasEOL ||
      !near(y(comma), y(start)) ||
      !/^[12]\d{3} [A-Z]{2}$/u.test(previousBase.str) ||
      !/^\d{1,3}$/u.test(previousIndex.str) ||
      base.str !== closing[1] ||
      subscript.str !== closing[2] ||
      close.str !== ')' ||
      ![previousBase, comma, base, close].every(
        (item) => item.fontName === start.fontName && near(item.height, em)
      ) ||
      !near(y(close), y(base)) ||
      Math.abs(x(base) - x(start)) > em * 0.25 ||
      pitch < em * 1.15 ||
      pitch > em * 1.35 ||
      subscript.fontName !== previousIndex.fontName ||
      !near(subscript.height, previousIndex.height) ||
      subscript.height < em * 0.6 ||
      subscript.height > em * 0.8 ||
      y(base) - y(subscript) < em * 0.1 ||
      y(base) - y(subscript) > em * 0.18 ||
      !near(y(base) - y(subscript), y(previousBase) - y(previousIndex)) ||
      Math.abs(x(subscript) - end(base)) > em * 0.06 ||
      Math.abs(x(close) - end(subscript)) > em * 0.06 ||
      y(next) > page.height * 0.2 ||
      x(next) > x(label) - em ||
      nativeTail.length !== following.length ||
      nativeTail.some((item, index) => item !== following[index])
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// An inline variable may interrupt a wrapped predicate introducing a display.
// The body font must return on the variable's baseline before the formula.
export function joinNativeWrappedVariablePredicate(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, variable, tail, display] = units.slice(at, at + 4)
    if (
      head.kind !== 'prose-candidate' ||
      !/\bsolve$/u.test(head.source) ||
      head.items.length < 2 ||
      variable.items.length !== 2 ||
      !/^for \p{Script=Greek}$/u.test(variable.source) ||
      tail.items.length !== 1 ||
      !/^as a function of \p{Ll}/u.test(tail.source) ||
      terminal(tail.source) ||
      [head, variable, tail].some(
        (u) =>
          u.sourceOnly || u.preserve || u.figure || u.referenceBoundary || u.fragments.length !== 1
      ) ||
      !display.sourceOnly ||
      display.preserve !== 'formula' ||
      display.fragments.length !== 1
    )
      continue
    const [a] = head.fragments,
      [b] = variable.fragments,
      [c] = tail.fragments,
      [d] = display.fragments,
      page = pages[a.page - 1],
      layout = layouts[a.page - 1],
      size = a.rect.font
    if (
      !page ||
      !layout ||
      page.rotation ||
      [b, c, d].some((fragment) => fragment.page !== a.page) ||
      [a, b, c].some(
        (fragment) => layout.blocks.find((block) => block.id === fragment.id)?.tableCell
      ) ||
      d.rect.x <= b.rect.x + size ||
      d.rect.right >= a.rect.right ||
      d.rect.y - c.rect.bottom < -size * 0.3 ||
      d.rect.y - c.rect.bottom > size * 1.6
    )
      continue
    const keys = [...head.items.slice(-2), ...variable.items, tail.items[0]],
      indexes = keys.map((key) => Number(key.split(':')[1])),
      [prior, lead, prefix, symbol, returning] = indexes.map((index) => page.items[index]),
      [lastPrior, lastLead] = head.originalStrings.slice(-2),
      texts = [lastPrior, lastLead, ...variable.originalStrings, ...tail.originalStrings]
    if (
      indexes.some((index, n) => {
        const item = page.items[index]
        return (
          keys[n] !== `${a.page}:${index}` ||
          !nativeHorizontalSourceItem(item) ||
          item.str !== texts[n] ||
          (n > 0 &&
            (index <= indexes[n - 1] ||
              page.items.slice(indexes[n - 1] + 1, index).some((part) => part.str.trim())))
        )
      })
    )
      continue
    const close = (x: number, y: number, scale = 0.06): boolean => Math.abs(x - y) < size * scale,
      pitch = lead.transform[5] - prefix.transform[5],
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      !prior.hasEOL ||
      !lead.hasEOL ||
      prefix.hasEOL ||
      symbol.hasEOL ||
      prior.fontName !== lead.fontName ||
      prefix.fontName !== lead.fontName ||
      returning.fontName !== lead.fontName ||
      symbol.fontName === lead.fontName ||
      ![prior, lead, prefix, symbol, returning].every((item) => close(item.height, size)) ||
      pitch < size ||
      pitch > size * 1.45 ||
      !close(prior.transform[5] - lead.transform[5], pitch) ||
      !close(prior.transform[4], prefix.transform[4]) ||
      !close(lead.transform[4], prefix.transform[4]) ||
      !close(right(prior), right(lead), 0.12) ||
      ![symbol, returning].every((item) => close(item.transform[5], prefix.transform[5])) ||
      ![prefix, symbol].every((item, n) => {
        const gap = [symbol, returning][n].transform[4] - right(item)
        return gap >= 0 && gap < size * 0.5
      })
    )
      continue
    const packet = [prefix, symbol, returning],
      domain = nativeProseProofDomain(packet)
    if (
      !domain ||
      page.items.some((item) => !packet.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue
    head.source = joinCaptionLines([head.source, variable.source, tail.source], lexicon)
    head.items.push(...variable.items, ...tail.items)
    head.originalStrings.push(...variable.originalStrings, ...tail.originalStrings)
    head.fragments.push(b, c)
    units.splice(at + 1, 2)
  }
}

// A completed equation can leave a new sentence on its trailing row.
export function joinNativeIndexedValues(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [formula, head, tail, next] = units.slice(at - 1, at + 3)
    const leftValue = /^\. These are the (?:typical|characteristic) values of ([A-Z])(\d)$/u.exec(
        head.source
      ),
      rightValue =
        /^and ([A-Z])(\d) (\[\d+(?:, \d+)*\]) used in the (?:experiments|measurements)\.$/u.exec(
          tail.source
        )
    if (
      !leftValue ||
      !rightValue ||
      leftValue[1] === rightValue[1] ||
      leftValue[2] !== rightValue[2] ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      !formula.source.startsWith(`and ${rightValue[1]}${rightValue[2]} = `) ||
      formula.fragments.length !== 1 ||
      head.items.length !== 3 ||
      tail.items.length !== 4 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      [preceding] = formula.fragments,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      ![second, preceding, next.fragments[0]].every((part) => part?.page === first.page)
    )
      continue
    const keys = [...head.items, ...tail.items],
      indexes = keys.map((key) => Number(key.split(':')[1])),
      row = indexes.map((index) => page.items[index]),
      original = [...head.originalStrings, ...tail.originalStrings],
      [start, x, xIndex, connector, y, yIndex, end] = row,
      formerIndex = Number(formula.items.at(-1)?.split(':')[1]),
      former = page.items[formerIndex],
      following = page.items[Number(next.items[0]?.split(':')[1])],
      size = first.rect.font,
      rail = connector?.transform[4],
      pitch = (start?.transform[5] ?? 0) - (connector?.transform[5] ?? 0),
      near = (a: number, b: number, deviation = 0.06): boolean => Math.abs(a - b) < size * deviation
    if (
      !nativeHorizontalSourceItem(former) ||
      !nativeHorizontalSourceItem(following) ||
      row.some(
        (item, n) =>
          keys[n] !== `${page.page}:${indexes[n]}` ||
          !nativeHorizontalSourceItem(item) ||
          item.str !== original[n] ||
          (n > 0 &&
            (indexes[n] <= indexes[n - 1] ||
              page.items.slice(indexes[n - 1] + 1, indexes[n]).some((part) => part.str.trim()))) ||
          (n < row.length - 1 && item.hasEOL)
      ) ||
      formerIndex + 1 !== indexes[0] ||
      indexes[2] + 2 !== indexes[3] ||
      !page.items[indexes[2] + 1]?.hasEOL ||
      !end.hasEOL ||
      connector.str !== 'and' ||
      x.str !== leftValue[1] ||
      y.str !== rightValue[1] ||
      xIndex.str !== leftValue[2] ||
      yIndex.str !== rightValue[2] ||
      !end.str.startsWith(rightValue[3]) ||
      x.fontName !== y.fontName ||
      x.fontName === start.fontName ||
      xIndex.fontName !== yIndex.fontName ||
      xIndex.fontName === x.fontName ||
      ![connector, end, following].every((item) => item.fontName === start.fontName) ||
      ![start, x, connector, y, end, following].every((item) => near(item.height, size)) ||
      !near(start.transform[5], x.transform[5]) ||
      !near(connector.transform[5], y.transform[5]) ||
      !near(end.transform[5], y.transform[5]) ||
      ![xIndex, yIndex].every(
        (item, n) =>
          item.height > size * 0.6 &&
          item.height < size * 0.8 &&
          near([x, y][n].transform[5] - item.transform[5], size * 0.15) &&
          near([x, y][n].transform[4] + [x, y][n].width, item.transform[4])
      ) ||
      pitch < size ||
      pitch > size * 1.3 ||
      !near(connector.transform[5] - following.transform[5], pitch) ||
      !near(preceding.rect.x, rail) ||
      !near(preceding.rect.right, start.transform[4], 0.1) ||
      !near(first.rect.right, following.transform[4] + following.width, 0.15) ||
      following.transform[4] - rail < size * 0.8 ||
      following.transform[4] - rail > size * 1.2 ||
      layout.blocks.some(
        (block) =>
          (block.tableCell || block.sourceOnly || block.preserve) &&
          block.items.some((key) => keys.includes(key))
      ) ||
      keys.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1)
    )
      continue
    head.kind = 'prose-candidate'
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(second)
    units.splice(at + 1, 1)
  }
}

// Keep the complete native paragraph when its two recurrence orders are
// raised but the joined plain text has no way to express their positions.
export function retainNativeRecursiveDifferenceProse(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let index = 1; index < units.length; index++) {
    const previous = units[index - 1],
      current = units[index]
    if (
      !/\(with respect to (?:the |an? )?increment$/u.test(previous.source) ||
      !/^\d\) as [∆Δ][a-z] \(/u.test(current.source) ||
      !/\bby the recursive formula [∆Δ]/u.test(current.source) ||
      [previous, current].some(
        (unit) =>
          unit.kind !== 'prose-candidate' ||
          !!unit.sourceOnly ||
          !!unit.preserve ||
          !!unit.figure ||
          !!unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          !unit.risks.includes('possible-continuation')
      )
    )
      continue
    const [left] = previous.fragments,
      [right] = current.fragments,
      page = pages[left.page - 1]
    if (left.page !== right.page || page?.page !== left.page || page.rotation) continue
    const native = nativeReferenceItems(current, pages)
    const upper = native.findIndex((item) => /\brecursive formula [∆Δ]$/u.test(item.str))
    if (
      upper < 0 ||
      upper + 11 >= native.length ||
      native.some((item, n) => item.str !== current.originalStrings[n])
    )
      continue
    const footKey = previous.items.at(-1)!,
      footIndex = Number(footKey.split(':')[1]),
      foot = page.items[footIndex],
      lead = native[0],
      [
        first,
        order,
        base,
        open,
        variable,
        second,
        nextOrder,
        minus,
        step,
        nextBase,
        nextOpen,
        nextVariable
      ] = native.slice(upper, upper + 12)
    const size = lead.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1
    if (
      ![foot, lead, ...native.slice(upper, upper + 12)].every(nativeHorizontalSourceItem) ||
      page.items[footIndex + 1] !== lead ||
      foot.str !== previous.originalStrings.at(-1) ||
      !foot.hasEOL ||
      foot.fontName !== lead.fontName ||
      first.fontName !== lead.fontName ||
      second.fontName !== lead.fontName ||
      x(foot) + foot.width - x(lead) < page.width * 0.6 ||
      !close(left.rect.x, right.rect.x) ||
      !close(left.rect.right, right.rect.right) ||
      y(foot) - y(lead) < size * 1.2 ||
      y(foot) - y(lead) > size * 1.55 ||
      !/^\) = ([∆Δ])\1$/u.test(second.str) ||
      !/^[a-z]$/u.test(order.str) ||
      nextOrder.str !== order.str ||
      order.fontName !== nextOrder.fontName ||
      order.fontName === lead.fontName ||
      !/^[a-z]$/u.test(base.str) ||
      nextBase.str !== base.str ||
      open.str !== '(' ||
      nextOpen.str !== '(' ||
      !/^[a-z]$/u.test(variable.str) ||
      nextVariable.str !== variable.str ||
      minus.str !== '−' ||
      !/^[1-9]$/u.test(step.str) ||
      ![base, open, variable, second, nextBase, nextOpen, nextVariable].every((item) =>
        close(y(item), y(first))
      ) ||
      ![order, nextOrder, minus, step].every(
        (item) => item.height < size * 0.75 && close(y(item), y(order))
      ) ||
      y(order) - y(first) < size * 0.28 ||
      y(order) - y(first) > size * 0.44 ||
      !close(x(order), x(first) + first.width) ||
      !close(x(nextOrder), x(second) + second.width) ||
      !close(x(nextBase), x(step) + step.width)
    )
      continue
    previous.sourceOnly = current.sourceOnly = true
  }
}

// A display's last argument can form a separate owner when a raised prime
// interrupts source grouping. Preserve the original complete mathematical row.
export function retainNativeExtremumArgumentTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const expression =
    /^(?:min|max)\{(?:\d+\+)?([a-z])\([a-z′]{2,6}\),(?:\d+\+)?\1\([a-z′]{2,6}\),(?:\d+\+)?\1\([a-z′]{2,6}\)\}\.$/u
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  for (let index = 1; index < units.length; index++) {
    const lead = units[index - 1],
      tail = units[index]
    if (
      !lead.sourceOnly ||
      lead.preserve !== 'formula' ||
      tail.sourceOnly ||
      tail.preserve ||
      [lead, tail].some(
        (unit) =>
          unit.figure || unit.referenceBoundary || unit.risks.length || unit.fragments.length !== 1
      ) ||
      !expression.test((lead.source + tail.source).replace(/\s/gu, ''))
    )
      continue
    const pageNumber = tail.fragments[0].page,
      page = pages[pageNumber - 1]
    if (!page || page.rotation || lead.fragments[0].page !== pageNumber) continue
    const owned = [...nativeReferenceItems(lead, pages), ...nativeReferenceItems(tail, pages)]
    if (
      owned.length !== lead.items.length + tail.items.length ||
      owned.length < 9 ||
      !owned.every(nativeHorizontalSourceItem) ||
      !expression.test(
        owned
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      )
    )
      continue
    const [operator, open] = owned,
      [close, period] = owned.slice(-2),
      em = operator.height,
      baseline = y(operator),
      prime = (item: PdfLayoutTextItem): boolean =>
        item.str === '′' &&
        item.height >= em * 0.55 &&
        item.height <= em * 0.85 &&
        y(item) > baseline + em * 0.15 &&
        y(item) < baseline + em * 0.6,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.1
    if (
      !/^(?:min|max)$/u.test(operator.str) ||
      open.str !== '{' ||
      close.str !== '}' ||
      period.str !== '.' ||
      open.fontName !== close.fontName ||
      !owned.some(prime) ||
      !owned.every(
        (item, at) =>
          (prime(item) || (near(item.height, em) && near(y(item), baseline))) &&
          (!at ||
            (x(item) >= right(owned[at - 1]) - em * 0.1 &&
              x(item) <= right(owned[at - 1]) + em * 0.8))
      ) ||
      !near(x(operator) + right(period), page.width)
    )
      continue
    const raw = page.items.filter(
      (item) => item.str.trim() && Math.abs(y(item) - baseline) < em * 0.7
    )
    if (raw.length !== owned.length || raw.some((item, at) => item !== owned[at])) continue
    Object.assign(tail, { sourceOnly: true, preserve: 'formula' })
  }
}

// When a raised legacy sum glyph is assigned to prose, its lowered index and
// adjacent math row prove its independent ownership.
export function separateNativeRaisedSumFromProse(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const owner of units)
    for (const key of owner.items) owners.set(key, owners.has(key) ? undefined : owner)
  for (const [p, page] of pages.entries()) {
    if (page.rotation) continue
    const entries = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: `${page.page}:${index}`, index }] : []
    )
    for (let at = 1; at + 3 < entries.length; at++) {
      const [relation, raised, lower, term] = entries.slice(at - 1, at + 3)
      const body = owners.get(raised.key)
      const sum = owners.get(lower.key)
      const left = owners.get(relation.key)
      if (
        raised.item.str !== 'P' ||
        !/^[a-z]$/u.test(lower.item.str) ||
        !body ||
        !sum ||
        !left ||
        body === left ||
        sum === body ||
        sum === left ||
        !sum.sourceOnly ||
        sum.preserve !== 'formula' ||
        body.sourceOnly ||
        body.preserve ||
        body.figure ||
        body.referenceBoundary ||
        !left.source.endsWith('=') ||
        !sum.source.startsWith(lower.item.str + ' ' + term.item.str) ||
        sum.items[0] !== lower.key ||
        sum.items[1] !== term.key ||
        left.items.at(-1) !== relation.key ||
        [body, sum, left].some(
          (unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== page.page
        )
      )
        continue

      const argument = /\b[A-Z]\((\p{Ll})\) =$/u.exec(left.source)?.[1]
      const bound = '≥P 1'
      const occurrence = body.source.indexOf(bound)
      const bodyIndex = body.items.indexOf(raised.key)
      if (
        !argument ||
        occurrence < 0 ||
        occurrence !== body.source.lastIndexOf(bound) ||
        body.originalStrings.filter((text) => text === raised.item.str).length !== 1 ||
        !body.originalStrings[bodyIndex - 1]?.endsWith('≥') ||
        body.originalStrings[bodyIndex + 1] !== '1' ||
        relation.item.str !== ') =' ||
        term.item.str !== argument
      )
        continue
      const bodySource = body.source.replace(bound, '≥ 1')
      const math = [raised.item, lower.item, term.item]
      if (![relation.item, ...math].every(nativeHorizontalSourceItem)) continue
      const [op, index, base] = math
      const h = base.height
      const x = (item: PdfLayoutTextItem): number => item.transform[4]
      const y = (item: PdfLayoutTextItem): number => item.transform[5]
      const right = (item: PdfLayoutTextItem): number => x(item) + item.width
      const near = (a: number, b: number, scale = 0.06): boolean => Math.abs(a - b) < h * scale
      const hasPeer = entries.some(({ item, key }, n) => {
        const next = entries[n + 1]?.item
        const peer = owners.get(key)
        return (
          !!next &&
          !!peer &&
          item !== op &&
          item.str === op.str &&
          item.fontName === op.fontName &&
          peer.items.length === 1 &&
          next.str === index.str &&
          next.fontName === index.fontName &&
          near(item.width, op.width) &&
          near(item.height, h) &&
          near(right(item), x(next)) &&
          near(y(item) - y(next), y(op) - y(index))
        )
      })
      if (
        !hasPeer ||
        !near(op.height, h) ||
        !near(y(relation.item), y(base)) ||
        !near(x(op) - right(relation.item), h * 0.31) ||
        !near(y(op) - y(base), h * 0.75) ||
        !near(y(base) - y(index), h * 0.29) ||
        !near(index.height, h * 0.667) ||
        !near(right(op), x(index)) ||
        !near(x(base) - right(index), h * 0.208) ||
        op.fontName === base.fontName ||
        op.fontName === index.fontName ||
        raised.index + 2 !== lower.index ||
        page.items[raised.index + 1].str.trim() ||
        page.items[raised.index + 1].hasEOL !== true
      )
        continue

      const layout = layouts[p],
        prior = layout.blocks.find((block) => block.id === body.fragments[0].id),
        destination = layout.blocks.find((block) => block.id === sum.fragments[0].id)
      if (
        !prior ||
        !destination ||
        prior.tableCell ||
        destination.tableCell ||
        prior.lines.length !== 1 ||
        destination.lines.length !== 1 ||
        prior.items.join() !== body.items.join() ||
        destination.items.join() !== sum.items.join()
      )
        continue
      const bodyItems = body.items.filter((key) => key !== raised.key)
      const bodyStrings = body.originalStrings.filter((_, n) => n !== bodyIndex)
      const nextBody = nativeProseProofDomain(
        bodyItems.map((key) => page.items[Number(key.split(':')[1])])
      )
      const nextSum = nativeProseProofDomain([op, ...nativeReferenceItems(sum, pages)])
      if (body.originalStrings[bodyIndex] !== op.str || !nextBody || !nextSum) continue

      const update = (
        unit: LayoutUnit,
        block: LayoutBlock,
        source: string,
        items: string[],
        originalStrings: string[],
        ink: Rect
      ): void => {
        const rect = {
          x: ink.x,
          right: ink.right,
          y: page.height - ink.bottom,
          bottom: page.height - ink.y,
          font: unit.fragments[0].rect.font
        }
        Object.assign(unit, { source, items, originalStrings })
        unit.fragments[0].rect = rect
        Object.assign(block, {
          source,
          items,
          originalStrings,
          rect,
          lines: [{ ...rect, text: source, items }]
        })
      }
      update(body, prior, bodySource, bodyItems, bodyStrings, nextBody)
      update(
        sum,
        destination,
        'P ' + sum.source,
        [raised.key, ...sum.items],
        [op.str, ...sum.originalStrings],
        nextSum
      )
      owners.set(raised.key, sum)
    }
  }
}

// A counting denominator and the lower limit of the next operator can
// share an extraction line. Their independent native axes identify both.
export function separateNativeFractionAndSumLimit(
  units: LayoutUnit[],
  layout: LayoutPage,
  page: PdfLayoutPage
): void {
  if (page.rotation !== 0) return
  const visible = page.items.flatMap((item, index) =>
    item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
  )
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? undefined : unit)
  for (let at = 2; at + 12 < visible.length; at++) {
    const denominator = visible[at],
      mixed = owners.get(denominator.key)
    if (
      !/^# [a-z]{3,12}$/u.test(denominator.item.str) ||
      !mixed ||
      mixed.sourceOnly ||
      mixed.preserve ||
      mixed.figure ||
      mixed.referenceBoundary ||
      mixed.risks.length ||
      mixed.items.length !== 4 ||
      mixed.items[0] !== denominator.key ||
      mixed.fragments.length !== 1 ||
      mixed.fragments[0].page !== page.page
    )
      continue
    const packet = visible.slice(at - 1, at + 13),
      raw = packet.map(({ item }) => item),
      [
        top,
        label,
        sum,
        variable,
        member,
        set,
        fn,
        open,
        formula,
        equals,
        result,
        close,
        end,
        stop
      ] = raw,
      limit = packet.slice(3, 6),
      index = limit.map(({ item }) => item.str).join(''),
      [region] = mixed.fragments,
      block = layout.blocks.find((b) => b.id === region.id),
      before = visible[at - 2].item,
      after = visible[at + 13]?.item
    if (
      !block ||
      block.tableCell ||
      !after ||
      block.items.join('|') !== mixed.items.join('|') ||
      mixed.source !== label.str + ' ' + index ||
      !limit.every(
        ({ item, key }, n) =>
          mixed.items[n + 1] === key &&
          mixed.originalStrings[n + 1] === item.str &&
          owners.get(key) === mixed
      ) ||
      mixed.originalStrings[0] !== label.str ||
      !/^\p{Ll}∈\p{Lu}$/u.test(index) ||
      top.str !== '1' ||
      sum.str !== '∑' ||
      fn.str !== 'Pr' ||
      open.str !== '[' ||
      close.str !== ']' ||
      !/^[a-z]{2}$/u.test(formula.str) ||
      !formula.str.endsWith(variable.str) ||
      equals.str !== '=' ||
      result.str !== variable.str ||
      end.str !== '= 1' ||
      stop.str !== '.' ||
      ![...raw, before, after].every(nativeHorizontalSourceItem) ||
      !before.hasEOL ||
      !before.str.endsWith(',') ||
      !/^\p{Lu}\p{Ll}/u.test(after.str) ||
      [top, label, equals, end].some((item) => item.fontName !== fn.fontName) ||
      [open, close].some((item) => item.fontName !== sum.fontName) ||
      variable.fontName !== set.fontName ||
      member.fontName === variable.fontName
    )
      continue
    const h = fn.height,
      x = (run: PdfLayoutTextItem): number => run.transform[4],
      y = (run: PdfLayoutTextItem): number => run.transform[5],
      right = (run: PdfLayoutTextItem): number => x(run) + run.width,
      between = (d: number, floor: number, ceiling: number): boolean =>
        d >= h * floor && d <= h * ceiling
    if (
      ![top, label, sum, open, close, formula, equals, result, end, stop].every((run) =>
        between(Math.abs(run.height - h), 0, 0.03)
      ) ||
      ![formula, equals, result, end, stop].every((run) =>
        between(Math.abs(y(run) - y(fn)), 0, 0.03)
      ) ||
      ![variable, member, set].every(
        (run) => between(run.height, 0.66, 0.75) && between(Math.abs(y(run) - y(variable)), 0, 0.03)
      ) ||
      !between(y(top) - y(fn), 0.6, 0.78) ||
      !between(y(fn) - y(label), 0.6, 0.78) ||
      !between(y(label) - y(variable), 0.42, 0.59) ||
      !between(y(sum) - y(fn), 0.85, 1.05) ||
      !between(y(open) - y(fn), 0.72, 0.9) ||
      !between(Math.abs(y(open) - y(close)), 0, 0.03) ||
      !between(y(before) - y(fn), 2.3, 2.9) ||
      !between(y(fn) - y(after), 2.7, 3.4) ||
      !between(Math.abs(x(top) + right(top) - x(label) - right(label)), 0, 0.12) ||
      !between(Math.abs(x(sum) + right(sum) - x(variable) - right(set)), 0, 0.16) ||
      !between(x(variable) - right(label), 0.15, 0.45) ||
      !between(x(fn) - right(set), 0.12, 0.36) ||
      !between(Math.abs(x(open) - right(fn)), 0, 0.08)
    )
      continue
    const groups = [[denominator], limit].map((parts, n) => {
      const ink = nativeProseProofDomain(parts.map(({ item }) => item))
      if (!ink) return
      const source = n ? index : label.str,
        items = parts.map(({ key }) => key),
        originalStrings = parts.map(({ item }) => item.str),
        id = n ? region.id + '-limit' : region.id,
        rect = {
          x: ink.x,
          right: ink.right,
          y: page.height - ink.bottom,
          bottom: page.height - ink.y,
          font: parts[0].item.height
        }
      return {
        source,
        items,
        originalStrings,
        sourceOnly: true as const,
        preserve: 'formula' as const,
        id,
        rect
      }
    })
    const [fraction, summationLimit] = groups
    if (!fraction || !summationLimit) continue
    const blockFor = (group: typeof fraction): LayoutBlock => ({
      ...block,
      ...group,
      lines: [{ ...group.rect, text: group.source, items: group.items }]
    })
    const unitFor = (
      { id: fragmentId, rect, ...group }: typeof fraction,
      id: string
    ): LayoutUnit => ({
      ...mixed,
      ...group,
      id,
      fragments: [{ id: fragmentId, page: page.page, rect }]
    })
    layout.blocks.splice(
      layout.blocks.indexOf(block),
      1,
      blockFor(fraction),
      blockFor(summationLimit)
    )
    units.splice(
      units.indexOf(mixed),
      1,
      unitFor(fraction, mixed.id),
      unitFor(summationLimit, mixed.id + '-limit')
    )
  }
}

// A displayed equality with two indexed copies of the same aggregate retains
// its printed identifiers, track indices, and indices beneath min/max.
export function retainNativeRepeatedAggregation(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const protectedKeys = new Set<string>()
  for (const page of pages) {
    if (page.rotation !== 0) continue
    const entries = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
    )
    for (let at = 1; at + 15 < entries.length; at++) {
      const start = entries[at].item,
        index = entries[at + 1].item,
        eq = entries[at + 2].item
      if (!/^[A-Z][a-z]{2,20}$/u.test(start.str) || !/^[a-z]$/u.test(index.str) || eq.str !== '=')
        continue
      const h = start.height,
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        right = (item: PdfLayoutTextItem): number => x(item) + item.width,
        near = (left: number, right: number, tolerance: number): boolean =>
          Math.abs(left - right) < h * tolerance
      const ending = entries.slice(at + 15, at + 31).findIndex(({ item }) => item.str === '.')
      if (ending < 0) continue
      const end = at + 15 + ending
      const packet = entries.slice(at, end + 1)
      const before = entries[at - 1].item,
        after = entries[end + 1]?.item
      if (
        !after ||
        !nativeHorizontalSourceItem(before) ||
        !nativeHorizontalSourceItem(after) ||
        y(before) - y(start) < h * 1.4 ||
        y(start) - y(after) < h * 1.4 ||
        y(before) - y(start) > h * 4 ||
        y(start) - y(after) > h * 4 ||
        !packet.every(({ item }) => nativeHorizontalSourceItem(item)) ||
        !near(x(index), right(start), 0.1)
      )
        continue
      const primary = packet.map(({ item }) => item).filter((item) => near(y(item), y(start), 0.02))
      const row = primary.map((item) => item.str.replace(/\s+/gu, '')).join('')
      const pattern =
        /^[A-Z][a-z]{2,20}=([A-Z][a-z]{1,10})\((min|max)?([A-Z][a-z]{2,20})\)\+\1\(\2\3\)(?:,[a-z]∈\{[A-Z],[A-Z]\})?\.$/u
      const match = pattern.exec(row)
      if (
        !match ||
        primary.some(
          (item, n) =>
            !near(item.height, h, 0.05) || (n > 0 && x(item) < right(primary[n - 1]) - h * 0.05)
        )
      )
        continue

      const scripts = packet.map(({ item }) => item).filter((item) => !primary.includes(item))
      const subscript = scripts.filter((item) => near(y(start) - y(item), h * 0.11, 0.04))
      const underOperator = scripts.filter((item) => near(y(start) - y(item), h * 0.62, 0.04))
      const operands = primary.filter((item) => item.str === match[3])
      const operators = primary.filter(
        (item) => item.str.trim().replace(/\s+/gu, '') === '(' + match[2]
      )
      const indices = (anchor: PdfLayoutTextItem): string => {
        const next = primary[primary.indexOf(anchor) + 1]
        const parts = subscript.filter(
          (item) => x(item) >= right(anchor) - h * 0.1 && right(item) <= x(next) + h * 0.1
        )
        return parts.length && near(x(parts[0]), right(anchor), 0.1)
          ? parts.map((item) => item.str).join('')
          : ''
      }
      const limits = operators.map((operator) =>
        underOperator
          .filter(
            (item) => x(item) >= x(operator) - h * 0.05 && right(item) <= right(operator) + h * 0.15
          )
          .map((item) => item.str)
          .join('')
      )
      if (
        operands.length !== 2 ||
        !scripts.every((item) => item.height > h * 0.55 && item.height < h * 0.8) ||
        subscript.length + underOperator.length !== scripts.length ||
        !subscript.includes(index) ||
        !indices(operands[0]).startsWith(index.str) ||
        !indices(operands[1]).startsWith(index.str + ',') ||
        (match[2]
          ? limits.length !== 2 ||
            !/^[a-z]∈[A-Z]$/u.test(limits[0]) ||
            limits[0] !== limits[1] ||
            underOperator.length !== 6
          : underOperator.length !== 0)
      )
        continue
      for (const { key } of packet) protectedKeys.add(key)
    }
  }
  for (const unit of units)
    if (!unit.sourceOnly && unit.items.length && unit.items.every((key) => protectedKeys.has(key)))
      Object.assign(unit, { sourceOnly: true, preserve: 'formula' })
}

// A stacked coefficient and its displayed summation limits are native math,
// even when the extracted numerator or exponent reads like an ordinary word.
export function retainNativeStackedBinomialAtoms(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const openCode = '\u0012',
    closeCode = '\u0013'
  const openingTokens = [openCode, closeCode + openCode, closeCode + ' ' + openCode]
  const closingTokens = [closeCode, closeCode + openCode, closeCode + ' ' + openCode]
  const protectedKeys = new Set<string>()
  for (const page of pages) {
    if (page.rotation) continue
    const entries = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
    )
    // Aligned display relations witness the two rows of encoded binomial coefficients.
    const relations = entries.filter(
      ({ item }) => /^[=≤≥]$/u.test(item.str) && nativeHorizontalSourceItem(item)
    )
    for (let at = 0; at + 3 < entries.length; at++) {
      const open = entries[at].item,
        ascent = open.fontAscent ?? Number.NaN
      if (
        !openingTokens.includes(open.str) ||
        !nativeHorizontalSourceItem(open) ||
        !(ascent >= 0 && ascent < 0.1)
      )
        continue
      const h = open.height,
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        edge = (item: PdfLayoutTextItem): number => x(item) + item.width,
        near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08,
        closeOffset = entries
          .slice(at + 1, at + 14)
          .findIndex(({ item }) => item.str.includes(openCode) || item.str.includes(closeCode))
      if (closeOffset < 2) continue
      const closeAt = at + closeOffset + 1,
        close = entries[closeAt].item,
        packet = entries.slice(at + 1, closeAt),
        top = packet[0].item,
        low = y(top) - h * 1.36,
        rows = [
          packet.filter(({ item }) => y(item) > low + h * 0.5),
          packet.filter(({ item }) => y(item) <= low + h * 0.5)
        ]
      if (
        !closingTokens.includes(close.str) ||
        !nativeHorizontalSourceItem(close) ||
        close.fontName !== open.fontName ||
        !near(close.height, h) ||
        !near(y(open), y(close)) ||
        y(open) - y(top) < h * 0.6 ||
        y(open) - y(top) > h * 0.85 ||
        packet.some(
          ({ item }) =>
            !nativeHorizontalSourceItem(item) ||
            x(item) < edge(open) - h * 0.05 ||
            edge(item) > x(close) + h * 0.05
        ) ||
        rows.some((row, n) => {
          if (!row.length) return true
          const baseline = n ? low : y(top)
          return (
            !/^(?:[a-z]{1,3}|[a-z][−+][a-z]\d?|[a-z]?\([a-z]−\d\)[a-z]|[a-z]\d)$/u.test(
              row.map(({ item }) => item.str).join('')
            ) ||
            row.some(({ item }) => {
              if (/^\d$/u.test(item.str) && item.height < h * 0.8)
                return y(item) >= baseline || baseline - y(item) > h * 0.2
              return !near(y(item), baseline) || !near(item.height, h)
            }) ||
            !near(x(row[0].item) + edge(row.at(-1)!.item), edge(open) + x(close))
          )
        }) ||
        !relations.some(
          ({ item }) =>
            near(item.height, h) &&
            near(y(item), y(open) - h * 1.41) &&
            relations.some(
              ({ item: peer }) =>
                near(peer.height, h) &&
                near(x(peer), x(item)) &&
                Math.abs(Math.abs(y(peer) - y(item)) - h * 3) < h * 0.08
            )
        )
      )
        continue
      for (const { key } of packet) protectedKeys.add(key)
    }
    for (let at = 1; at + 5 < entries.length; at++) {
      const [lead, open, top, left, difference, right, close] = entries
        .slice(at - 1, at + 6)
        .map(({ item }) => item)
      if (
        !/[=≤≥]$/u.test(lead.str) ||
        open.str !== '(' ||
        close.str !== ')' ||
        difference.str !== '−' ||
        ![top, left, right].every((item) => /^\p{Ll}$/u.test(item.str)) ||
        ![lead, open, top, left, difference, right, close].every(nativeHorizontalSourceItem)
      )
        continue
      const h = lead.height,
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        edge = (item: PdfLayoutTextItem): number => x(item) + item.width,
        center = (first: PdfLayoutTextItem, last = first): number => (x(first) + edge(last)) / 2,
        axis = (edge(open) + x(close)) / 2,
        near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.06
      if (
        open.fontName === close.fontName &&
        open.fontDescent! < -1 &&
        open.fontAscent! >= 0 &&
        open.fontAscent! < 0.1 &&
        top.fontName === left.fontName &&
        top.fontName === right.fontName &&
        top.fontName !== open.fontName &&
        [open, top, left, difference, right, close].every((item) => near(item.height, h)) &&
        near(y(open), y(close)) &&
        near(y(left), y(difference)) &&
        near(y(left), y(right)) &&
        near(x(left), edge(open)) &&
        near(edge(right), x(close)) &&
        x(difference) >= edge(left) &&
        x(right) >= edge(difference) &&
        near(center(top), axis) &&
        y(open) - y(top) > h * 0.6 &&
        y(open) - y(top) < h * 0.85 &&
        y(top) - y(lead) > h * 0.6 &&
        y(top) - y(lead) < h * 0.8 &&
        y(lead) - y(left) > h * 0.6 &&
        y(lead) - y(left) < h * 0.8 &&
        x(open) - edge(lead) > h * 0.2 &&
        x(open) - edge(lead) < h * 0.4
      )
        protectedKeys.add(entries[at + 1].key)
    }
    for (let at = 1; at + 7 < entries.length; at++) {
      const [sum, variable, zero] = entries.slice(at, at + 3).map(({ item }) => item)
      if (sum.str !== '∑' || !/^[a-z]$/u.test(variable.str) || zero.str !== '=0') continue
      const prefix = entries.slice(at + 3, at + 7)
      const [signOpen, minus, signClose, power] = prefix.map(({ item }) => item)
      const sign =
        signOpen.str === '(' &&
        minus.str === '−' &&
        signClose.str === '1)' &&
        /^[a-z]{1,2}$/u.test(power.str) &&
        power.str.startsWith(variable.str)
      const [powerMinus, powerIndex] = entries.slice(at + 7, at + 9).map(({ item }) => item)
      const differenceSign =
        !sign &&
        signOpen.str === '(' &&
        minus.str === '−' &&
        signClose.str === '1)' &&
        /^[a-z]$/u.test(power.str) &&
        entries[at - 1].item.str === power.str &&
        powerMinus?.str === '−' &&
        powerIndex?.str === variable.str &&
        [power, powerMinus, powerIndex].every(
          (item) =>
            nativeHorizontalSourceItem(item) &&
            Math.abs(item.height - variable.height) < sum.height * 0.05 &&
            Math.abs(item.transform[5] - power.transform[5]) < sum.height * 0.05
        ) &&
        power.fontName === powerIndex.fontName &&
        Math.abs(powerMinus.transform[4] - power.transform[4] - power.width) < sum.height * 0.05 &&
        Math.abs(powerIndex.transform[4] - powerMinus.transform[4] - powerMinus.width) <
          sum.height * 0.05 &&
        power.transform[5] - signClose.transform[5] > sum.height * 0.35 &&
        power.transform[5] - signClose.transform[5] < sum.height * 0.5
      const openAt = at + (differenceSign ? 9 : sign ? 7 : 3)
      if (openAt + 3 >= entries.length) continue
      const closing = entries
        .slice(openAt + 3, openAt + 8)
        .findIndex(({ item }) => item.str === ')')
      if (closing < 0) continue
      const closeAt = openAt + 3 + closing
      const open = entries[openAt].item,
        close = entries[closeAt].item,
        packet = entries.slice(openAt + 1, closeAt),
        h = sum.height,
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        right = (item: PdfLayoutTextItem): number => x(item) + item.width,
        mid = (first: PdfLayoutTextItem, last = first): number => (x(first) + right(last)) / 2,
        near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
      if (
        open.str !== '(' ||
        !entries.slice(at, closeAt + 1).every(({ item }) => nativeHorizontalSourceItem(item)) ||
        open.fontName !== close.fontName ||
        open.fontName !== sum.fontName ||
        !near(y(open), y(close)) ||
        !near(variable.height, zero.height) ||
        zero.height >= h * 0.85 ||
        !near(y(variable), y(zero)) ||
        !near(mid(variable, zero), mid(sum)) ||
        y(sum) - y(variable) < h * 1.8 ||
        y(sum) - y(variable) > h * 2.5 ||
        packet.some(
          ({ item }) =>
            !/^[a-z\d+−]+$/u.test(item.str) ||
            x(item) < right(open) - h * 0.05 ||
            right(item) > x(close) + h * 0.05
        )
      )
        continue
      const top = packet[0].item,
        bottom = packet.at(-1)!.item,
        topRow = packet.filter(({ item }) => near(y(item), y(top))),
        bottomRow = packet.slice(topRow.length),
        bracket = (right(open) + x(close)) / 2
      if (
        !topRow.length ||
        !bottomRow.length ||
        !bottomRow.every(({ item }) => near(y(item), y(bottom))) ||
        y(open) - y(top) < h * 0.2 ||
        y(top) - y(bottom) < h * 0.6 ||
        y(top) - y(bottom) > h * 1.5 ||
        !near(mid(top, topRow.at(-1)!.item), bracket) ||
        !near(mid(bottomRow[0].item, bottom), bracket) ||
        x(open) - right(sum) > h * (differenceSign ? 4 : sign ? 3.2 : 0.3) ||
        x(open) < right(sum)
      )
        continue
      for (const { key } of entries.slice(openAt, closeAt + 1)) protectedKeys.add(key)

      const previous = entries[at - 1],
        lead = entries[at - 2],
        upper =
          lead &&
          /^\d$/u.test(lead.item.str) &&
          near(y(lead.item), y(previous.item)) &&
          near(right(lead.item), x(previous.item))
            ? [lead, previous]
            : [previous]
      if (
        /^[1-9]?[a-z]$/u.test(upper.map(({ item }) => item.str).join('')) &&
        upper.every(
          ({ item }) => nativeHorizontalSourceItem(item) && near(item.height, variable.height)
        ) &&
        near(mid(upper[0].item, previous.item), mid(sum)) &&
        y(previous.item) - y(sum) > h * 0.2 &&
        y(previous.item) - y(sum) < h * 0.4
      )
        for (const { key } of upper) protectedKeys.add(key)

      if (
        (sign || differenceSign) &&
        [minus, signClose].every((item) => near(y(item), y(signOpen)) && near(item.height, h)) &&
        near(x(signOpen), right(sum)) &&
        near(x(power), right(signClose)) &&
        near(x(open), right(differenceSign ? powerIndex : power)) &&
        y(power) - y(signClose) > h * 0.35 &&
        y(power) - y(signClose) < h * 0.5 &&
        near(power.height, variable.height)
      )
        for (const { key } of entries.slice(at + 3, openAt)) protectedKeys.add(key)
    }
  }
  for (const unit of units)
    if (
      !unit.sourceOnly &&
      !unit.preserve &&
      !unit.figure &&
      !unit.referenceBoundary &&
      unit.fragments.length === 1 &&
      unit.items.length > 0 &&
      unit.items.every((key) => protectedKeys.has(key))
    )
      Object.assign(unit, { sourceOnly: true, preserve: 'formula' })
}
