import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import {
  bounds,
  nativeContentsUpright,
  nativeHorizontalSourceItem,
  nativeOrderedRows,
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceItems,
  nativeTextOverlapsProof,
  type Rect
} from '../evidence.js'
import { symbolicExpression, undecodedGlyph, wordCount } from '../text.js'
import { boxesIntersect, rectsIntersect } from '../../../geometry/rect.js'
import { nativeDisplayNumber } from '../../references/native-evidence.js'
import { nativeClosedMathGrammar, nativeMathAtom } from '../../displays/display-packets.js'

// A coordinated rate can wrap after the conjunction. Both raised powers and
// the blank line before the next paragraph must agree with the native rows.
export function nativeTerminalPairedRate(
  page: PdfLayoutPage,
  rect: Rect,
  head: PdfLayoutTextItem[],
  tail: PdfLayoutTextItem[],
  next: PdfLayoutTextItem
): boolean {
  const [previous, lead, power, conjunction] = head.slice(-4)
  const [rate, lowerPower, period] = tail
  const sequence = [previous, lead, power, conjunction, rate, lowerPower, period, next]
  if (!sequence.every(nativeHorizontalSourceItem)) return false
  const visible = page.items
    .slice(page.items.indexOf(previous), page.items.indexOf(next) + 1)
    .filter((item) => item.str.trim())
  const em = lead.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
  const pitch = y(lead) - y(rate)
  const raised = (base: PdfLayoutTextItem, exponent: PdfLayoutTextItem): boolean =>
    exponent.str === '2' &&
    near(x(exponent), right(base)) &&
    exponent.height > em * 0.6 &&
    exponent.height < em * 0.7 &&
    y(exponent) - y(base) > em * 0.3 &&
    y(exponent) - y(base) < em * 0.45
  return (
    visible.length === sequence.length &&
    visible.every((item, index) => item === sequence[index]) &&
    /\d+(?:\.\d+)? ?m\/s$/u.test(lead.str) &&
    /^\d+(?:\.\d+)? m\/s$/u.test(rate.str) &&
    conjunction.str === 'and' &&
    period.str === '.' &&
    /^\p{Lu}\p{Ll}{2,} /u.test(next.str) &&
    sequence.slice(0, -1).every((item) => item.fontName === lead.fontName) &&
    [previous, conjunction, rate, period, next].every((item) => near(item.height, em)) &&
    [previous, lead, rate, next].every((item) => near(x(item), rect.x)) &&
    right(conjunction) - rect.x > page.width * 0.65 &&
    Math.abs(right(conjunction) - right(previous)) < em * 0.5 &&
    pitch > em * 1.2 &&
    pitch < em * 1.4 &&
    near(y(previous) - y(lead), pitch) &&
    near(y(rate) - y(next), 2 * pitch) &&
    near(y(conjunction), y(lead)) &&
    near(y(period), y(rate)) &&
    near(x(period), right(lowerPower)) &&
    x(conjunction) - right(power) > em * 0.15 &&
    x(conjunction) - right(power) < em * 0.4 &&
    raised(lead, power) &&
    raised(rate, lowerPower)
  )
}

export function nativeScriptedPolynomialProse(unit: LayoutUnit, pages: PdfLayoutPage[]): boolean {
  if (
    unit.sourceOnly ||
    unit.preserve ||
    unit.figure ||
    unit.referenceBoundary ||
    unit.kind !== 'prose-candidate' ||
    unit.fragments.length !== 1 ||
    !/^Proposition\. Consider [a-z]\([a-z]\) = /u.test(unit.source) ||
    !/\ban arbitrary polynomial of degree [a-z] with real coefficients\./u.test(unit.source)
  )
    return false
  const [fragment] = unit.fragments,
    page = pages[fragment.page - 1],
    native = nativeReferenceItems(unit, pages),
    equation = native.findIndex((item) => item.str === ') =')
  if (page?.page !== fragment.page || page.rotation || equation < 0) return false
  const packet = native.slice(equation, equation + 14)
  if (
    packet.length !== 14 ||
    !packet.every(
      (item, i) =>
        nativeHorizontalSourceItem(item) && item.str === unit.originalStrings[equation + i]
    )
  )
    return false
  const [
    equal,
    coefficient,
    zero,
    variable,
    order,
    plus,
    nextCoefficient,
    one,
    nextVariable,
    nextOrder,
    minus,
    decrement,
    nextPlus,
    dots
  ] = packet
  const h = equal.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    onRow = (item: PdfLayoutTextItem): boolean =>
      Math.abs(y(item) - y(equal)) < h * 0.03 && Math.abs(item.height - h) < h * 0.03
  return (
    [coefficient, variable, order].every((item) => /^[a-z]$/u.test(item.str)) &&
    zero.str === '0' &&
    one.str === '1' &&
    decrement.str === one.str &&
    minus.str === '−' &&
    [plus, nextPlus].every((item) => item.str === '+') &&
    /^\. \. \. [a-z]$/u.test(dots.str) &&
    coefficient.str === nextCoefficient.str &&
    variable.str === nextVariable.str &&
    order.str === nextOrder.str &&
    [coefficient, variable, plus, nextCoefficient, nextVariable, nextPlus, dots].every(onRow) &&
    [zero, one, order, nextOrder, minus, decrement].every(
      (item) => item.height > h * 0.6 && item.height < h * 0.75
    ) &&
    [zero, one].every((item) => y(equal) - y(item) > h * 0.11 && y(equal) - y(item) < h * 0.2) &&
    [order, nextOrder, minus, decrement].every(
      (item) => y(item) - y(equal) > h * 0.27 && y(item) - y(equal) < h * 0.44
    ) &&
    [coefficient, zero, variable, nextCoefficient, one, nextVariable, nextOrder, minus].every(
      (item) => Math.abs(x(packet[packet.indexOf(item) + 1]) - x(item) - item.width) < h * 0.08
    )
  )
}

// A single complete unnumbered display can contain a lowered letter index whose
// flattened spelling is also ordinary prose. Change only its role, never its text.
export function nativeIndexedDisplayOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): ReadonlySet<string> {
  const result = new Set<string>(),
    evidence = page.nativeSectionFontEvidence
  if (
    page.rotation !== 0 ||
    !evidence?.complete ||
    ![page.width, page.height].every((n) => Number.isFinite(n) && n > 0)
  )
    return result
  type Entry = { item: PdfLayoutTextItem; key: string; index: number; owner: LayoutUnit }
  const counts = new Map<string, number>(),
    owners = new Map<string, LayoutUnit>()
  for (const owner of units)
    for (const key of owner.items) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      owners.set(key, owner)
    }
  const box = (i: PdfLayoutTextItem): Rect => ({
    x: i.transform[4],
    right: i.transform[4] + i.width,
    y: page.height - i.transform[5] - i.fontAscent! * i.height,
    bottom: page.height - i.transform[5] - i.fontDescent! * i.height
  })
  const union = (es: Entry[]): Rect => ({
    x: Math.min(...es.map((e) => box(e.item).x)),
    right: Math.max(...es.map((e) => box(e.item).right)),
    y: Math.min(...es.map((e) => box(e.item).y)),
    bottom: Math.max(...es.map((e) => box(e.item).bottom))
  })
  const entries: Entry[] = page.items.flatMap((item, index) =>
    item.str.trim()
      ? [{ item, index, key: page.page + ':' + index, owner: owners.get(page.page + ':' + index)! }]
      : []
  )
  if (
    entries.some((e) => {
      const i = e.item,
        font = evidence.fonts[i.fontName ?? ''],
        r = box(i)
      return (
        !e.owner ||
        counts.get(e.key) !== 1 ||
        e.owner.originalStrings[e.owner.items.indexOf(e.key)] !== i.str ||
        !nativeHorizontalSourceItem(i) ||
        !font?.nativeMetrics ||
        font.ascent <= 0 ||
        font.ascent > 1 ||
        font.descent < -1 ||
        font.descent > 0 ||
        ![i.fontAscent, i.fontDescent].every(Number.isFinite) ||
        font.ascent !== i.fontAscent ||
        font.descent !== i.fontDescent ||
        r.x < 0 ||
        r.right > page.width ||
        r.y < 0 ||
        r.bottom > page.height
      )
    })
  )
    return result
  const whole = (u: LayoutUnit): Entry[] | undefined => {
    const es = entries.filter((e) => e.owner === u)
    return u.fragments.length === 1 &&
      u.fragments[0].page === page.page &&
      es.length === u.items.length &&
      es.length === u.originalStrings.length &&
      es.every((e, n) => e.key === u.items[n])
      ? es
      : undefined
  }
  const prose = units.flatMap((u) => {
    const es = !u.sourceOnly && !u.preserve && wordCount(u.source) >= 6 ? whole(u) : undefined
    return es ? [{ owner: u, rect: union(es) }] : []
  })
  // An indexed operator product identity is another closed mathematical form.
  // This syntax only selects a candidate; every native/script/display guard below still applies.
  const functionEquality = (text: string): boolean => {
    const sides = text.replace(/\s/gu, '').split('=')
    return (
      sides.length === 2 &&
      /^\([A-Z\p{Script=Greek}]\([A-Za-z\p{Script=Greek}]+\)\)\([A-Za-z\p{Script=Greek}]\)$/u.test(
        sides[0]
      ) &&
      /^(?:\([A-Z\p{Script=Greek}][A-Za-z\p{Script=Greek}]\)\([A-Za-z\p{Script=Greek}]\)){2,}$/u.test(
        sides[1]
      )
    )
  }
  for (const owner of units) {
    if (
      owner.sourceOnly ||
      owner.preserve ||
      owner.risks.length ||
      !/[≤≥=]/u.test(owner.source) ||
      (!/∈/u.test(owner.source) && !functionEquality(owner.source)) ||
      symbolicExpression(owner.source)
    )
      continue
    const es = whole(owner)
    if (
      !es ||
      es.length < 5 ||
      es.length > 128 ||
      es.some((e, n) => n > 0 && e.index <= es[n - 1].index)
    )
      continue
    const compact = owner.source.replace(/\s/gu, '')
    if (
      compact !==
      es
        .map((e) => e.item.str)
        .join('')
        .replace(/\s/gu, '')
    )
      continue
    const end = es.at(-1)!,
      next = page.items.findIndex((i, n) => n > end.index && !!i.str.trim())
    if (
      es.slice(0, -1).some((e) => e.item.hasEOL) ||
      !(
        end.item.hasEOL ||
        page.items
          .slice(end.index + 1, next < 0 ? undefined : next)
          .some((i) => !i.str.trim() && i.hasEOL)
      )
    )
      continue
    const h = Math.max(...es.map((e) => e.item.height)),
      main = es.filter((e) => e.item.height >= h * 0.95),
      baseline = main[0].item.transform[5],
      separators = new Set<number>()
    let complete = main.every((e) => Math.abs(e.item.transform[5] - baseline) < h * 0.05),
      offset = 0
    for (const [at, e] of es.entries()) {
      const i = e.item
      if (i.height < h * 0.95) {
        const base = es[at - 1]?.item
        if (
          !base ||
          !/^[A-Z\p{Script=Greek}]$/u.test(base.str) ||
          !/^[a-z\p{Script=Greek}]$/u.test(i.str) ||
          base.height < h * 0.95 ||
          i.fontName === base.fontName ||
          i.height <= h * 0.55 ||
          i.height >= h * 0.85 ||
          baseline - i.transform[5] <= h * 0.08 ||
          baseline - i.transform[5] >= h * 0.55 ||
          i.transform[4] - base.transform[4] - base.width < -h * 0.05 ||
          i.transform[4] - base.transform[4] - base.width >= h * 0.3
        ) {
          complete = false
          break
        }
        separators.add(offset)
      }
      offset += [...i.str.replace(/\s/gu, '')].length
    }
    if (!complete || !separators.size) continue
    const comparison = [...compact].map((c, at) => (separators.has(at) ? ' ' : '') + c).join('')
    if (!symbolicExpression(comparison)) continue
    const stack: string[] = []
    for (const c of compact) {
      if ('([{'.includes(c)) stack.push(c)
      else if (')]}'.includes(c) && stack.pop() !== '([{'.charAt(')]}'.indexOf(c))) complete = false
    }
    if (!complete || stack.length) continue
    const r = union(es)
    if (entries.some((e) => e.owner !== owner && boxesIntersect(box(e.item), r))) continue
    const column = prose.filter((p) => p.rect.x <= r.x && p.rect.right >= r.right),
      above = column
        .filter((p) => p.rect.bottom < r.y)
        .sort((a, b) => b.rect.bottom - a.rect.bottom)[0],
      below = column.filter((p) => p.rect.y > r.bottom).sort((a, b) => a.rect.y - b.rect.y)[0]
    if (!above || !below) continue
    result.add(owner.items.join('|'))

    // A bare operator is not a display. Require its complete lowered limit and
    // the already proved adjacent whole display before protecting its owner.
    const operators = entries
      .filter((e) => {
        const u = e.owner,
          xs = whole(u),
          i = e.item
        return (
          !u.sourceOnly &&
          !u.preserve &&
          !u.risks.length &&
          xs?.length === 1 &&
          /^(?:lim(?:\s+(?:inf|sup))?|inf|sup)$/u.test(u.source) &&
          e.index < es[0].index &&
          box(i).right < r.x &&
          Math.abs(i.height - h) < h * 0.05 &&
          Math.abs(i.transform[5] - baseline) < h * 0.05
        )
      })
      .sort((a, b) => b.item.transform[4] - a.item.transform[4])
    const chain: Entry[] = []
    let left = r.x
    for (const e of operators) {
      const gap = left - box(e.item).right
      if (gap <= 0 || gap > h * 2) break
      chain.unshift(e)
      left = e.item.transform[4]
    }
    if (!chain.length) continue
    const lower: Entry[] = []
    let prefixComplete = true
    for (const [at, op] of chain.entries()) {
      const stop = chain[at + 1]?.index ?? es[0].index,
        children = entries.filter((e) => e.index > op.index && e.index < stop)
      if (
        !children.length ||
        children.some(
          (e) =>
            !e.owner.sourceOnly ||
            e.owner.preserve !== 'formula' ||
            !whole(e.owner) ||
            e.item.height <= h * 0.4 ||
            e.item.height >= h * 0.85 ||
            baseline - e.item.transform[5] <= h * 0.4 ||
            baseline - e.item.transform[5] >= h * 0.95
        ) ||
        !symbolicExpression(children.map((e) => e.item.str).join(' '))
      ) {
        prefixComplete = false
        break
      }
      const childRect = union(children),
        center = (childRect.x + childRect.right) / 2,
        opRect = box(op.item)
      if (
        center <= opRect.x ||
        center >= opRect.right ||
        Math.abs(center - (opRect.x + opRect.right) / 2) >= h * 0.1
      ) {
        prefixComplete = false
        break
      }
      lower.push(...children)
    }
    if (!prefixComplete) continue
    const scope = [...chain, ...lower, ...es],
      selected = new Set(scope),
      frame = union(scope)
    if (
      lower.some((e) => whole(e.owner)!.some((part) => !selected.has(part))) ||
      entries.some(
        (e) =>
          !selected.has(e) &&
          ((e.index >= chain[0].index && e.index <= end.index) ||
            boxesIntersect(box(e.item), frame))
      ) ||
      above.rect.bottom >= frame.y ||
      below.rect.y <= frame.bottom ||
      above.rect.x > frame.x ||
      above.rect.right < frame.right ||
      below.rect.x > frame.x ||
      below.rect.right < frame.right
    )
      continue
    for (const e of chain) result.add(e.owner.items.join('|'))
  }
  return result
}

// A differential can be an isolated item even when the rest of the native
// equation is already protected. Require a unique solid rule, two disjoint
// tiers and its existing numbered display before retaining that item.
export function nativeRuledDerivativeOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): Set<LayoutUnit> {
  const result = new Set<LayoutUnit>(),
    evidence = page.nativeDerivativeRuleEvidence ?? page.nativeDisplayMathEvidence
  if (
    !evidence?.complete ||
    page.rotation !== 0 ||
    !page.items.some((item) => /^d[tx]$/u.test(item.str.trim()))
  )
    return result
  type Box = [number, number, number, number]
  const key = (index: number): string => page.page + ':' + index
  const entries = page.items.flatMap((item, index) => {
    if (!item.str.trim()) return []
    const font = evidence.fonts[item.fontName ?? '']
    if (
      !nativeHorizontalSourceItem(item) ||
      !font?.nativeMetrics ||
      font.ascent !== item.fontAscent ||
      font.descent !== item.fontDescent
    )
      return []
    const [x, y] = item.transform.slice(4),
      h = item.height
    return [
      {
        item,
        index,
        text: item.str.trim(),
        box: [x, y + font.descent * h, x + item.width, y + font.ascent * h] as Box
      }
    ]
  })
  if (entries.length !== page.items.filter((item) => item.str.trim()).length) return result
  const sourceOwners = new Map<string, LayoutUnit>()
  for (const unit of units)
    for (const item of unit.items) {
      if (!item.startsWith(page.page + ':')) continue
      if (sourceOwners.has(item)) return result
      sourceOwners.set(item, unit)
    }
  const ownerOf = (entry: (typeof entries)[number]): LayoutUnit | undefined =>
    sourceOwners.get(key(entry.index))
  const singleOwner = (entry: (typeof entries)[number]): LayoutUnit | undefined => {
    const owner = ownerOf(entry)
    return owner?.items.length === 1 &&
      owner.originalStrings[0] === entry.item.str &&
      owner.source === entry.text
      ? owner
      : undefined
  }
  const protectedFormula = (entry: (typeof entries)[number]): boolean => {
    const owner = ownerOf(entry)
    return (
      owner?.sourceOnly === true &&
      owner.preserve === 'formula' &&
      owner.originalStrings[owner.items.indexOf(key(entry.index))] === entry.item.str
    )
  }
  const number = (entry: (typeof entries)[number], sectionNumber: boolean): boolean =>
    (sectionNumber ? /^\([1-9]\d{0,3}\.[1-9]\d{0,3}\)$/u : /^\([1-9]\d{0,3}\)$/u).test(
      entry.text
    ) &&
    entry.item.hasEOL === true &&
    !!singleOwner(entry) &&
    protectedFormula(entry)
  for (const [at, denominator] of entries.entries()) {
    const owner = singleOwner(denominator)
    const sectionNumber = denominator.text === 'dx'
    if (
      (!sectionNumber && denominator.text !== 'dt') ||
      !owner ||
      owner.sourceOnly ||
      owner.preserve
    )
      continue
    const h = denominator.item.height,
      x = denominator.item.transform[4],
      y = denominator.item.transform[5],
      barCandidates = evidence.rules.filter(
        (rule) =>
          rule.halfHeight > 0 &&
          rule.halfHeight <= h * 0.08 &&
          rule.left <= x + h * 0.05 &&
          rule.right >= denominator.box[2] - h * 0.15 &&
          rule.right - rule.left <= h * 5 &&
          rule.baseline - rule.halfHeight > denominator.box[3] &&
          rule.baseline - y < h * 1.1 &&
          Math.abs((rule.left + rule.right) / 2 - (x + denominator.box[2]) / 2) < h * 0.12 &&
          rule.operators.length > 0
      )
    if (barCandidates.length !== 1) continue
    const bar = barCandidates[0]
    const above = entries
      .slice(Math.max(0, at - 20), at)
      .filter(
        (entry) =>
          entry.box[0] >= bar.left - h * 0.05 &&
          entry.box[2] <= bar.right + h * 0.05 &&
          entry.box[1] > bar.baseline + bar.halfHeight &&
          entry.item.transform[5] - bar.baseline < h * 0.8
      )
    const numerator = above[0]
    if (
      !numerator ||
      numerator.item.fontName !== denominator.item.fontName ||
      Math.abs(numerator.item.height - h) > h * 0.05 ||
      above.at(-1) !== entries[at - 1] ||
      above.some((entry, n) => entry !== entries[at - above.length + n])
    )
      continue
    const numeratorOwner = singleOwner(numerator)
    const bare = !sectionNumber && above.length === 1 && numerator.text === 'd' && !!numeratorOwner
    const pair =
      sectionNumber && above.length === 1 && /^d[yv]$/u.test(numerator.text) && !!numeratorOwner
    const functionDerivative =
      !sectionNumber &&
      /^d[A-Za-z\p{Script=Greek}]$/u.test(numerator.text) &&
      above.length >= 4 &&
      above.some((entry) => entry.text === '(') &&
      above.at(-1)?.text === ')' &&
      above.every(protectedFormula) &&
      Math.abs(numerator.box[0] - bar.left) < h * 0.05 &&
      Math.abs(above.at(-1)!.box[2] - bar.right) < h * 0.05
    if (
      (!bare && !pair && !functionDerivative) ||
      ((bare || pair) &&
        (Math.abs(bar.left - x) > h * 0.05 || Math.abs(bar.right - denominator.box[2]) > h * 0.15))
    )
      continue
    const nearby = entries.slice(at + 1, at + 65),
      anchor = nearby.find((entry) => number(entry, sectionNumber)),
      relation = bare ? entries[at - 2] : nearby[0]
    if (
      !anchor ||
      !relation ||
      anchor.box[0] < bar.right + h * 2 ||
      anchor.item.transform[5] <= bar.baseline - h * 0.4 ||
      anchor.item.transform[5] >= bar.baseline ||
      Math.abs(anchor.item.height - h) > h * 0.05 ||
      Math.abs(anchor.item.transform[5] - relation.item.transform[5]) > h * 0.05 ||
      !protectedFormula(relation) ||
      !(bare ? /[=+−-]$/u : pair ? /^=$/u : /^[=:]+$/u).test(relation.text) ||
      (bare
        ? bar.left - relation.box[2] < 0 || bar.left - relation.box[2] > h
        : relation.box[0] - bar.right < 0 || relation.box[0] - bar.right > h)
    )
      continue
    // A rule from another construct cannot sit in either tier. An unrelated
    // source item cannot touch the local fraction even inside its em envelope.
    const fraction: Box = [
      bar.left,
      denominator.box[1],
      bar.right,
      Math.max(...above.map((entry) => entry.box[3]))
    ]
    if (
      entries.some(
        (entry) =>
          entry !== denominator && !above.includes(entry) && rectsIntersect(entry.box, fraction)
      ) ||
      evidence.rules.some(
        (rule) =>
          rule !== bar &&
          rectsIntersect(
            [
              rule.left,
              rule.baseline - rule.halfHeight,
              rule.right,
              rule.baseline + rule.halfHeight
            ],
            fraction
          )
      )
    )
      continue
    result.add(owner)
    if ((bare || pair) && numeratorOwner && !numeratorOwner.preserve) result.add(numeratorOwner)
  }
  return result
}

// Preserve an indivisible prose owner when its final assumption is cut before a native negation.
export function nativeDetachedNegatedPremise(
  head: LayoutUnit,
  relation: LayoutUnit | undefined,
  pages: PdfLayoutPage[]
): boolean {
  if (
    head.sourceOnly ||
    head.preserve ||
    head.figure ||
    head.referenceBoundary ||
    head.kind !== 'prose-candidate' ||
    head.fragments.length !== 1 ||
    !/\b(?:assuming|supposing) that [A-Z]{2}∗$/u.test(head.source) ||
    !relation?.sourceOnly ||
    relation.preserve !== 'formula' ||
    relation.source !== '\u0338= ∅' ||
    relation.fragments.length !== 1
  )
    return false
  const [fragment] = relation.fragments
  const page = pages[fragment.page - 1]
  if (!page || page.rotation || head.fragments.some((f) => f.page !== page.page)) return false
  const prefix = `${page.page}:`
  const [lead, base, index, star] = nativeReferenceItems(head, pages).slice(-4)
  const [slash, equals, empty] = nativeReferenceItems(relation, pages)
  if (
    relation.items.length !== 3 ||
    ![lead, base, index, star, equals, empty].every(nativeHorizontalSourceItem) ||
    slash?.str !== '\u0338' ||
    slash.width !== 0 ||
    slash.dir !== 'ltr' ||
    slash.transform[1] !== 0 ||
    slash.transform[2] !== 0 ||
    slash.fontName !== empty.fontName ||
    slash.fontName === equals.fontName ||
    equals.str !== '=' ||
    empty.str !== '∅' ||
    !/\b(?:assuming|supposing) that$/u.test(lead.str) ||
    !/^[A-Z]$/u.test(base.str) ||
    !/^[A-Z]$/u.test(index.str) ||
    star.str !== '∗' ||
    head.items.at(-1) !== prefix + page.items.indexOf(star) ||
    relation.items[0] !== prefix + (page.items.indexOf(star) + 2) ||
    page.items[page.items.indexOf(star) + 1]?.str.trim()
  )
    return false
  const h = base.height
  const x = (run: PdfLayoutTextItem): number => run.transform[4]
  const y = (run: PdfLayoutTextItem): number => run.transform[5]
  const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
  return (
    [lead, slash, equals, empty].every((run) => near(y(run), y(base))) &&
    near(x(slash), x(equals)) &&
    near(slash.height, h) &&
    near(index.height, h * 0.7) &&
    near(star.height, h * 0.5) &&
    near(y(index), y(base) - h * 0.15) &&
    near(y(star), y(base) + h * 0.05) &&
    near(x(index), x(base) + base.width) &&
    near(x(star), x(index) + index.width) &&
    x(equals) - x(star) - star.width > h * 0.4 &&
    x(equals) - x(star) - star.width < h * 0.8 &&
    x(empty) - x(equals) - equals.width > h * 0.3 &&
    x(empty) - x(equals) - equals.width < h * 0.7
  )
}

// Preserve operators above separately owned, centered mathematical limits.
export function nativeLimitOperatorOwners(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  const extremum = /^(?:min|max)$/u
  if (!units.some((unit) => unit.source === 'lim sup' || extremum.test(unit.source))) return []
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? undefined : unit)
  return units.filter((unit) => {
    if (
      (unit.source !== 'lim sup' && !extremum.test(unit.source)) ||
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length ||
      unit.items.length !== 1 ||
      unit.fragments.length !== 1
    )
      return false
    const [fragment] = unit.fragments
    const page = pages[fragment.page - 1]
    if (!page || page.page !== fragment.page || page.rotation) return false
    const index = Number(unit.items[0].split(':')[1])
    if (unit.items[0] !== `${page.page}:${index}` || owners.get(unit.items[0]) !== unit)
      return false
    if (extremum.test(unit.source)) {
      const [op, gap, ...following] = page.items.slice(index, index + 9)
      const [first, ...rest] = following.filter((item) => item.str.trim())
      const operand = rest.pop()
      if (
        !nativeHorizontalSourceItem(op) ||
        op.str !== unit.source ||
        gap?.str.trim() !== '' ||
        !gap.hasEOL ||
        !operand ||
        operand.str !== '|〈' ||
        ![first, ...rest, operand].every(nativeHorizontalSourceItem)
      )
        return false
      const membership = [first, ...rest]
      const text = membership.map((item) => item.str).join('')
      if (!/^[a-z]∈\{1,\.{3},[a-z\d]+\}$/u.test(text)) return false
      const owner = (item: PdfLayoutTextItem): LayoutUnit | undefined =>
        owners.get(`${page.page}:${page.items.indexOf(item)}`)
      const limit = owner(first)
      const next = owner(operand)
      if (
        !limit ||
        limit.source.replace(/\s/gu, '') !== text ||
        limit.items.length !== membership.length ||
        !membership.every((item) => owner(item) === limit) ||
        !next?.sourceOnly ||
        next.preserve !== 'formula' ||
        !next.source.startsWith('|〈') ||
        !next.source.includes('〉|')
      )
        return false
      const h = op.height
      const x = (item: PdfLayoutTextItem): number => item.transform[4]
      const y = (item: PdfLayoutTextItem): number => item.transform[5]
      const right = (item: PdfLayoutTextItem): number => x(item) + item.width
      const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
      return (
        near(y(op) - y(first), h * 0.7) &&
        membership.every(
          (item, i) =>
            near(item.height, h * 0.7) &&
            near(y(item), y(first)) &&
            (!i || near(x(item), right(membership[i - 1])))
        ) &&
        near(x(op) + right(op), x(first) + right(membership.at(-1)!)) &&
        near(y(operand), y(op)) &&
        near(operand.height, h) &&
        near(x(operand) - right(membership.at(-1)!), h * 0.17)
      )
    }
    const [op, gap, variable, arrow, returnGap, follow] = page.items.slice(index, index + 6)
    if (
      ![op, variable, arrow, follow].every(nativeHorizontalSourceItem) ||
      op.str !== unit.source ||
      gap.str.trim() ||
      !gap.hasEOL ||
      returnGap.str.trim() ||
      !returnGap.hasEOL ||
      !/^[a-z]$/u.test(variable.str) ||
      arrow.str !== '→∞'
    )
      return false
    const limit = owners.get(`${page.page}:${index + 2}`)
    const next = owners.get(`${page.page}:${index + 5}`)
    if (
      !limit?.sourceOnly ||
      limit.preserve !== 'formula' ||
      limit.items.join() !== [`${page.page}:${index + 2}`, `${page.page}:${index + 3}`].join() ||
      limit.originalStrings.join('') !== variable.str + arrow.str ||
      !next?.sourceOnly ||
      next.preserve !== 'formula' ||
      next.items[0] !== `${page.page}:${index + 5}` ||
      !['μ', '('].includes(follow.str)
    )
      return false

    const h = op.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number, scale = 0.05): boolean => Math.abs(a - b) <= h * scale
    if (
      !near(variable.height, (h * 2) / 3) ||
      !near(arrow.height, variable.height) ||
      !near(y(variable), y(arrow)) ||
      !near(y(op) - y(variable), h * 0.82) ||
      !near(x(arrow), right(variable)) ||
      !near(x(op) + right(op), x(variable) + right(arrow), 0.1) ||
      !near(follow.height, h) ||
      x(follow) - right(op) < h * 0.1 ||
      x(follow) - right(op) > h * 0.37
    )
      return false
    if (follow.str === 'μ') return near(y(follow) - y(op), h * 0.64) && /^μ \(/u.test(next.source)

    const relation = page.items[index - 2]
    const previous = owners.get(`${page.page}:${index - 2}`)
    return (
      nativeHorizontalSourceItem(relation) &&
      relation.str === '≤' &&
      !!previous?.sourceOnly &&
      previous.preserve === 'formula' &&
      previous.items.at(-1) === `${page.page}:${index - 2}` &&
      near(y(relation), y(op)) &&
      near(x(op) - right(relation), h * 0.29) &&
      near(y(follow) - y(op), h * 1.11)
    )
  })
}

// The equation result and its explanatory words share one native item. Preserve
// it when the adjacent stacked binomial independently proves the result.
export function nativeBinomialResultOwners(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? undefined : unit)

  return units.filter((unit) => {
    const expression = /^= ([1-9]\d{0,8}) copies of ([A-Z])([1-9]\d?) in \2([1-9]\d?)\.$/u.exec(
      unit.source
    )
    if (
      !expression ||
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length ||
      unit.fragments.length !== 1
    )
      return false

    const pageNumber = unit.fragments[0].page
    const page = pages[pageNumber - 1]
    if (!page || page.page !== pageNumber || page.rotation) return false
    const prefix = `${pageNumber}:`
    const entries = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: prefix + index }] : []
    )
    const start = entries.findIndex(({ key }) => key === unit.items[0])
    if (start < 5) return false
    const packet = entries.slice(start - 5, start + unit.items.length)
    const [lead, open, numerator, denominator, close, relation] = packet.map(({ item }) => item)
    const [, result, graph, subset, total] = expression
    const whole = packet.slice(5)
    const protectedGlyph = ({ item, key }: (typeof packet)[number], role: string): boolean => {
      const owner = owners.get(key)
      return (
        !!owner?.sourceOnly &&
        owner.preserve === role &&
        item.str === owner.originalStrings[owner.items.indexOf(key)]
      )
    }
    if (
      !packet.every(({ item }) => nativeHorizontalSourceItem(item)) ||
      !lead.str.endsWith('there are') ||
      open.str !== '(' ||
      close.str !== ')' ||
      numerator.str !== total ||
      denominator.str !== subset ||
      relation.str !== `= ${result} copies of` ||
      !protectedGlyph(packet[1], 'formula') ||
      !protectedGlyph(packet[2], 'literal') ||
      !protectedGlyph(packet[3], 'literal') ||
      !protectedGlyph(packet[4], 'formula') ||
      whole.length !== unit.items.length ||
      whole.some(
        ({ key, item }, n) =>
          owners.get(key) !== unit || unit.items[n] !== key || unit.originalStrings[n] !== item.str
      ) ||
      whole
        .slice(1)
        .map(({ item }) => item.str)
        .join('') !== `${graph}${subset}in${graph}${total}.`
    )
      return false

    const h = lead.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const center = (item: PdfLayoutTextItem): number => (x(item) + right(item)) / 2
    const near = (a: number, b: number, fraction = 0.05): boolean => Math.abs(a - b) < h * fraction
    if (
      lead.fontName !== relation.fontName ||
      open.fontName !== close.fontName ||
      open.fontName === lead.fontName ||
      numerator.fontName !== denominator.fontName ||
      !near(h, relation.height) ||
      !near(y(lead), y(relation)) ||
      !near(y(open), y(close)) ||
      !near(y(open) - y(lead), h * 0.8) ||
      !near(y(numerator) - y(lead), h * 0.45) ||
      !near(y(lead) - y(denominator), h * 0.35) ||
      ![numerator, denominator].every(
        (item) => near(item.height, h * 0.7) && near(center(item), (right(open) + x(close)) / 2)
      ) ||
      !near(x(open) - right(lead), h / 3) ||
      !near(x(relation) - right(close), h * 0.28)
    )
      return false

    const n = Number(total),
      k = Number(subset)
    if (k >= n) return false
    let count = 1n
    for (let i = 1; i <= k; i++) count = (count * BigInt(n - i + 1)) / BigInt(i)
    return count === BigInt(result)
  })
}

// Reflowing this mixed owner would flatten the adjacent index runs. Hold the
// original sentence when the native fraction and all three script bases agree.
export function nativeScriptedFractionProse(unit: LayoutUnit, page: PdfLayoutPage): boolean {
  if (
    page.rotation ||
    unit.fragments.length !== 1 ||
    unit.fragments[0].page !== page.page ||
    unit.kind !== 'prose-candidate' ||
    unit.figure ||
    unit.referenceBoundary ||
    unit.items.length < 13 ||
    !/\b\d\/\d [\p{Script=Greek}]/u.test(unit.source)
  )
    return false
  const items = unit.items.map((key) => page.items[Number(key.split(':')[1])])
  if (
    items.some(
      (item, n) =>
        !unit.items[n].startsWith(page.page + ':') ||
        !nativeHorizontalSourceItem(item) ||
        item.str !== unit.originalStrings[n]
    )
  )
    return false
  const equalAt = items.findIndex((item) => item.str === '=')
  if (equalAt !== 4 || items.length < equalAt + 10) return false
  const [
    lead,
    head,
    power,
    subscript,
    equal,
    top,
    bottom,
    greek,
    index,
    factor,
    raised,
    lowered,
    tail
  ] = items
  const em = equal.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  const between = (value: number, low: number, high: number): boolean =>
    value >= em * low && value <= em * high
  const attaches = (base: PdfLayoutTextItem, script: PdfLayoutTextItem): boolean =>
    between(x(script) - right(base), -0.06, 0.2) &&
    between(script.height, 0.6, 0.78) &&
    script.fontName === power.fontName &&
    script.fontName !== base.fontName
  const bodyRow = (item: PdfLayoutTextItem): boolean =>
    between(Math.abs(y(item) - y(equal)), 0, 0.035) && between(item.height, 0.97, 1.03)
  return (
    /^\p{Ll}+$/u.test(lead.str) &&
    /^\p{Lu}$/u.test(head.str) &&
    /^\p{Lu}$/u.test(factor.str) &&
    /^\p{Script=Greek}$/u.test(greek.str) &&
    [power, subscript, raised].every((item) => /^[a-z]$/u.test(item.str)) &&
    /^[a-z]{2,3}$/u.test(index.str) &&
    lowered.str.length === index.str.length - 1 &&
    index.str.endsWith(lowered.str) &&
    /^\. [\p{Lu}][\p{L} ]+\S/u.test(tail.str) &&
    tail.fontName === lead.fontName &&
    [lead, head, greek, factor, tail].every(bodyRow) &&
    /^[1-9]$/u.test(top.str) &&
    /^[1-9]$/u.test(bottom.str) &&
    between(top.height, 0.6, 0.78) &&
    between(Math.abs(top.height - bottom.height), 0, 0.03) &&
    between(Math.abs(x(top) - x(bottom)), 0, 0.035) &&
    between(Math.abs(top.width - bottom.width), 0, 0.035) &&
    top.fontName === bottom.fontName &&
    top.fontName !== power.fontName &&
    between(y(top) - y(equal), 0.27, 0.52) &&
    between(y(equal) - y(bottom), 0.22, 0.48) &&
    between(x(top) - right(equal), 0, 0.65) &&
    between(x(greek) - right(top), 0, 0.28) &&
    between(x(factor) - right(index), 0, 0.17) &&
    between(x(tail) - Math.max(right(raised), right(lowered)), -0.06, 0.2) &&
    attaches(head, power) &&
    attaches(head, subscript) &&
    attaches(greek, index) &&
    attaches(factor, raised) &&
    attaches(factor, lowered) &&
    [power, raised].every((item) => between(y(item) - y(equal), 0.26, 0.44)) &&
    [subscript, lowered].every((item) => between(y(equal) - y(item), 0.2, 0.34)) &&
    between(y(equal) - y(index), 0.1, 0.19)
  )
}

// A repeated diagram label can own a stacked fraction that the flat source
// omits or scrambles. Preserve both labels with their original fraction ink.
export function nativeDiagramFractionLabels(
  units: LayoutUnit[],
  page: PdfLayoutPage
): LayoutUnit[] {
  if (page.rotation || !page.items.some((item) => /^(?:proba|prob\.)$/u.test(item.str))) return []
  const entries = page.items.flatMap((item, i) => (item.str.trim() ? [{ item, i }] : []))
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? undefined : unit)

  for (let at = 0; at + 8 < entries.length; at++) {
    const parts = entries.slice(at, at + 9)
    const [label, one, bottom, firstIndex, peer, top, topIndex, peerBottom, peerIndex] = parts.map(
      ({ item }) => item
    )
    if (
      !/^(?:proba|prob\.)$/u.test(label.str) ||
      peer.str !== label.str ||
      one.str !== '1' ||
      firstIndex.str !== one.str ||
      topIndex.str !== firstIndex.str ||
      peerIndex.str !== '2' ||
      !/^\p{Lu}$/u.test(top.str) ||
      bottom.str !== top.str ||
      peerBottom.str !== top.str ||
      !parts.every(({ item }) => nativeHorizontalSourceItem(item))
    )
      continue

    const keys = parts.map(({ i }) => `${page.page}:${i}`)
    const [left, right, index] = [keys[0], keys[4], keys[8]].map((key) => owners.get(key))
    if (
      !left ||
      !right ||
      !index ||
      index.preserve !== 'literal' ||
      !index.sourceOnly ||
      index.items.join() !== keys[8] ||
      [left, right].some(
        (unit, n) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.items.join() !== keys.slice(n * 4, n * 4 + 4).join()
      ) ||
      parts.some(({ item }, n) => {
        const owner = owners.get(keys[n])
        return !owner || owner.originalStrings[owner.items.indexOf(keys[n])] !== item.str
      })
    )
      continue

    const em = label.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const end = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number, tolerance = 0.06): boolean =>
      Math.abs(a - b) < em * tolerance
    if (
      label.fontName !== peer.fontName ||
      label.fontName === bottom.fontName ||
      !near(label.height, peer.height) ||
      !near(y(label), y(peer)) ||
      !near(y(bottom), y(peerBottom)) ||
      [bottom, top, peerBottom].some((item) => item.fontName !== bottom.fontName) ||
      [one, bottom, top, peerBottom].some((item) => !near(item.height, em * 0.75)) ||
      [topIndex, peerIndex].some((item) => item.fontName !== firstIndex.fontName) ||
      ![firstIndex, topIndex, peerIndex].every((item) => near(item.height, em * 0.625)) ||
      ![
        [bottom, firstIndex],
        [top, topIndex],
        [peerBottom, peerIndex]
      ].every(
        ([base, sub]) => near(end(base), x(sub), 0.03) && near(y(base) - y(sub), em * 0.15)
      ) ||
      ![
        [label, one, bottom],
        [peer, top, peerBottom]
      ].every(
        ([word, num, den]) =>
          x(den) - end(word) > em * 0.35 &&
          x(den) - end(word) < em * 0.7 &&
          near(x(num) + num.width / 2, x(den) + den.width / 2, 0.28) &&
          near(y(num) - y(word), em * 0.44, 0.09) &&
          near(y(word) - y(den), em * 0.4, 0.05)
      )
    )
      continue

    const caption = units.some(
      ({ source, fragments }) =>
        /^(?:Figure|Fig\.)\s+\d+[:.]/u.test(source) &&
        fragments.some(
          ({ page: n, rect }) =>
            n === page.page &&
            rect.x < x(label) &&
            rect.right > end(peerIndex) &&
            rect.y > page.height - y(label) + em * 5 &&
            rect.y < page.height - y(label) + em * 14
        )
    )
    if (caption) return [left, right]
  }

  return []
}

// A native ceiling or floor can enclose a fraction whose isolated glyphs
// otherwise resemble prose. Protect only the owners fully inside the formula.
export function nativeRoundedFractionOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): Set<LayoutUnit> {
  const result = new Set<LayoutUnit>()
  if (
    page.rotation ||
    !page.items.some(
      (item) =>
        item.str === '⌈' || item.str === '⌊' || (item.str === 'j' && (item.fontAscent ?? 1) < 0.1)
    )
  )
    return result
  const owners = new Map<string, LayoutUnit | null>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? null : unit)
  const entries = page.items.flatMap((item, index) => {
    const key = `${page.page}:${index}`
    return item.str.trim() ? [{ item, key, owner: owners.get(key) }] : []
  })
  for (let at = 1; at + 5 < entries.length; at++) {
    const open = entries[at].item
    if (open.str === 'j') {
      // A legacy extension face can decode a matched pair as j and k.
      const frame = entries.slice(at, at + 5),
        [, numerator, denominator, subscript, close] = frame.map(({ item }) => item),
        lead = entries[at - 1].item,
        size = open.height,
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        right = (item: PdfLayoutTextItem): number => x(item) + item.width,
        aligned = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.09
      if (
        close.str !== 'k' ||
        ![open, numerator, denominator, subscript, close, lead].every(nativeHorizontalSourceItem) ||
        !open.fontName ||
        open.fontName !== close.fontName ||
        open.fontName === lead.fontName ||
        open.fontName === numerator.fontName ||
        (open.fontAscent ?? 0) <= 0 ||
        (open.fontAscent ?? 1) >= 0.1 ||
        (open.fontDescent ?? 0) >= -0.5 ||
        !aligned(close.height, size) ||
        !aligned(close.width, open.width) ||
        !aligned(y(close), y(open)) ||
        open.width < size * 0.43 ||
        open.width > size * 0.65 ||
        y(open) - y(lead) < size ||
        y(open) - y(lead) > size * 1.25 ||
        !aligned(lead.height, size) ||
        x(open) < right(lead) - size * 0.02 ||
        x(open) - right(lead) > size * 0.52 ||
        !/^\p{L}$/u.test(numerator.str) ||
        !/^\p{L}$/u.test(denominator.str) ||
        !/^\d$/u.test(subscript.str) ||
        !numerator.fontName ||
        numerator.fontName !== denominator.fontName ||
        !aligned(numerator.height, denominator.height) ||
        numerator.height < size * 0.63 ||
        numerator.height > size * 0.82 ||
        subscript.height < size * 0.48 ||
        subscript.height > size * 0.65 ||
        y(numerator) - y(lead) < size * 0.3 ||
        y(numerator) - y(lead) > size * 0.5 ||
        y(lead) - y(denominator) < size * 0.25 ||
        y(lead) - y(denominator) > size * 0.44 ||
        y(denominator) <= y(subscript) ||
        y(denominator) - y(subscript) > size * 0.17 ||
        !aligned(right(denominator), x(subscript)) ||
        !aligned(x(numerator) + right(numerator), x(denominator) + right(subscript)) ||
        [numerator, denominator, subscript].some(
          (item) => x(item) < right(open) || right(item) > x(close)
        ) ||
        frame.some(
          ({ item, key, owner }) =>
            !owner || owner.originalStrings[owner.items.indexOf(key)] !== item.str
        )
      )
        continue
      const keys = new Set(frame.map(({ key }) => key))
      if (frame.every(({ owner }) => owner?.items.every((key) => keys.has(key))))
        for (const { owner } of frame) if (owner) result.add(owner)
      continue
    }
    if (open.str !== '⌈' && open.str !== '⌊') continue
    const frame = entries.slice(at, at + 5),
      [, numeral, variable, denominator, close] = frame.map(({ item }) => item),
      lead = entries[at - 1].item,
      after = entries[at + 5],
      tail = after.item,
      size = open.height,
      [, , , , x, y] = open.transform,
      base = lead.transform[5],
      center = (item: PdfLayoutTextItem): number => item.transform[4] + item.width / 2,
      upperRight = variable.transform[4] + variable.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08
    if (
      !((open.str === '⌈' && close.str === '⌉') || (open.str === '⌊' && close.str === '⌋')) ||
      !/[=<>≤≥]$/u.test(lead.str) ||
      !/^[.,;:!?]/u.test(tail.str) ||
      !/^\d$/u.test(numeral.str) ||
      !/^\p{Ll}$/u.test(variable.str) ||
      !/^[1-9]$/u.test(denominator.str) ||
      ![lead, tail, open, numeral, variable, denominator, close].every(
        nativeHorizontalSourceItem
      ) ||
      open.fontName !== close.fontName ||
      !Number.isFinite(open.fontDescent) ||
      open.fontDescent! >= -1 ||
      close.fontDescent !== open.fontDescent ||
      !near(close.height, size) ||
      !near(close.width, open.width) ||
      !near(close.transform[5], y) ||
      y - base < size * 0.65 ||
      y - base > size * 0.95 ||
      !near(lead.height, size) ||
      !near(tail.height, size) ||
      !near(tail.transform[5], base) ||
      x < lead.transform[4] + lead.width - size * 0.05 ||
      x - lead.transform[4] - lead.width > size * 0.55 ||
      !near(tail.transform[4], close.transform[4] + close.width) ||
      numeral.fontName !== denominator.fontName ||
      variable.fontName === numeral.fontName ||
      [numeral, variable, denominator].some(
        (item) =>
          item.height < size * 0.6 ||
          item.height > size * 0.78 ||
          item.transform[4] < x + open.width ||
          item.transform[4] + item.width > close.transform[4]
      ) ||
      !near(numeral.transform[5], variable.transform[5]) ||
      !near(numeral.transform[4] + numeral.width, variable.transform[4]) ||
      numeral.transform[5] - base < size * 0.3 ||
      numeral.transform[5] - base > size * 0.5 ||
      base - denominator.transform[5] < size * 0.2 ||
      base - denominator.transform[5] > size * 0.5 ||
      !near(center(denominator), (numeral.transform[4] + upperRight) / 2) ||
      frame.some(
        ({ item, key, owner }) =>
          !owner || owner.originalStrings[owner.items.indexOf(key)] !== item.str
      )
    )
      continue
    const keys = new Set(frame.map(({ key }) => key))
    if (
      /^[.,;:!?]$/u.test(tail.str) &&
      after.owner?.originalStrings[after.owner.items.indexOf(after.key)] === tail.str
    )
      keys.add(after.key)
    for (const { owner } of frame)
      if (owner && owner.items.every((key) => keys.has(key))) result.add(owner)
  }
  return result
}

// Two congruent, numbered fractions can certify a detached lowered variable tag.
export function nativeRepeatedFractionIndexOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): Set<LayoutUnit> {
  const empty = new Set<LayoutUnit>()
  if (page.rotation || !page.items.some((item) => /^\p{Script=Greek}$/u.test(item.str)))
    return empty
  const owners = new Map<string, LayoutUnit | null>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? null : unit)
  const entries = page.items.flatMap((item, index) => {
    const key = `${page.page}:${index}`
    return item.str.trim() ? [{ item, key, owner: owners.get(key) }] : []
  })
  type Entry = (typeof entries)[number]
  const owned = (part: Entry | undefined): part is Entry & { owner: LayoutUnit } =>
    !!part?.owner &&
    part.owner.originalStrings[part.owner.items.indexOf(part.key)] === part.item.str &&
    nativeHorizontalSourceItem(part.item)
  const x = (part: Entry): number => part.item.transform[4]
  const y = (part: Entry): number => part.item.transform[5]
  const right = (part: Entry): number => x(part) + part.item.width
  const witnesses: {
    base: Entry
    index: Entry
    number: Entry
    power: boolean
    owner: LayoutUnit
  }[] = []
  for (let at = 1; at + 3 < entries.length; at++) {
    const [relation, base, index] = entries.slice(at - 1, at + 2)
    if (
      !/^\p{Script=Greek}$/u.test(base.item.str) ||
      !/^[a-z]{2,3}$/u.test(index.item.str) ||
      !owned(base) ||
      !owned(index) ||
      !owned(relation) ||
      base.owner.preserve !== 'formula' ||
      !base.owner.sourceOnly ||
      base.owner.items.length !== 1 ||
      index.owner.sourceOnly ||
      index.owner.preserve ||
      index.owner.risks.length ||
      index.owner.fragments.length !== 1 ||
      !/^[+−]$/u.test(relation.item.str)
    )
      continue
    const owner = index.owner
    const withPower = owner.items.length === 3
    const candidate = withPower ? entries.slice(at + 1, at + 4) : [index]
    const [variable, power] = candidate.slice(1)
    const last = candidate.at(-1)!
    const [denominator, follower] = entries.slice(
      at + candidate.length + 1,
      at + candidate.length + 3
    )
    const following = entries.slice(at + candidate.length + 2, at + 48)
    const number = following.find((part) => /^\([1-9]\d{0,2}\)$/u.test(part.item.str))
    const h = base.item.height,
      between = (delta: number, low: number, high: number): boolean =>
        delta >= h * low && delta <= h * high,
      sameRow = (a: Entry, b: Entry): boolean => between(Math.abs(y(a) - y(b)), 0, 0.02)
    if (
      candidate.length !== owner.items.length ||
      candidate.some(
        (part, i) => !owned(part) || owner.items[i] !== part.key || part.owner !== owner
      ) ||
      owner.source !== candidate.map((part) => part.item.str).join('') ||
      !owned(denominator) ||
      !owned(follower) ||
      !owned(number) ||
      !/^(?:[1-9])$/u.test(denominator.item.str) ||
      denominator.owner.preserve !== 'literal' ||
      !denominator.owner.sourceOnly ||
      denominator.owner.items.length !== 1 ||
      !/^(?:\(|(?:cos|sin|tan)\([0-9]*)$/u.test(follower.item.str) ||
      !number.owner.sourceOnly ||
      number.owner.preserve !== 'formula' ||
      number.owner.items.length !== 1 ||
      !number.item.hasEOL ||
      !sameRow(number, relation) ||
      !sameRow(follower, relation) ||
      right(number) < page.width * 0.9 ||
      !between(x(number) - x(follower), 4, 42) ||
      !between(Math.abs(relation.item.height - h), 0, 0.02) ||
      !between(Math.abs(denominator.item.height - h), 0, 0.02) ||
      !between(index.item.height, 0.63, 0.76) ||
      index.item.fontName === base.item.fontName ||
      !between(x(index) - right(base), -0.02, 0.06) ||
      !between(y(base) - y(index), 0.12, 0.18) ||
      !between(y(base) - y(relation), 0.62, 0.74) ||
      !between(y(relation) - y(denominator), 0.62, 0.74) ||
      !between(x(base) - right(relation), 0.18, 0.46) ||
      !between(x(follower) - right(last), 0.06, 0.48) ||
      !between(Math.abs(x(base) + right(last) - x(denominator) - right(denominator)), 0, 0.11) ||
      !entries
        .slice(Math.max(0, at - 30), at - 1)
        .some(
          (part) =>
            /[=≡]$/u.test(part.item.str) &&
            sameRow(part, relation) &&
            between(x(base) - x(part), 1.5, 16)
        ) ||
      (withPower &&
        (!variable ||
          !power ||
          !/^[a-z]$/u.test(variable.item.str) ||
          power.item.str !== '2' ||
          variable.item.fontName !== base.item.fontName ||
          power.item.fontName !== index.item.fontName ||
          !sameRow(variable, base) ||
          !between(x(variable) - right(index), 0, 0.09) ||
          !between(x(power) - right(variable), -0.03, 0.09) ||
          !between(y(power) - y(variable), 0.25, 0.41)))
    )
      continue
    witnesses.push({ base, index, number, power: withPower, owner })
  }
  if (witnesses.length !== 2) return empty
  const [a, b] = witnesses
  return a.owner !== b.owner &&
    a.power !== b.power &&
    a.base.item.str === b.base.item.str &&
    a.base.item.fontName === b.base.item.fontName &&
    a.index.item.str === b.index.item.str &&
    a.index.item.fontName === b.index.item.fontName &&
    y(a.number) > y(b.number) &&
    Math.abs(x(a.number) - x(b.number)) < a.base.item.height * 0.04 &&
    a.number.item.fontName === b.number.item.fontName &&
    Number(a.number.item.str.slice(1, -1)) + 1 === Number(b.number.item.str.slice(1, -1))
    ? new Set([a.owner, b.owner])
    : empty
}

// A logarithm and its paired extensible brackets enclose the same function
// argument above and below the fraction. Keep a detached denominator native.
export function nativeLogarithmDenominatorOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): Set<LayoutUnit> {
  const result = new Set<LayoutUnit>()
  if (page.rotation || !page.items.some((item) => item.str === 'ln')) return result
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? undefined : unit)
  const entries = page.items.flatMap((item, index) =>
    item.str.trim() ? [{ item, key: page.page + ':' + index }] : []
  )
  for (let at = 0; at + 7 < entries.length; at++) {
    const packet = entries.slice(at, at + 8)
    const [log, open, fn, left, argument, right, denominator, close] = packet.map(
      ({ item }) => item
    )
    if (
      log.str !== 'ln' ||
      open.str !== '[' ||
      close.str !== ']' ||
      !/^[A-Za-z]$/u.test(fn.str) ||
      left.str !== '(' ||
      right.str !== ')' ||
      !/^[A-Za-z]$/u.test(argument.str) ||
      denominator.str !== argument.str ||
      !packet.every(({ item }) => nativeHorizontalSourceItem(item) && !item.hasEOL)
    )
      continue
    const owner = owners.get(packet[6].key)
    if (
      !owner ||
      owner.source !== denominator.str ||
      owner.items.length !== 1 ||
      owner.originalStrings[0] !== denominator.str ||
      owner.fragments.length !== 1 ||
      owner.fragments[0].page !== page.page ||
      owner.risks.length ||
      owner.figure ||
      owner.referenceBoundary ||
      packet.some(({ key, item }, offset) => {
        if (offset === 6) return false
        const other = owners.get(key)
        return (
          other?.preserve !== 'formula' ||
          !other.sourceOnly ||
          other.originalStrings[other.items.indexOf(key)] !== item.str
        )
      })
    )
      continue
    const h = log.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      end = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (difference: number, fraction = 0.05): boolean => Math.abs(difference) < h * fraction,
      numerator = [fn, left, argument, right],
      argumentAbove = y(fn) - y(log),
      denominatorBelow = y(log) - y(denominator)
    if (
      open.fontName !== close.fontName ||
      open.fontName === left.fontName ||
      fn.fontName !== argument.fontName ||
      argument.fontName !== denominator.fontName ||
      !packet.every(({ item }) => near(item.height - h)) ||
      !near(y(open) - y(close)) ||
      !near(y(open) - y(log) - h * 1.4, 0.1) ||
      !near(argumentAbove - h * 0.68, 0.1) ||
      !near(denominatorBelow - argumentAbove, 0.1) ||
      !near(denominator.width - argument.width) ||
      numerator.some(
        (item, index) =>
          !near(y(item) - y(fn)) || (index > 0 && !near(x(item) - end(numerator[index - 1])))
      ) ||
      x(open) < end(log) ||
      x(open) - end(log) > h * 0.3 ||
      x(fn) < end(open) ||
      x(close) < end(right) ||
      x(close) - end(right) > h * 0.2 ||
      !near(x(denominator) + denominator.width / 2 - (x(fn) + end(right)) / 2, 0.08)
    )
      continue
    result.add(owner)
  }
  return result
}

// A function painted separately before a stacked argument belongs to the display.
export function nativeStackedFunctionOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): Set<LayoutUnit> {
  const result = new Set<LayoutUnit>()
  if (
    page.rotation !== 0 ||
    ![page.width, page.height].every((size) => Number.isFinite(size) && size > 0)
  )
    return result
  const operators = units.filter(
    (u) =>
      ((u.items.length === 1 && /^(?:lim|exp|log|arc(?:sin|cos|tan))$/u.test(u.source)) ||
        (u.items.length === 2 &&
          /^(?:log[2-9]|(?:sin|cos|tan|cot|sec|csc)\d{1,2})$/u.test(u.source))) &&
      !u.sourceOnly &&
      !u.preserve &&
      !u.risks.length &&
      u.fragments.length === 1 &&
      u.fragments[0].page === page.page
  )
  if (!operators.length) return result
  const owners = new Map<string, LayoutUnit | null>()
  for (const unit of units)
    for (const key of unit.items) owners.set(key, owners.has(key) ? null : unit)
  const entries = page.items.flatMap((item, index) => {
    const key = page.page + ':' + index
    return item.str.trim() ? [{ item, key, owner: owners.get(key) }] : []
  })
  const verified = ({ item, key, owner }: (typeof entries)[number]): boolean =>
    !!owner &&
    owner.originalStrings[owner.items.indexOf(key)] === item.str &&
    nativeContentsUpright(item)
  for (const operator of operators) {
    const at = entries.findIndex((entry) => entry.owner === operator),
      entry = entries[at],
      left = entries[at - 1],
      numerator = entries[at + 1]
    if (!entry) continue
    if (operator.source === 'lim') {
      // Require a closed comparison between prose rows, with a protected
      // subscript and matching variable on the two levels of the fraction.
      const [variable, arrow, value] = entries.slice(at + 1, at + 4)
      const closeIndex = entries
        .slice(at + 7, at + 11)
        .findIndex(({ item }) => /^= −?\d+(?:\.\d+)?$/u.test(item.str))
      if (closeIndex === -1) continue
      const closeAt = at + 7 + closeIndex
      const operand = entries.slice(at + 4, closeAt),
        upper = operand.slice(0, -1),
        upperVariable = upper.at(-1)!,
        lower = operand.at(-1)!,
        close = entries[closeAt],
        stop = entries[closeAt + 1],
        after = entries[closeAt + 2],
        numbered = /^\(\d+(?:\.\d+)*\)$/u.test(left?.item.str ?? ''),
        before = numbered ? entries[at - 2] : left
      const {
        height: h,
        transform: [, , , , x, y],
        width
      } = entry.item
      const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.07,
        start = (part: (typeof entries)[number]): number => part.item.transform[4],
        baseline = (part: (typeof entries)[number]): number => part.item.transform[5],
        end = (part: (typeof entries)[number]): number => start(part) + part.item.width,
        protectedPart = (part: (typeof entries)[number]): boolean =>
          !!part && verified(part) && !!part.owner?.sourceOnly && part.owner.preserve === 'formula'
      if (
        !verified(entry) ||
        ![variable, arrow, value, ...operand, close, stop].every(protectedPart) ||
        !before ||
        !after ||
        !verified(before) ||
        !verified(after) ||
        before.owner?.sourceOnly ||
        after.owner?.sourceOnly ||
        (numbered &&
          (!protectedPart(left) ||
            !near(baseline(left), y) ||
            !near(start(left), start(before)))) ||
        !near(start(before), start(after)) ||
        x - start(after) < h * 3 ||
        !before.item.hasEOL ||
        !/\p{L} \p{L}/u.test(before.item.str) ||
        !/^\p{Lu}.*\p{L} \p{L}/u.test(after.item.str) ||
        baseline(before) - y < h * 1.8 ||
        baseline(before) - y > h * 2.7 ||
        y - baseline(after) < h * 2 ||
        y - baseline(after) > h * 2.7 ||
        !/^\p{L}$/u.test(variable.item.str) ||
        arrow.item.str !== '→' ||
        value.item.str !== '0' ||
        ![arrow, value].every((part) => part.owner === variable.owner) ||
        ![variable, arrow, value].every(
          (part) => near(part.item.height, (h * 2) / 3) && near(baseline(part), y - h * 0.63)
        ) ||
        !near((start(variable) + end(value)) / 2, x + width / 2) ||
        !/^(?:1−)?(?:sin|cos|tan)\p{L}$/u.test(upper.map((part) => part.item.str).join('')) ||
        upperVariable.item.str !== variable.item.str ||
        lower.item.str !== variable.item.str ||
        upperVariable.item.fontName !== lower.item.fontName ||
        !upper.every((part) => near(part.item.height, h) && near(baseline(part), y + h * 0.65)) ||
        !near(lower.item.height, h) ||
        !near(baseline(lower), y - h * 0.68) ||
        !near(start(lower) + lower.item.width / 2, (start(upper[0]) + end(upperVariable)) / 2) ||
        start(upper[0]) <= end(value) ||
        start(upper[0]) - x - width > h * 0.5 ||
        start(close) <= end(upperVariable) ||
        start(close) - end(upperVariable) > h * 0.6 ||
        !near(baseline(close), y) ||
        !near(baseline(stop), y) ||
        stop.item.str !== '.' ||
        !near(end(close), start(stop)) ||
        close.item.fontName !== entry.item.fontName ||
        close.owner !== stop.owner
      )
        continue
      result.add(operator)
      continue
    }
    if (/^(?:sin|cos|tan|cot|sec|csc)\d{1,2}$/u.test(operator.source)) {
      // A raised power and its opening argument can leave the function in a separate owner.
      const exponent = numerator,
        open = entries[at + 2],
        { item: fn } = entry
      if (
        exponent?.owner !== operator ||
        ![entry, exponent].every(verified) ||
        !/^\d{1,2}$/u.test(exponent.item.str) ||
        fn.str + exponent.item.str !== operator.source ||
        ![left, open].every(
          (part) =>
            part && verified(part) && part.owner?.sourceOnly && part.owner.preserve === 'formula'
        ) ||
        open.item.str !== '(' ||
        open.item.fontName !== fn.fontName
      )
        continue
      const h = fn.height,
        [, , , , x, y] = fn.transform,
        script = exponent.item,
        rise = script.transform[5] - y,
        toOpen = open.item.transform[4] - script.transform[4] - script.width
      if (
        script.height >= h * 0.55 &&
        script.height < h * 0.8 &&
        rise > h * 0.2 &&
        rise < h * 0.55 &&
        Math.abs(script.transform[4] - x - fn.width) < h * 0.1 &&
        Math.abs(open.item.transform[5] - y) < h * 0.05 &&
        toOpen >= 0 &&
        toOpen < h * 0.15 &&
        Math.abs(x - left.item.transform[4] - left.item.width) < h * 0.5
      )
        result.add(operator)
      continue
    }
    if (operator.items.length === 2) {
      const beforeSlash = entries[at - 2],
        base = numerator,
        [upper, firstLower, minus, lower] = entries.slice(at + 2, at + 6),
        surroundings = [beforeSlash, left, upper, firstLower, minus, lower]
      // Match a subscripted logarithm between the quotient and its stacked fraction.
      if (
        entry.item.str !== 'log' ||
        !base ||
        operator.source !== `log${base.item.str}` ||
        base.owner !== operator ||
        ![entry, base].every(verified) ||
        !surroundings.every(
          (part) => part && verified(part) && part.owner?.preserve === 'formula'
        ) ||
        left.item.str !== '/' ||
        !/\d$/u.test(beforeSlash.item.str) ||
        beforeSlash.owner !== left.owner ||
        !/^\d{1,2}$/u.test(upper.item.str) ||
        !/^\d{1,2}$/u.test(firstLower.item.str) ||
        minus.item.str !== '−' ||
        !/^\p{L}$/u.test(lower.item.str) ||
        ![firstLower, minus, lower].every((part) => part.owner === upper.owner)
      )
        continue
      const {
        height: h,
        transform: [, , , , x, y],
        width
      } = entry.item
      if (
        [beforeSlash, left].every(({ item }) => Math.abs(item.transform[5] - y) < h * 0.05) &&
        x - left.item.transform[4] - left.item.width >= 0 &&
        x - left.item.transform[4] - left.item.width < h * 0.3 &&
        Math.abs(base.item.transform[4] - x - width) < h * 0.1 &&
        base.item.height > h * 0.6 &&
        base.item.height < h * 0.8 &&
        y - base.item.transform[5] > h * 0.15 &&
        y - base.item.transform[5] < h * 0.35 &&
        upper.item.transform[5] - y > h * 0.25 &&
        upper.item.transform[5] - y < h * 0.65 &&
        firstLower.item.transform[4] > base.item.transform[4] + base.item.width &&
        upper.item.transform[4] > firstLower.item.transform[4] &&
        [firstLower, minus, lower].every(
          ({ item }) => y - item.transform[5] > h * 0.2 && y - item.transform[5] < h * 0.5
        )
      )
        result.add(operator)
      continue
    }
    if (operator.source === 'exp') {
      // A left-margin equation number anchors a complete stacked inequality.
      if (left && verified(left) && verified(entry) && /^\([1-9]\d{0,2}\)$/u.test(left.item.str)) {
        const number = Number(left.item.str.slice(1, -1))
        const {
          height: em,
          transform: [, , , , firstX, baseline]
        } = entry.item
        const label = left.item
        const end = entries.findIndex(
          ({ item }, n) => n > at && item.transform[5] < baseline - em * 1.6
        )
        const packet = end > at ? entries.slice(at, end) : []
        const opened = packet[1]?.item,
          closed = packet.find(({ item }) => item.str === '))')?.item
        const raw = packet.map(({ item }) => item.str)
        const sameLabelRail = entries.some(
          ({ item, owner }) =>
            item.str === `(${number + 1})` &&
            owner?.preserve === 'formula' &&
            item.fontName === label.fontName &&
            Math.abs(item.transform[4] - label.transform[4]) < em * 0.06 &&
            item.transform[5] < baseline - em * 2
        )
        if (
          left.owner?.sourceOnly &&
          left.owner.preserve === 'formula' &&
          sameLabelRail &&
          label.fontName === entry.item.fontName &&
          label.height === em &&
          Math.abs(label.transform[5] - baseline) < em * 0.06 &&
          firstX - label.transform[4] > em * 5 &&
          opened?.str === '(' &&
          closed &&
          opened.fontName === closed.fontName &&
          Math.abs(opened.transform[5] - closed.transform[5]) < em * 0.06 &&
          opened.transform[5] - baseline > em * 1.4 &&
          opened.transform[5] - baseline < em * 1.9 &&
          opened.transform[4] - firstX - entry.item.width >= 0 &&
          opened.transform[4] - firstX - entry.item.width < em * 0.3 &&
          packet.length >= 18 &&
          raw.filter((s) => s === '∑').length >= 2 &&
          raw.includes('∏') &&
          raw.some((s) => /^[≤≥]$/u.test(s)) &&
          raw.at(-1) === '.' &&
          raw.join('').split('(').length === raw.join('').split(')').length &&
          packet.every(
            (part) =>
              (verified(part) ||
                (/^(?:[()]+|[∑∏])$/u.test(part.item.str) &&
                  nativeHorizontalSourceItem(part.item) &&
                  part.owner?.preserve === 'formula' &&
                  part.owner.originalStrings[part.owner.items.indexOf(part.key)] ===
                    part.item.str)) &&
              part.item.transform[4] >= firstX - em * 0.05 &&
              part.item.transform[5] <= baseline + em * 1.95
          ) &&
          nativeClosedMathGrammar(
            packet.map(({ item }) => item),
            em
          ) &&
          /^\p{Lu}[\p{Ll} ]+$/u.test(entries[end].item.str)
        ) {
          const contained = new Set(packet.map(({ key }) => key))
          for (const part of packet) {
            const owner = part.owner!
            if (
              !owner.sourceOnly &&
              !owner.preserve &&
              owner.fragments.length === 1 &&
              owner.items.every((key) => contained.has(key)) &&
              owner.risks.every((risk) => risk === 'formula-extraction')
            )
              result.add(owner)
          }
          continue
        }
      }
      // The exp between protected subtraction terms precedes a stacked argument.
      const one = entries[at - 2],
        [open, minus, upper, lower, subscript, close] = entries.slice(at + 1, at + 7)
      if (
        ![one, left, entry, open, minus, upper, lower, subscript, close].every(
          (part) => part && verified(part)
        ) ||
        one.item.str !== '1' ||
        left.item.str !== '−' ||
        minus.item.str !== '−' ||
        left.owner !== one.owner ||
        upper.owner !== minus.owner ||
        ![left, open, minus].every(
          ({ owner }) => owner?.sourceOnly && owner.preserve === 'formula'
        ) ||
        !/^\p{Cc}$/u.test(open.item.str) ||
        !/^\p{Cc}+$/u.test(close.item.str.trim()) ||
        !/^[A-Za-z]\p{Script=Greek}$/u.test(upper.item.str) ||
        !/^[a-z][A-Z]$/u.test(lower.item.str) ||
        !/^[a-z]{1,2}$/u.test(subscript.item.str)
      )
        continue
      const {
          height: h,
          transform: [, , , , x, y],
          width
        } = entry.item,
        xOf = ({ item }: (typeof entries)[number]): number => item.transform[4],
        yOf = ({ item }: (typeof entries)[number]): number => item.transform[5],
        right = (part: (typeof entries)[number]): number => xOf(part) + part.item.width,
        within = (value: number, low: number, high: number): boolean =>
          value >= h * low && value <= h * high
      if (
        entry.item.str === 'exp' &&
        !entry.item.hasEOL &&
        one.item.fontName === entry.item.fontName &&
        left.item.fontName === minus.item.fontName &&
        open.item.fontName === close.item.fontName &&
        upper.item.fontName === lower.item.fontName &&
        [one, left, minus].every((part) => within(Math.abs(yOf(part) - y), 0, 0.03)) &&
        within(x - right(left), 0, 0.25) &&
        within(xOf(open) - x - width, 0, 0.2) &&
        within(yOf(open) - y, 0.75, 1) &&
        within(Math.abs(yOf(open) - yOf(close)), 0, 0.03) &&
        within(Math.abs(xOf(minus) - right(open)), 0, 0.03) &&
        within(xOf(upper) - right(minus), 0.2, 0.8) &&
        within(yOf(upper) - y, 0.25, 0.65) &&
        within(y - yOf(lower), 0.2, 0.5) &&
        within(upper.item.height, 0.55, 0.8) &&
        within(Math.abs(upper.item.height - lower.item.height), 0, 0.03) &&
        within(Math.abs(xOf(subscript) - right(lower)), 0, 0.03) &&
        within(yOf(lower) - yOf(subscript), 0.06, 0.2) &&
        within(
          Math.abs(xOf(upper) + upper.item.width / 2 - (xOf(lower) + right(subscript)) / 2),
          0,
          0.2
        ) &&
        within(xOf(close) - Math.max(right(upper), right(subscript)), 0, 0.3)
      )
        result.add(operator)
      continue
    }
    if (/^arc(?:sin|cos|tan)$/u.test(operator.source)) {
      const [equals, open, variable, close, denominator] = entries.slice(Math.max(0, at - 5), at),
        fraction = [equals, open, variable, close, denominator],
        [x, y] = entry.item.transform.slice(4),
        h = entry.item.height,
        argument = entries.slice(at + 1, at + 42),
        labelAt = argument.findIndex(({ item }) => /^\([1-9]\d{0,3}\)$/u.test(item.str)),
        label = argument[labelAt],
        upper = numerator?.item
      if (
        entry.item.str !== operator.source ||
        !verified(entry) ||
        entry.item.hasEOL ||
        !fraction.every((part) => part && verified(part) && part.owner?.preserve === 'formula') ||
        equals.item.str !== '=' ||
        open.item.str !== '|' ||
        close.item.str !== '|' ||
        !/^[A-Za-z\p{Script=Greek}]$/u.test(variable.item.str) ||
        !/^\p{Script=Greek}$/u.test(denominator.item.str) ||
        Math.abs(equals.item.transform[5] - y) > h * 0.05 ||
        [open, variable, close].some(
          ({ item }) =>
            item.transform[5] - y < h * 0.5 ||
            item.transform[5] - y > h * 0.9 ||
            Math.abs(item.transform[5] - open.item.transform[5]) > h * 0.05
        ) ||
        y - denominator.item.transform[5] < h * 0.5 ||
        y - denominator.item.transform[5] > h * 0.9 ||
        Math.abs(denominator.item.transform[4] - variable.item.transform[4]) > h * 0.15 ||
        x < close.item.transform[4] + close.item.width ||
        x - close.item.transform[4] - close.item.width > h * 0.45 ||
        !upper ||
        !/^[A-Za-z]$/u.test(upper.str) ||
        upper.transform[4] < x + entry.item.width ||
        upper.transform[4] - x - entry.item.width > h * 1.5 ||
        upper.transform[5] - y < h * 0.85 ||
        upper.transform[5] - y > h * 1.3 ||
        labelAt < 5 ||
        !label ||
        label.owner?.preserve !== 'formula' ||
        Math.abs(label.item.transform[5] - y) > h * 0.05 ||
        label.item.transform[4] <= upper.transform[4] + h * 2 ||
        !argument.slice(0, labelAt + 1).every(verified) ||
        argument.slice(0, labelAt).some(({ item }) => /\p{L}{2,}/u.test(item.str)) ||
        !argument
          .slice(1, labelAt)
          .some(
            ({ item, owner }) =>
              item.str === upper.str &&
              item.fontName === upper.fontName &&
              owner?.preserve === 'formula' &&
              Math.abs(item.transform[4] - upper.transform[4]) < h * 0.05 &&
              y - item.transform[5] > h * 0.5 &&
              y - item.transform[5] < h * 0.9
          )
      )
        continue
      result.add(operator)
      continue
    }
    const after = entries.slice(at + 1, at + 17)
    // A closed, separately painted fraction, integral or summation is the argument of this log.
    const [open, one, minus] = after
    if (
      entry &&
      entry.item.str === operator.source &&
      verified(entry) &&
      open?.item.str === '(' &&
      !!open.item.fontName
    ) {
      const enclosure = entries.slice(at + 1, at + 25),
        h = entry.item.height,
        [x, y] = entry.item.transform.slice(4),
        [openX, delimiterY] = open.item.transform.slice(4),
        delimiterRise = delimiterY - y,
        leftGap = openX - x - entry.item.width,
        closeIndex = enclosure.findIndex(
          (part, index) =>
            index > 5 &&
            part.item.str === ')' &&
            part.item.fontName === open.item.fontName &&
            Math.abs(part.item.transform[5] - delimiterY) < h * 0.05
        ),
        close = enclosure[closeIndex],
        argument = enclosure.slice(1, closeIndex),
        integrals = argument.filter((part) => part.item.str === '∫'),
        integral = integrals[0],
        differential = argument.at(-1),
        [upperLimit, sum, lowerIndex, lowerValue] = argument,
        boundedSummation =
          operator.source === 'log' &&
          delimiterRise > h * 1.6 &&
          delimiterRise < h * 1.9 &&
          sum?.item.str === '∑' &&
          nativeHorizontalSourceItem(sum.item) &&
          sum.item.fontName === open.item.fontName &&
          sum.owner?.items.length === 1 &&
          sum.owner.originalStrings[0] === '∑' &&
          /^(?:[a-z]|[1-9]\d*)$/u.test(upperLimit.item.str) &&
          /^[a-z]$/u.test(lowerIndex?.item.str ?? '') &&
          /^=\d+$/u.test(lowerValue?.item.str ?? '') &&
          argument.every(({ owner }) => owner?.sourceOnly && owner.preserve === 'formula') &&
          Math.abs(upperLimit.item.height - lowerIndex.item.height) < h * 0.05 &&
          upperLimit.item.transform[5] > sum.item.transform[5] &&
          y - lowerIndex.item.transform[5] > h * 0.45 &&
          Math.abs(lowerIndex.item.transform[5] - lowerValue.item.transform[5]) < h * 0.05 &&
          Math.abs(
            upperLimit.item.transform[4] +
              upperLimit.item.width / 2 -
              sum.item.transform[4] -
              sum.item.width / 2
          ) <
            h * 0.08 &&
          lowerIndex.item.transform[4] >= sum.item.transform[4] &&
          lowerValue.item.transform[4] + lowerValue.item.width <=
            sum.item.transform[4] + sum.item.width + h * 0.1,
        fraction =
          one?.item.str === '1' &&
          minus?.item.str === '−' &&
          one.item.fontName === entry.item.fontName &&
          [one, minus].every(
            (part) =>
              Math.abs(part.item.height - h) < h * 0.02 &&
              Math.abs(part.item.transform[5] - y) < h * 0.05
          ) &&
          Math.abs(one.item.transform[4] - openX - open.item.width) < h * 0.04,
        boundedIntegral =
          integrals.length === 1 &&
          integral.item.fontName === open.item.fontName &&
          nativeHorizontalSourceItem(integral.item) &&
          integral.owner?.sourceOnly &&
          integral.owner.items.length === 1 &&
          integral.owner.originalStrings[0] === '∫' &&
          Math.abs(integral.item.transform[5] - delimiterY) < h * 0.15 &&
          differential?.item.str === 'dt' &&
          (differential.owner?.sourceOnly || differential.owner?.source === 'dt') &&
          Math.abs(differential.item.transform[5] - y) < h * 0.05
      if (
        close &&
        (boundedSummation ||
          ((fraction || boundedIntegral) && delimiterRise > h * 1.2 && delimiterRise < h * 1.6)) &&
        // Extensible glyphs can have a descent deeper than one em.
        [open, close].every(
          (part) =>
            nativeHorizontalSourceItem(part.item) &&
            part.item.fontDescent! < -1 &&
            part.owner?.sourceOnly &&
            part.owner.items.length === 1 &&
            part.owner.originalStrings[0] === part.item.str
        ) &&
        Math.abs(close.item.width - open.item.width) < h * 0.03 &&
        leftGap >= 0 &&
        leftGap < h * 0.25 &&
        [open, close].every((part) => Math.abs(part.item.height - h) < h * 0.02) &&
        argument.every(
          (part) =>
            ((part === integral && boundedIntegral) ||
              (part === sum && boundedSummation) ||
              (verified(part) &&
                (part.owner?.sourceOnly || (part === differential && boundedIntegral)))) &&
            part.item.transform[4] >= openX &&
            part.item.transform[4] <= close.item.transform[4]
        ) &&
        argument.some((part) => part !== integral && part.item.transform[5] > y + h * 0.45) &&
        argument.some((part) => part.item.transform[5] < y - h * 0.45)
      ) {
        result.add(operator)
        continue
      }
    }
    if (
      !entry ||
      entry.item.str !== operator.source ||
      !left ||
      !numerator ||
      left.item.str !== '−' ||
      !left.owner?.sourceOnly ||
      left.owner.preserve !== 'formula' ||
      left.owner.items.at(-1) !== left.key ||
      !/=\s*−$/u.test(left.owner.source) ||
      left.owner.items.length < 5 ||
      !numerator.owner?.sourceOnly ||
      numerator.owner.preserve !== 'formula' ||
      numerator.item.str !== 'e' ||
      ![entry, left, numerator].every(verified)
    )
      continue
    const h = entry.item.height,
      [x, y] = entry.item.transform.slice(4),
      leftGap = x - left.item.transform[4] - left.item.width,
      right = x + entry.item.width,
      upper = numerator.item.transform[5] - y
    if (
      Math.abs(left.item.transform[5] - y) > h * 0.02 ||
      Math.abs(left.item.height - h) > h * 0.02 ||
      leftGap < 0 ||
      leftGap > h * 0.4 ||
      Math.abs(numerator.item.height - h) > h * 0.02 ||
      numerator.item.transform[4] <= right + h ||
      upper < h * 0.4 ||
      upper > h
    )
      continue
    const sumAt = after.findIndex((part) => part.item.str === '∑'),
      sum = after[sumAt],
      lower = after[sumAt + 1]
    if (
      sumAt < 3 ||
      !sum ||
      !lower ||
      !sum.owner?.sourceOnly ||
      sum.owner.preserve !== 'formula' ||
      sum.owner.items.length !== 1 ||
      lower.owner !== numerator.owner ||
      !/^[a-z]$/u.test(lower.item.str) ||
      !after.slice(0, sumAt).every((part) => part.owner === numerator.owner) ||
      !after.slice(0, sumAt + 2).every(verified) ||
      Math.abs(sum.item.transform[5] - y) > h * 0.05 ||
      Math.abs(sum.item.height - h) > h * 0.05 ||
      sum.item.transform[4] < right ||
      sum.item.transform[4] - right > h * 0.55 ||
      lower.item.height < h * 0.45 ||
      lower.item.height > h * 0.85 ||
      lower.item.transform[5] > y - h * 0.55 ||
      lower.item.transform[5] < y - h * 1.6 ||
      lower.item.transform[4] <= sum.item.transform[4] ||
      lower.item.transform[4] >= numerator.item.transform[4]
    )
      continue
    const domain = nativeProseProofDomain([entry.item])
    if (
      domain &&
      domain.x >= 0 &&
      domain.right <= page.width &&
      domain.y >= 0 &&
      domain.bottom <= page.height &&
      !page.items.some((item) => item !== entry.item && nativeProseRowOverlap(item, domain))
    )
      result.add(operator)
  }
  return result
}

// Some embedded math extension fonts expose a display summation as a Latin letter.
export function nativeEncodedSumOwners(units: LayoutUnit[], page: PdfLayoutPage): Set<LayoutUnit> {
  const protectedOwners = new Set<LayoutUnit>()
  if (page.rotation || !page.items.some((item) => item.str === 'ÿ')) return protectedOwners
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items)
      if (key.startsWith(page.page + ':')) owners.set(key, owners.has(key) ? undefined : unit)
  const entries = page.items.flatMap((item, index) =>
    item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
  )
  for (let at = 0; at + 4 < entries.length; at++) {
    const [sum, variable, relation, value, term] = entries.slice(at, at + 5)
    if (sum.item.str !== 'ÿ') continue
    const h = sum.item.height,
      [, , , , x, y] = sum.item.transform,
      lower = [variable, relation, value],
      left = variable.item.transform[4],
      right = value.item.transform[4] + value.item.width,
      baseline = variable.item.transform[5],
      operandGap = term.item.transform[4] - right,
      operandDrop = y - term.item.transform[5]
    if (
      !(sum.item.fontAscent! >= 0 && sum.item.fontAscent! < 0.05) ||
      !(sum.item.fontDescent! > -3.1 && sum.item.fontDescent! < -2.8) ||
      sum.item.width < h ||
      sum.item.width > h * 1.2 ||
      ![sum, ...lower, term].every(({ item }) => nativeHorizontalSourceItem(item)) ||
      !/^[A-Za-z]$/u.test(variable.item.str) ||
      !/^(?:P|“)$/u.test(relation.item.str) ||
      !/^[A-Za-z0-9]$/u.test(value.item.str) ||
      relation.item.fontName === variable.item.fontName ||
      lower.some(
        ({ item }, index) =>
          item.height < h * 0.65 ||
          item.height > h * 0.8 ||
          Math.abs(item.transform[5] - baseline) > h * 0.05 ||
          (index > 0 &&
            Math.abs(
              item.transform[4] - lower[index - 1].item.transform[4] - lower[index - 1].item.width
            ) >
              h * 0.2)
      ) ||
      Math.abs((left + right) / 2 - (x + sum.item.width / 2)) > h * 0.1 ||
      y - baseline < h * 1.95 ||
      y - baseline > h * 2.25 ||
      operandGap < 0 ||
      operandGap > h * 0.5 ||
      operandDrop < h * 0.85 ||
      operandDrop > h * 1.05 ||
      Math.abs(term.item.height - h) > h * 0.05 ||
      !/^(?:[\p{L}∑∏]|[A-Z]p|max|min)$/u.test(term.item.str)
    )
      continue
    for (const group of [[sum], lower]) {
      const owner = owners.get(group[0].key)
      if (
        owner &&
        !owner.figure &&
        !owner.referenceBoundary &&
        owner.fragments.length === 1 &&
        owner.items.length === group.length &&
        group.every(
          ({ key, item }, n) => owner.items[n] === key && owner.originalStrings[n] === item.str
        )
      )
        protectedOwners.add(owner)
    }
  }
  return protectedOwners
}

// Both extension-font rails and the scripted cells prove an entire determinant.
// Retain only complete existing owners so nearby prose and geometry are unchanged.
export function nativeDeterminantOwners(units: LayoutUnit[], page: PdfLayoutPage): Set<LayoutUnit> {
  const protectedOwners = new Set<LayoutUnit>()
  if (page.rotation || !page.items.some((item) => item.str === '∣')) return protectedOwners

  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items)
      if (key.startsWith(page.page + ':')) owners.set(key, owners.has(key) ? undefined : unit)
  const entries = page.items.flatMap((item, index) => {
    if (!item.str.trim()) return []
    const key = page.page + ':' + index,
      owner = owners.get(key)
    return [{ item, index, key, owner, x: item.transform[4], y: item.transform[5] }]
  })
  type Entry = (typeof entries)[number]
  const matches = ({ item, owner, key }: Entry): boolean =>
    nativeHorizontalSourceItem(item) &&
    owner?.originalStrings[owner.items.indexOf(key)] === item.str
  const rails: { offset: number; parts: Entry[] }[] = []
  for (let offset = 0; offset < entries.length; offset++) {
    const top = entries[offset],
      h = top.item.height,
      previous = entries[offset - 1]
    if (
      top.item.str !== '∣' ||
      !matches(top) ||
      top.item.width < h * 0.3 ||
      top.item.width > h * 0.4 ||
      !(top.item.fontAscent! >= 0 && top.item.fontAscent! < 0.1) ||
      !(top.item.fontDescent! >= -3 && top.item.fontDescent! <= -2) ||
      (previous?.item.str === '∣' &&
        previous.item.fontName === top.item.fontName &&
        Math.abs(previous.x - top.x) < h * 0.01 &&
        Math.abs(previous.y - top.y - h * 0.6) < h * 0.04)
    )
      continue
    const parts: Entry[] = []
    for (const part of entries.slice(offset, offset + 25)) {
      if (
        part.item.str !== '∣' ||
        !matches(part) ||
        part.item.fontName !== top.item.fontName ||
        part.item.fontAscent !== top.item.fontAscent ||
        part.item.fontDescent !== top.item.fontDescent ||
        Math.abs(part.item.height - h) > h * 0.01 ||
        Math.abs(part.item.width - top.item.width) > h * 0.01 ||
        Math.abs(part.x - top.x) > h * 0.01 ||
        Math.abs(top.y - part.y - parts.length * h * 0.6) > h * 0.04
      )
        break
      parts.push(part)
    }
    if (
      parts.length >= 8 &&
      parts.length <= 24 &&
      parts.every(({ item }, i) => item.hasEOL === i < parts.length - 1)
    )
      rails.push({ offset, parts })
    offset += Math.max(0, parts.length - 1)
  }

  for (let at = 1; at < rails.length; at++) {
    const left = rails[at - 1],
      right = rails[at],
      start = left.parts[0],
      end = right.parts[0],
      bottom = left.parts.at(-1)!,
      h = start.item.height
    if (
      left.parts.length !== right.parts.length ||
      start.item.fontName !== end.item.fontName ||
      start.item.fontAscent !== end.item.fontAscent ||
      start.item.fontDescent !== end.item.fontDescent ||
      Math.abs(start.item.height - end.item.height) > h * 0.01 ||
      Math.abs(start.item.width - end.item.width) > h * 0.01 ||
      Math.abs(start.y - end.y) > h * 0.04 ||
      Math.abs(bottom.y - right.parts.at(-1)!.y) > h * 0.04 ||
      end.x - start.x < h * 5 ||
      end.x - start.x > h * 25
    )
      continue
    const body = entries.slice(left.offset + left.parts.length, right.offset)
    if (
      body.length > 256 ||
      body.some(
        (part) =>
          !matches(part) ||
          !nativeMathAtom(part.item, h) ||
          !/^(?:[\p{Script=Latin}\p{Script=Greek}−+]|[−+]?\d{1,3}|[.·⋯⋮]+)$/u.test(
            part.item.str.replace(/\s/gu, '')
          ) ||
          part.x < start.x + start.item.width - h * 0.04 ||
          part.x + part.item.width > end.x + h * 0.04 ||
          part.y > start.y + h * 0.04 ||
          part.y < bottom.y - h * 0.65
      )
    )
      continue
    const ellipses = body.filter(({ item }) => item.str.replace(/\s/gu, '') === '···')
    if (
      ellipses.length < 3 ||
      !ellipses.every(
        (dots, i) =>
          Math.abs(dots.x - ellipses[0].x) < h * 0.07 &&
          (!i || ellipses[i - 1].y - dots.y > h * 0.7) &&
          body.filter(
            (base) =>
              base.owner?.sourceOnly &&
              base.owner.preserve === 'formula' &&
              /^\p{Script=Greek}$/u.test(base.item.str) &&
              Math.abs(base.y - dots.y) < h * 0.05 &&
              body.some(
                (script) =>
                  script.owner === base.owner &&
                  script.index > base.index &&
                  script.item.height < h * 0.85 &&
                  Math.abs(script.x - base.x - base.item.width) < h * 0.2 &&
                  Math.abs(script.y - base.y) > h * 0.08 &&
                  Math.abs(script.y - base.y) < h * 0.6
              )
          ).length >= 2
      )
    )
      continue
    const first = start.index,
      last = right.parts.at(-1)!.index
    if (
      entries.some(
        ({ index, item, x, y }) =>
          (index < first || index > last) &&
          x < end.x &&
          x + item.width > start.x + start.item.width &&
          y < start.y &&
          y > bottom.y - h * 0.65
      )
    )
      continue
    const packet = [...left.parts, ...body, ...right.parts],
      keys = new Set(packet.map((part) => part.key))
    for (const owner of new Set(packet.map((part) => part.owner)))
      if (
        owner &&
        !owner.sourceOnly &&
        !owner.preserve &&
        !owner.figure &&
        !owner.referenceBoundary &&
        owner.items.every((key) => keys.has(key)) &&
        owner.source.replace(/\s/gu, '') === owner.originalStrings.join('').replace(/\s/gu, '')
      )
        protectedOwners.add(owner)
  }
  return protectedOwners
}

// Whole native owners in an independently closed numbered display equation.
// Keep the generic word classifier unchanged; native index attachments and the
// existing strict rule evidence prove otherwise ambiguous Roman labels.
export function nativeClosedDisplayEquationOwners(
  units: LayoutUnit[],
  page: PdfLayoutPage
): ReadonlySet<string> {
  type Entry = { item: PdfLayoutTextItem; index: number; key: string; owner: LayoutUnit }
  type Box = [number, number, number, number]
  const evidence = page.nativeDisplayMathEvidence
  if (!evidence?.complete || page.rotation !== 0) return new Set<string>()
  const counts = new Map<string, number>(),
    owners = new Map<string, LayoutUnit>()
  for (const owner of units)
    for (const key of owner.items) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      owners.set(key, owner)
    }
  const entries: Entry[] = page.items.flatMap((item, index) =>
    item.str.trim()
      ? [{ item, index, key: page.page + ':' + index, owner: owners.get(page.page + ':' + index)! }]
      : []
  )
  const valid = (e: Entry): boolean => {
    const i = e.item,
      font = evidence.fonts[i.fontName!]
    return (
      e.owner &&
      counts.get(e.key) === 1 &&
      e.owner.originalStrings[e.owner.items.indexOf(e.key)] === i.str &&
      i.dir === 'ltr' &&
      i.fontVertical === false &&
      font?.nativeMetrics === true &&
      font.ascent === i.fontAscent &&
      font.descent === i.fontDescent &&
      i.width > 0 &&
      i.height > 0 &&
      [...i.transform, i.width, i.height, i.fontAscent, i.fontDescent].every(Number.isFinite) &&
      i.transform.length === 6 &&
      i.transform[0] > 0 &&
      i.transform[3] === i.height &&
      i.transform[1] === 0 &&
      i.transform[2] === 0
    )
  }
  const box = (e: Entry): Box => {
    const i = e.item
    return [
      i.transform[4],
      i.transform[5] + i.fontDescent! * i.height,
      i.transform[4] + i.width,
      i.transform[5] + i.fontAscent! * i.height
    ]
  }
  const inside = (b: Box): boolean =>
    b[0] >= 0 && b[1] >= 0 && b[2] <= page.width && b[3] <= page.height
  const result = new Set<string>()
  if (!entries.every((entry) => box(entry).every(Number.isFinite))) return result
  // Two adjacent native operands on opposite sides of a painted rule can
  // remain separate layout owners even when the surrounding relation is math.
  for (let at = 0; at + 2 < entries.length; at++) {
    const [top, bottom, after] = entries.slice(at, at + 3),
      before = entries[at - 1],
      h = top.item.height,
      y = top.item.transform[5],
      low = bottom.item.transform[5]
    if (
      !valid(top) ||
      !valid(bottom) ||
      !/^[A-Za-z]{1,2}$/u.test(top.item.str) ||
      !/^[A-Za-z]$/u.test(bottom.item.str) ||
      top.item.fontName !== bottom.item.fontName ||
      Math.abs(bottom.item.height - h) > h * 0.05 ||
      !top.item.hasEOL ||
      y - low < h * 1.2 ||
      y - low > h * 1.6 ||
      [top, bottom].some(
        (entry) =>
          entry.owner.items.length !== 1 ||
          entry.owner.source !== entry.item.str ||
          entry.owner.fragments.length !== 1 ||
          entry.owner.sourceOnly ||
          entry.owner.preserve ||
          entry.owner.figure ||
          entry.owner.referenceBoundary
      )
    )
      continue
    const upper = box(top),
      lower = box(bottom),
      left = Math.min(upper[0], lower[0]),
      right = Math.max(upper[2], lower[2]),
      bounds: Box = [left, lower[1], right, upper[3]]
    if (
      !inside(bounds) ||
      entries.some(
        (entry) => entry !== top && entry !== bottom && rectsIntersect(box(entry), bounds)
      )
    )
      continue
    const rules = evidence.rules.filter(
      (rule) =>
        Number.isFinite(rule.halfHeight) &&
        rule.halfHeight > 0 &&
        rule.halfHeight < h * 0.06 &&
        rule.operators.length > 0 &&
        Math.abs(rule.left - left) < h * 0.13 &&
        Math.abs(rule.right - right) < h * 0.13 &&
        upper[1] > rule.baseline + rule.halfHeight &&
        lower[3] < rule.baseline - rule.halfHeight &&
        [upper, lower].every(
          (operand) => Math.abs((operand[0] + operand[2] - rule.left - rule.right) / 2) < h * 0.12
        )
    )
    if (rules.length !== 1) continue
    const bar = rules[0]
    if (
      [before, after].some((anchor, index) => {
        if (
          !anchor ||
          !valid(anchor) ||
          !anchor.owner.sourceOnly ||
          anchor.owner.preserve !== 'formula'
        )
          return false
        const spacing = index === 0 ? bar.left - box(anchor)[2] : box(anchor)[0] - bar.right,
          lift = bar.baseline - anchor.item.transform[5]
        return (
          (index === 0 ? /[=<>≤≥−]$/u : /^[=<>≤≥−]/u).test(anchor.item.str) &&
          spacing >= -h * 0.02 &&
          spacing < h * 0.7 &&
          lift > h * 0.18 &&
          lift < h * 0.32 &&
          Math.abs(anchor.item.height - h) < h * 0.05
        )
      })
    ) {
      result.add(top.key)
      result.add(bottom.key)
    }
  }
  if (!entries.every((entry) => valid(entry) && inside(box(entry)))) return result
  // An unnumbered indexed normalization fraction has no ordinary words, but
  // flattening its two-letter index can look like one. Close the entire native
  // equation and its actual bar before protecting its existing source owners.
  for (let at = 0; at + 17 < entries.length; at++) {
    if (
      !/^[A-Za-z]$/u.test(entries[at].item.str) ||
      !/^[a-z]{2}$/u.test(entries[at + 1].item.str) ||
      entries[at + 2].item.str !== '='
    )
      continue
    const packet = entries.slice(at, at + 18),
      p = packet.map((entry) => entry.item),
      h = p[0].height,
      variable = p[0].str,
      index = p[1].str,
      baseline = p[0].transform[5],
      numerator = p[3].transform[5],
      denominator = p[9].transform[5],
      bases = [0, 3, 7, 10, 15],
      scripts = [
        [0, 1],
        [3, 4],
        [7, 8],
        [10, 11],
        [15, 16]
      ]
    if (
      !/^[A-Za-z]$/u.test(variable) ||
      !/^[a-z]{2}$/u.test(index) ||
      p[2].str !== '=' ||
      p[5].str !== '−' ||
      p[6].str !== '¯' ||
      p[9].str !== 'max(' ||
      p[12].str !== ')' ||
      p[13].str !== '−' ||
      p[14].str !== 'min(' ||
      p[17].str !== ')' ||
      bases.some((n) => p[n].str !== variable || p[n].fontName !== p[0].fontName) ||
      p[4].str !== index ||
      [8, 11, 16].some((n) => p[n].str !== index.slice(-1)) ||
      numerator - baseline < h * 0.3 ||
      numerator - baseline > h ||
      baseline - denominator < h * 0.3 ||
      baseline - denominator > h ||
      scripts.some(
        ([base, script]) =>
          p[script].fontName !== p[1].fontName ||
          p[script].height < h * 0.5 ||
          p[script].height > h * 0.85 ||
          p[base].transform[5] - p[script].transform[5] < h * 0.08 ||
          p[base].transform[5] - p[script].transform[5] > h * 0.4 ||
          Math.abs(p[script].transform[4] - p[base].transform[4] - p[base].width) > h * 0.05
      ) ||
      p.some(
        (i, n) =>
          !scripts.some(([, script]) => script === n) &&
          (Math.abs(i.height - h) > h * 0.05 ||
            Math.abs(i.transform[5] - (n < 3 ? baseline : n < 9 ? numerator : denominator)) >
              h * 0.05)
      ) ||
      p[6].width < h * 0.3 ||
      p[6].width > h * 0.8 ||
      Math.abs(p[6].transform[4] + p[6].width / 2 - p[7].transform[4] - p[7].width / 2) > h * 0.15
    )
      continue
    const selected = new Set(packet.map((e) => e.key)),
      whole = [...new Set(packet.map((e) => e.owner))],
      numeratorBox: Box = [
        box(packet[3])[0],
        Math.min(...packet.slice(3, 9).map((e) => box(e)[1])),
        Math.max(...packet.slice(3, 9).map((e) => box(e)[2])),
        Math.max(...packet.slice(3, 9).map((e) => box(e)[3]))
      ],
      denominatorBox: Box = [
        box(packet[9])[0],
        Math.min(...packet.slice(9).map((e) => box(e)[1])),
        box(packet[17])[2],
        Math.max(...packet.slice(9).map((e) => box(e)[3]))
      ],
      envelope: Box = [
        Math.min(...packet.map((e) => box(e)[0])),
        Math.min(...packet.map((e) => box(e)[1])),
        Math.max(...packet.map((e) => box(e)[2])),
        Math.max(...packet.map((e) => box(e)[3]))
      ]
    if (
      whole.some(
        (owner) =>
          owner.items.some((key) => !selected.has(key)) ||
          (owner.preserve && !['formula', 'literal'].includes(owner.preserve))
      ) ||
      entries.some((e) => !selected.has(e.key) && rectsIntersect(box(e), envelope)) ||
      numeratorBox[0] < denominatorBox[0] ||
      numeratorBox[2] > denominatorBox[2] ||
      Math.abs((numeratorBox[0] + numeratorBox[2] - denominatorBox[0] - denominatorBox[2]) / 2) >
        h * 0.2 ||
      box(packet[2])[2] >= denominatorBox[0] - h * 0.2
    )
      continue
    const rules = evidence.rules.filter((r) =>
      rectsIntersect(
        [r.left, r.baseline - r.halfHeight, r.right, r.baseline + r.halfHeight],
        envelope
      )
    )
    if (rules.length !== 1) continue
    const rule = rules[0]
    if (
      ![rule.left, rule.right, rule.baseline, rule.halfHeight].every(Number.isFinite) ||
      rule.halfHeight <= 0 ||
      rule.halfHeight > h * 0.05 ||
      !rule.operators.length ||
      new Set(rule.operators).size !== rule.operators.length ||
      rule.operators.some((n) => !Number.isSafeInteger(n) || n < 0) ||
      Math.abs(rule.left - denominatorBox[0]) > h * 0.05 ||
      Math.abs(rule.right - denominatorBox[2]) > h * 0.05 ||
      rule.baseline + rule.halfHeight >= numeratorBox[1] ||
      rule.baseline - rule.halfHeight <= denominatorBox[3]
    )
      continue
    for (const owner of whole)
      if (!owner.sourceOnly && !owner.preserve) result.add(owner.items.join('|'))
  }
  // A full-width or stacked display can place its number below the formula.
  // Close the complete existing native owners instead of assuming a one-row
  // baseline or treating lowered word indices as ordinary prose.
  const printed = entries.filter((e) => nativeDisplayNumber(e.item.str) && e.item.hasEOL === true)
  for (const anchor of printed) {
    const h = anchor.item.height,
      y = anchor.item.transform[5],
      x = anchor.item.transform[4],
      number = nativeDisplayNumber(anchor.item.str)!,
      at = entries.indexOf(anchor),
      aligned = new Set(
        printed.flatMap((e) => {
          const n = nativeDisplayNumber(e.item.str)
          return n?.roman &&
            Math.abs(e.item.transform[4] + e.item.width - x - anchor.item.width) < h * 0.05
            ? [n.value]
            : []
        })
      )
    if (
      number.roman &&
      ![number.value - 2, number.value - 1, number.value].some((start) =>
        [0, 1, 2].every((n) => aligned.has(start + n))
      )
    )
      continue
    let first = at
    while (first > 0) {
      const i = entries[first - 1].item
      if (
        Math.abs(i.transform[5] - y) > h * 5 ||
        i.transform[4] + i.width > x + anchor.item.width + h * 0.1 ||
        nativeDisplayNumber(i.str) ||
        !nativeMathAtom(i, h)
      )
        break
      first--
    }
    const packet = entries.slice(first, at + 1),
      math = packet.slice(0, -1),
      keys = new Set(packet.map((e) => e.key)),
      whole = [...new Set(packet.map((e) => e.owner))],
      body = math.filter((e) => e.item.height >= h * 0.85),
      singleBodyRow =
        body.length > 0 &&
        Math.abs(body[0].item.transform[5] - y) <= h * 1.3 &&
        body.every((e) => Math.abs(e.item.transform[5] - body[0].item.transform[5]) < h * 0.1)
    if (
      (!singleBodyRow && !body.some((e) => Math.abs(e.item.transform[5] - y) < h * 0.1)) ||
      !nativeClosedMathGrammar(
        math.map((e) => e.item),
        h
      ) ||
      !whole.some((u) => !u.sourceOnly && !u.preserve) ||
      whole.some(
        (u) =>
          u.items.some((key) => !keys.has(key)) ||
          (u.preserve && !['formula', 'literal'].includes(u.preserve))
      )
    )
      continue
    const bounds: Box = [
      Math.min(...packet.map((e) => box(e)[0])),
      Math.min(...packet.map((e) => box(e)[1])),
      Math.max(...packet.map((e) => box(e)[2])),
      Math.max(...packet.map((e) => box(e)[3]))
    ]
    if (entries.some((e) => !keys.has(e.key) && rectsIntersect(box(e), bounds))) continue
    const rules = evidence.rules.filter((r) =>
      rectsIntersect(
        [r.left, r.baseline - r.halfHeight, r.right, r.baseline + r.halfHeight],
        bounds
      )
    )
    // Ordinary Arabic displays retain the dedicated fraction/pair proof below.
    // Only a witnessed Roman sequence can use this stacked extension, and it
    // still needs actual bars whenever full-sized terms leave the number row.
    if (
      (!singleBodyRow && (!number.roman || !rules.length)) ||
      rules.some(
        (r) =>
          ![r.left, r.right, r.baseline, r.halfHeight].every(Number.isFinite) ||
          r.halfHeight <= 0 ||
          r.halfHeight > h * 0.1 ||
          r.right <= r.left ||
          !r.operators.length ||
          r.operators.some((n) => !Number.isSafeInteger(n) || n < 0) ||
          new Set(r.operators).size !== r.operators.length ||
          r.left < bounds[0] ||
          r.right > bounds[2] ||
          !math.some(
            (e) =>
              box(e)[0] >= r.left - h * 0.1 &&
              box(e)[2] <= r.right + h * 0.1 &&
              box(e)[1] > r.baseline + r.halfHeight
          ) ||
          !math.some(
            (e) =>
              box(e)[0] >= r.left - h * 0.1 &&
              box(e)[2] <= r.right + h * 0.1 &&
              box(e)[3] < r.baseline - r.halfHeight
          )
      )
    )
      continue
    for (const owner of whole)
      if (!owner.sourceOnly && !owner.preserve) result.add(owner.items.join('|'))
  }
  for (const [at, anchor] of entries.entries()) {
    const h = anchor.item.height,
      y = anchor.item.transform[5],
      x = anchor.item.transform[4]
    if (
      !/^\([1-9]\d{0,3}\)$/u.test(anchor.item.str) ||
      anchor.item.hasEOL !== true ||
      !anchor.owner.sourceOnly ||
      anchor.owner.preserve !== 'formula' ||
      anchor.owner.items.length !== 1
    )
      continue
    let first = at
    while (first > 0) {
      const i = entries[first - 1].item
      if (
        Math.abs(i.transform[5] - y) > h * 1.55 ||
        i.transform[4] >= x ||
        i.height < h * 0.45 ||
        i.height > h * 1.05
      )
        break
      first--
    }
    const packet = entries.slice(first, at + 1),
      math = packet.slice(0, -1),
      selected = new Set(packet.map((e) => e.key))
    if (
      math.length < 3 ||
      !math.some((e) => e.item.str.includes('=')) ||
      math.some((e) => box(e)[2] > x - h) ||
      (entries[at + 1] && Math.abs(entries[at + 1].item.transform[5] - y) < h * 1.55)
    )
      continue
    const bounds: Box = [
      Math.min(...packet.map((e) => box(e)[0])),
      Math.min(...packet.map((e) => box(e)[1])),
      Math.max(...packet.map((e) => box(e)[2])),
      Math.max(...packet.map((e) => box(e)[3]))
    ]
    if (entries.some((e) => !selected.has(e.key) && rectsIntersect(box(e), bounds))) continue
    const wholeOwners = [...new Set(packet.map((e) => e.owner))]
    if (
      wholeOwners.some(
        (u) =>
          u.items.some((k) => !selected.has(k)) ||
          (u.preserve && !['formula', 'literal'].includes(u.preserve))
      )
    )
      continue
    // Some aligned displays serialize both left operands, then both relation
    // signs and the right-hand rows. Each pair belongs to its printed row.
    const [upper, lower, upperRelation, lowerRelation, ...right] = math
    if (upper && lower && upperRelation && lowerRelation && right.length >= 6) {
      const xOf = (entry: Entry): number => entry.item.transform[4]
      const yOf = (entry: Entry): number => entry.item.transform[5]
      const near = (left: number, right: number): boolean => Math.abs(left - right) < h * 0.05
      const pitch = yOf(upper) - yOf(lower)
      if (
        /^[A-Z]$/u.test(upper.item.str) &&
        /^[A-Z]$/u.test(lower.item.str) &&
        upper.item.fontName === lower.item.fontName &&
        [upper, lower].every(
          (part) => part.owner.items.length === 1 && near(part.item.height, h)
        ) &&
        pitch > h * 1.1 &&
        pitch < h * 1.4 &&
        near((yOf(upper) + yOf(lower)) / 2, y) &&
        near(xOf(upper), xOf(lower)) &&
        [upperRelation, lowerRelation].every((part, i) => {
          const operand = [upper, lower][i]
          const gap = xOf(part) - box(operand)[2]
          return (
            part.item.str === '=' &&
            part.owner.sourceOnly &&
            part.owner.preserve === 'formula' &&
            near(yOf(part), yOf(operand)) &&
            near(part.item.height, h) &&
            gap > h * 0.25 &&
            gap < h * 2
          )
        }) &&
        upperRelation.item.fontName === lowerRelation.item.fontName &&
        near(xOf(upperRelation), xOf(lowerRelation)) &&
        right.every(
          (part) =>
            part.owner.sourceOnly &&
            part.owner.preserve === 'formula' &&
            xOf(part) - box(upperRelation)[2] > h * 0.25 &&
            Math.min(Math.abs(yOf(part) - yOf(upper)), Math.abs(yOf(part) - yOf(lower))) < h * 0.4
        )
      ) {
        const rows = [upper, lower].map((operand) =>
          right.filter((part) => Math.abs(yOf(part) - yOf(operand)) < h * 0.4)
        )
        if (
          rows.every(
            (row, i) =>
              row.length >= 3 &&
              near(row[0].item.height, h) &&
              near(yOf(row[0]), yOf([upper, lower][i])) &&
              nativeClosedMathGrammar(
                [
                  [upper, lower][i].item,
                  [upperRelation, lowerRelation][i].item,
                  ...row.map((e) => e.item)
                ],
                h
              )
          ) &&
          near(xOf(rows[0][0]), xOf(rows[1][0]))
        ) {
          for (const operand of [upper, lower])
            if (!operand.owner.sourceOnly && !operand.owner.preserve)
              result.add(operand.owner.items.join('|'))
          continue
        }
      }
    }
    // A stacked root has its own roof and a separate fraction rule.
    const radicalAt = math.findIndex((e) => e.item.str === '√'),
      radical = math[radicalAt],
      numerator = math[radicalAt + 1],
      denominator = math.slice(radicalAt + 2)
    if (
      radicalAt > 0 &&
      radical.owner.sourceOnly &&
      radical.owner.preserve === 'formula' &&
      numerator &&
      /^[A-Za-z\p{Script=Greek}\d]$/u.test(numerator.item.str) &&
      numerator.item.height >= h * 0.95 &&
      numerator.item.transform[5] - y > h * 0.5 &&
      numerator.item.transform[5] - y < h * 0.75 &&
      denominator.length > 0 &&
      math
        .slice(0, radicalAt)
        .every(
          (e) =>
            e.owner.sourceOnly &&
            e.owner.preserve === 'formula' &&
            Math.abs(e.item.transform[5] - y) < h * 0.05
        ) &&
      denominator.every((e) => {
        const offset = y - e.item.transform[5]
        return (
          /^[A-Za-z\p{Script=Greek}\d\s()+−-]+$/u.test(e.item.str) &&
          !/[A-Za-z]{3,}/u.test(e.item.str) &&
          offset >= h * 0.5 &&
          (e.item.height >= h * 0.95 ? offset < h * 0.75 : offset < h * 0.9)
        )
      })
    ) {
      const rules = evidence.rules.filter((r) =>
          rectsIntersect(
            [r.left, r.baseline - r.halfHeight, r.right, r.baseline + r.halfHeight],
            bounds
          )
        ),
        left = Math.min(...denominator.map((e) => box(e)[0])),
        right = Math.max(...denominator.map((e) => box(e)[2])),
        top = Math.max(...denominator.map((e) => box(e)[3])),
        [bar, roof] = rules.sort((a, b) => a.baseline - b.baseline)
      if (
        rules.length === 2 &&
        rules.every((r) => r.halfHeight > 0 && r.halfHeight < h * 0.05) &&
        Math.abs(bar.left - left) < h * 0.05 &&
        Math.abs(bar.right - right) < h * 0.05 &&
        Math.abs((bar.left + bar.right - box(numerator)[0] - box(numerator)[2]) / 2) < h * 0.05 &&
        top < bar.baseline - bar.halfHeight &&
        bar.baseline + bar.halfHeight < box(numerator)[1] &&
        Math.abs(roof.left - box(radical)[2]) < h * 0.05 &&
        Math.abs(roof.baseline - roof.halfHeight - radical.item.transform[5]) < h * 0.05 &&
        roof.baseline - roof.halfHeight > box(numerator)[3] &&
        bar.left - roof.left > h * 0.04 &&
        roof.right - bar.right > h * 0.04 &&
        Math.abs(bar.left - roof.left - (roof.right - bar.right)) < h * 0.05
      ) {
        for (const owner of wholeOwners)
          if (!owner.sourceOnly && !owner.preserve) result.add(owner.items.join('|'))
        continue
      }
    }
    const provedScripts = new Set<Entry>()
    let complete = true
    for (const [position, e] of math.entries()) {
      const i = e.item
      if (
        !/[A-Za-z]{3,}/u.test(i.str) ||
        /^(?:lim|max|min|log|ln|exp|sin|cos|tan|det)$/u.test(i.str)
      )
        continue
      if (
        !/^[A-Za-z]{3,20}$/u.test(i.str) ||
        i.height >= h * 0.85 ||
        i.height <= h * 0.5 ||
        y - i.transform[5] < h * 0.08 ||
        y - i.transform[5] > h * 0.55
      ) {
        complete = false
        break
      }
      let run = position
      while (run > 0) {
        const a = math[run - 1].item,
          b = math[run].item
        if (
          a.height >= h * 0.85 ||
          Math.abs(a.transform[5] - i.transform[5]) > h * 0.03 ||
          b.transform[4] - a.transform[4] - a.width > h * 0.15 ||
          b.transform[4] - a.transform[4] - a.width < -h * 0.1
        )
          break
        run--
      }
      const start = math[run].item
      const parents = math.slice(0, run).filter((parent) => {
        const p = parent.item,
          gap = start.transform[4] - p.transform[4] - p.width
        return (
          /^[A-Za-z\p{Script=Greek}]{1,2}$/u.test(p.str) &&
          Math.abs(p.height - h) < h * 0.05 &&
          Math.abs(p.transform[5] - y) < h * 0.05 &&
          gap >= -h * 0.1 &&
          gap < h * 0.2 &&
          math
            .slice(math.indexOf(parent) + 1, run)
            .every(
              (part) =>
                part.item.height < h * 0.85 &&
                /^[\d,.;+−-]+$/u.test(part.item.str) &&
                Math.abs(part.item.transform[5] - y) < h * 0.55 &&
                Math.abs(part.item.transform[4] - p.transform[4] - p.width) < h * 0.3
            )
        )
      })
      if (parents.length !== 1) {
        complete = false
        break
      }
      provedScripts.add(e)
    }
    if (
      !complete ||
      !symbolicExpression(math.map((e) => (provedScripts.has(e) ? '' : e.item.str)).join(' '))
    )
      continue
    const fractions: { numerator: number; denominator: number; ruleOperators: number[] }[] = []
    for (const e of math.filter(
      (e) =>
        !e.owner.sourceOnly &&
        e.item.height >= h * 0.85 &&
        Math.abs(e.item.transform[5] - y) > h * 0.05
    )) {
      const numerator = e.item
      if (
        !/^[A-Za-z\p{Script=Greek}\d]$/u.test(numerator.str) ||
        numerator.transform[5] <= y ||
        numerator.transform[5] - y > h * 0.75
      ) {
        complete = false
        break
      }
      const candidates = math.filter(
        (d) =>
          d !== e &&
          /^\d{1,3}$/u.test(d.item.str) &&
          Math.abs(d.item.height - numerator.height) < h * 0.05 &&
          y - d.item.transform[5] >= h * 0.2 &&
          y - d.item.transform[5] <= h * 0.75 &&
          Math.abs((box(e)[0] + box(e)[2] - box(d)[0] - box(d)[2]) / 2) < h * 0.1
      )
      if (candidates.length !== 1) {
        complete = false
        break
      }
      const denominator = candidates[0],
        bars = evidence.rules.filter(
          (rule) =>
            rule.baseline + rule.halfHeight < box(e)[1] &&
            rule.baseline - rule.halfHeight > box(denominator)[3] &&
            rule.left <= Math.min(box(e)[0], box(denominator)[0]) + h * 0.05 &&
            rule.right >= Math.max(box(e)[2], box(denominator)[2]) - h * 0.05 &&
            rule.right - rule.left < Math.max(numerator.width, denominator.item.width) * 1.2
        )
      if (bars.length !== 1) {
        complete = false
        break
      }
      fractions.push({
        numerator: e.index,
        denominator: denominator.index,
        ruleOperators: bars[0].operators
      })
    }
    if (!complete) continue
    // No unrelated native rule may cross the closed source envelope.
    if (
      evidence.rules.some(
        (rule) =>
          rectsIntersect(
            [
              rule.left,
              rule.baseline - rule.halfHeight,
              rule.right,
              rule.baseline + rule.halfHeight
            ],
            bounds
          ) && !fractions.some((f) => f.ruleOperators.some((n) => rule.operators.includes(n)))
      )
    )
      continue
    for (const owner of wholeOwners)
      if (!owner.sourceOnly && !owner.preserve) result.add(owner.items.join('|'))
  }
  // A short native prose connector can separate two complete numbered displays.
  // Its boundaries close the two source packets independently of their baselines.
  const anchors = entries.filter(
    (e) =>
      /^\([1-9]\d{0,3}\)$/u.test(e.item.str) &&
      e.item.hasEOL === true &&
      e.owner.sourceOnly &&
      e.owner.preserve === 'formula' &&
      e.owner.items.length === 1
  )
  const nativeOwners = (owner: LayoutUnit): Entry[] => entries.filter((e) => e.owner === owner)
  for (const [position, last] of anchors.entries()) {
    const firstAnchor = anchors[position - 1]
    if (!firstAnchor) continue
    const h = firstAnchor.item.height,
      at = entries.indexOf(firstAnchor),
      end = entries.indexOf(last),
      sameBody = (e: Entry): boolean =>
        e.item.fontName === firstAnchor.item.fontName && Math.abs(e.item.height - h) < h * 0.01,
      plain = (owner: LayoutUnit): boolean =>
        !owner.sourceOnly &&
        !owner.preserve &&
        /^[A-Za-z][A-Za-z ,;:'’()-]*[A-Za-z.]$/u.test(owner.source) &&
        (owner.source.match(/[A-Za-z]+(?:-[A-Za-z]+)*/gu)?.length ?? 0) >= 4 &&
        nativeOwners(owner).every(sameBody)
    if (
      Number(last.item.str.slice(1, -1)) !== Number(firstAnchor.item.str.slice(1, -1)) + 1 ||
      !sameBody(last) ||
      Math.abs(last.item.transform[4] - firstAnchor.item.transform[4]) > h * 0.05
    )
      continue
    const connector = entries[at + 1]?.owner
    if (!connector || !plain(connector) || connector.source.length > 120) continue
    const prose = nativeOwners(connector)
    if (
      prose.length > 8 ||
      prose.some((e, i) => entries[at + 1 + i] !== e) ||
      connector.items.length !== prose.length
    )
      continue
    let begin = at
    while (begin > 0) {
      const boundary = entries[begin - 1],
        prior = entries[begin - 2]
      if (plain(boundary.owner)) break
      if (
        sameBody(boundary) &&
        !boundary.owner.sourceOnly &&
        !boundary.owner.preserve &&
        boundary.owner.items.length === 1 &&
        /^[A-Za-z]{4,20}$/u.test(boundary.item.str) &&
        prior &&
        plain(prior.owner) &&
        prior.item.hasEOL === true &&
        boundary.item.transform[4] <= prior.item.transform[4] &&
        prior.item.transform[4] - boundary.item.transform[4] < h * 2 &&
        prior.item.transform[5] - boundary.item.transform[5] > h &&
        prior.item.transform[5] - boundary.item.transform[5] < h * 2.5
      )
        break
      if (anchors.includes(boundary)) break
      begin--
    }
    const boundary = entries[begin - 1]
    if (!boundary || anchors.includes(boundary)) continue
    const packets = [entries.slice(begin, at + 1), entries.slice(at + 1 + prose.length, end + 1)]
    const candidates: LayoutUnit[][] = []
    for (const packet of packets) {
      const math = packet.slice(0, -1),
        selected = new Set(packet.map((e) => e.key)),
        whole = [...new Set(packet.map((e) => e.owner))],
        words = new Set<Entry>()
      if (
        math.length < 10 ||
        math.length > 256 ||
        !math.some((e) => e.item.str === '=') ||
        math.filter((e) => e.owner.sourceOnly && e.owner.preserve === 'formula').length < 3 ||
        math.some((e) => e.item.height < h * 0.45 || e.item.height > h * 1.05) ||
        whole.some(
          (u) =>
            u.items.some((k) => !selected.has(k)) ||
            (u.preserve && !['formula', 'literal'].includes(u.preserve))
        )
      )
        break
      let complete = true
      for (const [i, e] of math.entries()) {
        if (!/[A-Za-z]{2,}/u.test(e.item.str)) continue
        const p = math[i - 1]?.item,
          item = e.item
        if (
          !p ||
          !/^[A-Za-z]{2,12}$/u.test(item.str) ||
          !/^[A-Za-z\p{Script=Greek}]$/u.test(p.str) ||
          item.height >= h * 0.85 ||
          p.height < item.height * 1.15 ||
          p.height > item.height * 1.65 ||
          Math.abs(item.transform[4] - p.transform[4] - p.width) > h * 0.05 ||
          p.transform[5] - item.transform[5] < p.height * 0.08 ||
          p.transform[5] - item.transform[5] > p.height * 0.4
        ) {
          complete = false
          break
        }
        words.add(e)
      }
      if (
        !complete ||
        !symbolicExpression(math.map((e) => (words.has(e) ? '' : e.item.str)).join(' '))
      )
        break
      const bounds: Box = [
        Math.min(...packet.map((e) => box(e)[0])),
        Math.min(...packet.map((e) => box(e)[1])),
        Math.max(...packet.map((e) => box(e)[2])),
        Math.max(...packet.map((e) => box(e)[3]))
      ]
      const radicalRule = (e: Entry, rule: (typeof evidence.rules)[number]): boolean => {
        const radicand = math[math.indexOf(e) + 1]?.item,
          radical = e.item
        return (
          radical.str === '√' &&
          !!radicand &&
          /^\d{1,3}$/u.test(radicand.str) &&
          Math.abs(radical.height - h) < h * 0.01 &&
          Math.abs(radicand.height - h) < h * 0.01 &&
          Math.abs(radical.transform[4] + radical.width - rule.left) < h * 0.01 &&
          Math.abs(radicand.transform[4] - rule.left) < h * 0.01 &&
          Math.abs(radicand.transform[4] + radicand.width - rule.right) < h * 0.01 &&
          rule.baseline - rule.halfHeight >
            radicand.transform[5] + radicand.fontAscent! * radicand.height &&
          rule.baseline + rule.halfHeight < box(e)[3] &&
          rule.baseline - rule.halfHeight > box(e)[1]
        )
      }
      if (
        bounds[3] - bounds[1] > h * 7 ||
        math
          .filter((e) => e.item.str === '√')
          .some((e) => evidence.rules.filter((rule) => radicalRule(e, rule)).length !== 1) ||
        math.some((e) => box(e)[2] >= firstAnchor.item.transform[4] - h) ||
        entries.some((e) => !selected.has(e.key) && rectsIntersect(box(e), bounds)) ||
        evidence.rules.some((rule) => {
          if (
            !rectsIntersect(
              [
                rule.left,
                rule.baseline - rule.halfHeight,
                rule.right,
                rule.baseline + rule.halfHeight
              ],
              bounds
            )
          )
            return false
          // A radical's exact native rule completes its separately sourced radicand.
          const radicals = math.filter((e) => radicalRule(e, rule))
          return radicals.length !== 1
        })
      )
        break
      candidates.push(whole)
    }
    if (candidates.length !== 2) continue
    for (const owner of candidates.flat())
      if (!owner.sourceOnly && !owner.preserve) result.add(owner.items.join('|'))
  }

  return result
}

// PDF.js can keep a function's closing parenthesis and relation in one run.
// Borrow that terminal packet only from the whole closed mathematical owner;
// the caller independently checks every source/font and the complete limit.
function nativeClosedLeftRelation(
  owner: LayoutUnit | undefined,
  raw: PdfLayoutTextItem[],
  page: number,
  last: number,
  operator: number
): boolean {
  if (
    !owner ||
    owner.fragments.length !== 1 ||
    owner.fragments[0].page !== page ||
    owner.items.at(-1) !== `${page}:${last}` ||
    raw[last]?.hasEOL !== false ||
    raw.slice(last + 1, operator).some((item) => item.hasEOL === true || item.str.trim()) ||
    !/^\) *=$/u.test(raw[last]?.str ?? '') ||
    !owner.source.trimEnd().endsWith('=') ||
    !/[A-Za-z\p{Script=Greek}]/u.test(owner.source.slice(0, -1))
  )
    return false
  const indices = owner.items.map((key) =>
    key.startsWith(`${page}:`) ? Number(key.split(':')[1]) : NaN
  )
  if (
    indices.some((i, n) => !Number.isSafeInteger(i) || i < 0 || (n > 0 && i <= indices[n - 1])) ||
    indices.length !== owner.originalStrings.length ||
    indices.some((i, n) => raw[i]?.str !== owner.originalStrings[n])
  )
    return false
  const owned = new Set(indices)
  if (
    raw
      .slice(indices[0], last + 1)
      .some((item, n) => item.hasEOL === true || (item.str.trim() && !owned.has(indices[0] + n)))
  )
    return false
  const stack: string[] = []
  let pairs = 0
  for (const char of owner.source.trimEnd().slice(0, -1)) {
    if ('([{'.includes(char)) stack.push(char)
    else if (')]}'.includes(char)) {
      if (stack.pop() !== '([{'.charAt(')]}'.indexOf(char))) return false
      pairs++
    }
  }
  return pairs > 0 && stack.length === 0
}

// A short label is mathematical here only when it is a real attached subscript
// of a single-letter function whose entire native call ends in a definition.
function nativeSubscriptedDefinition(
  owner: LayoutUnit,
  raw: PdfLayoutTextItem[],
  page: number,
  operator: PdfLayoutTextItem
): boolean {
  const indices = owner.items.map((key) =>
      key.startsWith(`${page}:`) ? Number(key.split(':')[1]) : NaN
    ),
    parts = indices.map((index) => raw[index]),
    first = parts[0],
    label = parts[1],
    font = operator.height,
    baseline = operator.transform[5]
  if (
    parts.length < 5 ||
    parts.length > 15 ||
    indices.some(
      (index, at) =>
        !Number.isSafeInteger(index) || index < 0 || (at > 0 && index <= indices[at - 1])
    ) ||
    !/^[A-Z]$/u.test(first?.str ?? '') ||
    !/^[a-z]{2,3}$/u.test(label?.str ?? '') ||
    !/^\([A-Za-z\p{Script=Greek}](?:[;,][A-Za-z\p{Script=Greek}]){0,5}\):=$/u.test(
      parts
        .slice(2)
        .map((part) => part.str)
        .join('')
        .replaceAll(' ', '')
    ) ||
    !/^\) *:=$/u.test(parts.at(-1)?.str ?? '') ||
    parts.some(
      (part, at) =>
        part.hasEOL !== false ||
        (at !== 1 &&
          (Math.abs(part.height - font) > font * 0.05 ||
            Math.abs(part.transform[5] - baseline) > font * 0.05)) ||
        (at > 0 &&
          (part.transform[4] < parts[at - 1].transform[4] + parts[at - 1].width - font * 0.01 ||
            part.transform[4] - parts[at - 1].transform[4] - parts[at - 1].width > font * 0.4))
    ) ||
    label.height < font * 0.45 ||
    label.height >= font * 0.85 ||
    baseline - label.transform[5] < font * 0.05 ||
    baseline - label.transform[5] > font * 0.5 ||
    label.transform[4] - first.transform[4] - first.width > font * 0.1
  )
    return false
  const owned = new Set(indices)
  return !raw
    .slice(indices[0], indices.at(-1)! + 1)
    .some((item, at) => item.hasEOL === true || (item.str.trim() && !owned.has(indices[0] + at)))
}

export function nativeSupremumLimit(
  unit: LayoutUnit,
  units: LayoutUnit[],
  pages: Map<number, PdfLayoutTextItem[]>,
  pageBounds: Pick<PdfLayoutPage, 'width' | 'height'>,
  definition = false
): boolean {
  if (
    unit.sourceOnly ||
    unit.risks.length ||
    unit.fragments.length !== 1 ||
    unit.items.length !== 1
  )
    return false
  const page = unit.fragments[0].page,
    raw = pages.get(page)!,
    index = Number(unit.items[0].split(':')[1]),
    owners = new Map<string, LayoutUnit>()
  for (const owner of units)
    for (const key of owner.items) {
      if (owners.has(key)) return false
      owners.set(key, owner)
    }
  const native = (i: number): (Rect & { item: PdfLayoutTextItem; index: number }) | undefined => {
    const item = raw[i]
    if (
      !item?.str.trim() ||
      !item.fontName ||
      item.dir !== 'ltr' ||
      item.width <= 0 ||
      item.transform[0] !== item.transform[3] ||
      Math.abs(item.height - item.transform[0]) > item.height * 0.001 ||
      !Number.isFinite(item.fontAscent) ||
      !Number.isFinite(item.fontDescent) ||
      item.fontAscent! <= 0 ||
      item.fontAscent! > 1 ||
      item.fontDescent! > 0 ||
      item.fontDescent! < -1 ||
      [...item.str].some(undecodedGlyph)
    )
      return undefined
    const rect = nativeProseProofDomain([item])
    return rect &&
      rect.x >= 0 &&
      rect.y >= 0 &&
      rect.right <= pageBounds.width &&
      rect.bottom <= pageBounds.height
      ? { ...rect, item, index: i }
      : undefined
  }
  const complete = (owner: LayoutUnit | undefined): owner is LayoutUnit =>
    !!owner &&
    !owner.risks.length &&
    owner.fragments.length === 1 &&
    owner.fragments[0].page === page &&
    owner.items.length === owner.originalStrings.length &&
    owner.items.every(
      (key, at) =>
        key.startsWith(`${page}:`) &&
        native(Number(key.split(':')[1]))?.item.str === owner.originalStrings[at]
    )
  const mathematical = (owner: LayoutUnit | undefined, prefix = false): owner is LayoutUnit =>
    complete(owner) &&
    !!owner.sourceOnly &&
    symbolicExpression(owner.source) &&
    (!/[A-Za-z]{3,}/u.test(owner.source) ||
      (prefix && nativeSubscriptedDefinition(owner, raw, page, raw[index]))) &&
    ![...owner.source].some(undecodedGlyph)
  const op = native(index)
  if (
    !op ||
    op.item.str !== (definition ? 'inf' : 'sup') ||
    owners.get(unit.items[0]) !== unit ||
    !complete(unit)
  )
    return false
  const font = op.item.height,
    baseline = op.item.transform[5]
  let before = index - 1
  while (before >= 0 && !raw[before].str.trim()) before--
  const left = native(before)
  const prefix = owners.get(`${page}:${before}`)
  if (
    !left ||
    (definition
      ? !complete(prefix) || !nativeSubscriptedDefinition(prefix, raw, page, op.item)
      : !/^[=≤≥<>]$/u.test(left.item.str) &&
        !nativeClosedLeftRelation(owners.get(`${page}:${before}`), raw, page, before, index)) ||
    !mathematical(prefix, definition) ||
    Math.abs(left.item.transform[5] - baseline) > font * 0.05 ||
    Math.abs(left.item.height - font) > font * 0.05 ||
    op.x - left.right < 0 ||
    op.x - left.right > font * 2
  )
    return false
  const lower: NonNullable<ReturnType<typeof native>>[] = []
  let right: ReturnType<typeof native>
  for (let i = index + 1; i < raw.length && i <= index + 40; i++) {
    if (!raw[i].str.trim()) continue
    const part = native(i)
    if (!part) return false
    if (
      Math.abs(part.item.transform[5] - baseline) < font * 0.05 &&
      Math.abs(part.item.height - font) < font * 0.05 &&
      part.x > op.right
    ) {
      right = part
      break
    }
    const offset = baseline - part.item.transform[5]
    if (
      part.item.height >= font * 0.85 ||
      part.item.height < font * 0.45 ||
      offset <= font * 0.2 ||
      offset > font * 1.5
    )
      return false
    lower.push(part)
  }
  if (!lower.length || lower.length > 24 || !right) return false
  const limits = [...new Set(lower.map((part) => owners.get(`${page}:${part.index}`)))],
    limit = limits[0],
    operand = owners.get(`${page}:${right.index}`),
    keys = new Set(lower.map((part) => `${page}:${part.index}`))
  if (
    limits.length !== 1 ||
    !mathematical(limit) ||
    !/[∈=≤≥<>]/u.test(limit.source) ||
    !/[A-Za-z\p{Script=Greek}]/u.test(limit.source) ||
    limit.items.some((key) => !keys.has(key)) ||
    !mathematical(operand) ||
    !/[A-Za-z\p{Script=Greek}]/u.test(operand.source) ||
    right.x - op.right > font * 2
  )
    return false
  const constraint = bounds(lower),
    domain = bounds([op, constraint])
  if (
    Math.abs((constraint.x + constraint.right - op.x - op.right) / 2) > font * 0.05 ||
    constraint.bottom > op.y + font * 0.2
  )
    return false
  keys.add(unit.items[0])
  if (definition) {
    const stack: string[] = []
    for (const char of limit!.source) {
      if ('([{'.includes(char)) stack.push(char)
      else if (')]}'.includes(char) && stack.pop() !== '([{'.charAt(')]}'.indexOf(char)))
        return false
    }
    if (stack.length) return false
    const definitionKeys = new Set([...prefix!.items, ...keys, ...operand!.items]),
      first = Number(prefix!.items[0].split(':')[1]),
      last = Number(operand!.items.at(-1)!.split(':')[1]),
      parts = operand!.items.map((key) => native(Number(key.split(':')[1]))!)
    if (
      !/^[A-Z]\([A-Za-z\p{Script=Greek}](?:[;,] *[A-Za-z\p{Script=Greek}]){0,5}\)\.$/u.test(
        operand!.source.replaceAll(' ', '')
      ) ||
      parts.some(
        (part, at) =>
          part.item.hasEOL !== false ||
          Math.abs(part.item.height - font) > font * 0.05 ||
          Math.abs(part.item.transform[5] - baseline) > font * 0.05 ||
          (at > 0 &&
            (part.index <= parts[at - 1].index ||
              part.x < parts[at - 1].right - font * 0.01 ||
              part.x - parts[at - 1].right > font * 0.4))
      ) ||
      limit!.items.some(
        (key, at) =>
          at > 0 && Number(key.split(':')[1]) <= Number(limit!.items[at - 1].split(':')[1])
      ) ||
      operand!.items[0] !== `${page}:${right.index}` ||
      last - first > 80 ||
      raw
        .slice(first, last + 1)
        .some(
          (item, at) =>
            (item.str.trim() && !definitionKeys.has(`${page}:${first + at}`)) ||
            (item.hasEOL === true &&
              (first + at <= index ||
                first + at >= lower[0].index ||
                item.str !== '' ||
                item.width !== 0 ||
                item.height !== 0 ||
                item.transform.some((value) => value !== 0)))
        )
    )
      return false
    const whole = bounds([...definitionKeys].map((key) => native(Number(key.split(':')[1]))!))
    return !raw.some(
      (item, at) => !definitionKeys.has(`${page}:${at}`) && nativeTextOverlapsProof(item, whole)
    )
  }
  return !raw.some((item, i) => !keys.has(`${page}:${i}`) && nativeTextOverlapsProof(item, domain))
}

export function nativeCompoundLimit(
  unit: LayoutUnit,
  units: LayoutUnit[],
  pages: Map<number, PdfLayoutTextItem[]>,
  pageBounds: Pick<PdfLayoutPage, 'width' | 'height'>
): LayoutUnit[] {
  if (unit.sourceOnly || unit.fragments.length !== 1 || unit.items.length !== 1) return []
  const page = unit.fragments[0].page,
    raw = pages.get(page)!,
    owners = new Map<string, LayoutUnit>()
  for (const owner of units)
    for (const key of owner.items) {
      if (owners.has(key)) return []
      owners.set(key, owner)
    }
  const native = (
    index: number
  ): (Rect & { index: number; item: PdfLayoutTextItem }) | undefined => {
    const item = raw[index]
    if (
      !item?.str.trim() ||
      !item.fontName ||
      item.dir !== 'ltr' ||
      item.width <= 0 ||
      item.transform[0] !== item.transform[3] ||
      Math.abs(item.height - item.transform[0]) > item.height * 0.001 ||
      !Number.isFinite(item.fontAscent) ||
      !Number.isFinite(item.fontDescent) ||
      item.fontAscent! <= 0 ||
      item.fontAscent! > 1 ||
      item.fontDescent! > 0 ||
      item.fontDescent! < -1 ||
      [...item.str].some(undecodedGlyph)
    )
      return undefined
    const rect = nativeProseProofDomain([item])
    return rect &&
      rect.x >= 0 &&
      rect.y >= 0 &&
      rect.right <= pageBounds.width &&
      rect.bottom <= pageBounds.height
      ? { ...rect, index, item }
      : undefined
  }
  type Native = NonNullable<ReturnType<typeof native>>
  const complete = (owner: LayoutUnit | undefined): owner is LayoutUnit =>
    !!owner &&
    !owner.risks.length &&
    owner.fragments.length === 1 &&
    owner.fragments[0].page === page &&
    owner.items.length === owner.originalStrings.length &&
    owner.items.every((key, at) => {
      const index = Number(key.split(':')[1])
      return (
        key.startsWith(`${page}:`) &&
        (at === 0 || index > Number(owner.items[at - 1].split(':')[1])) &&
        native(index)?.item.str === owner.originalStrings[at]
      )
    })
  const mathematical = (owner: LayoutUnit | undefined): owner is LayoutUnit =>
    complete(owner) &&
    !!owner.sourceOnly &&
    symbolicExpression(owner.source) &&
    !/[A-Za-z]{3,}/u.test(owner.source) &&
    ![...owner.source].some(undecodedGlyph)
  const packet = (op: Native): { lower: Native[]; next: Native; breaks: number[] } | undefined => {
    const lower: Native[] = [],
      breaks: number[] = [],
      pending: number[] = [],
      font = op.item.height,
      baseline = op.item.transform[5]
    for (let i = op.index + 1; i < raw.length && i <= op.index + 40; i++) {
      if (!raw[i].str.trim()) {
        if (raw[i].hasEOL === true) {
          if (
            raw[i].str !== '' ||
            raw[i].width !== 0 ||
            raw[i].height !== 0 ||
            raw[i].transform.length !== 6 ||
            raw[i].transform.some((value) => value !== 0) ||
            pending.length
          )
            return undefined
          pending.push(i)
        }
        continue
      }
      if (raw[i].hasEOL === true) return undefined
      const part = native(i)
      if (!part) return undefined
      if (
        Math.abs(part.item.transform[5] - baseline) < font * 0.05 &&
        Math.abs(part.item.height - font) < font * 0.05 &&
        part.x > op.right
      ) {
        if (!lower.length || lower.length > 24) return undefined
        const constraint = bounds(lower)
        return Math.abs((constraint.x + constraint.right - op.x - op.right) / 2) <= font * 0.05 &&
          constraint.bottom <= op.y + font * 0.2 &&
          part.x - op.right <= font * 2
          ? { lower, next: part, breaks: [...breaks, ...pending] }
          : undefined
      }
      const offset = baseline - part.item.transform[5]
      if (
        (pending.length && lower.length) ||
        part.item.height >= font * 0.85 ||
        part.item.height < font * 0.45 ||
        offset <= font * 0.2 ||
        offset > font * 1.5 ||
        (lower.length &&
          (part.x < lower.at(-1)!.right ||
            Math.abs(part.item.transform[5] - lower[0].item.transform[5]) > font * 0.05 ||
            Math.abs(part.item.height - lower[0].item.height) > font * 0.05))
      )
        return undefined
      lower.push(part)
      breaks.push(...pending)
      pending.length = 0
    }
    return undefined
  }
  const first = native(Number(unit.items[0].split(':')[1]))
  if (!first || first.item.str !== 'lim' || !complete(unit) || owners.get(unit.items[0]) !== unit)
    return []
  const a = packet(first),
    second = a?.next,
    sup = second && owners.get(`${page}:${second.index}`)
  if (
    !a ||
    !second ||
    second.item.str !== 'sup' ||
    second.item.fontName !== first.item.fontName ||
    second.item.height !== first.item.height ||
    !complete(sup) ||
    sup.sourceOnly ||
    sup.items.length !== 1 ||
    sup.source !== 'sup'
  )
    return []
  const b = packet(second)
  if (!b || bounds(a.lower).right >= bounds(b.lower).x) return []
  const limit = owners.get(`${page}:${a.lower[0].index}`),
    operand = owners.get(`${page}:${b.next.index}`),
    lower = [...a.lower, ...b.lower],
    lowerKeys = new Set(lower.map((part) => `${page}:${part.index}`)),
    firstConstraint = a.lower.map((part) => part.item.str).join(''),
    secondConstraint = b.lower.map((part) => part.item.str).join('')
  if (
    !mathematical(limit) ||
    limit.items.length !== lower.length ||
    limit.items.some((key) => !lowerKeys.has(key)) ||
    lower.some((part) => owners.get(`${page}:${part.index}`) !== limit) ||
    !/→/u.test(firstConstraint) ||
    !/[A-Za-z\p{Script=Greek}]/u.test(firstConstraint) ||
    !/[∈=≤≥<>]/u.test(secondConstraint) ||
    !/[A-Za-z\p{Script=Greek}]/u.test(secondConstraint) ||
    !mathematical(operand) ||
    operand.items.length > 40 ||
    operand.items[0] !== `${page}:${b.next.index}` ||
    !/[=≤≥<>]/u.test(operand.source) ||
    !/[A-Za-z\p{Script=Greek}]/u.test(operand.source)
  )
    return []
  const stack: string[] = []
  let pairs = 0
  for (const char of operand.source) {
    if ('([{'.includes(char)) stack.push(char)
    else if (')]}'.includes(char)) {
      if (stack.pop() !== '([{'.charAt(')]}'.indexOf(char))) return []
      pairs++
    }
  }
  if (stack.length || !pairs) return []
  const prefix = [first, second, ...lower],
    operandParts = operand.items.map((key) => native(Number(key.split(':')[1]))!)
  if (
    operandParts.some(
      (part) =>
        part.x < second.right ||
        prefix.some(
          (left) =>
            part.x < left.right &&
            part.right > left.x &&
            part.y < left.bottom &&
            part.bottom > left.y
        )
    )
  )
    return []
  const keys = new Set([...unit.items, ...sup.items, ...limit.items, ...operand.items]),
    last = Number(operand.items.at(-1)!.split(':')[1]),
    breaks = new Set([...a.breaks, ...b.breaks])
  if (
    last - first.index > 80 ||
    raw
      .slice(first.index, last + 1)
      .some(
        (item, at) =>
          (item.hasEOL === true && !breaks.has(first.index + at)) ||
          (item.str.trim() && !keys.has(`${page}:${first.index + at}`))
      )
  )
    return []
  const domain = bounds([...keys].map((key) => native(Number(key.split(':')[1]))!))
  return raw.some(
    (item, index) => !keys.has(`${page}:${index}`) && nativeTextOverlapsProof(item, domain)
  )
    ? []
    : [unit, sup]
}

// Explicit equation references retain the native body font and nearby prose.
export function nativeNamedEquationProse(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  if (
    block.sourceOnly ||
    block.tableCell ||
    block.risks.length ||
    block.lines.length !== 1 ||
    !/^(?:(?:Hence|From|By|Using|See) Eq\.|Equations?) \((?:[A-Z]|\d+)\.\d+\)(?: and \((?:[A-Z]|\d+)\.\d+\))?[,.:]?$/u.test(
      block.source
    )
  )
    return false
  const indices = block.items.map((key) => Number(key.split(':')[1])),
    items = indices.map((i) => raw[i]),
    first = items[0],
    last = items.at(-1)!
  if (!first?.fontName || !last || indices.some((i, n) => n > 0 && i <= indices[n - 1]))
    return false
  const font = first.height,
    y = first.transform[5],
    x = first.transform[4]
  const valid = (item: PdfLayoutTextItem): boolean =>
    !!item &&
    item.fontName === first.fontName &&
    item.dir === 'ltr' &&
    item.width > 0 &&
    font > 0 &&
    [...item.transform, item.width, item.height].every(Number.isFinite) &&
    item.transform[0] > 0 &&
    item.transform[3] > 0 &&
    item.transform[1] === 0 &&
    item.transform[2] === 0 &&
    Math.abs(item.height - font) < font * 0.05
  if (
    !items.every(valid) ||
    raw.some(
      (item) =>
        item.str.trim() &&
        (![...item.transform, item.width, item.height].every(Number.isFinite) ||
          ((item.width <= 0 || item.height <= 0) && Math.abs(item.transform[5] - y) < font * 2))
    )
  )
    return false
  const used = new Set(indices)
  if (
    raw
      .slice(indices[0], indices.at(-1)! + 1)
      .some((item, n) => item.str.trim() && !used.has(indices[0] + n))
  )
    return false
  for (let i = 0; i < items.length; i++) {
    if (Math.abs(items[i].transform[5] - y) > font * 0.05) return false
    if (
      i &&
      (items[i].transform[4] < items[i - 1].transform[4] + items[i - 1].width - font * 0.05 ||
        items[i].transform[4] > items[i - 1].transform[4] + items[i - 1].width + font * 0.65)
    )
      return false
  }
  const peers = raw.filter(
    (item) =>
      valid(item) &&
      !items.includes(item) &&
      Math.abs(item.transform[5] - y) < font * 20 &&
      (item.str.match(/[A-Za-z]{2,}/gu)?.length ?? 0) >= 8 &&
      !symbolicExpression(item.str) &&
      item.width > font * 15
  )
  if (peers.length < 2 || !peers.some((item) => Math.abs(item.transform[4] - x) < font * 0.2))
    return false
  const domain = nativeProseProofDomain(items)
  if (!domain) return false
  return (
    items.every(
      (_, n) => page.blocks.filter((owner) => owner.items.includes(block.items[n])).length === 1
    ) && !raw.some((item, i) => !used.has(i) && nativeTextOverlapsProof(item, domain))
  )
}

// A printed Python listing can continue over page headers. Preserve its native
// rows only when the docstring and executable entry point bound a fixed-pitch block.
export function nativePythonListingItems(pages: PdfLayoutPage[]): Set<string> {
  const quoted = /^(?:"""|''')$/u,
    importLine = /^from [A-Za-z_]\w*(?:\.[A-Za-z_]\w*)* import [A-Za-z_]/u,
    entryPoint = /^if __name__ == (["'])__main__\1:$/u,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5]
  const visible = (page: PdfLayoutPage): { item: PdfLayoutTextItem; key: string }[] =>
    page.items.flatMap((item, i) => (item.str.trim() ? [{ item, key: `${page.page}:${i}` }] : []))
  for (const [at, page] of pages.entries()) {
    if (page.rotation || !page.items.some((item) => quoted.test(item.str))) continue
    const first = visible(page),
      start = first.findIndex(
        ({ item }, i) =>
          quoted.test(item.str) && /^[\w-]+\.py(?: \(.*\)\.)?$/u.test(first[i - 1]?.item.str ?? '')
      )
    if (start < 1) continue
    const opening = first[start].item,
      caption = first[start - 1].item,
      em = opening.height,
      advance = opening.width / 3,
      rail = x(opening),
      pitch = em * 1.2,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
    if (
      ![caption, opening].every(nativeHorizontalSourceItem) ||
      !near(x(caption), rail) ||
      caption.fontName === opening.fontName ||
      y(caption) - y(opening) < em ||
      y(caption) - y(opening) > em * 1.4 ||
      advance < em * 0.45 ||
      advance > em * 0.62
    )
      continue
    const owners = new Set<string>(),
      rows: PdfLayoutTextItem[][] = []
    for (let n = at; n < Math.min(at + 3, pages.length); n++) {
      const current = pages[n],
        continued = n !== at,
        raw = continued ? visible(current) : first,
        startAt = continued ? 2 : start,
        stop = raw.findIndex(({ item }, i) => i >= startAt && item.str === 'References'),
        cells = raw.slice(startAt, stop < 0 ? undefined : stop),
        words = cells.map(({ item }) => item),
        [top, bottom] = [words[0], words.at(-1)]
      if (
        !top ||
        !bottom ||
        current.rotation ||
        current.page !== page.page + n - at ||
        current.width !== page.width ||
        current.height !== page.height ||
        (continued &&
          (!raw
            .slice(0, 2)
            .some(({ item }) => item.str === String(current.page) && item.width < em) ||
            !raw
              .slice(0, 2)
              .every(
                ({ item }) =>
                  nativeHorizontalSourceItem(item) &&
                  item.height < em &&
                  item.fontName !== opening.fontName &&
                  near(y(item), y(raw[0].item)) &&
                  y(item) > current.height * 0.9 &&
                  y(item) - y(top) > em * 1.75
              ) ||
            y(top) < current.height * 0.83)) ||
        (stop < 0 && y(bottom) > current.height * 0.13) ||
        words.some(
          (item) =>
            !nativeHorizontalSourceItem(item) ||
            !near(item.height, em) ||
            x(item) < rail - em * 0.05 ||
            x(item) + item.width > current.width * 0.95 ||
            Math.abs(item.width / [...item.str].length - advance) > advance * 0.02
        )
      )
        break
      const currentRows = nativeOrderedRows(words)
      if (
        !currentRows ||
        currentRows.some(([item], row) => {
          if (!row) return false
          const gap = y(currentRows[row - 1][0]) - y(item)
          return (
            gap < pitch * 0.95 || gap > pitch * 3.05 || !near(gap, Math.round(gap / pitch) * pitch)
          )
        })
      )
        break
      for (const { key } of cells) owners.add(key)
      rows.push(...currentRows)
      if (stop < 0) continue
      const text = rows.map((row) => row.map((item) => item.str).join('')),
        close = text.indexOf(opening.str, 1),
        last = text.length - 1,
        definition = text[last].slice(0, -2),
        bibliography = raw[stop].item
      if (
        close > 1 &&
        close + 3 < last &&
        !text.slice(close + 1).includes(opening.str) &&
        importLine.test(text[close + 1]) &&
        entryPoint.test(text[last - 1]) &&
        /^[A-Za-z_]\w*\(\)$/u.test(text[last]) &&
        text.slice(close + 2, last - 1).some((line) => line.startsWith(`def ${definition}(`)) &&
        [rows[close][0], rows[close + 1][0], rows[last - 1][0], bottom].every(
          (item) => item.fontName === opening.fontName
        ) &&
        [rows[close][0], rows[close + 1][0], rows[last - 1][0]].every((item) =>
          near(x(item), rail)
        ) &&
        x(bottom) > rail + em &&
        near(y(rows[last - 1][0]) - y(bottom), pitch) &&
        nativeHorizontalSourceItem(bibliography) &&
        bibliography.fontName !== opening.fontName &&
        bibliography.height > em &&
        y(bottom) - y(bibliography) > em * 2
      )
        return owners
      break
    }
  }
  return new Set()
}
