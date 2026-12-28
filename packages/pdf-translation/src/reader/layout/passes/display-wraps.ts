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
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceItems
} from '../evidence.js'
import { nativeDisplayNumber } from '../../references/native-evidence.js'
import { nativeClosedMathGrammar } from '../../displays/display-packets.js'
import {
  isPdfTranslationCaption,
  joinCaptionLines,
  joinLines,
  terminal,
  wordCount
} from '../text.js'

// An independent prose run can be painted in place while its neighboring formula stays intact.
export function releaseNativeFormulaConnectives(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const inventory = Map.groupBy(
    units.flatMap((unit) => unit.items),
    (key) => key
  )
  for (const unit of [...units]) {
    if (!unit.sourceOnly || unit.preserve !== 'formula' || unit.fragments.length !== 1) continue
    const connective = unit.originalStrings.findIndex((text) => /^(?:, )?where$/u.test(text))
    if (connective < 0 || connective >= unit.items.length - 1) continue
    const [fragment] = unit.fragments,
      page = pages[fragment.page - 1],
      layout = layouts[fragment.page - 1],
      block = layout?.blocks.find(({ id }) => id === fragment.id)
    if (
      !page ||
      page.rotation ||
      !block ||
      block.tableCell ||
      block.lines.length !== 1 ||
      block.items.join() !== unit.items.join() ||
      unit.items.some((key) => inventory.get(key)?.length !== 1)
    )
      continue
    const native = nativeReferenceItems(unit, pages),
      word = native[connective],
      right = native[connective + 1],
      last = native.at(-1)
    if (
      native.length !== unit.items.length ||
      !native.every(nativeHorizontalSourceItem) ||
      !last ||
      word.hasEOL ||
      native.some((item) => Math.abs(item.transform[5] - word.transform[5]) > word.height * 0.55)
    )
      continue
    const following = page.items
        .slice(page.items.indexOf(last) + 1)
        .find((item) => item.str.trim()),
      before = native[connective - 1],
      gap = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): number =>
        b.transform[4] - (a.transform[4] + a.width)
    if (
      !following ||
      following.fontName !== word.fontName ||
      !/^(?:is|are|denotes|represents)\s|^[.,]\s+\p{L}{3}/u.test(following.str) ||
      Math.abs(following.transform[5] - word.transform[5]) > word.height * 0.05 ||
      gap(last, following) <= 0 ||
      gap(last, following) > word.height * 0.65 ||
      gap(word, right) <= 0 ||
      gap(word, right) > word.height * 0.65 ||
      (before && gap(before, word) <= 0)
    )
      continue
    const marker = unit.originalStrings[connective],
      offset = unit.source.indexOf(marker),
      leftText = unit.source.slice(0, offset).trim(),
      rightText = unit.source.slice(offset + marker.length).trim()
    if (
      offset < 0 ||
      !!leftText !== !!before ||
      unit.source.indexOf(marker, offset + marker.length) !== -1 ||
      !/[=≈≃∼≤≥]/u.test(rightText)
    )
      continue
    const groups = [
      ...(before ? [{ start: 0, end: connective, source: leftText, keep: true }] : []),
      { start: connective, end: connective + 1, source: marker, keep: false },
      { start: connective + 1, end: native.length, source: rightText, keep: true }
    ]
    const domains = groups.map(({ start, end }) => nativeProseProofDomain(native.slice(start, end)))
    if (domains.some((ink, index) => !ink || (index > 0 && domains[index - 1]!.right >= ink.x)))
      continue
    const parts = groups.map(({ start, end, source, keep }, index) => {
      const ink = domains[index]!,
        items = unit.items.slice(start, end),
        originalStrings = unit.originalStrings.slice(start, end),
        id = `${block.id}-connective-${index}`,
        rect = {
          x: ink.x,
          right: ink.right,
          y: page.height - ink.bottom,
          bottom: page.height - ink.y,
          font: word.height
        },
        ownership = keep
          ? { sourceOnly: true as const, preserve: 'formula' as const }
          : { sourceOnly: undefined, preserve: undefined }
      return {
        block: {
          ...block,
          ...ownership,
          id,
          source,
          items,
          originalStrings,
          rect,
          lines: [{ ...rect, text: source, items }]
        },
        unit: {
          ...unit,
          ...ownership,
          id,
          source,
          items,
          originalStrings,
          fragments: [{ id, page: page.page, rect }]
        }
      }
    })
    layout.blocks.splice(layout.blocks.indexOf(block), 1, ...parts.map((part) => part.block))
    units.splice(units.indexOf(unit), 1, ...parts.map((part) => part.unit))
  }
}

// A constraint keyword within a numbered optimization display belongs to the equation.
export function retainNativeOptimizationDisplays(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const equations = new Map(
    units
      .filter(
        (unit) =>
          unit.sourceOnly &&
          unit.preserve === 'formula' &&
          unit.fragments.length === 1 &&
          /^(?:[A-Za-z] =|\([1-9]\d{0,3}\))$/u.test(unit.source)
      )
      .map((unit) => [unit.source.includes('=') ? unit.items.at(-1) : unit.items[0], unit])
  )
  for (const core of units) {
    if (
      core.sourceOnly ||
      core.preserve ||
      core.figure ||
      core.referenceBoundary ||
      core.fragments.length !== 1 ||
      core.source.length > 512 ||
      !/^(?:max|min)[A-Za-z] ?[A-Za-z]\(.+\) subject to .+ [=<>≤≥] /u.test(core.source)
    )
      continue
    const pageNumber = core.fragments[0].page
    const page = pages[pageNumber - 1]
    if (!page || page.rotation) continue
    const coreItems = nativeReferenceItems(core, pages)
    if (coreItems.length !== core.items.length || coreItems.length < 3) continue
    const first = page.items.indexOf(coreItems[0])
    const last = page.items.indexOf(coreItems.at(-1)!)
    const previous = page.items.findLastIndex((item, i) => i < first && item.str.trim())
    const next = page.items.findIndex((item, i) => i > last && item.str.trim())
    const assignment = equations.get(`${pageNumber}:${previous}`)
    const number = equations.get(`${pageNumber}:${next}`)
    if (!assignment?.source.endsWith('=') || !number?.source.startsWith('(')) continue
    const equation = [assignment, core, number]
    const items = equation.flatMap((unit) => nativeReferenceItems(unit, pages))
    const [start, equals, operator, index] = items
    const end = items.at(-1)!
    if (
      items.length !== equation.reduce((count, unit) => count + unit.items.length, 0) ||
      !items.every(nativeHorizontalSourceItem) ||
      !/^(?:max|min)$/u.test(operator?.str ?? '') ||
      !index ||
      index.str !== start.str ||
      equals.str !== '=' ||
      end.str !== number.source ||
      !end.hasEOL
    )
      continue
    const visible = page.items
      .slice(page.items.indexOf(start), page.items.indexOf(end) + 1)
      .filter((item) => item.str.trim())
    const em = start.height
    if (
      visible.length !== items.length ||
      items.some((item, i) => item !== visible[i]) ||
      items.filter((item) => /\bsubject to\b/u.test(item.str)).length !== 1 ||
      items.some((item) =>
        /[A-Za-z]{2,}/u.test(item.str.replace(/^(?:max|min)$|^subject to /u, ''))
      ) ||
      index.height >= em * 0.85 ||
      start.transform[5] - index.transform[5] < em * 0.5 ||
      start.transform[5] - index.transform[5] > em * 0.8 ||
      Math.abs(end.transform[5] - start.transform[5]) > em * 0.02 ||
      items.some((item) => Math.abs(item.transform[5] - start.transform[5]) > em * 0.8)
    )
      continue
    Object.assign(core, { sourceOnly: true, preserve: 'formula' })
  }
}

// Keep an equation comparison with its object when the last row returns to the body rail.
export function joinNativeEquationComparison(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let index = 0; index + 3 < units.length; index++) {
    const [marker, equation, head, tail] = units.slice(index, index + 4)
    if (
      marker.source !== '□' ||
      marker.items.length !== 1 ||
      !equation.sourceOnly ||
      equation.preserve !== 'formula' ||
      !/^Equation \(\d+\)$/u.test(equation.source) ||
      equation.items.length !== 2 ||
      !/^(?:disproves|refutes|contradicts) \[[^\]]+\], while \(\d+\) and \(\d+\) (?:disprove|refute|contradict)$/u.test(
        head.source
      ) ||
      !/^the \p{Ll}[\p{Ll}\p{N} -]+ (?:assertion|claim|conjecture) \p{Ll}[\p{L}\p{N}. -]+\.$/u.test(
        tail.source
      ) ||
      tail.items.length !== 1 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length
      )
    )
      continue
    const [before, lead, first, second] = [marker, equation, head, tail].map(
      (owner) => owner.fragments[0]
    )
    const page = pages[first.page - 1]
    if (
      page?.page !== first.page ||
      page.rotation ||
      [marker, equation, head, tail].some((owner) => owner.fragments.length !== 1) ||
      [before, lead, second].some((fragment) => fragment.page !== page.page)
    )
      continue
    const runs = [marker, equation, head, tail].map((owner) => nativeReferenceItems(owner, pages))
    const [[square], [label, number], predicate, [returned]] = runs,
      start = predicate[0],
      end = predicate.at(-1),
      font = returned?.height
    if (!font || !label || !number || !start || !end || !square) continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < font * 0.08,
      closing = page.items.indexOf(end),
      firstSlot = page.items.indexOf(square),
      finalSlot = page.items.indexOf(returned),
      occupied = runs.flat(),
      nativeRuns = page.items.slice(firstSlot, finalSlot + 1).filter((item) => item.str.trim())
    if (
      !occupied.every(nativeHorizontalSourceItem) ||
      closing + 1 !== finalSlot ||
      !end.hasEOL ||
      ![label, number, start, end].every(
        (item) =>
          near(y(item), y(end)) && near(item.height, font) && item.fontName === returned.fontName
      ) ||
      y(square) - y(label) < font * 2.2 ||
      y(square) - y(label) > font * 2.8 ||
      y(end) - y(returned) < font * 1.1 ||
      y(end) - y(returned) > font * 1.3 ||
      x(label) - x(returned) < font ||
      x(label) - x(returned) > font * 1.4 ||
      x(start) - right(number) < font * 0.25 ||
      x(start) - right(number) > font * 0.4 ||
      !near(right(square), right(end)) ||
      !near(page.width - right(end), x(returned)) ||
      !near(right(end), first.rect.right) ||
      right(end) - x(returned) < page.width * 0.55 ||
      right(returned) >= right(end) - font ||
      nativeRuns.length !== occupied.length ||
      nativeRuns.some((item, slot) => item !== occupied[slot])
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(second)
    units.splice(index + 3, 1)
  }
}

// Rejoin a discretionary word beside an equation while preserving both native paint fragments.
export function joinNativeEquationWordWrap(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  const ordinary = (owner: LayoutUnit): boolean =>
    !owner.sourceOnly &&
    !owner.preserve &&
    !owner.figure &&
    !owner.referenceBoundary &&
    owner.risks.length === 0 &&
    owner.items.length === 1 &&
    owner.fragments.length === 1 &&
    owner.originalStrings[0] === owner.source &&
    !isPdfTranslationCaption(owner.source)
  for (let index = 2; index + 2 < units.length; index++) {
    const [head, tail] = units.slice(index, index + 2)
    const namedFormula =
      /\b(?:using|via) [A-Z][a-z]{3,}-$/u.test(head.source) &&
      /^[a-z]{3,} (?:formula|identity) \[\d{1,4}\]:$/u.test(tail.source)
    const leftWord = (namedFormula ? /\b([A-Z][a-z]{3,})-$/u : /\b([a-z]{3,})-$/u).exec(
        head.source
      )?.[1],
      rightWord = /^([a-z]{3,})\b/u.exec(tail.source)?.[1]
    if (!leftWord || !rightWord || !ordinary(head) || !ordinary(tail)) continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      slot = Number(head.items[0].split(':')[1])
    if (
      !page ||
      page.rotation ||
      second.page !== page.page ||
      head.items[0] !== `${page.page}:${slot}` ||
      tail.items[0] !== `${page.page}:${slot + 1}`
    )
      continue
    const [lead, follow] = page.items.slice(slot, slot + 2)
    if (![lead, follow].every(nativeHorizontalSourceItem)) continue
    const size = lead.height,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08,
      pitch = lead.transform[5] - follow.transform[5],
      rail = follow.transform[4],
      end = lead.transform[4] + lead.width
    if (
      !lead.hasEOL ||
      follow.hasEOL ||
      lead.str !== head.source ||
      follow.str !== tail.source ||
      lead.fontName !== follow.fontName ||
      lead.height !== follow.height ||
      lead.fontAscent !== follow.fontAscent ||
      lead.fontDescent !== follow.fontDescent ||
      !close(size, bodyFont) ||
      pitch < size * 1.05 ||
      pitch > size * (namedFormula ? 1.5 : 1.35) ||
      !close(first.rect.y + pitch, second.rect.y) ||
      end - rail < page.width * 0.35 ||
      rail + follow.width > end - size * 4 ||
      lexicon.has(leftWord + '-' + rightWord)
    )
      continue
    const prior = units[index - 1],
      next = units[index + 2]
    if (
      [prior, next].some(
        (owner) =>
          !owner.sourceOnly ||
          owner.preserve !== 'formula' ||
          owner.fragments.length !== 1 ||
          owner.fragments[0].page !== page.page
      )
    )
      continue
    const [above, below] = [prior.fragments[0].rect, next.fragments[0].rect]
    // A short nominal ending is immediately followed by a displayed equality.
    const display =
      head.kind === 'prose-candidate' &&
      /^(?:When|If) /u.test(head.source) &&
      wordCount(head.source) >= 9 &&
      /^\p{Ll}{3,}a$/u.test(leftWord) &&
      tail.source === 'tion,' &&
      close(lead.transform[4], rail) &&
      close(below.x, rail) &&
      first.rect.y - above.bottom > size * 0.4 &&
      first.rect.y - above.bottom < size * 1.2 &&
      above.x > rail + size &&
      above.right < end &&
      below.y - second.rect.bottom > size * 0.45 &&
      below.y - second.rect.bottom < size * 1.05 &&
      below.right > rail + size * 8 &&
      below.right < end - size * 3 &&
      next.source.includes('=')
    // The conditions painted on either side have the same terms and opposite relations.
    const preceding = units[index - 2],
      [intro] = preceding.fragments,
      conditional =
        lexicon.has(leftWord + rightWord) &&
        head.source.startsWith(', ') &&
        /^[a-z]{3,} [a-z][a-z -]+\. If$/u.test(tail.source) &&
        /^[^<>]+ > [^<>]+$/u.test(prior.source) &&
        next.source === prior.source.replace(' > ', ' < ') &&
        /\bIf$/u.test(preceding.source) &&
        ordinary(preceding) &&
        intro.page === page.page &&
        close(intro.rect.x, rail) &&
        close(intro.rect.y, first.rect.y) &&
        close(above.right, first.rect.x) &&
        below.x - second.rect.right > 0 &&
        below.x - second.rect.right < size * 0.45 &&
        below.y <= second.rect.y &&
        below.bottom >= second.rect.bottom &&
        Math.abs(above.y - below.y + pitch) < size * 0.05
    // A cited eponym can wrap from an inline inverse to a new display.
    const cited =
      namedFormula &&
      above.right < first.rect.x &&
      first.rect.x - above.right < size * 0.65 &&
      above.y < first.rect.y &&
      above.bottom >= first.rect.bottom &&
      below.x >= rail &&
      below.x - rail < size * 1.1 &&
      below.y - second.rect.bottom > size * 0.8 &&
      below.y - second.rect.bottom < size * 1.8 &&
      next.source.includes('=') &&
      next.source.replace(/\s/gu, '').startsWith(prior.source.replace(/\s/gu, ''))
    if (!display && !conditional && !cited) continue
    if (
      [lead, follow].some((item, offset) => {
        const domain = nativeProseProofDomain([item])
        return (
          !domain ||
          page.items.some((peer, rawIndex) => {
            if (rawIndex === slot + offset || !peer.str.trim()) return false
            // Native symbol fonts can report two zero metrics. Use a whole-em
            // enclosure when testing whether their ink could reach either row.
            const measured =
              peer.fontAscent === 0 && peer.fontDescent === 0 && nativeHorizontalSourceItem(peer)
                ? { ...peer, fontAscent: 1, fontDescent: -1 }
                : peer
            return nativeProseRowOverlap(measured, domain)
          })
        )
      }) ||
      units.some(
        (owner) =>
          owner !== head &&
          owner !== tail &&
          (owner.items.includes(head.items[0]) || owner.items.includes(tail.items[0]))
      )
    )
      continue
    head.source = joinLines(head.source, tail.source)
    head.kind = 'prose-candidate'
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(index + 1, 1)
  }
}

// A predicate can wrap between separate formulas before the proof-ending mark.
export function joinNativeProofPredicateWrap(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 1; at + 3 < units.length; at++) {
    const [opening, head, tail, closing, square] = units.slice(at - 1, at + 4)
    const variable = /^has no [a-z]+ in its [a-z]+, then ([A-Z]) is the$/u.exec(head.source)?.[1]
    if (
      !variable ||
      !opening.source.endsWith(`. If ${variable}`) ||
      !/^desired [a-z]+ [a-z]+ of length at least$/u.test(tail.source) ||
      !/[<>≤≥]/u.test(closing.source) ||
      !/^[■□]$/u.test(square.source) ||
      [opening, closing].some((u) => !u.sourceOnly || u.preserve !== 'formula') ||
      [head, tail].some(
        (u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary || u.risks.length
      ) ||
      [opening, head, tail, closing, square].some((u) => u.fragments.length !== 1) ||
      head.items.length !== 3 ||
      tail.items.length !== 1 ||
      square.items.length !== 1
    )
      continue
    const [a, b, c, d, q] = [opening, head, tail, closing, square].map((u) => u.fragments[0]),
      page = pages[b.page - 1],
      [first, name, end] = nativeReferenceItems(head, pages),
      [next] = nativeReferenceItems(tail, pages),
      [mark] = nativeReferenceItems(square, pages)
    if (
      !page ||
      page.rotation ||
      [a, c, d, q].some((part) => part.page !== b.page) ||
      ![first, name, end, next, mark].every(nativeHorizontalSourceItem)
    )
      continue
    const h = first.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08,
      pitch = y(first) - y(next)
    if (
      name.str !== variable ||
      end.str !== 'is the' ||
      next.str !== tail.source ||
      !end.hasEOL ||
      page.items[page.items.indexOf(end) + 1] !== next ||
      ![name, end, next, mark].every((item) => near(item.height, h)) ||
      end.fontName !== first.fontName ||
      next.fontName !== first.fontName ||
      mark.fontName === first.fontName ||
      !near(y(first), y(name)) ||
      !near(y(first), y(end)) ||
      !near(y(next), y(mark)) ||
      pitch < h * 1.1 ||
      pitch > h * 1.4 ||
      b.rect.x - a.rect.right < 0 ||
      b.rect.x - a.rect.right > h * 0.55 ||
      d.rect.x - c.rect.right < 0 ||
      d.rect.x - c.rect.right > h * 0.55 ||
      !near(b.rect.right, q.rect.right) ||
      x(first) - x(next) < page.width * 0.32 ||
      Math.abs(a.rect.y - b.rect.y) > h * 0.25 ||
      Math.abs(c.rect.y - d.rect.y) > h * 0.25
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(c)
    units.splice(at + 1, 1)
  }
}

// Keep a word that wraps after independently preserved inline math in one prose unit.
export function joinNativePostFormulaWordWrap(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 2; at + 1 < units.length; at++) {
    const [before, formula, head, tail] = units.slice(at - 2, at + 2)
    const prefix = /^(?:is|are|was|were) of the ([a-z]{2,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{2,}) \d+\/\d+\s/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      formula.items.length !== 1 ||
      head.items.length !== 1 ||
      head.risks.length ||
      head.fragments.length !== 1 ||
      before.fragments.length !== 1 ||
      !/\bvalue of$/u.test(before.source) ||
      tail.kind !== 'prose-candidate' ||
      [before, head, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.referenceBoundary || unit.figure
      )
    )
      continue
    const [left] = before.fragments,
      [middle] = head.fragments,
      [next] = tail.fragments,
      page = pages[middle.page - 1]
    if (
      !page ||
      page.rotation ||
      middle.page !== left.page ||
      tail.fragments.some((fragment) => fragment.page !== page.page)
    )
      continue
    const index = Number(head.items[0].split(':')[1]),
      markIndex = Number(formula.items[0].split(':')[1]),
      [lead, follow] = page.items.slice(index, index + 2),
      mark = page.items[markIndex],
      size = middle.rect.font,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
    if (
      head.items[0] !== `${page.page}:${index}` ||
      tail.items[0] !== `${page.page}:${index + 1}` ||
      formula.items[0] !== `${page.page}:${markIndex}` ||
      markIndex >= index ||
      page.items.slice(markIndex + 1, index).some((item) => item.str.trim()) ||
      ![mark, lead, follow].every(nativeHorizontalSourceItem) ||
      lead.str !== head.source ||
      follow.str !== tail.originalStrings[0] ||
      !lead.hasEOL ||
      mark.hasEOL ||
      lead.fontName !== follow.fontName ||
      !close(lead.height, follow.height) ||
      !close(lead.transform[5], mark.transform[5]) ||
      lead.transform[4] - mark.transform[4] - mark.width < 0 ||
      lead.transform[4] - mark.transform[4] - mark.width > size * 0.65 ||
      lead.transform[5] - follow.transform[5] < size ||
      lead.transform[5] - follow.transform[5] > size * 1.4 ||
      !close(left.rect.y, middle.rect.y) ||
      !close(left.rect.x, next.rect.x) ||
      !close(middle.rect.right, next.rect.right)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.kind = tail.kind
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = tail.risks
    units.splice(at + 1, 1)
  }
}

// The sentence after an inline expression can wrap before its displayed example.
export function joinNativeFormulaExampleIntroduction(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [formula, head, tail] = units.slice(at - 1, at + 2)
    if (
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      !/^\. As (?:a|another) (?:[a-z]+ ){0,3}example$/u.test(head.source) ||
      !/^the following (?:identity|equation|formula)\b.{20,120}:$/u.test(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation') ||
          unit.fragments.length !== 1 ||
          unit.items.length !== 1
      )
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      last = nativeReferenceItems(formula, pages).at(-1),
      [lead] = nativeReferenceItems(head, pages),
      [follow] = nativeReferenceItems(tail, pages)
    if (
      !page ||
      page.rotation ||
      [formula, tail].some((unit) =>
        unit.fragments.some((fragment) => fragment.page !== page.page)
      ) ||
      !last ||
      ![last, lead, follow].every(nativeHorizontalSourceItem) ||
      lead.str !== head.source ||
      follow.str !== tail.source ||
      !lead.hasEOL ||
      lead.fontName !== follow.fontName
    )
      continue
    const h = lead.height,
      i = page.items.indexOf(lead),
      [limit, operator] = page.items.slice(i + 3, i + 5),
      display = units.slice(at + 2, at + 4),
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.04,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5]
    if (
      page.items[i - 1] !== last ||
      page.items[i + 1] !== follow ||
      page.items[i + 2]?.str !== '' ||
      ![limit, operator].every(nativeHorizontalSourceItem) ||
      !/^[a-z]$/u.test(limit.str) ||
      operator.str !== '∑' ||
      ![i + 3, i + 4].every((key) =>
        display.some(
          (unit) =>
            unit.sourceOnly &&
            unit.preserve === 'formula' &&
            unit.items.includes(`${page.page}:${key}`)
        )
      ) ||
      !near(follow.height, h) ||
      !near(x(last) + last.width, x(lead)) ||
      !near(y(last), y(lead)) ||
      y(lead) - y(follow) < h * 1.1 ||
      y(lead) - y(follow) > h * 1.35 ||
      x(follow) >= x(last) - h * 2 ||
      x(follow) + follow.width > x(lead) + lead.width - h * 2 ||
      y(follow) - y(operator) < h * 1.5 ||
      y(follow) - y(operator) > h * 2.5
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

// Preserve the negation in a repeated theorem statement following a native formula.
export function joinNativeRepeatedNegatedStatement(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let i = 3; i + 2 < units.length; i++) {
    const [intro, formula, lead, tail, proof] = units.slice(i - 2, i + 3)
    const conclusion = /^\. Then, ((?:\p{Ll}+ )?there (?:are|is) no)$/u.exec(lead.source)?.[1]
    if (
      !conclusion ||
      !/^\p{Ll}+(?: \p{Ll}+){1,5} .+\.$/u.test(tail.source) ||
      !/^Lemma [1-9]\d*\. .+\bLet$/u.test(intro.source) ||
      !/^Proof[.:] /u.test(proof.source) ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      [lead, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      [intro, formula, lead, tail].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [left, math, head, remainder] = [intro, formula, lead, tail].map(
      (unit) => unit.fragments[0]
    )
    const page = pages[head.page - 1]
    if (
      !page ||
      page.rotation ||
      [left, math, remainder, proof.fragments[0]].some((part) => part.page !== page.page)
    )
      continue
    const joined = `${conclusion} ${tail.source}`
    if (
      !units
        .slice(Math.max(0, i - 5), i - 2)
        .some(
          (u) =>
            u.fragments.length === 1 &&
            u.fragments[0].page === page.page &&
            u.source.endsWith(` ${joined}`)
        )
    )
      continue
    const [starter] = nativeReferenceItems(lead, pages)
    const last = nativeReferenceItems(lead, pages).at(-1)
    const [first] = nativeReferenceItems(tail, pages)
    const [next] = nativeReferenceItems(proof, pages)
    const end = nativeReferenceItems(tail, pages).at(-1)
    const term = nativeReferenceItems(formula, pages).at(-1)
    if (
      !starter ||
      !last ||
      !first ||
      !end ||
      !next ||
      !term ||
      ![starter, last, first, end, next, term].every(nativeHorizontalSourceItem) ||
      !last.hasEOL ||
      !end.hasEOL ||
      next.str !== 'Proof.' ||
      ![starter, first, end, next].every(
        (item) => item.fontName === last.fontName && item.height === last.height
      )
    )
      continue
    const em = last.height,
      pitch = last.transform[5] - first.transform[5]
    const after = (item: PdfLayoutTextItem): PdfLayoutTextItem | undefined =>
      page.items.slice(page.items.indexOf(item) + 1).find((part) => part.str.trim())
    if (
      after(term) !== starter ||
      after(last) !== first ||
      after(end) !== next ||
      Math.abs(term.transform[5] - starter.transform[5]) > em * 0.05 ||
      Math.abs(term.transform[4] + term.width - starter.transform[4]) > em * 0.1 ||
      pitch < em * 1.15 ||
      pitch > em * 1.5 ||
      Math.abs(first.transform[4] - left.rect.x) > em * 0.05 ||
      Math.abs(first.transform[4] - next.transform[4]) > em * 0.05 ||
      first.transform[5] - next.transform[5] < pitch * 1.4
    )
      continue
    lead.source += ` ${tail.source}`
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(remainder)
    units.splice(i + 1, 1)
  }
}

// The conclusion of a numbered statement can wrap after a protected inline condition.
export function joinNativeTheoremConclusion(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 2; at + 1 < units.length; at++) {
    const [statement, formula, lead, tail] = units.slice(at - 2, at + 2)
    if (
      !/^(?:Theorem|Lemma|Proposition|Corollary) [1-9]\d*(?:\.\d+)*\. .+\bwith$/u.test(
        statement.source
      ) ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      !/=/u.test(formula.source) ||
      !/^\. Let .+\. Then there (?:is|are) .+[\p{Ll}]$/u.test(lead.source) ||
      !/^of \p{Lu} [\p{Ll}-]+ \p{Lu} ?\.$/u.test(tail.source) ||
      [statement, lead, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      [formula, lead, tail].some((unit) => unit.fragments.length !== 1)
    )
      continue

    const [before] = formula.fragments
    const [first] = lead.fragments
    const [second] = tail.fragments
    const page = pages[first.page - 1]
    if (
      !page ||
      page.rotation ||
      before.page !== page.page ||
      second.page !== page.page ||
      statement.fragments.at(-1)?.page !== page.page
    )
      continue

    const condition = nativeReferenceItems(formula, pages)
    const returning = nativeReferenceItems(tail, pages)
    const leading = nativeReferenceItems(lead, pages)
    const prior = nativeReferenceItems(statement, pages).at(-1)
    const [initial] = leading
    const [start] = returning
    const end = leading.at(-1)
    const mark = condition.at(-1)
    const period = returning.at(-1)
    if (
      !prior ||
      !initial ||
      !start ||
      !end ||
      !mark ||
      !period ||
      ![prior, ...condition, ...leading, ...returning].every(nativeHorizontalSourceItem)
    )
      continue

    const size = end.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1
    const pitch = y(end) - y(start)
    const owned = [...condition, ...leading, ...returning]
    const items = page.items.slice(page.items.indexOf(condition[0]), page.items.indexOf(period) + 1)
    const rows = items.filter((item) => item.str.trim())
    const next = page.items.slice(page.items.indexOf(period) + 1).find((item) => item.str.trim())
    if (
      rows.length !== owned.length ||
      rows.some((item, index) => item !== owned[index]) ||
      !next ||
      !nativeHorizontalSourceItem(next) ||
      y(start) - y(next) < pitch * 1.35 ||
      !end.hasEOL ||
      !/^\. Let(?: |$)/u.test(initial.str) ||
      start.str !== 'of' ||
      period.str !== '.' ||
      [prior, initial, start, period].some((item) => item.fontName !== end.fontName) ||
      !close(y(prior) - y(end), pitch) ||
      !close(right(prior), right(end)) ||
      !close(x(condition[0]), x(start)) ||
      !close(right(mark), x(initial)) ||
      [...condition, ...leading].some(
        (item) => !close(y(item), y(end)) || !close(item.height, size)
      ) ||
      returning.some((item) => !close(y(item), y(start)) || !close(item.height, size)) ||
      pitch < size ||
      pitch > size * 1.4 ||
      right(end) - x(start) < page.width * 0.65 ||
      right(period) - x(start) > (right(end) - x(start)) * 0.25
    )
      continue
    lead.kind = 'prose-candidate'
    lead.source += ' ' + tail.source
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(second)
    units.splice(at + 1, 1)
  }
}

// A first body line can finish an inline summation clause and still wrap prose.
export function joinNativePostSummationWrap(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let index = 3; index + 1 < units.length; index++) {
    const [operator, noun, formula, head, tail] = units.slice(index - 3, index + 2)
    const prefix = /^of (\p{Ll}{4,})\b/u.exec(head.source)?.[1]
    if (
      operator.source !== '∑' ||
      !/^\p{Ll}{4,12}$/u.test(noun.source) ||
      !/^[a-z]∈\[[a-z]\] [a-z]{2}$/u.test(formula.source) ||
      [operator, formula].some((unit) => !unit.sourceOnly || unit.preserve !== 'formula') ||
      [noun, head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.items.length !== 1
      ) ||
      [operator, noun, formula, head, tail].some((unit) => unit.fragments.length !== 1) ||
      !prefix ||
      !/\. Failing to (?:find|obtain) one of the \p{Ll}+$/u.test(head.source) ||
      !tail.source.startsWith(prefix + ' ') ||
      !terminal(tail.source)
    )
      continue
    const [before, after] = [head.fragments[0], tail.fragments[0]]
    const page = pages[before.page - 1]
    if (
      !page ||
      page.rotation ||
      before.rect.y > page.height * 0.135 ||
      [operator, noun, formula, tail].some((unit) => unit.fragments[0].page !== before.page)
    )
      continue
    const [lead] = nativeReferenceItems(head, pages),
      [follow] = nativeReferenceItems(tail, pages),
      [word] = nativeReferenceItems(noun, pages),
      [symbol] = nativeReferenceItems(operator, pages),
      size = lead?.height ?? 0
    if (
      ![lead, follow, word, symbol].every(nativeHorizontalSourceItem) ||
      lead.fontName !== follow.fontName ||
      lead.fontName !== word.fontName ||
      lead.fontName === symbol.fontName ||
      !lead.hasEOL ||
      !follow.hasEOL ||
      Math.abs(lead.height - follow.height) > size * 0.02 ||
      Math.abs(lead.transform[5] - word.transform[5]) > size * 0.02 ||
      Math.abs(follow.transform[4] - word.transform[4]) > size * 0.02 ||
      lead.transform[5] - follow.transform[5] < size * 1.1 ||
      lead.transform[5] - follow.transform[5] > size * 1.4 ||
      before.rect.x <= formula.fragments[0].rect.right ||
      before.rect.right - after.rect.right < size * 4 ||
      page.items.indexOf(lead) + 1 !== page.items.indexOf(follow)
    )
      continue
    head.kind = 'prose-candidate'
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(after)
    units.splice(index + 1, 1)
  }
}

// A short quantifier continuation can share its row with a native display.
export function joinNativeSetCardinalityWrap(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, sum] = units.slice(at, at + 3)
    if (
      !/\bfor every set [A-Z] of$/u.test(head.source) ||
      !/^[a-z] [a-z]{3,12},$/u.test(tail.source) ||
      sum.source !== '∑' ||
      !sum.sourceOnly ||
      sum.preserve !== 'formula' ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      sum.fragments.length !== 1 ||
      [head, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      )
    )
      continue
    const before = head.fragments.at(-1)!,
      after = tail.fragments[0],
      page = pages[before.page - 1]
    if (
      !page ||
      page.rotation ||
      after.page !== before.page ||
      sum.fragments[0].page !== before.page
    )
      continue
    const nativeHead = nativeReferenceItems(head, pages),
      [initial, set, end] = nativeHead.slice(-3),
      [count, noun] = nativeReferenceItems(tail, pages),
      [symbol] = nativeReferenceItems(sum, pages)
    if (
      tail.items.length !== 2 ||
      sum.items.length !== 1 ||
      ![initial, set, end, count, noun, symbol].every(nativeHorizontalSourceItem) ||
      end.str !== 'of' ||
      !initial.str.endsWith('for every set') ||
      set.str !== head.source.at(-4) ||
      !tail.source.startsWith(count.str + ' ') ||
      !tail.source.endsWith(noun.str)
    )
      continue
    const slot = page.items.indexOf(end),
      sequence = page.items.slice(slot + 1, slot + 7),
      em = initial.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (left: number, right: number): boolean => Math.abs(left - right) < em * 0.06,
      pitch = y(initial) - y(count)
    if (
      !sequence[0]?.hasEOL ||
      sequence[0].str.trim() ||
      sequence[1] !== count ||
      sequence[2]?.str !== ' ' ||
      sequence[3] !== noun ||
      sequence[4]?.str !== ' ' ||
      sequence[5] !== symbol ||
      end.fontName !== initial.fontName ||
      noun.fontName !== initial.fontName ||
      set.fontName !== count.fontName ||
      count.fontName === noun.fontName ||
      ![set, end, count, noun].every((item) => near(em, item.height)) ||
      ![set, end].every((item) => near(y(initial), y(item))) ||
      !near(y(count), y(noun)) ||
      !near(x(count), x(initial)) ||
      right(end) - x(initial) < em * 25 ||
      pitch < em * 1.1 ||
      pitch > em * 1.4 ||
      x(symbol) - right(noun) < em * 2 ||
      x(symbol) - right(noun) > em * 5 ||
      y(noun) - y(symbol) < em * 0.3 ||
      y(noun) - y(symbol) > em * 0.55
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(after)
    units.splice(at + 1, 1)
  }
}

// The first numbered display can complete a noun phrase split by a page turn.
export function joinNativeFirstDisplayIntroduction(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, next] = units.slice(at, at + 3)
    const imprint =
      next.risks.length === 1 && next.risks[0] === 'unsupported-orientation' ? next : undefined
    const tailAt = at + (imprint ? 3 : 2)
    const tail = units[tailAt]
    if (!tail) break
    if (
      !/\bthe following [a-z]+(?:-[a-z]+)?$/u.test(head.source) ||
      !/^(?:approximation|estimate|expression|formula|relation|result) (?:for|of|to) [\p{L} ].+:$/u.test(
        tail.source
      ) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation') ||
          unit.fragments.length !== 1
      ) ||
      tail.items.length !== 1 ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      left = pages[a.page - 1],
      right = pages[b.page - 1]
    if (
      !left ||
      !right ||
      left.rotation ||
      right.rotation ||
      left.width !== right.width ||
      left.height !== right.height ||
      a.page + 1 !== b.page ||
      a.rect.bottom < left.height * 0.88 ||
      b.rect.y > right.height * 0.15 ||
      folio.source !== String(a.page)
    )
      continue
    const lastAt = Number(head.items.at(-1)?.split(':')[1]),
      last = left.items[lastAt],
      [number] = nativeReferenceItems(folio, pages),
      leadAt = right.items.findIndex((item) => item.str.trim()),
      lead = right.items[leadAt],
      endAt = right.items.findIndex((item) => /^\([1-9]\d*\)$/u.test(item.str)),
      label = right.items[endAt]
    if (![last, number, lead, label].every(nativeHorizontalSourceItem)) continue
    const afterFolio = left.items.slice(lastAt + 2).filter((item) => item.str.trim())
    if (imprint) {
      const [margin] = nativeReferenceItems(imprint, pages)
      if (
        !margin ||
        imprint.items.length !== 1 ||
        imprint.fragments[0]?.page !== a.page ||
        afterFolio.length !== 1 ||
        afterFolio[0] !== margin ||
        margin.transform[0] !== 0 ||
        margin.transform[1] === 0 ||
        margin.transform[4] >= a.rect.x - last.height * 2
      )
        continue
    } else if (afterFolio.length) continue
    const em = last.height,
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      end = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      !last.hasEOL ||
      number !== left.items[lastAt + 1] ||
      !close(number.transform[4] + number.width / 2, left.width / 2) ||
      number.transform[5] > left.height * 0.055 ||
      tail.items[0] !== `${b.page}:${leadAt}` ||
      lead.str !== tail.source ||
      lead.fontName !== last.fontName ||
      !close(lead.height, em) ||
      !close(a.rect.x, lead.transform[4]) ||
      label.str !== '(1)' ||
      !close(end(last), end(label)) ||
      label.transform[4] < right.width * 0.75 ||
      lead.transform[5] - label.transform[5] < em * 1.8 ||
      lead.transform[5] - label.transform[5] > em * 3.5 ||
      !units.some(
        (unit) =>
          unit.sourceOnly &&
          unit.preserve === 'formula' &&
          unit.items.includes(`${b.page}:${endAt}`)
      ) ||
      !right.items
        .slice(leadAt + 1, endAt)
        .some(
          (item) =>
            /^[=≈∼≃]$/u.test(item.str) &&
            nativeHorizontalSourceItem(item) &&
            close(item.transform[5], label.transform[5])
        )
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    head.risks = []
    units.splice(tailAt, 1)
  }
}

// A short styled symbol can finish a wrapped graph-minor statement.
export function joinNativeLemmaMinorTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, next] = units.slice(at, at + 3)
    const lemma = /^Lemma (\d+)\. .+ graph is a minor of$/u.exec(head.source)
    if (
      !lemma ||
      !/^[A-Z]\.$/u.test(tail.source) ||
      !new RegExp(
        `^The rest of this (?:note|paper) is devoted to proving Lemma ${lemma[1]}\\.$`,
        'u'
      ).test(next.source) ||
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.items.length !== 2
      )
    )
      continue
    const [lead] = head.fragments
    const [finish] = tail.fragments
    const page = pages[lead.page - 1]
    const layout = layouts[lead.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      finish.page !== lead.page ||
      next.fragments[0]?.page !== lead.page
    )
      continue
    const [label, text] = nativeReferenceItems(head, pages)
    const [symbol, stop] = nativeReferenceItems(tail, pages)
    const [following] = nativeReferenceItems(next, pages)
    if (![label, text, symbol, stop, following].every(nativeHorizontalSourceItem)) continue
    const size = label.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const afterText = page.items.indexOf(text) + 1
    const pitch = y(text) - y(symbol)
    if (
      label.str !== `Lemma ${lemma[1]}.` ||
      head.source !== label.str + ' ' + text.str ||
      tail.source !== symbol.str + stop.str ||
      text.fontName !== stop.fontName ||
      label.fontName === text.fontName ||
      symbol.fontName === stop.fontName ||
      [text, symbol, stop, following].some((part) => !near(part.height, size)) ||
      !near(y(label), y(text)) ||
      !near(y(symbol), y(stop)) ||
      !near(x(label), x(symbol)) ||
      pitch <= size ||
      pitch >= size * 1.4 ||
      stop.transform[4] - symbol.transform[4] - symbol.width > size * 0.2 ||
      y(stop) - y(following) <= pitch * 1.4 ||
      !page.items[afterText]?.hasEOL ||
      page.items[afterText].str.trim() !== '' ||
      page.items[afterText + 1] !== symbol ||
      page.items[afterText + 2] !== stop
    )
      continue
    const first = layout.blocks.find((block) => block.id === lead.id)
    const last = layout.blocks.find((block) => block.id === finish.id)
    if (
      !first ||
      !last ||
      first === last ||
      [first, last].some(
        (block, index) =>
          block.tableCell ||
          block.lines.length !== 1 ||
          block.items.join('|') !== [head, tail][index].items.join('|')
      )
    )
      continue
    const source = head.source + ' ' + tail.source
    const items = [...head.items, ...tail.items]
    const originalStrings = [...head.originalStrings, ...tail.originalStrings]
    const rect = { ...bounds([lead.rect, finish.rect]), font: lead.rect.font }
    Object.assign(first, {
      source,
      items,
      originalStrings,
      rect,
      lines: [...first.lines, ...last.lines]
    })
    layout.blocks = layout.blocks.filter((block) => block !== last)
    Object.assign(head, { source, items, originalStrings, fragments: [{ ...lead, rect }] })
    units.splice(at + 1, 1)
  }
}

// A short mathematical scope at the left margin completes the theorem's prose lead.
export function joinNativeTheoremScopeTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [previous, head, tail, theorem] = units.slice(at - 1, at + 3)
    const scope = /^in ([A-Z])\.$/u.exec(tail.source)?.[1]
    if (
      !scope ||
      !/^We (?:prove|establish) the following theorem\b.+\bfor [a-z]+s$/u.test(head.source) ||
      !new RegExp(`^Theorem \\d+ Let [A-Z] ∈ ${scope}\\b`, 'u').test(theorem.source) ||
      !terminal(previous.source) ||
      head.items.length !== 1 ||
      tail.items.length !== 3 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.risks.length
      )
    )
      continue
    const [lead] = head.fragments,
      [finish] = tail.fragments,
      { page: number, rect } = lead,
      page = pages[number - 1],
      layout = layouts[number - 1]
    if (!page || !layout || page.rotation || finish.page !== number) continue
    const [first] = nativeReferenceItems(head, pages)
    const [word, letter, period] = nativeReferenceItems(tail, pages)
    const prior = nativeReferenceItems(previous, pages).at(-1)
    const [label] = nativeReferenceItems(theorem, pages)
    if (!prior || ![first, word, letter, period, label, prior].every(nativeHorizontalSourceItem))
      continue
    const em = first.height
    const near = (left: number, right: number): boolean => Math.abs(left - right) < em * 0.1
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const pitch = y(first) - y(word)
    const start = page.items.indexOf(first)
    const stop = page.items.indexOf(period)
    const rows = page.items.slice(start, stop + 1).filter((item) => item.str.trim())
    const gap = page.items[stop + 1]
    if (
      rows.length !== 4 ||
      rows.some((item, i) => item !== [first, word, letter, period][i]) ||
      page.items[start - 1] !== prior ||
      !prior.hasEOL ||
      !first.hasEOL ||
      gap?.str.trim() !== '' ||
      !gap.hasEOL ||
      page.items[stop + 2] !== label ||
      first.str !== head.source ||
      word.str !== 'in' ||
      letter.str !== scope ||
      period.str !== '.' ||
      !label.str.startsWith('Theorem ') ||
      label.fontName === first.fontName ||
      [prior, word, period].some(
        (item) => item.fontName !== first.fontName || !near(item.height, em)
      ) ||
      letter.fontName === first.fontName ||
      !near(letter.height, em) ||
      ![letter, period].every((item) => near(y(item), y(word))) ||
      !near(x(label), x(word)) ||
      !near(right(prior), rect.right) ||
      !near(right(first), rect.right) ||
      !near(y(prior) - y(first), pitch) ||
      pitch < em ||
      pitch > em * 1.4 ||
      x(first) - x(word) < em ||
      x(first) - x(word) > em * 2 ||
      right(period) - x(word) > em * 3 ||
      y(word) - y(label) < pitch * 1.4
    )
      continue
    const left = layout.blocks.find((block) => block.id === lead.id)
    const rightBlock = layout.blocks.find((block) => block.id === finish.id)
    if (
      !left ||
      !rightBlock ||
      left === rightBlock ||
      [left, rightBlock].some(
        (block, i) =>
          block.tableCell ||
          block.lines.length !== 1 ||
          block.items.join('|') !== [head, tail][i].items.join('|')
      )
    )
      continue
    const source = `${head.source} ${tail.source}`
    const items = [...head.items, ...tail.items]
    const originalStrings = [...head.originalStrings, ...tail.originalStrings]
    const mergedRect = { ...bounds([lead.rect, finish.rect]), font: rect.font }
    Object.assign(left, {
      source,
      items,
      originalStrings,
      rect: mergedRect,
      lines: [...left.lines, ...rightBlock.lines]
    })
    layout.blocks = layout.blocks.filter((block) => block !== rightBlock)
    Object.assign(head, {
      source,
      items,
      originalStrings,
      fragments: [{ ...lead, rect: mergedRect }]
    })
    units.splice(at + 1, 1)
  }
}

// A following theorem repeats the wrapped phrase and confirms its separate native bound.
export function joinNativeProseBeforeIndexedTheorem(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 4 < units.length; at++) {
    const [head, word, statement, bound, proof] = units.slice(at, at + 5)
    const adjective = /\b([a-z]{5,18})$/u.exec(head.source)?.[1]
    const noun = /^([a-z]{5,18}):$/u.exec(word.source)?.[1]
    const indexedBound = /^[A-Z]\([A-Z][a-z]{2}\)\.$/u.test(bound.source)
    if (
      !adjective ||
      !noun ||
      !indexedBound ||
      wordCount(head.source) < 12 ||
      !/^(?:Corollary|Lemma|Proposition|Theorem) \d{1,2}\b/u.test(statement.source) ||
      !/\b(?:at most|at least)$/u.test(statement.source) ||
      !new RegExp(`\\b${adjective} ${noun}\\b`, 'u').test(statement.source) ||
      !proof.source.startsWith('Proof. ') ||
      !proof.source.endsWith(bound.source) ||
      word.items.length !== 1 ||
      bound.items.length !== 7 ||
      [head, word, statement, bound].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1
      )
    )
      continue
    const page = pages[head.fragments[0].page - 1]
    if (
      !page ||
      page.rotation ||
      [word, statement, bound, proof].some((unit) => unit.fragments[0]?.page !== page.page)
    )
      continue
    const leading = nativeReferenceItems(head, pages)
    const [suffix] = nativeReferenceItems(word, pages)
    const heading = nativeReferenceItems(statement, pages)
    const math = nativeReferenceItems(bound, pages)
    const [opening] = nativeReferenceItems(proof, pages)
    const [first] = leading
    const last = leading.at(-1)
    if (
      !last ||
      math.length !== 7 ||
      ![first, last, suffix, ...heading, ...math, opening].every(nativeContentsUpright) ||
      [head, word, statement, bound].some((unit) =>
        nativeReferenceItems(unit, pages).some(
          (item, index) => item.str !== unit.originalStrings[index]
        )
      )
    )
      continue
    const [label] = heading
    const [fn, open, field, raised, lowered, close, period] = math
    const em = suffix.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08
    const pitch = y(last) - y(suffix)
    const gap = (above: PdfLayoutTextItem, below: PdfLayoutTextItem): number => y(above) - y(below)
    const expected = [last, suffix, ...heading, ...math, opening]
    const visible = page.items
      .slice(page.items.indexOf(last), page.items.indexOf(opening) + 1)
      .filter((item) => item.str.trim())
    if (
      !last.hasEOL ||
      !heading.at(-1)?.hasEOL ||
      !period.hasEOL ||
      !near(y(first), y(last)) ||
      !near(right(last), right(heading.at(-1)!)) ||
      ![first, last].every((item) => item.fontName === suffix.fontName && near(item.height, em)) ||
      label.fontName === suffix.fontName ||
      [label, fn, opening].some((item) => !near(x(item), x(suffix)) || !near(item.height, em)) ||
      x(first) - x(suffix) < em ||
      x(first) - x(suffix) > em * 1.75 ||
      suffix.width > em * 8 ||
      pitch < em * 1.1 ||
      pitch > em * 1.4 ||
      !near(gap(label, fn), pitch) ||
      gap(suffix, label) < pitch * 1.5 ||
      gap(suffix, label) > pitch * 1.9 ||
      !near(gap(suffix, label), gap(fn, opening)) ||
      math.map((item) => item.str).join('') !== bound.source ||
      ![open, field, close, period].every(
        (item) => near(y(item), y(fn)) && near(item.height, em)
      ) ||
      raised.height >= em * 0.8 ||
      !near(lowered.height, raised.height) ||
      !near(x(raised), x(lowered)) ||
      gap(raised, field) < em * 0.2 ||
      gap(field, lowered) < em * 0.15 ||
      !near(x(raised), right(field)) ||
      !near(x(close), right(raised)) ||
      visible.length !== expected.length ||
      visible.some((item, index) => item !== expected[index])
    )
      continue
    head.source += ' ' + word.source
    head.items.push(...word.items)
    head.originalStrings.push(...word.originalStrings)
    head.fragments.push(...word.fragments)
    bound.sourceOnly = true
    bound.preserve = 'formula'
    units.splice(at + 1, 1)
  }
}

// A pair of raised operators can sort ahead of the prose that introduces them.
export function joinNativeInductionTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, left, right, tail] = units.slice(at, at + 4)
    if (
      !head.source.endsWith('. By') ||
      tail.source !== 'induction,' ||
      left.source !== 'S' ||
      right.source !== left.source ||
      [head, tail].some(
        (u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary || u.risks.length
      ) ||
      [head, left, right, tail].some((u) => u.fragments.length !== 1) ||
      head.items.length !== 2 ||
      [left, right, tail].some((u) => u.items.length !== 1)
    )
      continue
    const [a, b, c, d] = [head, left, right, tail].map((u) => u.fragments[0]),
      page = pages[a.page - 1],
      [body, lead] = nativeReferenceItems(head, pages),
      [one, two] = [left, right].map((u) => nativeReferenceItems(u, pages)[0]),
      [ending] = nativeReferenceItems(tail, pages)
    if (
      !page ||
      page.rotation ||
      [b, c, d].some((part) => part.page !== a.page) ||
      ![body, lead, one, two, ending].every(nativeHorizontalSourceItem)
    )
      continue
    const h = lead.height,
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      pitch = y(lead) - y(ending),
      rise = y(one) - y(ending),
      i = page.items.indexOf(lead)
    if (
      lead.str !== 'By' ||
      !lead.hasEOL ||
      ending.str !== tail.source ||
      page.items[i + 1] !== ending ||
      page.items[i + 2]?.str.trim() ||
      page.items[i + 3] !== one ||
      body.fontName !== lead.fontName ||
      ending.fontName !== lead.fontName ||
      one.fontName !== two.fontName ||
      one.fontName === lead.fontName ||
      pitch < h * 1.9 ||
      pitch > h * 2.15 ||
      rise < h * 0.55 ||
      rise > h * 0.85 ||
      Math.abs(y(one) - y(two)) > h * 0.05 ||
      x(one) - x(ending) - ending.width < h * 0.8 ||
      x(two) - x(one) < h * 5 ||
      x(body) - x(ending) < h ||
      x(body) - x(ending) > h * 1.5 ||
      d.rect.y < page.height * 0.8
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(d)
    units.splice(at + 3, 1)
  }
}

// A small nested index can leave a complete preposition at the end of the row.
export function joinNativeWrappedQuantifier(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [preceding, word, tail] = units.slice(at - 1, at + 2),
      condition = /^any (\p{Ll}\[\p{Ll}\][a-z]), \p{Ll}{2}/u.exec(tail.source)?.[1]
    if (
      word.source !== 'for' ||
      word.items.length !== 1 ||
      !condition ||
      !preceding.source.endsWith(` = ${condition}`) ||
      !tail.source.includes(`. For any ${condition},`) ||
      [preceding, word, tail].some(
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
    const [before] = preceding.fragments,
      [opening] = word.fragments,
      [next] = tail.fragments,
      page = pages[before.page - 1],
      layout = layouts[before.page - 1]
    if (!page || !layout || page.rotation || [opening, next].some((f) => f.page !== before.page))
      continue
    const blocks = [before, opening, next].map((fragment) =>
      layout.blocks.find((block) => block.id === fragment.id)
    )
    if (blocks.some((block) => !block || block.tableCell || block.sourceOnly || block.preserve))
      continue
    const item = nativeReferenceItems(word, pages)[0],
      first = nativeReferenceItems(tail, pages)[0],
      index = nativeReferenceItems(preceding, pages).at(-1)
    if (!index || ![item, first, index].every(nativeHorizontalSourceItem)) continue
    const em = item.height,
      [x, y] = item.transform.slice(4),
      i = page.items.indexOf(item),
      domain = nativeProseProofDomain([item]),
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      gap = x - index.transform[4] - index.width
    if (
      item.str !== 'for' ||
      first.str !== 'any' ||
      index.str !== condition.at(-1) ||
      !item.hasEOL ||
      first.hasEOL ||
      index.hasEOL ||
      item.fontName !== first.fontName ||
      !near(item.height, first.height) ||
      index.height < em * 0.45 ||
      index.height > em * 0.57 ||
      !near(index.transform[5], y) ||
      page.items[i - 2] !== index ||
      page.items[i - 1].str.trim() ||
      page.items[i - 1].hasEOL ||
      page.items[i + 1] !== first ||
      gap < em * 0.3 ||
      gap > em * 0.6 ||
      !near(x + item.width, next.rect.right) ||
      !near(first.transform[4], before.rect.x) ||
      y - first.transform[5] < em * 1.1 ||
      y - first.transform[5] > em * 1.35 ||
      !domain ||
      page.items.some((other) => other !== item && nativeProseRowOverlap(other, domain))
    )
      continue
    word.source += ' ' + tail.source
    word.items.push(...tail.items)
    word.originalStrings.push(...tail.originalStrings)
    word.fragments.push(next)
    word.risks = [...tail.risks]
    units.splice(at + 1, 1)
  }
}

// A numbered display can leave part of its introductory noun on a short final row.
export function joinNativeDisplayNounTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const leftNumber =
      /^(?:equation|expression|expansion|formula|identity|matrix|rule)$/u.test(tail.source) &&
      /\b(?:the|an?) (?:[a-z]+ ){0,2}[a-z]+(?:-[a-z]+)+$/u.test(head.source)
    const definition =
      /^(?:equation|expression|function|matrix|operator|polynomial)$/u.test(tail.source) &&
      /\b(?:we|we can) (?:associate|define|introduce|obtain) (?:a|an|the)$/u.test(head.source)
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{3,}),$/u.exec(tail.source)?.[1]
    const hyphenated =
      !!prefix && !!suffix && lexicon.has(prefix + suffix) && !lexicon.has(prefix + '-' + suffix)
    if (
      (!leftNumber &&
        !definition &&
        !hyphenated &&
        (!/\b(?:the (?:following|resulting)|by \p{Lu}[\p{L}\p{M}-]+[’']s)$/u.test(head.source) ||
          !/^(?:equation|expression|formula|identity|matrix|rule):$/u.test(tail.source))) ||
      wordCount(head.source) < 8 ||
      tail.items.length !== 1 ||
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
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1]
    if (!page || page.rotation || second.page !== page.page) continue
    const row = nativeReferenceItems(head, pages)
    const [lead] = row,
      last = row.at(-1),
      [ending] = nativeReferenceItems(tail, pages)
    if (!last || !ending) continue
    const slot = page.items.indexOf(ending),
      visible = page.items.slice(page.items.indexOf(lead), slot).filter((item) => item.str.trim()),
      [lineBreak, nextItem, firstEquationItem] = page.items.slice(slot + 1, slot + 4),
      display = leftNumber ? firstEquationItem : nextItem
    // The separately owned equation number marks a display on the same column rail.
    const following = units.slice(at + 2, at + 10)
    const numberOwner = following.find(
      (owner) =>
        owner.sourceOnly &&
        owner.preserve === 'formula' &&
        owner.items.length === 1 &&
        owner.fragments[0]?.page === page.page &&
        /^\([1-9]\d{0,2}[a-z]?\)$/u.test(owner.source)
    )
    const [number] = numberOwner ? nativeReferenceItems(numberOwner, pages) : []
    if (!number || ![...row, ending, display, number].every(nativeHorizontalSourceItem)) continue
    const size = ending.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08,
      indent = (x(lead) - x(ending)) / size,
      pitch = (y(last) - y(ending)) / size,
      gap = (y(ending) - y(display)) / size
    if (
      !near(size, bodyFont) ||
      ending.str !== tail.source ||
      !last.hasEOL ||
      page.items[slot - 1] !== last ||
      (leftNumber
        ? !ending.hasEOL ||
          lineBreak !== number ||
          nextItem?.str !== ' ' ||
          nextItem.hasEOL ||
          Math.abs(x(number) - x(ending)) > size * 0.15 ||
          !following.some(
            (unit) =>
              unit.sourceOnly &&
              unit.preserve === 'formula' &&
              /=\s*$/u.test(unit.source) &&
              nativeReferenceItems(unit, pages)[0] === display
          )
        : ending.hasEOL ||
          !lineBreak?.hasEOL ||
          lineBreak.str.trim() ||
          (definition
            ? Math.abs(right(number) - right(last)) >= size * 0.15
            : !near(right(number), right(last)))) ||
      !near(lead.height, size) ||
      !near(last.height, size) ||
      lead.fontName !== ending.fontName ||
      last.fontName !== ending.fontName ||
      !near(right(last), first.rect.right) ||
      !near(x(ending), second.rect.x) ||
      (hyphenated
        ? !near(first.rect.bottom + pitch * size, second.rect.bottom)
        : !near(first.rect.y + pitch * size, second.rect.y) ||
          row.some((item) =>
            definition
              ? item.height < size * 0.6 ||
                item.height > size * 1.05 ||
                Math.abs(y(item) - y(last)) > size * 0.22
              : !near(item.height, size) || !near(y(item), y(last))
          )) ||
      right(last) - x(ending) < page.width * 0.35 ||
      indent < 0.5 ||
      indent > 1.5 ||
      ending.width > size * (leftNumber || definition ? 6 : 4) ||
      pitch < 1.05 ||
      pitch > 1.3 ||
      ((hyphenated || definition) &&
        !following.some(
          (unit) =>
            unit !== numberOwner &&
            unit.sourceOnly &&
            unit.preserve === 'formula' &&
            (!definition || /=\s*$/u.test(unit.source)) &&
            nativeReferenceItems(unit, pages)[0] === display
        )) ||
      x(display) < right(ending) + size ||
      gap < 1.5 ||
      gap > 3 ||
      !near(y(number), y(display)) ||
      visible.length !== row.length ||
      row.some((item, n) => item !== visible[n])
    )
      continue
    head.source = hyphenated
      ? joinCaptionLines([head.source, tail.source], lexicon)
      : head.source + ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(second)
    units.splice(at + 1, 1)
  }
}

// A native citation row can finish an equation introduction before the display.
export function joinNativeCitedIntroductionBeforeDisplay(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, tail, display] = units.slice(at, at + 3)
    if (
      !/\b(?:reported|presented|given|derived) in (?:earlier|previous|prior)$/u.test(head.source) ||
      !/^(?:works?|studies|reports) \[\d+(?:[–,-] ?\d+)+\],$/u.test(tail.source) ||
      head.sourceOnly ||
      head.preserve ||
      head.figure ||
      head.referenceBoundary ||
      !tail.sourceOnly ||
      tail.preserve !== 'formula' ||
      tail.figure ||
      tail.referenceBoundary ||
      !display.sourceOnly ||
      display.preserve !== 'formula' ||
      [head, tail, display].some((unit) => unit.fragments.length !== 1) ||
      tail.items.length !== 1
    )
      continue
    const [headPart, tailPart, displayPart] = [head, tail, display].map((unit) => unit.fragments[0])
    const page = pages[headPart.page - 1]
    const ending = nativeReferenceItems(head, pages).at(-1)
    const [citation] = nativeReferenceItems(tail, pages)
    const [start] = nativeReferenceItems(display, pages)
    if (
      !page ||
      page.rotation ||
      tailPart.page !== page.page ||
      displayPart.page !== page.page ||
      !ending ||
      ![ending, citation, start].every(nativeHorizontalSourceItem)
    )
      continue

    const position = page.items.indexOf(citation),
      em = citation.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.12,
      tagUnit = units
        .slice(at + 3, at + 8)
        .find(
          (owner) =>
            owner.sourceOnly &&
            owner.preserve === 'formula' &&
            owner.items.length === 1 &&
            owner.fragments[0]?.page === page.page &&
            /^\([1-9]\d*\)$/u.test(owner.source)
        ),
      [tag] = tagUnit ? nativeReferenceItems(tagUnit, pages) : []
    if (
      !tag ||
      !nativeHorizontalSourceItem(tag) ||
      tag.fontName !== ending.fontName ||
      citation.fontName !== ending.fontName ||
      citation.str !== tail.source ||
      !ending.hasEOL ||
      citation.hasEOL ||
      page.items[position - 1] !== ending ||
      page.items[position + 1]?.str !== '' ||
      !page.items[position + 1].hasEOL ||
      page.items[position + 2] !== start ||
      page.items.indexOf(tag) <= position + 2 ||
      !near(x(ending), x(citation)) ||
      y(ending) - y(citation) < em ||
      y(ending) - y(citation) > em * 1.45 ||
      y(citation) - y(start) < em * 1.6 ||
      y(citation) - y(start) > em * 3.4 ||
      !near(x(tag) + tag.width, x(ending) + ending.width)
    )
      continue

    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(tailPart)
    units.splice(at + 1, 1)
  }
}

// Keep a wrapped preposition with its prose when a centered native chain follows it.
export function joinNativeDisplayPreposition(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [head, tail, display, next] = units.slice(at - 1, at + 3)
    if (
      !/\b(?:Write|Express) (?:it|this)$/u.test(head.source) ||
      tail.source !== 'as' ||
      tail.items.length !== 1 ||
      [head, tail, next].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => unit !== head || risk !== 'possible-continuation') ||
          unit.fragments.length !== 1
      ) ||
      !display.sourceOnly ||
      display.preserve !== 'formula' ||
      display.fragments.length !== 1 ||
      !/^[a-z]\d+(?: − [a-z]\d+){2,}[.,]$/u.test(display.source)
    )
      continue
    const [paragraph, returned, formula, following] = [head, tail, display, next].map(
      (unit) => unit.fragments[0]
    )
    const page = pages[paragraph.page - 1],
      last = nativeReferenceItems(head, pages).at(-1),
      [preposition] = nativeReferenceItems(tail, pages),
      [term] = nativeReferenceItems(display, pages),
      [resume] = nativeReferenceItems(next, pages)
    if (
      !page ||
      page.rotation ||
      [returned, formula, following].some((fragment) => fragment.page !== page.page) ||
      !last ||
      !preposition ||
      !term ||
      !resume ||
      ![last, preposition, term, resume].every(nativeHorizontalSourceItem)
    )
      continue
    const em = last.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.13,
      slot = page.items.indexOf(preposition),
      pitch = y(last) - y(preposition),
      gap = y(preposition) - y(term)
    if (
      page.items[slot - 1] !== last ||
      page.items[slot + 1]?.str !== '' ||
      !page.items[slot + 1]?.hasEOL ||
      page.items[slot + 2] !== term ||
      !last.hasEOL ||
      preposition.hasEOL ||
      Math.abs(x(last) + last.width - paragraph.rect.right) > em * 0.2 ||
      !near(x(preposition), paragraph.rect.x) ||
      !near(x(resume), x(preposition)) ||
      !near(preposition.height, em) ||
      preposition.fontName !== last.fontName ||
      resume.fontName !== last.fontName ||
      preposition.width > em * 1.2 ||
      pitch < em * 1.05 ||
      pitch > em * 1.4 ||
      gap < em * 1.25 ||
      gap > em * 1.85 ||
      y(term) - y(resume) < em * 1.3 ||
      y(term) - y(resume) > em * 2 ||
      Math.abs((formula.rect.x + formula.rect.right) / 2 - page.width / 2) > em * 0.15
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(returned)
    units.splice(at, 1)
  }
}

// Keep a wrapped nominal suffix with the paragraph that introduces its display.
export function joinNativeWordBeforeDisplay(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (const paragraph of [...units]) {
    if (
      paragraph.kind !== 'prose-candidate' ||
      paragraph.sourceOnly ||
      paragraph.preserve ||
      paragraph.figure ||
      paragraph.referenceBoundary ||
      paragraph.fragments.length !== 2 ||
      !/\b[a-z]{3,}ifi-$/u.test(paragraph.source)
    )
      continue
    const [first, last] = paragraph.fragments,
      page = pages[last.page - 1],
      finalKey = paragraph.items.at(-1),
      index = Number(finalKey?.split(':')[1])
    if (
      !page ||
      page.rotation ||
      first.page + 1 !== last.page ||
      !Number.isInteger(index) ||
      finalKey !== `${page.page}:${index}`
    )
      continue
    const [lead, remainder] = page.items.slice(index, index + 2)
    if (
      ![lead, remainder].every(nativeHorizontalSourceItem) ||
      !lead.hasEOL ||
      lead.str !== paragraph.originalStrings.at(-1) ||
      !/^cation,$/u.test(remainder.str) ||
      lead.fontName !== remainder.fontName ||
      lead.height !== remainder.height
    )
      continue
    const next = units.findIndex(
        (owner) => owner.items.length === 1 && owner.items[0] === `${page.page}:${index + 1}`
      ),
      tail = units[next],
      display = units[next + 1],
      size = lead.height,
      step = lead.transform[5] - remainder.transform[5]
    if (
      next <= units.indexOf(paragraph) ||
      !tail ||
      tail.source !== remainder.str ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.referenceBoundary ||
      tail.fragments.length !== 1 ||
      tail.fragments[0].page !== last.page ||
      !display?.sourceOnly ||
      display.preserve !== 'formula' ||
      display.fragments.length !== 1
    )
      continue
    const [formula] = display.fragments,
      gap = formula.rect.y - tail.fragments[0].rect.bottom
    if (
      formula.page !== last.page ||
      step < size * 1.05 ||
      step > size * 1.4 ||
      Math.abs(remainder.transform[4] - last.rect.x) >= size * 0.1 ||
      Math.abs(lead.transform[4] + lead.width - last.rect.right) >= size * 0.1 ||
      gap < size * 0.45 ||
      gap > size * 1.4 ||
      formula.rect.x < last.rect.x + size * 2 ||
      formula.rect.right > last.rect.right - size * 2
    )
      continue
    paragraph.source = paragraph.source.slice(0, -1) + tail.source
    paragraph.items.push(...tail.items)
    paragraph.originalStrings.push(...tail.originalStrings)
    paragraph.fragments.push(...tail.fragments)
    units.splice(next, 1)
  }
}

// An indexed sequence at the start of a prose row is the subject of its predicate.
export function joinNativePostDisplaySubject(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [intro, tail] = units.slice(at, at + 2)
    const symbols = /^Thus \(([a-z])([a-z])\)$/u.exec(intro.source)
    if (
      !symbols ||
      !intro.sourceOnly ||
      intro.preserve !== 'formula' ||
      intro.items.length !== 5 ||
      tail.sourceOnly ||
      tail.preserve ||
      !/^is (?:a|an|the) [\p{L}]/u.test(tail.source) ||
      wordCount(tail.source) < 7 ||
      [intro, tail].some(
        (unit) =>
          unit.figure || unit.referenceBoundary || unit.risks.length || unit.fragments.length !== 1
      )
    )
      continue
    const [lead] = intro.fragments,
      [predicate] = tail.fragments,
      page = pages[lead.page - 1],
      layout = layouts[lead.page - 1]
    if (!page || !layout || page.rotation || lead.page !== predicate.page) continue
    const opener = layout.blocks.find((block) => block.id === lead.id)
    const body = layout.blocks.find((block) => block.id === predicate.id)
    if (
      !opener ||
      !body ||
      opener.tableCell ||
      body.tableCell ||
      opener.lines.length !== 1 ||
      opener.items.join() !== intro.items.join() ||
      body.items.join() !== tail.items.join()
    )
      continue

    const [word, open, base, sub, close] = nativeReferenceItems(intro, pages)
    const [returning] = nativeReferenceItems(tail, pages)
    const native = [word, open, base, sub, close, returning]
    if (!native.every(nativeHorizontalSourceItem)) continue
    const h = word.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const end = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number, tolerance = 0.06): boolean =>
      Math.abs(a - b) < h * tolerance
    const visible = page.items
      .slice(page.items.indexOf(word), page.items.indexOf(returning) + 1)
      .filter((item) => item.str.trim())
    const domain = nativeProseProofDomain(native)
    const assignment = symbols[1] + symbols[2] + ' ='
    const previousDisplay = units
      .slice(Math.max(0, at - 6), at)
      .some(
        (unit) =>
          unit.preserve === 'formula' &&
          unit.source.startsWith(assignment) &&
          unit.fragments.length === 1 &&
          unit.fragments[0].page === lead.page &&
          unit.fragments[0].rect.x > lead.rect.x + h * 5 &&
          lead.rect.y - unit.fragments[0].rect.bottom > h * 1.1 &&
          lead.rect.y - unit.fragments[0].rect.bottom < h * 4.5
      )
    if (
      !previousDisplay ||
      word.str !== 'Thus' ||
      open.str !== '(' ||
      base.str !== symbols[1] ||
      sub.str !== symbols[2] ||
      close.str !== ')' ||
      open.fontName !== close.fontName ||
      word.fontName !== returning.fontName ||
      base.fontName === word.fontName ||
      sub.fontName === base.fontName ||
      native.slice(0, 5).some((item) => item.hasEOL) ||
      [open, base, close, returning].some(
        (item) => !near(y(item), y(word)) || !near(item.height, h)
      ) ||
      !near(sub.height, h * 0.7) ||
      !near(y(base) - y(sub), h * 0.15) ||
      !near(end(open), x(base)) ||
      !near(end(base), x(sub)) ||
      !near(end(sub), x(close)) ||
      !near(x(open) - end(word), h * 0.33) ||
      !near(x(returning) - end(close), h * 0.33) ||
      visible.length !== native.length ||
      native.some((item, n) => item !== visible[n]) ||
      !domain ||
      page.items.some((item) => !native.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue

    const [line, ...remaining] = body.lines
    if (!line || line.items[0] !== tail.items[0]) continue
    const source = intro.source + ' ' + tail.source
    const items = [...intro.items, ...tail.items]
    const originalStrings = [...intro.originalStrings, ...tail.originalStrings]
    const rect = { ...bounds([lead.rect, predicate.rect]), font: h }
    const first = {
      ...bounds([opener.lines[0], line]),
      text: intro.source + ' ' + line.text,
      items: [...intro.items, ...line.items]
    }
    Object.assign(body, { source, items, originalStrings, rect, lines: [first, ...remaining] })
    layout.blocks = layout.blocks.filter((block) => block !== opener)
    Object.assign(tail, { source, items, originalStrings, fragments: [{ ...predicate, rect }] })
    units.splice(at, 1)
  }
}

// Keep both halves of an invariant native when a separate scripted display
// owns its grammatical subject. The summation and its limit stay in place.
export function retainNativeDisplayedParity(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const prose = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    !unit.risks.length
  for (let index = 0; index + 4 < units.length; index++) {
    const [head, sign, term, limit, tail] = units.slice(index, index + 5),
      variable = /^([a-z])∈([A-Z])$/u.exec(limit.source),
      operand = /^(\d)([a-z])\(([a-z])\)$/u.exec(term.source)
    if (
      !/^Proof\. .+, the parity of$/u.test(head.source) ||
      !/^does not change during [^.]+\. It must be even if [^.]+\.$/u.test(tail.source) ||
      !variable ||
      !operand ||
      operand[3] !== variable[1] ||
      sign.source !== '∑' ||
      ![head, limit, tail].every(prose) ||
      ![sign, term].every((unit) => unit.sourceOnly && unit.preserve === 'formula')
    )
      continue
    const pageNumber = head.fragments[0].page,
      page = pages[pageNumber - 1],
      sequence = [head, sign, limit, term, tail]
    if (
      !page ||
      page.rotation ||
      sequence.some((unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== pageNumber)
    )
      continue
    const raw = sequence.map((owner) => nativeReferenceItems(owner, pages)),
      [first, [sigma], lower, termRuns, last] = raw,
      left = first[0],
      returning = last[0],
      [base, script, open, argument, close] = termRuns,
      keys = sequence.flatMap((unit) => unit.items),
      indexes = keys.map((key) => Number(key.split(':')[1])),
      size = left?.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.06
    if (
      !size ||
      !returning ||
      raw.some(
        (items, n) =>
          items.length !== sequence[n].items.length ||
          items.some(
            (item, j) =>
              !nativeHorizontalSourceItem(item) || item.str !== sequence[n].originalStrings[j]
          )
      ) ||
      !first.length ||
      sign.items.length !== 1 ||
      lower.length !== 2 ||
      termRuns.length !== 5 ||
      [base.str, script.str, open.str, argument.str, close.str].join('') !== term.source ||
      lower.map((item) => item.str).join('') !== limit.source ||
      !near(x(left), x(returning)) ||
      !near(size, returning.height) ||
      first.at(-1)!.fontName !== returning.fontName ||
      !first.every((item) => near(y(item), y(left))) ||
      !last.every((item) => near(y(item), y(returning))) ||
      !lower.every((item) => near(y(item), y(lower[0])) && near(item.height, size * 0.73)) ||
      ![base, open, argument, close].every((item) => near(y(item), y(base))) ||
      !near(script.height, lower[0].height) ||
      !near(y(base) - y(script), size * 0.15) ||
      !near(y(left) - y(base), size * 1.95) ||
      !near(y(sigma) - y(base), size * 0.89) ||
      !near(y(base) - y(lower[0]), size * 1.13) ||
      !near(y(lower[0]) - y(returning), size * 1.62) ||
      !near(x(lower[0]) + lower[1].width / 2 + lower[0].width / 2, x(sigma) + sigma.width / 2) ||
      x(base) - x(sigma) - sigma.width < size * 0.2 ||
      x(base) - x(sigma) - sigma.width > size * 0.4 ||
      Math.abs((x(sigma) + x(close) + close.width) / 2 - page.width / 2) > size ||
      indexes.some(
        (slot, n) => keys[n] !== `${pageNumber}:${slot}` || (n > 0 && slot <= indexes[n - 1])
      ) ||
      page.items
        .slice(indexes[0], indexes.at(-1)! + 1)
        .some((item, n) => item.str.trim() && !keys.includes(`${pageNumber}:${indexes[0] + n}`)) ||
      units.some(
        (owner) => !sequence.includes(owner) && owner.items.some((key) => keys.includes(key))
      )
    )
      continue
    head.sourceOnly = tail.sourceOnly = limit.sourceOnly = true
    limit.preserve = 'formula'
  }
}

// Keep the first digit of a proven tall-parenthesized expression out of the
// preceding prose box. Otherwise repainting the two together erases the opener.
export function separateNativeComparisonFormula(
  units: LayoutUnit[],
  layout: LayoutPage,
  page: PdfLayoutPage
): void {
  if (page.rotation !== 0) return
  const owners = new Map<string, LayoutUnit | undefined>()
  for (const unit of units)
    for (const key of unit.items)
      if (key.startsWith(page.page + ':')) owners.set(key, owners.has(key) ? undefined : unit)
  const key = (n: number): string => page.page + ':' + n
  const blockById = new Map(layout.blocks.map((block) => [block.id, block]))
  for (const prose of units) {
    const [region] = prose.fragments
    if (
      prose.sourceOnly ||
      prose.preserve ||
      prose.risks.length ||
      prose.figure ||
      prose.referenceBoundary ||
      prose.fragments.length !== 1 ||
      region.page !== page.page ||
      prose.items.length !== 2
    )
      continue
    const [start, n] = prose.items.map((id) => Number(id.split(':')[1]))
    const body = page.items[start],
      digit = page.items[n],
      open = page.items[n - 1]
    if (
      n !== start + 3 ||
      !body ||
      !digit ||
      !open ||
      page.items[start + 1].str.trim() ||
      !/^[A-Za-z ]+\bat (?:most|least)$/u.test(body.str) ||
      wordCount(body.str) < 6 ||
      !/^\d$/u.test(digit.str) ||
      open.str !== '(' ||
      prose.source !== body.str + ' ' + digit.str ||
      prose.originalStrings[0] !== body.str ||
      prose.originalStrings[1] !== digit.str ||
      owners.get(key(start)) !== prose ||
      owners.get(key(n)) !== prose
    )
      continue
    const opener = owners.get(key(n - 1))
    const minusAt = page.items.findIndex((item, index) => index > n && !!item.str.trim())
    const rest = owners.get(key(minusAt))
    if (
      !opener?.sourceOnly ||
      opener.preserve !== 'formula' ||
      opener.items.length !== 1 ||
      minusAt !== n + 2 ||
      !rest?.sourceOnly ||
      rest.preserve !== 'formula' ||
      rest.fragments.length !== 1 ||
      rest.fragments[0].page !== page.page ||
      rest.items[0] !== key(minusAt) ||
      !/^− \(1 − [a-z]\)[a-z]?$/u.test(rest.source)
    )
      continue
    const end = Number(rest.items.at(-1)?.split(':')[1])
    const close = page.items[end + 1],
      power = page.items[end + 2],
      minus = page.items[minusAt]
    const closingOwner = owners.get(key(end + 1)),
      powerOwner = owners.get(key(end + 2))
    if (
      !closingOwner?.sourceOnly ||
      closingOwner.preserve !== 'formula' ||
      closingOwner.items.length !== 1 ||
      close?.str !== ')' ||
      !powerOwner?.sourceOnly ||
      powerOwner.preserve !== 'formula' ||
      !/^[a-z]\/\d+$/u.test(powerOwner.source) ||
      page.items
        .slice(minusAt, end + 1)
        .some((item, i) => item.str.trim() && owners.get(key(minusAt + i)) !== rest) ||
      ![body, digit, open, close, minus, power].every(nativeHorizontalSourceItem)
    )
      continue
    const h = body.height,
      y = body.transform[5]
    const gap = (left: PdfLayoutTextItem, right: PdfLayoutTextItem): number =>
      right.transform[4] - left.transform[4] - left.width
    const closeEnough = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.04
    const raise = open.transform[5] - y
    const restRegion = rest.fragments[0],
      proseBlock = blockById.get(region.id),
      mathBlock = blockById.get(restRegion.id)
    if (
      body.fontName !== digit.fontName ||
      open.fontName === body.fontName ||
      open.fontName !== close.fontName ||
      [digit, open, close, minus].some((item) => !closeEnough(item.height, h)) ||
      [digit, minus].some((item) => !closeEnough(item.transform[5], y)) ||
      !closeEnough(open.transform[5], close.transform[5]) ||
      raise < h * 0.65 ||
      raise > h ||
      power.height >= h * 0.85 ||
      power.height <= h * 0.55 ||
      power.transform[5] - y < h * 0.45 ||
      power.transform[5] - y > h * 0.75 ||
      gap(body, open) <= 0 ||
      gap(body, open) >= h * 0.5 ||
      Math.abs(gap(open, digit)) >= h * 0.05 ||
      gap(digit, minus) <= 0 ||
      gap(digit, minus) >= h * 0.4 ||
      Math.abs(restRegion.rect.right - close.transform[4]) >= h * 0.08 ||
      gap(close, power) < -h * 0.03 ||
      gap(close, power) >= h * 0.1 ||
      !proseBlock ||
      !mathBlock ||
      proseBlock.tableCell ||
      mathBlock.tableCell ||
      proseBlock.lines.length !== 1 ||
      mathBlock.lines.length !== 1 ||
      proseBlock.items.join('|') !== prose.items.join('|') ||
      mathBlock.items.join('|') !== rest.items.join('|') ||
      !closeEnough(proseBlock.rect.right, digit.transform[4] + digit.width)
    )
      continue
    const update = (
      unit: LayoutUnit,
      block: LayoutBlock,
      source: string,
      items: string[],
      originalStrings: string[],
      rect: LayoutBlock['rect']
    ): void => {
      Object.assign(unit, { source, items, originalStrings })
      Object.assign(block, { source, items, originalStrings, rect })
      unit.fragments[0].rect = rect
      block.lines = [{ ...rect, items, text: source }]
    }
    update(prose, proseBlock, body.str, [key(start)], [body.str], {
      ...region.rect,
      right: body.transform[4] + body.width
    })
    update(
      rest,
      mathBlock,
      digit.str + ' ' + rest.source,
      [key(n), ...rest.items],
      [digit.str, ...rest.originalStrings],
      { ...restRegion.rect, x: digit.transform[4] }
    )
    owners.set(key(n), rest)
  }
}

// A right-aligned name beside a display is the target of the same literal reference in prose.
export function retainNativeNamedEquationTags(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const tags = units.filter(
    (unit) =>
      !unit.sourceOnly &&
      !unit.preserve &&
      !unit.figure &&
      !unit.referenceBoundary &&
      unit.fragments.length === 1 &&
      /^\([A-Z][a-z]{2,15}′?\)$/u.test(unit.source)
  )
  if (tags.length < 2) return

  const formulas = new Set(
    units
      .filter((unit) => unit.sourceOnly && unit.preserve === 'formula')
      .flatMap((unit) => unit.items)
  )
  const candidates = tags.flatMap((unit) => {
    const pageNumber = unit.fragments[0].page
    const page = pages[pageNumber - 1]
    const indices = unit.items.map((key) => Number(key.split(':')[1]))
    if (!page || page.rotation || indices.length < 3 || indices.length > 4) return []
    const label = indices.map((index) => page.items[index])
    if (label.some((item) => !item || !nativeHorizontalSourceItem(item))) return []
    const first = label[0],
      last = label.at(-1)!,
      x = first.transform[4],
      y = first.transform[5],
      h = first.height
    if (
      label.map((item) => item.str).join('') !== unit.source ||
      first.str !== '(' ||
      last.str !== ')' ||
      first.fontName !== last.fontName ||
      x < page.width * 0.75 ||
      label.some((item, n) => {
        const left = item.transform[4],
          rise = item.transform[5] - y,
          previous = label[n - 1]
        return (
          (item.str === '′' ? rise <= 0 || rise >= h * 0.5 : Math.abs(rise) > h * 0.05) ||
          (previous && Math.abs(left - previous.transform[4] - previous.width) > h * 0.15)
        )
      }) ||
      !units.some(
        (other) =>
          other !== unit &&
          !other.sourceOnly &&
          other.source.length >= h * 3 &&
          other.source.includes(unit.source)
      )
    )
      return []

    const lookBehind = Math.max(0, indices[0] - 12)
    const preceding = page.items.slice(lookBehind, indices[0])
    const periodAt = preceding.findLastIndex((item) => item.str.trim())
    const period = preceding[periodAt],
      operandAt = preceding.slice(0, periodAt).findLastIndex((item) => item.str.trim()),
      operand = preceding[operandAt]
    if (
      !period ||
      period.str !== '.' ||
      !operand ||
      !nativeHorizontalSourceItem(period) ||
      !nativeHorizontalSourceItem(operand) ||
      !formulas.has(pageNumber + ':' + (lookBehind + operandAt)) ||
      Math.abs(period.transform[5] - y) > h * 0.05 ||
      Math.abs(operand.transform[5] - y) > h * 0.8 ||
      x - period.transform[4] - period.width < h * 4 ||
      x - period.transform[4] - period.width > h * 9 ||
      period.transform[4] - operand.transform[4] - operand.width < 0 ||
      period.transform[4] - operand.transform[4] - operand.width > h * 2
    )
      return []

    return [{ unit, right: last.transform[4] + last.width, y, h, pageNumber, width: page.width }]
  })
  for (const candidate of candidates)
    if (
      candidates.some(
        (other) =>
          other !== candidate &&
          other.width === candidate.width &&
          Math.abs(other.right - candidate.right) < candidate.h * 0.05 &&
          Math.abs(other.h - candidate.h) < candidate.h * 0.05 &&
          (other.pageNumber !== candidate.pageNumber ||
            Math.abs(other.y - candidate.y) > candidate.h * 2)
      )
    )
      Object.assign(candidate.unit, { sourceOnly: true, preserve: 'formula' })
}

export function retainNativeDisplayLabels(units: LayoutUnit[], page: PdfLayoutPage): void {
  if (page.rotation !== 0) return
  const ownersByKey = new Map(
    units.flatMap((owner) => owner.items.map((key) => [key, owner] as const))
  )
  const entries = page.items.flatMap((item, index) => {
    if (!item.str.trim()) return []
    const key = page.page + ':' + index
    return [{ item, key, owner: ownersByKey.get(key)! }]
  })
  // Adjacent subequations can expose font-encoded script glyphs as language text.
  // Protect only the complete native owners inside a proved pair of displays.
  const letteredTags = entries.flatMap((entry, at) => {
    const number = /^\(([1-9]\d{0,2})\.([ab])\)$/u.exec(entry.item.str)
    return number &&
      nativeHorizontalSourceItem(entry.item) &&
      entry.owner?.sourceOnly &&
      entry.owner.preserve === 'formula' &&
      entry.owner.items.length === 1
      ? [{ entry, at, number: number[1], suffix: number[2] }]
      : []
  })
  for (let i = 0; i + 1 < letteredTags.length; i++) {
    const [first, second] = letteredTags.slice(i, i + 2)
    const { item: tag } = first.entry
    const em = tag.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const edge = (item: PdfLayoutTextItem): number => x(item) + item.width
    const depth = y(tag) - y(second.entry.item)
    if (
      first.number !== second.number ||
      first.suffix !== 'a' ||
      second.suffix !== 'b' ||
      tag.fontName !== second.entry.item.fontName ||
      Math.abs(x(tag) - x(second.entry.item)) > em * 0.12 ||
      Math.abs(tag.height - second.entry.item.height) > em * 0.02 ||
      depth < em * 2.4 ||
      depth > em * 3.2
    )
      continue
    const encodedScript =
      /[\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}]/u
    const packs = [first, second].map(({ at, entry }) => {
      const number = entry.item
      const font = entries[at - 1]?.item.fontName
      if (!font || font === number.fontName) return []
      let start = at
      while (start > 0) {
        const { item } = entries[start - 1]
        if (
          item.fontName !== font ||
          Math.abs(y(item) - y(number)) > em ||
          edge(item) >= x(number) - 4 * em
        )
          break
        start--
      }
      const group = entries.slice(start, at)
      const lead = group[0]?.item
      if (
        !lead ||
        !/^[∆Δ]?[\u{1d400}-\u{1d7ff}]+$/u.test(lead.str) ||
        Math.abs(y(lead) - y(number)) > em * 0.02 ||
        !group.some(
          ({ item }) =>
            /^≈(?: \d+[\u{1d400}-\u{1d7ff}]+)?$/u.test(item.str) &&
            Math.abs(y(item) - y(number)) < em * 0.02
        ) ||
        ![-1, 1].every((sign) =>
          group.some(
            ({ item }) =>
              encodedScript.test(item.str) &&
              item.height < em * 0.85 &&
              sign * (y(item) - y(number)) > em * 0.4
          )
        ) ||
        group.some(
          ({ item }) =>
            !nativeHorizontalSourceItem(item) &&
            !(item.width === 0 && encodedScript.test(item.str) && /^\p{M}+$/u.test(item.str))
        )
      )
        return []
      return group
    })
    const [a, b] = packs.map((group) => group[0]?.item)
    if (
      !a ||
      !b ||
      a.str !== b.str ||
      a.fontName !== b.fontName ||
      Math.abs(x(a) - x(b)) > em * 0.06
    )
      continue
    for (const group of packs) {
      const keys = new Set(group.map(({ key }) => key))
      for (const owner of new Set(group.map(({ owner }) => owner))) {
        if (
          owner &&
          !owner.sourceOnly &&
          !owner.preserve &&
          !owner.figure &&
          !owner.referenceBoundary &&
          owner.items.every((key) => keys.has(key))
        )
          Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
      }
    }
  }
  // An isolated power over a centered denominator belongs to the native display.
  for (let at = 2; at + 2 < entries.length; at++) {
    const [littleO, fence, base, power, lower] = entries.slice(at - 2, at + 3)
    const upper = base.owner,
      denominator = lower.owner
    if (
      littleO.item.str !== 'o' ||
      fence.item.str !== '(1))' ||
      !fence.owner?.sourceOnly ||
      fence.owner.preserve !== 'formula' ||
      !/^[a-z]$/u.test(base.item.str) ||
      !/^[1-9]$/u.test(power.item.str) ||
      !upper ||
      upper !== power.owner ||
      upper.sourceOnly ||
      upper.preserve ||
      upper.figure ||
      upper.referenceBoundary ||
      upper.items.length !== 2 ||
      upper.fragments.length !== 1 ||
      upper.source !== base.item.str + power.item.str ||
      !denominator ||
      denominator.figure ||
      denominator.referenceBoundary ||
      denominator.fragments.length !== 1 ||
      !/^(?:\d[a-z](?:\d)?\([a-z] − \d\)|\d[a-z]\d[a-z]!)$/u.test(denominator.source)
    )
      continue
    const bottom = entries.slice(at + 2, at + 2 + denominator.items.length)
    const h = base.item.height,
      x = ({ item }: (typeof entries)[number]): number => item.transform[4],
      y = ({ item }: (typeof entries)[number]): number => item.transform[5],
      end = (entry: (typeof entries)[number]): number => x(entry) + entry.item.width,
      aligned = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.07,
      depth = y(fence) - y(lower)
    if (
      bottom.length !== denominator.items.length ||
      ![littleO, fence, base, power, ...bottom].every(({ item }) =>
        nativeHorizontalSourceItem(item)
      ) ||
      [base, power].some(
        ({ key, item }, i) => upper.items[i] !== key || upper.originalStrings[i] !== item.str
      ) ||
      !bottom.every(
        ({ key, item, owner }, i) =>
          owner === denominator &&
          denominator.items[i] === key &&
          denominator.originalStrings[i] === item.str
      ) ||
      littleO.item.fontName !== base.item.fontName ||
      fence.item.fontName !== lower.item.fontName ||
      !aligned(littleO.item.height, h) ||
      !aligned(fence.item.height, h) ||
      !aligned(lower.item.height, h) ||
      power.item.fontName === base.item.fontName ||
      power.item.height < h * 0.63 ||
      power.item.height > h * 0.76 ||
      !aligned(y(littleO), y(fence)) ||
      !aligned(end(littleO), x(fence)) ||
      !aligned(end(base), x(power)) ||
      !aligned(y(power) - y(base), h * 0.36) ||
      !aligned(y(base) - y(fence), h * 0.68) ||
      !aligned(depth, h * 0.68) ||
      x(lower) - end(fence) < h * 0.05 ||
      x(lower) - end(fence) > h * 0.18 ||
      !aligned(x(base) + end(power), x(lower) + end(bottom.at(-1)!))
    )
      continue
    Object.assign(upper, { sourceOnly: true, preserve: 'formula' })
    if (!denominator.sourceOnly && !denominator.preserve)
      Object.assign(denominator, { sourceOnly: true, preserve: 'formula' })
  }
  // Preserve a complete numbered display with a raised, indexed exponent.
  for (const [at, tag] of entries.entries()) {
    const number = nativeDisplayNumber(tag.item.str),
      owner = tag.owner,
      count = owner?.items.length ?? 0
    if (
      !number ||
      number.roman ||
      !tag.item.hasEOL ||
      !owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.fragments.length !== 1 ||
      count < 14 ||
      count > 40 ||
      at < count
    )
      continue
    const start = at - count + 1,
      packet = entries.slice(start, at + 1),
      before = entries[start - 1].item,
      after = entries[at + 1]?.item,
      math = packet.slice(0, -1).map(({ item }) => item),
      em = tag.item.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    if (
      !after ||
      !before.str.endsWith(':') ||
      !/^\p{Lu}\p{L}*(?:\s+\p{L}+)+/u.test(after.str) ||
      ![before, after].every(
        (item) => item.fontName === tag.item.fontName && near(item.height, em)
      ) ||
      x(before) < x(after) - em * 0.06 ||
      right(before) > right(tag.item) + em * 0.06 ||
      x(math[0]) - x(after) < em ||
      x(tag.item) - right(math.at(-1)!) < em * 1.25 ||
      !(y(before) - y(tag.item) > em * 2 && y(tag.item) - y(after) > em * 1.4) ||
      math.at(-1)!.str !== '.' ||
      !near(y(math.at(-1)!), y(tag.item)) ||
      math.filter((item) => item.str.startsWith('=')).length !== 2 ||
      packet.some(
        (entry, n) =>
          entry.owner !== owner ||
          owner.items[n] !== entry.key ||
          owner.originalStrings[n] !== entry.item.str ||
          !nativeHorizontalSourceItem(entry.item)
      ) ||
      !entries
        .slice(at + 1)
        .some(
          (entry) =>
            nativeDisplayNumber(entry.item.str)?.value === number.value + 1 &&
            !nativeDisplayNumber(entry.item.str)?.roman &&
            entry.item.hasEOL &&
            entry.item.fontName === tag.item.fontName &&
            near(right(entry.item), right(tag.item)) &&
            entry.owner?.sourceOnly &&
            entry.owner.preserve === 'formula'
        )
    )
      continue
    const raised = math.findIndex((item) => y(item) - y(tag.item) > em * 0.3)
    if (raised < 1 || raised + 2 >= math.length) continue
    const [base, power, index, subscript] = math.slice(raised - 1, raised + 3)
    if (
      ![base, power].every((item) => /^[A-Z]$/u.test(item.str)) ||
      !/^[a-z]$/u.test(index.str) ||
      !/^[a-z]{2,12}$/u.test(subscript.str) ||
      !near(base.height, em) ||
      !near(y(base), y(tag.item)) ||
      !near(power.height, em * 0.7) ||
      !near(index.height, em * 0.5) ||
      !near(subscript.height, em * 0.7) ||
      !(y(power) - y(base) < em * 0.5 && y(index) - y(base) > em * 0.2) ||
      !near(y(power) - y(index), em * 0.1) ||
      !near(y(base) - y(subscript), em * 0.24) ||
      !near(x(power), right(base)) ||
      !near(x(index), right(power)) ||
      !near(x(subscript), x(power)) ||
      !math.every(
        (item) => item === power || item === index || y(item) <= y(tag.item) + em * 0.06
      ) ||
      !nativeClosedMathGrammar(
        math.filter((item) => item !== power && item !== index),
        em
      )
    )
      continue
    Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // Keep the raised dimensions and terminal punctuation of a numbered tensor display native.
  for (let at = 1; at + 8 < entries.length; at++) {
    const { item: relation, owner } = entries[at]
    if (relation.str !== '∈' || !owner || owner.sourceOnly || owner.preserve) continue
    const packet = entries.slice(at, at + 8)
    const items = packet.map(({ item }) => item)
    const [, field, count, firstTimes, firstAxis, secondTimes, secondAxis, dot] = items
    const close = entries[at - 1],
      tag = entries[at + 8]
    if (
      !/^[RCℝℂ]$/u.test(field.str) ||
      !/^[1-9]\d{0,2}$/u.test(count.str) ||
      firstTimes.str !== '×' ||
      secondTimes.str !== '×' ||
      ![firstAxis, secondAxis].every((item) => /^[A-Z]$/u.test(item.str)) ||
      dot.str !== '.' ||
      !/^\p{Cc}$/u.test(close.item.str) ||
      !/^\([1-9]\d{0,2}\)$/u.test(tag.item.str) ||
      ![close, tag].every(
        (entry) =>
          entry.owner?.preserve === 'formula' &&
          entry.owner.sourceOnly &&
          entry.owner.items.length === 1
      ) ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.fragments.length !== 1 ||
      owner.items.length !== packet.length ||
      !packet.every(
        ({ item, key }, n) => key === owner.items[n] && item.str === owner.originalStrings[n]
      ) ||
      ![close.item, ...items, tag.item].every(nativeHorizontalSourceItem)
    )
      continue
    const h = field.height,
      baseline = field.transform[5]
    const rise = (item: PdfLayoutTextItem): number => item.transform[5] - baseline
    const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      rise(close.item) < h * 0.65 ||
      rise(close.item) > h ||
      rise(count) < h * 0.3 ||
      rise(count) > h * 0.55 ||
      ![relation, dot, tag.item].every(
        (item) => Math.abs(rise(item)) < h * 0.05 && item.height === h
      ) ||
      !items
        .slice(2, -1)
        .every(
          (item) =>
            item.height >= h * 0.6 &&
            item.height <= h * 0.8 &&
            Math.abs(rise(item) - rise(count)) < h * 0.05
        ) ||
      items.some((item, n) => {
        const gap = item.transform[4] - right(n === 0 ? close.item : items[n - 1])
        return gap < -h * 0.05 || gap > h * 0.35
      }) ||
      tag.item.transform[4] - right(dot) < h * 1.5 ||
      tag.item.transform[4] - right(dot) > h * 8
    )
      continue
    Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // A left-aligned statistical expression can include a word in its math face.
  for (let at = 1; at + 6 < entries.length; at++) {
    const { item: statistic, owner } = entries[at]
    if (!/^(?:mean|median|mode)$/u.test(statistic.str)) continue
    const packet = entries.slice(at, at + 5),
      [, { item: plusMinus }, { item: factor }, { item: product }, { item: scale }] = packet,
      [{ item: before }, { item: number, owner: numberOwner }, { item: after }] = [
        entries[at - 1],
        entries[at + 5],
        entries[at + 6]
      ]
    if (
      plusMinus.str !== '±' ||
      !/^[A-Z]$/u.test(factor.str) ||
      !/^[×·]$/u.test(product.str) ||
      !/^[A-Z]{2,5}$/u.test(scale.str) ||
      !before.str.endsWith(':') ||
      !after.str.startsWith('Where ' + factor.str + ' ') ||
      !/^\([1-9]\d{0,2}\)$/u.test(number.str) ||
      !number.hasEOL ||
      !numberOwner?.sourceOnly ||
      numberOwner.preserve !== 'formula' ||
      numberOwner.items.length !== 1 ||
      !owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.fragments.length !== 1 ||
      owner.items.length !== packet.length ||
      packet.some(
        (entry, n) =>
          entry.owner !== owner ||
          entry.key !== owner.items[n] ||
          entry.item.str !== owner.originalStrings[n]
      ) ||
      ![before, ...packet.map(({ item }) => item), number, after].every(nativeHorizontalSourceItem)
    )
      continue
    const em = statistic.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08
    if (
      before.fontName !== number.fontName ||
      after.fontName !== number.fontName ||
      statistic.fontName === number.fontName ||
      factor.fontName !== statistic.fontName ||
      scale.fontName !== statistic.fontName ||
      plusMinus.fontName === statistic.fontName ||
      plusMinus.fontName !== product.fontName ||
      !near(before.height, em) ||
      !near(after.height, em) ||
      !near(x(before), x(statistic)) ||
      x(after) - x(statistic) < em ||
      x(after) - x(statistic) > em * 2 ||
      !near(right(after), right(number)) ||
      x(number) - right(scale) < em * 4 ||
      y(before) - y(statistic) < em * 2 ||
      y(before) - y(statistic) > em * 4 ||
      y(statistic) - y(after) < em * 1.6 ||
      y(statistic) - y(after) > em * 3 ||
      ![...packet.map(({ item }) => item), number].every(
        (item) => near(y(item), y(statistic)) && near(item.height, em)
      ) ||
      packet
        .slice(1)
        .some(
          ({ item }, n) =>
            x(item) < right(packet[n].item) - em * 0.05 ||
            x(item) - right(packet[n].item) > em * 0.5
        )
    )
      continue
    Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // A legacy extensible glyph can decode as ASCII in a closed numbered integral.
  for (let at = 6; at + 8 < entries.length; at++) {
    if (entries[at].item.str !== 'ZZ') continue
    const packet = entries.slice(at - 6, at + 9),
      items = packet.map(({ item }) => item),
      [lhs, sub, equal] = items,
      [numerator, denominator, pi, sign, region] = items.slice(3),
      [dx, x, dy, y, integrand, dot, number] = items.slice(8),
      h = lhs.height,
      left = (item: PdfLayoutTextItem): number => item.transform[4],
      right = (item: PdfLayoutTextItem): number => left(item) + item.width,
      offset = (item: PdfLayoutTextItem): number => item.transform[5] - lhs.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
    if (
      !items.every(nativeHorizontalSourceItem) ||
      ![lhs, region].every((item) => /^[A-Z]$/u.test(item.str)) ||
      !/^[A-Za-z]$/u.test(sub.str) ||
      equal.str !== '=' ||
      ![numerator, denominator].every((item) => /^[1-9]\d?$/u.test(item.str)) ||
      pi.str !== 'π' ||
      dx.str !== 'd' ||
      dy.str !== 'd' ||
      ![x, y].every((item) => /^[a-z]$/u.test(item.str) && item.fontName === lhs.fontName) ||
      !/^\p{Script=Greek}$/u.test(integrand.str) ||
      dot.str !== '.' ||
      !/^\([1-9]\d{0,3}\)$/u.test(number.str) ||
      [0, 1, 2, 4, 5, 14].some((index) => packet[index].owner?.preserve !== 'formula') ||
      packet[3].owner?.preserve !== 'literal' ||
      [equal, dx, x, dy, y, integrand, dot, number].some((item) => !near(offset(item), 0)) ||
      [dx, dy, dot, numerator, denominator].some((item) => item.fontName !== dx.fontName) ||
      (sign.fontAscent ?? 1) > 0.1 ||
      (sign.fontDescent ?? 0) > -0.5 ||
      sign.fontName === lhs.fontName ||
      sign.width < h * 0.8 ||
      sign.width > h * 1.5 ||
      offset(sub) >= 0 ||
      offset(sub) < -h * 0.35 ||
      offset(sign) < h ||
      offset(sign) > h * 1.5 ||
      offset(region) > -h * 0.55 ||
      offset(region) < -h ||
      offset(numerator) < h * 0.5 ||
      !near(offset(numerator), -offset(denominator)) ||
      !near(offset(denominator), offset(pi)) ||
      !near(left(numerator) * 2 + numerator.width, left(denominator) + right(pi)) ||
      !near(left(region), right(sign)) ||
      right(pi) > left(sign) ||
      left(sign) - right(pi) > h * 0.6 ||
      left(dx) < right(region) ||
      left(dx) - right(region) > h * 0.4 ||
      [dx, x, dy].some((item, index) => !near(right(item), left([x, dy, y][index]))) ||
      left(number) - right(dot) < h * 6
    )
      continue
    const parts = packet.slice(6, 14),
      keys = new Set(parts.map(({ key }) => key)),
      owners = new Set(parts.map(({ owner }) => owner))
    if (
      [...owners].some(
        (owner) =>
          !owner ||
          owner.sourceOnly ||
          owner.preserve ||
          owner.figure ||
          owner.referenceBoundary ||
          owner.fragments.length !== 1 ||
          owner.items.some((key) => !keys.has(key)) ||
          owner.source.replace(/\s/gu, '') !== owner.originalStrings.join('').replace(/\s/gu, '')
      )
    )
      continue
    for (const owner of owners) Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // A numbered legacy integral can expose its differential as a prose run.
  for (let at = 1; at + 3 < entries.length; at++) {
    const [close, d, variable, comma, number] = entries.slice(at - 1, at + 4),
      owner = d.owner
    if (
      close.item.str !== '\u0013' ||
      close.owner?.preserve !== 'formula' ||
      !close.owner.sourceOnly ||
      d.item.str !== 'd' ||
      !/^[\p{Script=Greek}A-Za-z]$/u.test(variable.item.str) ||
      comma.item.str !== ',' ||
      !/^\([1-9]\d{0,3}\)$/u.test(number.item.str) ||
      number.owner?.preserve !== 'formula' ||
      !number.owner.sourceOnly ||
      !owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.fragments.length !== 1 ||
      owner.source !== d.item.str + variable.item.str + comma.item.str ||
      owner.items.join('|') !== [d.key, variable.key, comma.key].join('|')
    )
      continue
    const height = d.item.height,
      baseline = d.item.transform[5],
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < height * 0.08,
      rise = close.item.transform[5] - baseline,
      enclosure = entries.slice(Math.max(0, at - 25), at - 1),
      opening = enclosure.findLastIndex(
        ({ item, owner }) =>
          item.str === '\u0012' &&
          owner?.sourceOnly &&
          owner.preserve === 'formula' &&
          item.fontName === close.item.fontName &&
          near(item.transform[5], close.item.transform[5])
      ),
      open = enclosure[opening],
      integral = enclosure[opening - 2],
      limit = enclosure[opening - 1]
    if (
      !open ||
      integral?.owner?.source !== '∫' ||
      !integral.owner.sourceOnly ||
      integral.owner.preserve !== 'formula' ||
      integral.item.fontName !== close.item.fontName ||
      !near(integral.item.transform[5], close.item.transform[5]) ||
      open.item.transform[4] - right(integral.item) <= 0 ||
      open.item.transform[4] - right(integral.item) >= height ||
      !limit ||
      !/^[A-Z]$/u.test(limit.item.str) ||
      limit.item.height >= height * 0.8 ||
      limit.item.transform[5] >= baseline - height * 0.7 ||
      ![close, d, variable, comma, number].every(({ item }) => nativeHorizontalSourceItem(item)) ||
      ![variable, comma, number].every(
        ({ item }) => near(item.transform[5], baseline) && near(item.height, height)
      ) ||
      d.item.fontName !== comma.item.fontName ||
      variable.item.fontName === d.item.fontName ||
      !near(right(d.item), variable.item.transform[4]) ||
      !near(right(variable.item), comma.item.transform[4]) ||
      number.item.transform[4] - right(comma.item) < height * 5 ||
      rise < height * 1.3 ||
      rise > height * 1.5 ||
      d.item.transform[4] - right(close.item) < 0 ||
      d.item.transform[4] - right(close.item) > height * 0.25
    )
      continue
    owner.sourceOnly = true
    owner.preserve = 'formula'
  }
  // The second row of a native summation limit can contain an English parity
  // word. Its exact stack belongs to the protected sum rather than body prose.
  for (let at = 0; at + 6 < entries.length; at++) {
    const packet = entries.slice(at, at + 7),
      [upper, sum, variable, equal, lower, index, parity] = packet.map(({ item }) => item),
      label = packet[5].owner
    if (
      sum.str !== '∑︁' ||
      !/^(?:∞|[a-z𝑎-𝑧])$/u.test(upper.str) ||
      !/^[a-zℓ]$/u.test(variable.str) ||
      equal.str !== '=' ||
      !/^\d{1,2}$/u.test(lower.str) ||
      index.str !== variable.str ||
      !/^(?:odd|even)$/u.test(parity.str) ||
      label?.source !== index.str + ' ' + parity.str ||
      label.sourceOnly ||
      label.preserve ||
      label.figure ||
      label.referenceBoundary ||
      label.fragments.length !== 1 ||
      label.items.length !== 2 ||
      !packet.slice(0, 5).every(({ owner }) => owner?.sourceOnly && owner.preserve === 'formula') ||
      !packet.slice(5).every(({ key, owner }) => owner === label && label.items.includes(key)) ||
      [upper, variable, equal, lower, index, parity].some(
        (item) => !nativeHorizontalSourceItem(item)
      ) ||
      sum.width !== 0 ||
      !sum.fontName ||
      sum.dir !== 'ltr' ||
      sum.fontVertical !== false ||
      sum.transform.length !== 6 ||
      !sum.transform.every(Number.isFinite) ||
      sum.height <= 0 ||
      sum.transform[0] !== sum.height ||
      sum.transform[3] !== sum.height ||
      sum.transform[1] !== 0 ||
      sum.transform[2] !== 0
    )
      continue
    const em = sum.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      close = (a: number, b: number, n = 0.06): boolean => Math.abs(a - b) < em * n
    if (
      index.fontName !== variable.fontName ||
      index.fontName === parity.fontName ||
      ![upper, variable, equal, lower, index, parity].every((item) =>
        close(item.height, em * 0.733)
      ) ||
      !close(y(upper) - y(sum), em * 0.2) ||
      !close(y(sum) - y(variable), em * 2.2) ||
      ![equal, lower].every((item) => close(y(item), y(variable))) ||
      !close(y(variable) - y(index), em * 0.625) ||
      !close(y(index), y(parity)) ||
      !close(x(sum), x(variable)) ||
      !close((x(variable) + right(lower)) / 2, (x(upper) + right(upper)) / 2, 0.12) ||
      !close((x(variable) + right(lower)) / 2, (x(index) + right(parity)) / 2, 0.1) ||
      !close(x(parity) - right(index), em * 0.18)
    )
      continue
    label.sourceOnly = true
    label.preserve = 'formula'
  }
  // Legacy root glyphs can leave a trace operator and lowered word indices
  // in separate owners. Keep them native only inside a closed numbered display.
  for (let at = 3; at + 14 < entries.length; at++) {
    if (entries[at].item.str !== '\u0010') continue
    const packet = entries.slice(at, at + 15)
    const [
      open,
      trace,
      nested,
      leftRoot,
      a,
      left,
      b,
      middle,
      rightRoot,
      c,
      right,
      close,
      power,
      stop,
      number
    ] = packet.map(({ item }) => item)
    const assignment = entries[at - 1],
      em = trace.height,
      y = trace.transform[5]
    const fit = (first: number, second: number, tolerance = 0.05): boolean =>
      Math.abs(first - second) < em * tolerance
    if (
      assignment.item.str !== '=' ||
      assignment.owner?.preserve !== 'formula' ||
      !assignment.owner.sourceOnly ||
      packet[14].owner?.preserve !== 'formula' ||
      !packet[14].owner.sourceOnly ||
      trace.str !== 'Tr' ||
      trace.fontName === open.fontName ||
      a.fontName === trace.fontName ||
      nested.str !== 'hq' ||
      leftRoot.str !== 'p' ||
      rightRoot.str !== leftRoot.str ||
      close.str !== 'i\u0011' ||
      power.str !== '2' ||
      stop.str !== '.' ||
      !/^\([1-9]\d{0,2}\)$/u.test(number.str) ||
      !/^\p{Script=Greek}$/u.test(a.str) ||
      [b, c].some((item) => item.str !== a.str || item.fontName !== a.fontName) ||
      !/^[a-z]{3,12}$/u.test(left.str) ||
      !/^[a-z]{3,12}$/u.test(middle.str) ||
      left.str !== right.str ||
      left.str === middle.str ||
      ![assignment.item, ...packet.map(({ item }) => item)].every(nativeHorizontalSourceItem) ||
      ![assignment.item, a, b, c, stop, number].every((item) => fit(item.transform[5], y)) ||
      ![open, nested, close].every(
        (item) =>
          item.fontName === leftRoot.fontName &&
          fit(item.height, em) &&
          fit(item.transform[5] - y, em * 1.11)
      ) ||
      ![leftRoot, rightRoot].every(
        (item) =>
          item.fontName === open.fontName &&
          fit(item.height, em) &&
          fit(item.transform[5] - y, em * 0.67)
      ) ||
      ![left, middle, right].every(
        (item, k) =>
          item.fontName === trace.fontName &&
          fit(item.height, em * 0.78) &&
          fit(y - item.transform[5], em * 0.22) &&
          fit(item.transform[4] - [a, b, c][k].transform[4] - [a, b, c][k].width, 0)
      ) ||
      !fit(power.height, left.height) ||
      !fit(power.transform[5] - y, em * 0.86) ||
      !packet.slice(0, -1).every(({ item }, index) => {
        const previous = (index ? packet[index - 1] : assignment).item
        const gap = item.transform[4] - previous.transform[4] - previous.width
        return gap >= -em * 0.05 && gap < em * 0.4
      }) ||
      number.transform[4] - stop.transform[4] - stop.width < em * 0.5 ||
      number.transform[4] - stop.transform[4] - stop.width > em * 4
    )
      continue
    const keys = new Set(packet.map(({ key }) => key))
    for (const owner of new Set(packet.map(({ owner }) => owner))) {
      if (
        owner &&
        !owner.sourceOnly &&
        !owner.preserve &&
        !owner.figure &&
        !owner.referenceBoundary &&
        owner.fragments.length === 1 &&
        owner.items.every((key) => keys.has(key)) &&
        owner.source.replace(/\s/gu, '') === owner.originalStrings.join('').replace(/\s/gu, '')
      )
        Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
    }
  }

  // A feature display can leave its lowered word labels in an eligible owner.
  // Prove both statistical terms against the numbered prose and native rails.
  for (let at = 1; at + 8 < entries.length; at++) {
    const assignment = /^([A-Z])([1-9]\d?) = *(Var\()?$/.exec(entries[at].item.str)
    if (!assignment) continue
    const variance = !!assignment[3],
      packet = entries.slice(at, at + (variance ? 10 : 9)),
      items = packet.map(({ item }) => item),
      [start, , , , minus] = items,
      end = items.at(-1)!,
      body = entries[at - 1].owner,
      head = entries[at].owner,
      tailStart = variance ? 2 : 3,
      tail = packet[tailStart].owner
    if (
      items.length !== (variance ? 10 : 9) ||
      !body?.source.startsWith(assignment[2] + '. ') ||
      !body.source.endsWith(':') ||
      !head?.sourceOnly ||
      head.preserve !== 'formula' ||
      !tail ||
      tail.sourceOnly ||
      tail.preserve ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      end.str !== '.' ||
      minus.str !== '−' ||
      packet.some(
        ({ item, key, owner }, index) =>
          owner !== (index < tailStart ? head : tail) ||
          !nativeHorizontalSourceItem(item) ||
          owner.originalStrings[owner.items.indexOf(key)] !== item.str ||
          owner.figure ||
          owner.referenceBoundary
      ) ||
      head.items.length !== tailStart ||
      tail.items.length !== packet.length - tailStart
    )
      continue

    const em = start.height,
      y = start.transform[5],
      near = (a: number, b: number, tolerance = 0.05): boolean => Math.abs(a - b) < em * tolerance,
      sameBaseline = (item: PdfLayoutTextItem): boolean =>
        near(item.height, em) && near(item.transform[5], y),
      gap = (left: PdfLayoutTextItem, right: PdfLayoutTextItem): number =>
        right.transform[4] - left.transform[4] - left.width,
      firstBase = items[variance ? 1 : 2],
      secondBase = items[6],
      firstLabel = items[tailStart],
      secondLabel = items[7],
      pitch = entries[at - 1].item.transform[5] - y
    if (
      !/^[\p{Script=Greek}]$/u.test(firstBase.str) ||
      firstBase.str !== secondBase.str ||
      firstBase.fontName !== secondBase.fontName ||
      ![firstBase, secondBase, minus, end].every(sameBaseline) ||
      pitch < em * 1.5 ||
      pitch > em * 2.4 ||
      Math.abs(start.transform[4] + end.transform[4] + end.width - page.width) > em * 3 ||
      firstLabel.str === secondLabel.str ||
      firstLabel.fontName !== secondLabel.fontName ||
      !near(firstLabel.height, secondLabel.height) ||
      !near(firstLabel.transform[5], secondLabel.transform[5]) ||
      ![
        [firstBase, firstLabel],
        [secondBase, secondLabel]
      ].every(
        ([base, label]) =>
          /^[a-z]{2,12}$/u.test(label.str) &&
          label.fontName !== base.fontName &&
          label.height > em * 0.6 &&
          label.height < em * 0.8 &&
          y - label.transform[5] > em * 0.09 &&
          y - label.transform[5] < em * 0.25 &&
          near(gap(base, label), 0)
      ) ||
      !near(gap(items[items.length - 2], end), 0, 0.12)
    )
      continue
    if (variance) {
      const close = [items[3], items[8]]
      if (
        items[5].str !== 'Var(' ||
        items[5].fontName !== start.fontName ||
        !sameBaseline(items[5]) ||
        !close.every((part) => part.str === ')' && sameBaseline(part)) ||
        !near(gap(firstLabel, close[0]), 0, 0.12) ||
        !near(gap(secondLabel, close[1]), 0, 0.12)
      )
        continue
    } else if (
      ![items[1], items[5]].every(
        (bar, index) =>
          bar.str === '¯' &&
          bar.fontName === start.fontName &&
          near(bar.height, em) &&
          bar.transform[5] - y > em * 0.2 &&
          bar.transform[5] - y < em * 0.35 &&
          near(bar.transform[4] - [firstBase, secondBase][index].transform[4], em * 0.13)
      )
    )
      continue
    Object.assign(tail, { sourceOnly: true, preserve: 'formula' })
  }

  // A pair of displayed unions can leave the upper limits and indexed sets
  // outside their operator's protected owner after native line grouping.
  for (let at = 0; at + 21 < entries.length; at++) {
    const pair = entries.slice(at, at + 22)
    if (
      pair[1].item.str !== '⋃' ||
      pair[12].item.str !== '⋃' ||
      pair.some(
        ({ item, key, owner }) =>
          !nativeHorizontalSourceItem(item) ||
          !owner ||
          owner.figure ||
          owner.referenceBoundary ||
          owner.originalStrings[owner.items.indexOf(key)] !== item.str
      )
    )
      continue
    const left = (item: PdfLayoutTextItem): number => item.transform[4],
      right = (item: PdfLayoutTextItem): number => left(item) + item.width,
      base = (item: PdfLayoutTextItem): number => item.transform[5],
      center = (item: PdfLayoutTextItem): number => (left(item) + right(item)) / 2
    const selected = new Set(pair.map(({ key }) => key))
    const owners = [...new Set(pair.map(({ owner }) => owner))]
    if (
      owners.some(
        (owner) =>
          owner.items.some((key) => !selected.has(key)) ||
          owner.fragments.length !== 1 ||
          (owner.preserve && owner.preserve !== 'formula' && owner.preserve !== 'literal')
      )
    )
      continue
    const record = (offset: number, label: 'int' | 'ext'): boolean => {
      const items = pair.slice(offset, offset + 11),
        [upper, union, index, lower, from, marker, sub, equal, to, endMarker, comma] = items.map(
          ({ item }) => item
        ),
        h = from.height,
        near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.05,
        gap = (prior: PdfLayoutTextItem, next: PdfLayoutTextItem): number =>
          left(next) - right(prior),
        sameRow = [from, equal, to, comma],
        small = [upper, index, lower, marker, sub, endMarker]
      return (
        upper.str === 'r' &&
        index.str === 'd' &&
        lower.str === '=2' &&
        from.str === 'V' &&
        marker.str === label &&
        sub.str === index.str &&
        equal.str === '=' &&
        to.str === from.str &&
        endMarker.str === marker.str &&
        comma.str === ',' &&
        [2, 3].every((i) => items[i].owner.sourceOnly && items[i].owner.preserve === 'formula') &&
        from.fontName === to.fontName &&
        small.every((item) => near(item.height, h * 0.7)) &&
        [upper, index, marker, sub, endMarker].every((item) => item.fontName === index.fontName) &&
        sameRow.every((item) => near(item.height, h) && near(base(item), base(from))) &&
        near(union.height, h) &&
        near(base(union) - base(from), h * 0.95) &&
        near(base(upper) - base(union), h * 0.3) &&
        near(base(index) - base(from), -h * 1.2) &&
        near(base(index), base(lower)) &&
        near(gap(index, lower), 0) &&
        near(center(upper), center(union)) &&
        near((left(index) + right(lower)) / 2, center(union)) &&
        near(gap(union, from), h * 0.32) &&
        near(base(marker) - base(from), h * 0.42) &&
        near(base(endMarker), base(marker)) &&
        near(base(sub) - base(from), -h * 0.24) &&
        near(gap(from, sub), 0) &&
        gap(from, marker) >= 0 &&
        gap(from, marker) < h * 0.3 &&
        near(gap(from, marker), gap(to, endMarker))
      )
    }
    if (
      record(0, 'int') &&
      record(11, 'ext') &&
      pair[1].item.fontName === pair[12].item.fontName &&
      pair[4].item.fontName === pair[15].item.fontName &&
      pair[4].item.transform[5] === pair[15].item.transform[5] &&
      right(pair[10].item) < left(pair[12].item)
    )
      for (const owner of owners)
        if (!owner.sourceOnly && !owner.preserve)
          Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // The paired fractional powers can be separate owners inside an otherwise
  // protected sum of radicals. Verify both whole owners and their native geometry.
  for (let at = 0; at + 23 < entries.length; at++) {
    const packet = entries.slice(at, at + 24)
    if (packet[4].item.str !== '√' || packet[15].item.str !== '√') continue
    const items = packet.map(({ item }) => item)
    const text = items.map(({ str }) => str)
    const [first, second, shared] = [text[3], text[14], text[5]]
    if (
      !/^[a-z]$/u.test(first) ||
      !/^[a-z]$/u.test(second) ||
      !/^[a-z]$/u.test(shared) ||
      new Set([first, second, shared]).size !== 3 ||
      !text.every(
        (str, index) =>
          str ===
          [
            first + second,
            '=',
            '|',
            first,
            '√',
            shared,
            '2',
            '−',
            first,
            '2',
            '4',
            '|',
            '+',
            '|',
            second,
            '√',
            shared,
            '2',
            '−',
            second,
            '2',
            '4',
            '|',
            '.'
          ][index]
      ) ||
      packet.some(
        ({ item, owner, key }, index) =>
          !owner ||
          owner.figure ||
          owner.referenceBoundary ||
          !nativeHorizontalSourceItem(item) ||
          owner.originalStrings[owner.items.indexOf(key)] !== item.str ||
          (![8, 9, 19, 20].includes(index) &&
            (!owner.sourceOnly || !['formula', 'literal'].includes(owner.preserve ?? '')))
      )
    )
      continue
    const [firstOwner, secondOwner] = [packet[8].owner, packet[19].owner]
    if (
      ![firstOwner, secondOwner].every((owner, n) => {
        const offset = n ? 19 : 8
        return (
          owner === packet[offset + 1].owner &&
          !owner.sourceOnly &&
          !owner.preserve &&
          owner.fragments.length === 1 &&
          owner.items.length === 2 &&
          owner.items[0] === packet[offset].key &&
          owner.items[1] === packet[offset + 1].key &&
          owner.source === text[offset] + '2'
        )
      })
    )
      continue
    const em = items[1].height,
      y = items[1].transform[5],
      x = (i: number): number => items[i].transform[4],
      end = (i: number): number => x(i) + items[i].width,
      dy = (i: number): number => items[i].transform[5] - y,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.075
    const term = (offset: number): boolean => {
      const [root, base, power, minus, numerator, exponent, denominator, close] = Array.from(
        { length: 8 },
        (_, i) => offset + i
      )
      return (
        near(dy(root), em * 1.62) &&
        near(x(base) - end(root), 0) &&
        near(dy(base), 0) &&
        near(dy(minus), 0) &&
        near(dy(close), 0) &&
        near(dy(power), em * 0.29) &&
        near(dy(numerator), em * 0.68) &&
        near(dy(exponent) - dy(numerator), dy(power)) &&
        near(dy(denominator), -dy(numerator)) &&
        near(items[root].height, em) &&
        near(items[denominator].height, em) &&
        near(items[power].height, em * 0.7) &&
        near(items[exponent].height, items[power].height) &&
        near(x(power) - end(base), 0) &&
        near(x(exponent) - end(numerator), 0) &&
        Math.abs(x(denominator) + end(denominator) - x(numerator) - end(exponent)) < em * 0.4 &&
        x(numerator) > end(minus) &&
        x(close) > end(exponent) &&
        items[numerator].fontName === items[base].fontName &&
        items[power].fontName === items[exponent].fontName
      )
    }
    if (
      term(4) &&
      term(15) &&
      items[4].fontName === items[15].fontName &&
      items[8].fontName === items[19].fontName &&
      near(dy(12), 0) &&
      end(11) < x(12) &&
      end(12) < x(13)
    )
      for (const owner of [firstOwner, secondOwner])
        Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
  // A second argument beside a stacked fraction is part of the same native display.
  for (let at = 0; at + 7 < entries.length; at++) {
    const [open, numerator, denominator, minus, one, argument, close, relation] = entries.slice(
      at,
      at + 8
    )
    if (
      open.item.str !== '(' ||
      close.item.str !== ')' ||
      relation.item.str !== '=' ||
      minus.item.str !== '−' ||
      one.item.str !== '1' ||
      !/^[a-z]$/u.test(numerator.item.str) ||
      numerator.item.str !== denominator.item.str ||
      argument.item.str !== ', ' + numerator.item.str ||
      ![open, numerator, denominator, minus, one, argument, close, relation].every(({ item }) =>
        nativeHorizontalSourceItem(item)
      ) ||
      ![open, denominator, minus, one, close, relation].every(
        ({ owner }) => owner?.sourceOnly && owner.preserve === 'formula'
      ) ||
      !argument.owner ||
      argument.owner.sourceOnly ||
      argument.owner.preserve ||
      argument.owner.figure ||
      argument.owner.referenceBoundary ||
      argument.owner.items.length !== 1 ||
      argument.owner.fragments.length !== 1 ||
      argument.owner.source !== argument.item.str
    )
      continue
    const {
      height: h,
      transform: [, , , , x, y]
    } = argument.item
    const left = ({ item }: (typeof entries)[number]): number => item.transform[4]
    const right = (entry: (typeof entries)[number]): number => left(entry) + entry.item.width
    const rise = ({ item }: (typeof entries)[number]): number => item.transform[5] - y
    if (
      open.item.fontName === close.item.fontName &&
      open.item.fontName !== argument.item.fontName &&
      numerator.item.fontName === argument.item.fontName &&
      denominator.item.fontName === argument.item.fontName &&
      [open, close, numerator, denominator, minus, one, relation].every(
        ({ item }) => Math.abs(item.height - h) < h * 0.05
      ) &&
      rise(open) > h * 1.35 &&
      rise(open) < h * 1.5 &&
      Math.abs(rise(open) - rise(close)) < h * 0.05 &&
      [denominator, minus, one].every(
        (entry) => Math.abs(rise(entry) - rise(denominator)) < h * 0.05
      ) &&
      rise(numerator) > h * 0.6 &&
      rise(numerator) < h * 0.75 &&
      Math.abs(rise(numerator) + rise(denominator)) < h * 0.05 &&
      Math.abs(rise(relation)) < h * 0.05 &&
      Math.abs(left(numerator) + right(numerator) - left(denominator) - right(one)) < h * 0.1 &&
      left(denominator) >= right(open) &&
      x - right(one) >= 0 &&
      x - right(one) < h * 0.2 &&
      left(close) - right(argument) >= 0 &&
      left(close) - right(argument) < h * 0.2 &&
      left(relation) - right(close) >= 0 &&
      left(relation) - right(close) < h * 0.45
    )
      Object.assign(argument.owner, { sourceOnly: true, preserve: 'formula' })
  }
  // The two complete Symbol brace stacks enclose the shuffled native equation runs.
  for (const anchor of entries) {
    if (!nativeDisplayNumber(anchor.item.str) || !anchor.item.hasEOL || !anchor.owner) continue
    const h = anchor.item.height
    const [, , , , right, baseline] = anchor.item.transform
    const at = entries.indexOf(anchor)
    let start = at
    while (start > 0 && at - start < 72) {
      const item = entries[start - 1].item
      if (
        item.transform[4] + item.width > right ||
        Math.abs(item.transform[5] - baseline) > h * 1.35 ||
        !/^[\p{L}\p{N}\p{M}\p{Sm}\p{P}\uF8F1-\uF8FE ]{1,8}$/u.test(item.str)
      )
        break
      start--
    }
    const packet = entries.slice(start, at + 1)
    // A complete owner can also contain a numbered equation inside two tall braces.
    const inner = packet.slice(0, -1)
    const openings = inner.filter(({ item }) => item.str === '{')
    const closings = inner.filter(({ item }) => item.str === '}')
    if (
      !anchor.owner.sourceOnly &&
      !anchor.owner.preserve &&
      !anchor.owner.figure &&
      !anchor.owner.referenceBoundary &&
      anchor.owner.fragments.length === 1 &&
      anchor.owner.items.length === packet.length &&
      packet.every(
        ({ item, key, owner }) =>
          owner === anchor.owner &&
          nativeHorizontalSourceItem(item) &&
          owner.originalStrings[owner.items.indexOf(key)] === item.str
      ) &&
      openings.length === 1 &&
      closings.length === 1
    ) {
      const open = openings[0].item
      const close = closings[0].item
      if (
        open.fontName === close.fontName &&
        open.height > h * 1.6 &&
        Math.abs(open.height - close.height) < h * 0.05 &&
        Math.abs(open.transform[5] - close.transform[5]) < h * 0.05 &&
        Math.abs(open.transform[5] - baseline) < h * 0.15 &&
        close.transform[4] - open.transform[4] > h * 5 &&
        right - close.transform[4] - close.width < h * 2 &&
        inner.some(({ item }) => item.str === '=' && item.transform[4] < open.transform[4]) &&
        inner.every(
          ({ item }) =>
            /^[\p{L}\p{N}\p{M}\p{Sm}\p{P}]{1,2}$/u.test(item.str) ||
            /^(?:cos|sin|tan|log|exp)$/u.test(item.str)
        )
      ) {
        Object.assign(anchor.owner, { sourceOnly: true, preserve: 'formula' })
        continue
      }
    }
    if (!anchor.owner.sourceOnly || anchor.owner.preserve !== 'formula') continue
    const braces = packet.filter(({ item }) => /^[\uF8F1-\uF8F3\uF8FC-\uF8FE]$/u.test(item.str))
    const piece = (char: string): PdfLayoutTextItem | undefined =>
      braces.find(({ item }) => item.str === char)?.item
    const left = ['\uF8F1', '\uF8F2', '\uF8F3'].map(piece)
    const rightBrace = ['\uF8FC', '\uF8FD', '\uF8FE'].map(piece)
    if (
      braces.length !== 6 ||
      !left.every((item) => item !== undefined) ||
      !rightBrace.every((item) => item !== undefined)
    )
      continue
    const top = left[0]
    const aligned = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.06
    const isStack = (stack: PdfLayoutTextItem[]): boolean =>
      stack.every(
        (item, index) =>
          item.fontName === top.fontName &&
          aligned(item.transform[4], stack[0].transform[4]) &&
          aligned(item.width, top.width) &&
          aligned(item.height, top.height) &&
          (!index ||
            (stack[index - 1].transform[5] - item.transform[5] > h * 0.65 &&
              stack[index - 1].transform[5] - item.transform[5] < h))
      )
    const keys = new Set(packet.map(({ key }) => key))
    const whole = new Set(packet.map(({ owner }) => owner))
    if (
      !isStack(left) ||
      !isStack(rightBrace) ||
      left.some((item, index) => !aligned(item.transform[5], rightBrace[index].transform[5])) ||
      rightBrace[0].transform[4] - top.transform[4] < h * 8 ||
      !packet.some(({ item }) => item.str === '=' && item.transform[4] < top.transform[4]) ||
      packet.filter(
        ({ item }) =>
          item.str === '∑' &&
          item.fontName === top.fontName &&
          item.transform[4] > top.transform[4] &&
          item.transform[4] < rightBrace[0].transform[4]
      ).length !== 2 ||
      packet.some(
        ({ item, key, owner }) =>
          !nativeHorizontalSourceItem(item) ||
          !owner ||
          owner.originalStrings[owner.items.indexOf(key)] !== item.str
      ) ||
      [...whole].some(
        (owner) =>
          owner.figure ||
          owner.referenceBoundary ||
          (owner.preserve && owner.preserve !== 'formula' && owner.preserve !== 'literal') ||
          owner.items.some((key) => !keys.has(key))
      )
    )
      continue
    for (const owner of whole)
      if (!owner.sourceOnly && !owner.preserve)
        Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }

  // A legacy extension font can decode an infimum fence as two letters.
  // Require an intact numbered formula inside before retaining its three owners.
  for (const [at, operator] of entries.entries()) {
    const before = entries[at - 1]
    const opening = entries[at + 1]
    if (
      operator.item.str !== '= inf' ||
      opening?.item.str !== 'n' ||
      !before?.owner?.sourceOnly ||
      before.owner.preserve !== 'formula'
    )
      continue
    const fence = opening.item,
      end = entries.slice(at + 2, at + 66).findIndex(({ item }) => item.str === 'o')
    if (end < 4) continue
    const closingAt = at + 2 + end
    const closing = entries[closingAt]
    const tag = entries[closingAt + 1]
    const body = entries.slice(at + 2, closingAt)
    const h = operator.item.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const baseline = y(operator.item)
    const near = (a: number, b: number, tolerance = 0.05): boolean =>
      Math.abs(a - b) < h * tolerance
    const editable = [operator, opening, closing]
    if (
      !tag ||
      !/^\([1-9]\d{0,2}(?:\.[1-9]\d{0,2})?\)$/u.test(tag.item.str) ||
      !tag.item.hasEOL ||
      !tag.owner?.sourceOnly ||
      tag.owner.preserve !== 'formula' ||
      ![before, ...editable, ...body, tag].every(({ item }) => nativeHorizontalSourceItem(item)) ||
      tag.item.fontName !== operator.item.fontName ||
      !near(baseline, y(tag.item)) ||
      x(operator.item) - right(tag.item) < h * 6 ||
      !near(y(fence) - baseline, h * 1.1, 0.1) ||
      x(fence) - right(operator.item) < 0 ||
      !near(x(fence), right(operator.item), 0.35) ||
      y(before.item) - baseline < -h * 0.3 ||
      x(operator.item) - right(before.item) < 0 ||
      !near(x(operator.item), right(before.item), 0.5) ||
      x(closing.item) - x(fence) < h * 4 ||
      ![fence, closing.item].every(
        (item) =>
          item.fontName === fence.fontName &&
          item.fontName !== operator.item.fontName &&
          item.fontAscent! >= 0 &&
          item.fontAscent! < 0.05 &&
          item.fontDescent! > -0.63 &&
          item.fontDescent! < -0.57 &&
          near(item.height, h) &&
          near(item.width, (h * 2) / 3) &&
          near(y(item), y(fence))
      ) ||
      !near(x(body[0].item), right(fence)) ||
      !near(right(body.at(-1)!.item), x(closing.item)) ||
      !body.every(
        ({ item, owner }) =>
          owner?.sourceOnly &&
          (owner.preserve === 'formula' || owner.preserve === 'literal') &&
          x(item) >= right(fence) - h * 0.01 &&
          right(item) <= x(closing.item) + h * 0.01 &&
          near(y(item), baseline, 1.15)
      ) ||
      !editable.every(
        ({ item, key, owner }) =>
          owner &&
          !owner.sourceOnly &&
          !owner.preserve &&
          !owner.figure &&
          !owner.referenceBoundary &&
          owner.fragments.length === 1 &&
          owner.items.length === 1 &&
          owner.items[0] === key &&
          owner.source === item.str &&
          owner.originalStrings[0] === item.str
      )
    )
      continue
    for (const { owner } of editable)
      Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }

  // A lowered variable belongs to a native minimum or maximum of the same variable.
  for (let index = 1; index + 1 < entries.length; index++) {
    const [operator, lower, operand] = entries.slice(index - 1, index + 2)
    if (
      !/\)\s*:=\s*(?:min|max)$/u.test(operator.item.str) ||
      !/^[a-z]$/u.test(lower.item.str) ||
      !/^[|∣]$/u.test(operand.item.str) ||
      ![operator, lower, operand].every(({ item }) => nativeHorizontalSourceItem(item)) ||
      ![operator, operand].every(
        ({ owner }) => owner?.sourceOnly && owner.preserve === 'formula'
      ) ||
      !lower.owner ||
      lower.owner.sourceOnly ||
      lower.owner.preserve ||
      lower.owner.figure ||
      lower.owner.referenceBoundary ||
      lower.owner.fragments.length !== 1 ||
      lower.owner.items.length !== 1 ||
      lower.owner.source !== lower.item.str ||
      lower.owner.originalStrings[0] !== lower.item.str
    )
      continue
    const h = operator.item.height
    const right = operator.item.transform[4] + operator.item.width
    const baseline = operator.item.transform[5]
    const drop = baseline - lower.item.transform[5]
    const offset = right - lower.item.transform[4] - lower.item.width / 2
    const operandGap = operand.item.transform[4] - right
    const rhs = entries.slice(index + 1, index + 7)
    if (
      lower.item.fontName !== operator.item.fontName &&
      lower.item.height > h * 0.6 &&
      lower.item.height < h * 0.8 &&
      drop > h * 0.55 &&
      drop < h * 0.8 &&
      offset > h * 0.65 &&
      offset < h * 1.1 &&
      operandGap > h * 0.1 &&
      operandGap < h * 0.35 &&
      rhs.length === 6 &&
      rhs.every(
        ({ item, owner }) =>
          owner === operand.owner &&
          Math.abs(item.transform[5] - baseline) < h * 0.05 &&
          Math.abs(item.height - h) < h * 0.05
      ) &&
      /^[|∣][a-z]\([a-z]\)[|∣]$/u.test(rhs.map(({ item }) => item.str).join('')) &&
      rhs[3].item.str === lower.item.str
    )
      Object.assign(lower.owner, { sourceOnly: true, preserve: 'formula' })
  }

  // An absolute-difference congruence can leave its parenthesized modulus in a separate owner.
  for (const [index, suffix] of entries.entries()) {
    if (!/^\(mod \d{1,3}\)$/u.test(suffix.item.str)) continue
    const lead = entries[index - 1]
    const stop = entries[index + 1]
    const owner = suffix.owner
    const math = lead?.owner
    const formula = math?.source.match(/^\|([a-z]) − ([a-z])\| ≡ \1 \+ \2$/u)
    if (
      !formula ||
      lead.item.str !== formula[2] ||
      !math?.sourceOnly ||
      math.preserve !== 'formula' ||
      !stop ||
      stop.item.str !== '.' ||
      !owner ||
      owner !== stop.owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.items.length !== 2 ||
      owner.fragments.length !== 1 ||
      owner.source !== suffix.item.str + '.' ||
      ![lead.item, suffix.item, stop.item].every(nativeHorizontalSourceItem)
    )
      continue
    const em = suffix.item.height
    const [x, y] = suffix.item.transform.slice(4)
    const gap = x - lead.item.transform[4] - lead.item.width
    if (
      gap > em * 0.8 &&
      gap < em * 1.25 &&
      Math.abs(stop.item.transform[4] - x - suffix.item.width) < em * 0.05 &&
      [lead.item, stop.item].every(
        (item) =>
          item.fontName === lead.item.fontName &&
          Math.abs(item.transform[5] - y) < em * 0.05 &&
          Math.abs(item.height - em) < em * 0.05
      ) &&
      lead.item.fontName !== suffix.item.fontName
    )
      Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }

  // A raised sum bound can decode in its own owner. A letter also needs a closed lower limit.
  for (let index = 0; index + 3 < entries.length; index++) {
    const [upper, sum, variable, bound] = entries.slice(index, index + 4)
    const finite = /^[a-z]$/u.test(upper.item.str)
    if (
      (!finite && upper.item.str !== '∞') ||
      sum.item.str !== '∑' ||
      !/^[a-z]$/u.test(variable.item.str) ||
      !/^=(?:\d{1,2})?$/u.test(bound.item.str) ||
      ![upper, sum, variable, bound].every(({ item }) => nativeHorizontalSourceItem(item)) ||
      ![sum, variable, bound].every(
        ({ owner }) => owner?.sourceOnly && owner.preserve === 'formula'
      ) ||
      !upper.owner ||
      upper.owner.sourceOnly ||
      upper.owner.preserve ||
      upper.owner.figure ||
      upper.owner.referenceBoundary ||
      upper.owner.fragments.length !== 1 ||
      upper.owner.items.length !== 1 ||
      upper.owner.source !== upper.item.str ||
      upper.owner.originalStrings[0] !== upper.item.str
    )
      continue
    const h = sum.item.height
    const center = sum.item.transform[4] + sum.item.width / 2
    const baseline = sum.item.transform[5]
    const rise = upper.item.transform[5] - baseline
    const drop = baseline - variable.item.transform[5]
    const lower = entries
      .slice(index + 2, index + 6)
      .filter(({ item }) => Math.abs(item.transform[5] - variable.item.transform[5]) < h * 0.05)
    if (finite) {
      const last = lower.at(-1)?.item
      if (
        !last ||
        upper.item.fontName !== variable.item.fontName ||
        !/^[a-z]=(?:[0-9]{1,2}|[a-z][+]1)$/u.test(lower.map(({ item }) => item.str).join('')) ||
        !lower.every(
          ({ item, owner }) =>
            nativeHorizontalSourceItem(item) &&
            owner?.sourceOnly &&
            owner.preserve === 'formula' &&
            Math.abs(item.height - upper.item.height) < h * 0.05
        ) ||
        Math.abs((variable.item.transform[4] + last.transform[4] + last.width) / 2 - center) >=
          h * 0.06
      )
        continue
    }
    if (!(
      upper.item.fontName !== sum.item.fontName &&
      upper.item.height > h * 0.6 &&
      upper.item.height < h * (finite ? 0.81 : 0.8) &&
      sum.item.width > h * 1.15 &&
      sum.item.width < h * 1.6 &&
      rise > h * 0.25 &&
      rise < h * 0.4 &&
      drop > h * 2 &&
      drop < h * 2.25 &&
      Math.abs(upper.item.transform[4] + upper.item.width / 2 - center) < h * 0.05 &&
      Math.abs(bound.item.transform[5] - variable.item.transform[5]) < h * 0.05 &&
      Math.abs(bound.item.transform[4] - variable.item.transform[4] - variable.item.width) <
        h * 0.1 &&
      Math.abs(bound.item.height - upper.item.height) < h * 0.05 &&
      Math.abs(variable.item.height - upper.item.height) < h * 0.05
    ))
      continue
    Object.assign(upper.owner, { sourceOnly: true, preserve: 'formula' })
    if (finite && lower.length === 4) {
      const term = entries.slice(index + 2 + lower.length, index + 8 + lower.length)
      const [minimum, open, args, subscript, close, stop] = term.map(({ item }) => item)
      const variables = /^([a-z]), ([a-z])$/u.exec(args?.str ?? '')
      const label = term[0]?.owner
      if (
        minimum?.str === 'min' &&
        open?.str === '{' &&
        variables &&
        lower[2].item.str === variables[1] &&
        subscript?.str === variable.item.str &&
        subscript.fontName === variable.item.fontName &&
        close?.str === '}' &&
        stop?.str === '.' &&
        label &&
        !label.sourceOnly &&
        !label.preserve &&
        !label.figure &&
        !label.referenceBoundary &&
        label.fragments.length === 1 &&
        label.items.length === term.length &&
        label.source === 'min{' + args.str + subscript.str + '}.' &&
        term.every(({ item, owner }) => owner === label && nativeHorizontalSourceItem(item))
      ) {
        const baseline = minimum.transform[5]
        const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
        const em = minimum.height
        if (
          minimum.transform[4] - right(sum.item) > h * 0.5 &&
          minimum.transform[4] - right(sum.item) < h * 0.9 &&
          sum.item.transform[5] - baseline > h * 0.9 &&
          sum.item.transform[5] - baseline < h * 1.05 &&
          Math.abs(subscript.height - variable.item.height) < h * 0.05 &&
          baseline - subscript.transform[5] > em * 0.12 &&
          baseline - subscript.transform[5] < em * 0.18 &&
          [open, args, close, stop].every(
            (item) =>
              Math.abs(item.transform[5] - baseline) < h * 0.05 &&
              Math.abs(item.height - em) < h * 0.05
          ) &&
          term
            .slice(1)
            .every(({ item }, at) => Math.abs(item.transform[4] - right(term[at].item)) < h * 0.12)
        )
          Object.assign(label, { sourceOnly: true, preserve: 'formula' })
      }
    }
  }

  // An isolated Greek binder stays with its native display sum. Confirm
  // the centered lower limit and the same variable inside the written summand.
  for (const [index, { item, owner }] of entries.entries()) {
    if (
      !owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.figure ||
      owner.referenceBoundary ||
      owner.fragments.length !== 1 ||
      owner.items.length !== 1 ||
      owner.source !== item.str ||
      owner.originalStrings[0] !== item.str ||
      !/^\p{Script=Greek}$/u.test(item.str.normalize('NFKC')) ||
      !nativeHorizontalSourceItem(item)
    )
      continue
    const before = entries.slice(Math.max(0, index - 24), index)
    const sums = before.filter(({ item: sum, owner: base }) => {
      const em = sum.height,
        drop = sum.transform[5] - item.transform[5],
        offset = item.transform[4] + item.width / 2 - sum.transform[4] - sum.width / 2
      return (
        sum.str === '∑' &&
        base?.sourceOnly &&
        base.preserve === 'formula' &&
        nativeHorizontalSourceItem(sum) &&
        sum.fontName === item.fontName &&
        sum.width > em * 1.15 &&
        sum.width < em * 1.55 &&
        item.height > em * 0.65 &&
        item.height < em * 0.75 &&
        drop > em * 1.2 &&
        drop < em * 1.3 &&
        Math.abs(offset) < em * 0.05
      )
    })
    if (sums.length !== 1) continue
    const sum = sums[0].item
    const em = sum.height
    const operands = entries.slice(entries.indexOf(sums[0]) + 1, index + 24)
    if (
      operands.some(({ item: variable, owner: operand }) => {
        const drop = sum.transform[5] - variable.transform[5]
        return (
          variable !== item &&
          operand?.sourceOnly &&
          operand.preserve === 'formula' &&
          nativeHorizontalSourceItem(variable) &&
          variable.str === item.str &&
          variable.fontName === sum.fontName &&
          variable.transform[4] > sum.transform[4] + sum.width &&
          variable.transform[4] - sum.transform[4] < em * 12 &&
          drop > -em * 0.05 &&
          drop < em * 0.35
        )
      })
    )
      Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }

  // A numbered two-row display can flatten a hat and subscript into a
  // word-like label. Require complete equation owners and two aligned pairs.
  for (const anchor of entries) {
    if (!nativeDisplayNumber(anchor.item.str) || !anchor.item.hasEOL) continue
    if (!anchor.owner?.sourceOnly || anchor.owner.preserve !== 'formula') continue
    const {
      height: h,
      transform: [, , , , right, baseline]
    } = anchor.item
    const at = entries.indexOf(anchor)
    let first = at
    while (first > 0) {
      const {
        height,
        transform: [, , , , x, y]
      } = entries[first - 1].item
      if (x >= right || y < baseline - h * 0.45 || y > baseline + h * 2.2 || height > h * 1.05)
        break
      first--
    }
    const math = entries.slice(first, at)
    if (!math.every((entry) => entry.owner && nativeHorizontalSourceItem(entry.item))) continue
    const keys = new Set(math.map((entry) => entry.key))
    const owners = [...new Set(math.map((entry) => entry.owner))]
    const labels = owners.filter((owner) => !owner.sourceOnly && !owner.preserve)
    if (
      owners.some((owner) =>
        owner.items.some(
          (key, index) =>
            !keys.has(key) ||
            page.items[Number(key.split(':')[1])].str !== owner.originalStrings[index]
        )
      ) ||
      labels.length !== 4 ||
      owners.length !== labels.length * 2
    )
      continue
    const pairs = labels.flatMap((owner) => {
      const parts = math.filter((entry) => entry.owner === owner)
      const [accent, base, script] = parts.slice(-3).map((entry) => entry.item)
      const comma = parts.length === 4 && parts[0].item.str === ','
      if ((!comma && parts.length !== 3) || !accent || !base || !script) return []
      const [, , , , x, y] = base.transform
      const rhs = entries[entries.indexOf(parts.at(-1)!) + 1]
      if (
        accent.str !== 'ˆ' ||
        !/^[A-Z]$/u.test(base.str) ||
        !/^\d$/u.test(script.str) ||
        accent.transform[5] - y < h * 0.1 ||
        accent.transform[5] - y > h * 0.45 ||
        Math.abs(accent.transform[4] - x) > h * 0.3 ||
        Math.abs(base.height - h) > h * 0.05 ||
        script.height < h * 0.5 ||
        script.height > h * 0.85 ||
        y - script.transform[5] < h * 0.08 ||
        y - script.transform[5] > h * 0.4 ||
        Math.abs(script.transform[4] - x - base.width) > h * 0.08 ||
        !rhs?.owner?.sourceOnly ||
        rhs.owner.preserve !== 'formula' ||
        !rhs.item.str.trimStart().startsWith('=') ||
        Math.abs(rhs.item.transform[5] - y) > h * 0.05
      )
        return []
      return [{ owner, x, y, comma, base: base.str, index: script.str, rhs: rhs.owner }]
    })
    if (
      pairs.length !== 4 ||
      new Set(pairs.map((part) => part.index)).size !== 4 ||
      new Set(pairs.map((part) => part.rhs)).size !== 4 ||
      !pairs.every((part) => part.base === pairs[0].base)
    )
      continue
    const [upperLeft, upperRight, lowerLeft, lowerRight] = pairs.toSorted((a, b) =>
      Math.abs(a.y - b.y) < h * 0.05 ? a.x - b.x : b.y - a.y
    )
    if (
      !upperLeft.comma &&
      upperRight.comma &&
      !lowerLeft.comma &&
      lowerRight.comma &&
      Math.abs(upperLeft.y - upperRight.y) < h * 0.05 &&
      Math.abs(lowerLeft.y - baseline) < h * 0.05 &&
      Math.abs(lowerRight.y - baseline) < h * 0.05 &&
      Math.abs(upperLeft.x - lowerLeft.x) < h * 0.1 &&
      Math.abs(upperRight.x - lowerRight.x) < h * 0.1 &&
      upperLeft.y - lowerLeft.y > h * 1.3 &&
      upperRight.x - upperLeft.x > h * 3
    )
      for (const { owner } of pairs) Object.assign(owner, { sourceOnly: true, preserve: 'formula' })
  }
}
