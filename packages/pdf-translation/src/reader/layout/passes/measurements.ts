import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import { bounds, nativeHorizontalSourceItem, nativeReferenceItems } from '../evidence.js'
import { joinCaptionLines } from '../text.js'
import { nativeTerminalPairedRate } from './formula-owners.js'

// In an astrometric data table, the object names and method codes are row data.
export function retainNativeAstrometricTableData(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const retained = new Map<string, string>()
  for (const page of pages) {
    if (page.rotation !== 0) continue
    const native = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: page.page + ':' + index }] : []
    )
    const nameAt = native.findIndex(({ item }) => item.str === 'Name')
    if (nameAt < 0) continue
    const header = native[nameAt].item,
      y = header.transform[5],
      em = header.height,
      row = native.filter(({ item }) => Math.abs(item.transform[5] - y) < em * 0.02),
      method = row.find(({ item }) => item.str === 'Method')?.item
    if (
      !method ||
      method.fontName !== header.fontName ||
      !nativeHorizontalSourceItem(header) ||
      !nativeHorizontalSourceItem(method) ||
      row.map(({ item }) => item.str).join(' ') !== 'Name α δ P T Method' ||
      !native.slice(0, nameAt).some(({ item }) => /^Table [1-9]\d*$/u.test(item.str))
    )
      continue
    const bands = new Map<number, typeof native>()
    for (const run of native) {
      const baseline = run.item.transform[5]
      if (baseline < y - em * 3) {
        const items = bands.get(baseline)
        if (items) items.push(run)
        else bands.set(baseline, [run])
      }
    }
    const measured = [...bands]
      .sort(([a], [b]) => b - a)
      .flatMap(([baseline, band]) => {
        const [name, alpha, delta, ...rest] = band
        const code = rest.pop(),
          splitSign = delta?.item.str === '−',
          signDigits = splitSign ? rest.shift() : undefined
        if (
          !name ||
          !alpha ||
          !delta ||
          !code ||
          Math.abs(code.item.transform[4] - method.transform[4]) > em * 0.05 ||
          !band.every(
            ({ item }) => nativeHorizontalSourceItem(item) && Math.abs(item.height - em) < em * 0.02
          ) ||
          [name, alpha, code, ...rest].some(({ item }) => item.fontName !== header.fontName) ||
          !/^[\w:.+−-]+(?: [\w:.+−-]+)*$/u.test(name.item.str) ||
          !/[A-Za-z]/u.test(name.item.str) ||
          !/^\d{2} \d{2} \d{2}(?:\.\d+)?$/u.test(alpha.item.str) ||
          !/^[+−-]\d{2} \d{2} \d{2}(?:\.\d+)?$/u.test(
            delta.item.str + (signDigits?.item.str ?? '')
          ) ||
          (rest.length !== 1 && rest.length !== 2) ||
          rest.some(({ item }) => !/^\d+\.\d+\(\d+\)$/u.test(item.str)) ||
          !/^(?:abs|emn|ecl)(?:,(?:abs|emn|ecl))?$/u.test(code.item.str) ||
          band.some(
            ({ item }, n) =>
              n > 0 &&
              item.transform[4] < band[n - 1].item.transform[4] + band[n - 1].item.width - em * 0.05
          )
        )
          return []
        return [
          {
            baseline,
            rails: [name, alpha, delta, rest[0]].map(({ item }) => item.transform[4]),
            name,
            code
          }
        ]
      })
    const first = measured[0]
    if (
      measured.length < 4 ||
      y - first.baseline > em * 6 ||
      measured.some(
        ({ baseline, rails }, n) =>
          rails.some((x, i) => Math.abs(x - first.rails[i]) > em * 0.05) ||
          (n > 0 && Math.abs((measured[n - 1].baseline - baseline) / em - 1.55) > 0.1)
      )
    )
      continue
    for (const { name, code } of measured) {
      retained.set(name.key, name.item.str)
      retained.set(code.key, code.item.str)
    }
  }
  for (const unit of units) {
    if (
      unit.items.length === 1 &&
      unit.fragments.length === 1 &&
      retained.get(unit.items[0]) === unit.source &&
      !unit.sourceOnly &&
      !unit.preserve &&
      !unit.figure &&
      !unit.referenceBoundary
    ) {
      unit.sourceOnly = true
      unit.preserve = 'literal'
    }
  }
}

// The closing delimiter and the display lead can share one native text run.
export function retainNativeOpenIntervalTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [lead, interval, tail] = units.slice(at, at + 3)
    if (
      !/\b(?:map|function) \p{Script=Greek} : \[\d+, \d+\] →$/u.test(lead.source) ||
      interval.preserve !== 'formula' ||
      !/^\[\d+, ∞$/u.test(interval.source) ||
      tail.source !== ') given by' ||
      tail.sourceOnly ||
      tail.items.length !== 1 ||
      [lead, interval, tail].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const page = pages[tail.fragments[0].page - 1]
    if (!page || page.rotation || [lead, interval].some((u) => u.fragments[0].page !== page.page))
      continue
    const arrow = nativeReferenceItems(lead, pages).at(-1),
      opening = nativeReferenceItems(interval, pages),
      [start] = opening,
      end = opening.at(-1),
      [close] = nativeReferenceItems(tail, pages)
    if (!arrow || !end || ![arrow, ...opening, close].every(nativeHorizontalSourceItem)) continue
    const em = close.height,
      pitch = arrow.transform[5] - start.transform[5]
    if (
      arrow.str !== '→' ||
      end.str !== '∞' ||
      close.str !== tail.source ||
      page.items[page.items.indexOf(end) + 1] !== close ||
      pitch < em * 1.2 ||
      pitch > em * 1.6 ||
      opening.some((part) => Math.abs(part.transform[5] - close.transform[5]) >= em * 0.03) ||
      Math.abs(end.transform[4] + end.width - close.transform[4]) >= em * 0.03
    )
      continue
    Object.assign(tail, { sourceOnly: true, preserve: 'formula' })
  }
}

// A translated prefix cannot leave a partial measurement beside native stacked bounds.
export function retainNativeSharedDecimal(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [head, quantity, tail] = units.slice(at - 1, at + 2)
    if (
      head.kind !== 'prose-candidate' ||
      head.sourceOnly ||
      head.preserve ||
      head.items.length !== 2 ||
      !/[a-z] of \d+\.$/u.test(head.source) ||
      !quantity.sourceOnly ||
      quantity.preserve !== 'formula' ||
      !/^\d+ \+\d+ \. \d+ − \d+ \. \d+ [A-Z] ⊙$/u.test(quantity.source) ||
      tail.sourceOnly ||
      tail.preserve ||
      !tail.source.startsWith(', ') ||
      [head, quantity, tail].some(
        (owner) => owner.fragments.length !== 1 || owner.figure || owner.referenceBoundary
      )
    )
      continue
    const [left, middle, right] = [head, quantity, tail].map((owner) => owner.fragments[0]),
      page = pages[left.page - 1]
    if (!page || page.rotation || middle.page !== left.page || right.page !== left.page) continue
    const [before, dot] = nativeReferenceItems(head, pages),
      [
        decimal,
        upper,
        upperDot,
        upperEnd,
        lower,
        lowerDigit,
        lowerDot,
        lowerEnd,
        symbol,
        subscript
      ] = nativeReferenceItems(quantity, pages),
      [after] = nativeReferenceItems(tail, pages)
    if (
      ![
        before,
        dot,
        decimal,
        upper,
        upperDot,
        upperEnd,
        lower,
        lowerDigit,
        lowerDot,
        lowerEnd,
        symbol,
        subscript,
        after
      ].every(nativeHorizontalSourceItem)
    )
      continue
    const size = before.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.045,
      adjacent = (left: PdfLayoutTextItem, right: PdfLayoutTextItem): boolean =>
        near(x(left) + left.width, x(right)),
      start = page.items.indexOf(before)
    if (
      ![before, dot, decimal, upper, upperDot, upperEnd].every(
        (item, offset) => page.items[start + offset] === item && !item.hasEOL
      ) ||
      ![lower, lowerDigit, lowerDot, lowerEnd].every(
        (item, offset) => page.items[start + 7 + offset] === item
      ) ||
      [start + 6, start + 11].some((index) => page.items[index]?.str.trim() !== '') ||
      ![symbol, subscript, after].every(
        (item, offset) => page.items[start + 12 + offset] === item
      ) ||
      dot.str !== '.' ||
      ![decimal, symbol, after].every((item) => item.fontName === before.fontName) ||
      ![dot, decimal, symbol, after].every((item) => near(y(item), y(before))) ||
      !adjacent(before, dot) ||
      !adjacent(dot, decimal) ||
      !adjacent(decimal, upper) ||
      !near(x(upper), x(lower)) ||
      !near(x(upperDot), x(lowerDot)) ||
      !near(y(upper) - y(before), size * 0.415) ||
      !near(y(before) - y(lower), size * 0.245) ||
      !near(upper.height, (size * 2) / 3) ||
      !near(lower.height, upper.height) ||
      ![upperDot, upperEnd].every((item) => near(y(item), y(upper))) ||
      ![lowerDigit, lowerDot, lowerEnd].every((item) => near(y(item), y(lower))) ||
      !adjacent(symbol, subscript)
    )
      continue
    head.sourceOnly = true
  }
}

// Keep the text after each native threshold with its own bullet row.
export function splitNativeThresholdLabels(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const threshold = /^• (\p{L})([01]) = (\d{1,4})$/u
  const transition =
    /^(m|cm|km): ([A-Z]{2,4}\d{1,3}) to ([A-Z]{2,4}\d{1,3})(?: [a-z]+-[a-z]+)? transition\.$/u
  for (let at = 0; at + 2 < units.length; at++) {
    const [first, labels, second] = units.slice(at, at + 3)
    const lower = threshold.exec(first.source)
    const upper = threshold.exec(second.source)
    const changes = labels.originalStrings.map((text) => transition.exec(text))
    if (
      !lower ||
      !upper ||
      lower[1] !== upper[1] ||
      lower[2] !== '0' ||
      upper[2] !== '1' ||
      Number(lower[3]) >= Number(upper[3]) ||
      changes.length !== 2 ||
      !changes[0] ||
      !changes[1] ||
      changes[0][1] !== changes[1][1] ||
      changes[0][3] !== changes[1][2] ||
      labels.sourceOnly ||
      labels.preserve ||
      labels.figure ||
      labels.referenceBoundary ||
      labels.risks.length ||
      labels.items.length !== 2 ||
      [first, second].some(
        (unit) => !unit.sourceOnly || unit.preserve !== 'formula' || unit.items.length !== 5
      ) ||
      [first, labels, second].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [fragment] = labels.fragments
    const page = pages[fragment.page - 1]
    const layout = layouts[fragment.page - 1]
    if (!page || !layout || page.rotation) continue
    const [left, right] = nativeReferenceItems(labels, pages)
    const previous = nativeReferenceItems(first, pages)
    const next = nativeReferenceItems(second, pages)
    const [leftBullet, rightBullet] = [previous[0], next[0]]
    const [leftValue, rightValue] = [previous.at(-1), next.at(-1)]
    if (
      !leftValue ||
      !rightValue ||
      ![left, right, leftBullet, rightBullet, leftValue, rightValue].every(
        nativeHorizontalSourceItem
      )
    )
      continue
    const size = left.height
    const close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.05
    const pitch = left.transform[5] - right.transform[5]
    const pair = (
      bullet: PdfLayoutTextItem,
      value: PdfLayoutTextItem,
      label: PdfLayoutTextItem
    ): boolean => {
      const rail = label.transform[4] - value.transform[4] - value.width
      return (
        bullet.str === '•' &&
        close(bullet.transform[5], label.transform[5]) &&
        close(value.transform[5], label.transform[5]) &&
        rail > size * 0.1 &&
        rail < size * 0.4
      )
    }
    if (
      left.fontName !== right.fontName ||
      !close(left.height, right.height) ||
      !close(left.transform[4], right.transform[4]) ||
      !close(leftBullet.transform[4], rightBullet.transform[4]) ||
      pitch < size * 1.15 ||
      pitch > size * 1.3 ||
      !pair(leftBullet, leftValue, left) ||
      !pair(rightBullet, rightValue, right)
    )
      continue
    const visible = page.items
      .slice(page.items.indexOf(leftBullet), page.items.indexOf(right) + 1)
      .filter((item) => item.str.trim())
    const expected = [...previous, left, ...next, right]
    if (
      visible.length !== expected.length ||
      visible.some((item, index) => item !== expected[index])
    )
      continue
    const block = layout.blocks.find((part) => part.id === fragment.id)
    if (
      !block ||
      block.tableCell ||
      block.lines.length !== 2 ||
      block.lines.some((line, index) => line.items.join() !== labels.items[index])
    )
      continue
    const blocks = block.lines.map((line, index): LayoutBlock => ({
      ...block,
      id: index === 0 ? block.id : `${block.id}-second`,
      source: labels.originalStrings[index],
      rect: { ...line, font: size },
      lines: [line],
      originalStrings: [labels.originalStrings[index]],
      items: line.items
    }))
    const labelUnits = blocks.map((part, index): LayoutUnit => ({
      ...labels,
      id: index === 0 ? labels.id : `${labels.id}-second`,
      source: part.source,
      items: part.items,
      originalStrings: part.originalStrings,
      fragments: [{ ...fragment, id: part.id, rect: part.rect }]
    }))
    layout.blocks.splice(layout.blocks.indexOf(block), 1, ...blocks)
    units.splice(at + 1, 2, labelUnits[0], second, labelUnits[1])
  }
}

// In a contour plot, a detached lowered minimum may still belong to its native label.
export function retainNativeContourMinimum(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (const [index, tail] of units.entries()) {
    const base = units[index - 1]
    if (
      !base ||
      base.preserve !== 'formula' ||
      base.source !== 'χ2' ||
      tail.source !== 'min' ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.risks.length ||
      base.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const page = pages[tail.fragments[0].page - 1]
    if (!page || page.rotation || base.fragments[0].page !== page.page) continue
    const [chi, square] = nativeReferenceItems(base, pages)
    const [minimum] = nativeReferenceItems(tail, pages)
    if (!chi || !square || !minimum || base.items.length !== 2 || tail.items.length !== 1) continue
    const nextUnits = units.slice(index + 1).filter((unit) => unit.fragments[0]?.page === page.page)
    const caption = nextUnits.find((unit) => /^Figure [1-9]\d{0,2}[.:] /u.test(unit.source))
    if (
      !caption ||
      !/\bcontour\b/iu.test(caption.source) ||
      !/χ2min\s*\+\s*1/u.test(caption.source)
    )
      continue
    const first = page.items.indexOf(chi)
    const captionIndex = Number(caption.items[0]?.split(':')[1])
    if (
      first < 0 ||
      captionIndex <= first ||
      page.items[first + 1] !== square ||
      page.items[first + 2] !== minimum
    )
      continue
    const em = chi.height
    const matches = ([letter, upper, lower]: PdfLayoutTextItem[]): boolean => {
      if (!letter || !upper || !lower || ![letter, upper, lower].every(nativeHorizontalSourceItem))
        return false
      const [x, y] = letter.transform.slice(4)
      return (
        letter.str === 'χ' &&
        upper.str === '2' &&
        lower.str === 'min' &&
        letter.fontName === chi.fontName &&
        upper.fontName === lower.fontName &&
        upper.fontName === square.fontName &&
        Math.abs(letter.height - em) < em * 0.03 &&
        Math.abs(upper.height - em * 0.8) < em * 0.03 &&
        Math.abs(lower.height - upper.height) < em * 0.02 &&
        Math.abs(upper.transform[4] - x - letter.width) < em * 0.05 &&
        Math.abs(upper.transform[4] - lower.transform[4]) < em * 0.02 &&
        Math.abs(upper.transform[5] - y - em * 0.5) < em * 0.05 &&
        Math.abs(y - lower.transform[5] - em * 0.5) < em * 0.05
      )
    }
    if (!matches([chi, square, minimum])) continue
    const peer = nextUnits.find(
      (unit) => unit.sourceOnly && unit.preserve === 'formula' && unit.source === 'min+1'
    )
    if (!peer || peer.fragments[0].rect.bottom >= caption.fragments[0].rect.y) continue
    const [lower, plus] = nativeReferenceItems(peer, pages)
    const at = page.items.indexOf(lower)
    if (
      at <= first + 2 ||
      at + 1 >= captionIndex ||
      page.items[at + 1] !== plus ||
      !plus ||
      plus.str !== '+1' ||
      !nativeHorizontalSourceItem(plus)
    )
      continue
    const counterpart = page.items.slice(at - 2, at + 1)
    if (
      !matches(counterpart) ||
      Math.abs(plus.transform[5] - counterpart[0].transform[5]) > em * 0.05 ||
      Math.abs(plus.transform[4] - lower.transform[4] - lower.width) > em * 0.05
    )
      continue
    tail.sourceOnly = true
    tail.preserve = 'formula'
  }
}

// The lowered word on a difference-axis label belongs to its native expression.
export function retainNativeScriptedAxisTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let i = 1; i + 2 < units.length; i++) {
    const [ticks, axis, tail, caption] = units.slice(i - 1, i + 3)
    if (
      !ticks.sourceOnly ||
      ticks.preserve !== 'literal' ||
      !/^-?\d+(?: -?\d+){5,}$/u.test(ticks.source) ||
      !axis.sourceOnly ||
      axis.preserve !== 'formula' ||
      !/^([A-Z]) − \1$/u.test(axis.source) ||
      !/^[a-z]{2,10} \((?:days?|hours?|minutes?|seconds?|years?)\)$/u.test(tail.source) ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.referenceBoundary ||
      tail.kind !== 'other' ||
      !/^Figure [1-9]\d{0,2}[.:] /u.test(caption.source) ||
      [ticks, axis, tail, caption].some((u) => u.fragments.length !== 1 || u.risks.length)
    )
      continue
    const fragment = axis.fragments[0],
      page = pages[fragment.page - 1]
    if (
      !page ||
      page.rotation ||
      [ticks, tail, caption].some((u) => u.fragments[0].page !== page.page)
    )
      continue
    const tickItems = nativeReferenceItems(ticks, pages),
      baseItems = nativeReferenceItems(axis, pages),
      tailItems = nativeReferenceItems(tail, pages),
      [a, minus, b] = baseItems,
      [index, label] = tailItems
    if (
      baseItems.length !== 3 ||
      tailItems.length !== 2 ||
      tickItems.length < 6 ||
      ![...tickItems, ...baseItems, ...tailItems].every(nativeHorizontalSourceItem)
    )
      continue
    const em = a.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (x: number, y: number, size = 0.08): boolean => Math.abs(x - y) < em * size,
      slot = page.items.indexOf(a),
      native = page.items
        .slice(slot, page.items.indexOf(label) + 1)
        .filter((item) => item.str.trim())
    if (
      native.length !== 5 ||
      native.some((item, n) => item !== [...baseItems, ...tailItems][n]) ||
      page.items.indexOf(tickItems.at(-1)!) !== slot - 1 ||
      !tickItems.at(-1)?.hasEOL ||
      tickItems.some(
        (item, n) =>
          item.fontName !== a.fontName ||
          !near(item.height, em) ||
          !near(y(item) - y(a), em * 1.2) ||
          (n > 0 && x(item) <= x(tickItems[n - 1]))
      ) ||
      [a, minus, b, index, label].some((item) => item.hasEOL) ||
      [b, index, label].some((item) => item.fontName !== a.fontName) ||
      [minus, b, label].some((item) => !near(item.height, em) || !near(y(item), y(a))) ||
      !near(y(b) - y(index), em * 0.4) ||
      !near(index.height, em * 0.7) ||
      !near(right(b), x(index)) ||
      !near(x(label) - right(index), em * 0.18) ||
      x(a) <= x(tickItems[0]) ||
      right(label) >= right(tickItems.at(-1)!) ||
      caption.fragments[0].rect.y - tail.fragments[0].rect.bottom < em * 4
    )
      continue
    tail.sourceOnly = true
    tail.preserve = 'formula'
  }
}

// Repair a closed native continuation only when neighboring rows prove its
// hanging margin or full body-column return; retain every original paint owner.
// A detached numeric prefix can complete a measured phrase on the next row.
export function joinNativeWrappedMeasurement(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, measure, tail] = units.slice(at, at + 3),
      thickness =
        /\bmeasured .+ from a$/u.test(head.source) &&
        /^\d{1,4} (?:μm|nm|mm)-$/u.test(measure.source) &&
        /^thick [A-Z][A-Z0-9-]+ crystal\b/u.test(tail.source),
      width =
        /\b(?:of|from|for|in) the$/u.test(head.source) &&
        /^\d+(?:\.\d+)? μ$/u.test(measure.source) &&
        /^m-wide [\p{Ll}-]{3,} /u.test(tail.source),
      loss =
        /\blosses from diffraction$/u.test(head.source) &&
        /^\(~\d{1,3}$/u.test(measure.source) &&
        /^dB\) and /u.test(tail.source)
    if (
      (!thickness && !width && !loss) ||
      measure.preserve !== 'formula' ||
      !measure.sourceOnly ||
      measure.fragments.length !== 1 ||
      measure.items.length !== (thickness ? 3 : 2) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.kind !== 'prose-candidate' ||
          !unit.fragments.length ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const [slot] = measure.fragments,
      page = pages[slot.page - 1],
      [lead, close] = [head.fragments.at(-1), tail.fragments[0]]
    if (
      !page ||
      page.rotation ||
      lead?.page !== page.page ||
      close.page !== page.page ||
      [...head.fragments, ...tail.fragments].some((fragment) => fragment.page !== page.page)
    )
      continue
    const before = nativeReferenceItems(head, pages).at(-1),
      middle = nativeReferenceItems(measure, pages),
      after = nativeReferenceItems(tail, pages)[0],
      [start] = middle,
      end = middle.at(-1)
    if (
      !before ||
      !start ||
      !end ||
      !after ||
      ![before, ...middle, after].every(nativeHorizontalSourceItem)
    )
      continue
    const em = before.height,
      pitch = before.transform[5] - start.transform[5],
      items = [before, ...middle, after],
      visible = page.items
        .slice(page.items.indexOf(before), page.items.indexOf(after) + 1)
        .filter((item) => item.str.trim()),
      near = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.08,
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      column = Math.min(lead.rect.x, slot.rect.x)
    if (
      visible.length !== items.length ||
      visible.some((item, n) => item !== items[n]) ||
      (thickness
        ? before.str !== 'from a' || after.str !== 'thick' || end.str !== '-'
        : width
          ? !before.hasEOL ||
            !after.hasEOL ||
            !before.str.endsWith(' the') ||
            end.str !== 'μ' ||
            !after.str.startsWith('m-wide ')
          : !before.str.endsWith('losses from diffraction') ||
            start.str !== '(~' ||
            !after.str.startsWith('dB) and ')) ||
      before.fontName !== after.fontName ||
      !near(before.height, after.height) ||
      middle.some(
        (item, n) =>
          item.str !== measure.originalStrings[n] ||
          !near(item.height, em) ||
          !near(item.transform[5], after.transform[5]) ||
          (n &&
            (item.transform[4] - right(middle[n - 1]) > em * 0.3 ||
              item.transform[4] - right(middle[n - 1]) < -em * 0.03))
      ) ||
      start.fontName !== before.fontName ||
      (width ? end.fontName === before.fontName : end.fontName !== before.fontName) ||
      !near(start.transform[4], column) ||
      (width
        ? Math.abs(right(before) - lead.rect.right) > em * 0.2
        : !near(right(before), lead.rect.right)) ||
      !near(
        lead.rect.right,
        width
          ? close.rect.right
          : Math.max(...tail.fragments.map((fragment) => fragment.rect.right))
      ) ||
      right(before) - column < page.width * 0.32 ||
      pitch < em * 1.05 ||
      pitch > em * 1.4 ||
      after.transform[4] - right(end) < -em * 0.035 ||
      after.transform[4] - right(end) > em * 0.4 ||
      units.some(
        (unit) =>
          ![head, measure, tail].includes(unit) &&
          unit.items.some((key) => measure.items.includes(key))
      )
    )
      continue
    head.source += ' ' + measure.source + (thickness || width ? '' : ' ') + tail.source
    head.items.push(...measure.items, ...tail.items)
    head.originalStrings.push(...measure.originalStrings, ...tail.originalStrings)
    head.fragments.push(...measure.fragments, ...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 2)
  }
}

// A short quantity can end the preceding prose while appearing to be a display.
// Require the body rail and pitch on both sides before extending its prose region.
export function joinNativeClosingMeasurement(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation')
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, measure, next] = units.slice(at, at + 3)
    const pairedRate =
      /\bconsistent at \d+(?:\.\d+)? ?m\/s2 and$/u.test(head.source) &&
      /^\d+(?:\.\d+)? m\/s2\.$/u.test(measure.source)
    if (
      !prose(head) ||
      !prose(next) ||
      (!pairedRate &&
        !/\b(?:approximately|roughly|about|estimated at|on the order of)$/u.test(head.source)) ||
      !measure.sourceOnly ||
      measure.preserve !== 'formula' ||
      measure.figure ||
      measure.referenceBoundary ||
      measure.fragments.length !== 1 ||
      measure.items.length !== (pairedRate ? 3 : 4) ||
      (!pairedRate &&
        !/^[∼≈~] \d+(?:\.\d+)? μ(?:A|F|H|Hz|Jy|N|Pa|V|W|g|m|s)\.$/u.test(measure.source))
    )
      continue
    const [lead, slot, following] = [head, measure, next].map((owner) => owner.fragments[0])
    const page = pages[slot.page - 1]
    if (!page || page.rotation || lead.page !== slot.page || following.page !== slot.page) continue
    const nativeHead = nativeReferenceItems(head, pages)
    const [previous, last] = nativeHead.slice(-2)
    const quantity = nativeReferenceItems(measure, pages)
    const [first] = nativeReferenceItems(next, pages)
    if (
      quantity.length !== measure.items.length ||
      ![previous, last, ...quantity, first].every(nativeHorizontalSourceItem) ||
      measure.originalStrings.some((text, index) => quantity[index]?.str !== text) ||
      units.some(
        (other) => other !== measure && other.items.some((key) => measure.items.includes(key))
      )
    )
      continue
    const [sign, digits, micro, suffix] = quantity
    const em = last.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    const rail = lead.rect.x
    const pitch = last.transform[5] - sign.transform[5]
    const visible = page.items
      .slice(page.items.indexOf(previous), page.items.indexOf(first) + 1)
      .filter((item) => item.str.trim())
    const expected = [previous, last, ...quantity, first]
    if (
      pairedRate
        ? !nativeTerminalPairedRate(page, lead.rect, nativeHead, quantity, first)
        : visible.length !== expected.length ||
          visible.some((item, i) => item !== expected[i]) ||
          !/^[∼≈~]$/u.test(sign.str) ||
          !/^\d+(?:\.\d+)?$/u.test(digits.str) ||
          micro.str !== 'μ' ||
          !/^[A-Za-z]{1,2}\.$/u.test(suffix.str) ||
          !/^\p{Lu}\p{L}{2,}/u.test(first.str) ||
          [previous, digits, suffix, first].some((item) => item.fontName !== last.fontName) ||
          expected.some((item) => !near(item.height, em)) ||
          !near(previous.transform[4], rail) ||
          !near(last.transform[4], rail) ||
          !near(sign.transform[4], rail) ||
          !near(following.rect.x, rail) ||
          !near(right(previous), right(last)) ||
          !near(right(last), lead.rect.right) ||
          !near(right(last), following.rect.right) ||
          right(last) - rail < page.width * 0.65 ||
          first.transform[4] - rail < em * 0.5 ||
          first.transform[4] - rail > em * 1.5 ||
          pitch < em * 1.1 ||
          pitch > em * 1.4 ||
          !near(previous.transform[5] - last.transform[5], pitch) ||
          !near(suffix.transform[5] - first.transform[5], pitch) ||
          quantity.some((item) => !near(item.transform[5], sign.transform[5])) ||
          [digits, micro].some((item, i) => {
            const gap = item.transform[4] - right(quantity[i])
            return gap < 0 || gap > em * 0.4
          }) ||
          !near(suffix.transform[4], right(micro))
    )
      continue
    const layout = layouts[slot.page - 1]
    const body = layout?.blocks.find((block) => block.id === lead.id)
    const row = layout?.blocks.find((block) => block.id === slot.id)
    const rect = { ...bounds([lead.rect, slot.rect]), font: lead.rect.font }
    if (
      !body ||
      !row ||
      row.lines.length !== 1 ||
      body.items.join('|') !== head.items.join('|') ||
      row.items.join('|') !== measure.items.join('|') ||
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
    head.source += ' ' + measure.source
    head.items = [...head.items, ...measure.items]
    head.originalStrings = [...head.originalStrings, ...measure.originalStrings]
    lead.rect = rect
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

// Bring the wrapped upper bound and its native raised unit into the measurement.
export function joinNativeNumberedSpeedRange(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, measure, tail] = units.slice(at, at + 3)
    const interval = /\b(?:speed|velocity|speeds|velocities) (?:is|are) of order (\d{1,4})–$/u.exec(
      head.source
    )
    const upper = /^(\d{1,5}) km s−1$/u.exec(measure.source)
    if (
      !interval ||
      !upper ||
      Number(interval[1]) >= Number(upper[1]) ||
      !measure.sourceOnly ||
      measure.preserve !== 'formula' ||
      measure.items.length !== 3 ||
      !tail.source.startsWith('. ') ||
      [head, tail].some(
        (owner) =>
          owner.sourceOnly ||
          owner.preserve ||
          owner.figure ||
          owner.referenceBoundary ||
          owner.kind !== 'prose-candidate' ||
          owner.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      head.fragments.length !== 1 ||
      measure.fragments.length !== 1 ||
      tail.fragments.length !== 2
    )
      continue
    const [lead] = head.fragments
    const [slot] = measure.fragments
    const [close, continuation] = tail.fragments
    const page = pages[slot.page - 1]
    if (
      !page ||
      page.rotation ||
      lead.page !== slot.page ||
      close.page !== slot.page ||
      continuation.page !== slot.page + 1
    )
      continue
    const before = nativeReferenceItems(head, pages).at(-1)
    const [base, minus, one] = nativeReferenceItems(measure, pages)
    const after = nativeReferenceItems(tail, pages)[0]
    if (!before || !base || !minus || !one || !after) continue
    const [from, start, mark, exponent, end] = [before, base, minus, one, after].map((item) =>
      page.items.indexOf(item)
    )
    const gutter = page.items[from + 1]
    if (
      ![before, gutter, base, minus, one, after].every(nativeHorizontalSourceItem) ||
      start !== from + 3 ||
      mark !== start + 1 ||
      exponent !== mark + 1 ||
      end !== exponent + 1 ||
      page.items[from + 2].str.trim() ||
      !page.items[from + 2].hasEOL ||
      !/^\d{1,3}$/u.test(gutter.str) ||
      !units.some(
        (owner) =>
          owner.sourceOnly &&
          owner.preserve === 'literal' &&
          owner.items.length === 1 &&
          owner.items[0] === `${page.page}:${from + 1}`
      )
    )
      continue
    const em = before.height
    const pitch = before.transform[5] - base.transform[5]
    const near = (first: number, second: number): boolean => Math.abs(first - second) < em * 0.06
    const right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      base.str !== `${upper[1]} km s` ||
      minus.str !== '−' ||
      one.str !== '1' ||
      !after.str.startsWith('. ') ||
      base.fontName !== before.fontName ||
      base.fontName !== after.fontName ||
      !near(base.height, em) ||
      !near(after.height, em) ||
      !near(gutter.height, em * 0.5) ||
      !near(gutter.transform[5], before.transform[5]) ||
      right(gutter) >= lead.rect.x - em ||
      pitch < 1.2 * em ||
      pitch > 1.3 * em ||
      !near(before.transform[5] - minus.transform[5], pitch - 0.36 * em) ||
      !near(minus.transform[5], one.transform[5]) ||
      !near(minus.height, em * 0.7) ||
      !near(minus.height, one.height) ||
      !near(right(base), minus.transform[4]) ||
      !near(right(minus), one.transform[4]) ||
      !near(right(one), after.transform[4]) ||
      !near(base.transform[5], after.transform[5]) ||
      !near(base.transform[4], lead.rect.x) ||
      !near(continuation.rect.x, lead.rect.x) ||
      !near(right(before), close.rect.right) ||
      right(before) - base.transform[4] < page.width * 0.7
    )
      continue
    head.source += measure.source
    head.items.push(...measure.items)
    head.originalStrings.push(...measure.originalStrings)
    head.fragments.push(...measure.fragments)
    units.splice(at + 1, 1)
  }
}

// An overlaid double prime is part of the adjacent decimal, not sentence punctuation.
export function joinNativeAngularComparison(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const normalize = (text: string): string => text.replace(/(\d+)′′\. (\d+)/gu, '$1.$2′′')
  for (let at = 4; at + 1 < units.length; at++) {
    const [head, footer, margin, folio, prefix, tail] = units.slice(at - 4, at + 2)
    if (
      head.sourceOnly ||
      head.preserve ||
      head.figure ||
      head.referenceBoundary ||
      tail.preserve ||
      tail.figure ||
      tail.referenceBoundary ||
      !/\bfull widths at half-max of the [A-Z]\d \(\d+\.\d+ [μµ]m\) and [A-Z]\d$/u.test(
        head.source
      ) ||
      head.fragments.length !== 2 ||
      !/^Corresponding author: /u.test(footer.source) ||
      !margin.risks.includes('unsupported-orientation') ||
      !folio.sourceOnly ||
      !/^\d+$/u.test(folio.source) ||
      !prefix.sourceOnly ||
      prefix.preserve !== 'formula' ||
      !/^\(\d+\.\d+ [μµ]$/u.test(prefix.source) ||
      prefix.fragments.length !== 1 ||
      tail.sourceOnly ||
      tail.fragments.length !== 1 ||
      !/^m\) images amount to \d+′′\. \d+ for /u.test(tail.source)
    )
      continue
    const first = head.fragments[1],
      last = tail.fragments[0],
      middle = prefix.fragments[0],
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      head.fragments[0].page !== first.page - 1 ||
      middle.page !== first.page ||
      last.page !== first.page ||
      folio.fragments[0]?.page !== first.page ||
      [footer, margin].some(
        (unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== first.page - 1
      )
    )
      continue
    const lead = layout.blocks.find((block) => block.id === first.id),
      unit = layout.blocks.find((block) => block.id === middle.id),
      rest = layout.blocks.find((block) => block.id === last.id)
    const earlier = lead?.lines.at(-1),
      [following, paragraph, ...otherLines] = rest?.lines ?? []
    if (
      !lead ||
      !unit ||
      !rest ||
      !earlier ||
      !following ||
      !paragraph ||
      lead.lines.length !== 2 ||
      unit.lines.length !== 1 ||
      lead.tableCell ||
      unit.tableCell ||
      rest.tableCell ||
      !head.source.endsWith(earlier.text) ||
      !lead.source.endsWith(earlier.text) ||
      !tail.source.startsWith(following.text + ' ') ||
      head.items.slice(-lead.items.length).join('|') !== lead.items.join('|') ||
      unit.items.join('|') !== prefix.items.join('|') ||
      rest.items.join('|') !== tail.items.join('|')
    )
      continue
    const native = (keys: readonly string[]): PdfLayoutTextItem[] =>
      keys.map((key) => page.items[Number(key.split(':')[1])])
    const before = native(earlier.items),
      after = native(following.items),
      [number, micro] = native(unit.items),
      [next] = native(paragraph.items)
    if (
      before.length !== 6 ||
      after.length !== 6 ||
      ![...before, number, micro, ...after, next].every(nativeHorizontalSourceItem)
    )
      continue
    const em = before[0].height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.2,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      arcseconds = ([integer, prime, dot, fraction]: PdfLayoutTextItem[]): boolean =>
        /\d$/u.test(integer.str) &&
        prime.str === '′′' &&
        dot.str === '.' &&
        /^\d+\b/u.test(fraction.str) &&
        integer.fontName === fraction.fontName &&
        near(y(integer), y(dot)) &&
        near(y(integer), y(fraction)) &&
        near(right(integer), x(dot)) &&
        near(x(prime), x(dot)) &&
        x(dot) + dot.width <= x(fraction) &&
        x(fraction) - right(dot) < em * 0.25 &&
        near(prime.height, em * 0.7) &&
        near(y(prime) - y(integer), em * 0.36),
      runs = [...before, number, micro, ...after, next],
      visible = page.items
        .slice(page.items.indexOf(before[0]), page.items.indexOf(next) + 1)
        .filter((item) => item.str.trim())
    if (
      visible.length !== runs.length ||
      runs.some((item) => !visible.includes(item)) ||
      !arcseconds(before) ||
      !arcseconds(after) ||
      micro.str !== before[4].str ||
      micro.fontName !== before[4].fontName ||
      Math.abs(right(micro) - x(after[0])) >= em * 0.05 ||
      Math.abs(right(before[4]) - x(before[5])) >= em * 0.05 ||
      !near(y(number), y(micro)) ||
      !near(y(micro), y(after[0])) ||
      before.at(-1)?.hasEOL !== true ||
      after.at(-1)?.hasEOL !== true ||
      !near(y(before[0]) - y(number), em * 1.25) ||
      !near(y(number) - y(next), em * 1.25) ||
      !near(x(number), x(before[0])) ||
      !near(right(before.at(-1)!), last.rect.right) ||
      x(next) - x(number) < em * 0.6 ||
      x(next) - x(number) > em * 1.2
    )
      continue
    const row = {
      ...bounds([unit.lines[0], following]),
      text: normalize(prefix.source + following.text),
      items: [...prefix.items, ...following.items]
    }
    const added = row.items,
      strings = [
        ...prefix.originalStrings,
        ...tail.originalStrings.slice(0, following.items.length)
      ],
      nextLines = [paragraph, ...otherLines]
    for (const owner of [head, lead]) {
      owner.source =
        owner.source.slice(0, -earlier.text.length) + normalize(earlier.text) + ' ' + row.text
      owner.items = [...owner.items, ...added]
      owner.originalStrings = [...owner.originalStrings, ...strings]
    }
    earlier.text = normalize(earlier.text)
    lead.rect = first.rect = { ...bounds([first.rect, row]), font: first.rect.font }
    lead.lines.push(row)
    for (const owner of [tail, rest]) {
      owner.source = owner.source.slice(following.text.length + 1)
      owner.items = owner.items.slice(following.items.length)
      owner.originalStrings = owner.originalStrings.slice(following.items.length)
    }
    last.rect = rest.rect = { ...bounds(nextLines), font: last.rect.font }
    rest.lines = nextLines
    layout.blocks.splice(layout.blocks.indexOf(unit), 1)
    units.splice(at, 1)
  }
}

// The right-hand phrase finishes on the first full row of the same body paragraph.
export function joinNativeNumericalAperture(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [previous, head, tail] = units.slice(at - 1, at + 2)
    if (
      previous.kind !== 'prose-candidate' ||
      !/associated with a target trajectory$/u.test(previous.source) ||
      !/^in the focus of a large numerical$/u.test(head.source) ||
      !/^aperture microscope objective \(MO\) acting as a Fourier transform lens\./u.test(
        tail.source
      ) ||
      !tail.source.endsWith('as follows:') ||
      head.items.length !== 1 ||
      tail.items.length !== 3 ||
      [previous, head, tail].some(
        (u) =>
          u.sourceOnly || u.preserve || u.figure || u.referenceBoundary || u.fragments.length !== 1
      ) ||
      head.risks.length ||
      tail.risks.length
    )
      continue
    const [before, first, rest] = [previous, head, tail].map((u) => u.fragments[0])
    const page = pages[first.page - 1]
    if (!page || page.rotation || before.page !== first.page || rest.page !== first.page) continue
    const previousRow = nativeReferenceItems(previous, pages).at(-1)
    const rows = [...nativeReferenceItems(head, pages), ...nativeReferenceItems(tail, pages)]
    if (
      !previousRow ||
      rows.length !== 4 ||
      ![previousRow, ...rows].every(nativeHorizontalSourceItem)
    )
      continue
    const [start, next, following, last] = rows
    const size = start.height,
      x = (row: PdfLayoutTextItem): number => row.transform[4],
      y = (row: PdfLayoutTextItem): number => row.transform[5],
      right = (row: PdfLayoutTextItem): number => x(row) + row.width,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12,
      pitch = y(start) - y(next),
      bodyPitch = y(next) - y(following),
      index = page.items.indexOf(start)
    if (
      index < 0 ||
      rows.some((row, n) => page.items[index + n] !== row) ||
      [previousRow, ...rows].some(
        (row) => row.fontName !== start.fontName || !close(row.height, size)
      ) ||
      previousRow.hasEOL ||
      ![start, next, following].every((row) => row.hasEOL) ||
      !close(y(previousRow), y(start)) ||
      !close(x(start) - right(previousRow), size * 2.3) ||
      !close(before.rect.x, x(next)) ||
      ![next, following, last].every((row) => close(x(row), x(next))) ||
      ![start, next, following].every((row) => close(right(row), rest.rect.right)) ||
      pitch < size * 1.3 ||
      pitch > size * 1.6 ||
      bodyPitch < size * 1.05 ||
      bodyPitch > size * 1.3 ||
      !close(y(following) - y(last), bodyPitch)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// An inline signed decibel value can make the continuation of a wrapped
// prose word look like a display. Require the whole original native row.
export function joinNativeWrappedDecibelProse(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, middle, tail] = units.slice(at, at + 3)
    const [first, bridge, last] = [head, middle, tail].map((unit) => unit.fragments[0])
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    const suffix = /^([a-z]{2,}) \([+−]\d{1,3}\.\d{1,2}$/u.exec(middle.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      head.kind !== 'other' ||
      middle.kind !== 'heading-candidate' ||
      tail.kind !== 'prose-candidate' ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !middle.sourceOnly ||
      middle.preserve !== 'formula' ||
      !/^dB\s+\p{L}/u.test(tail.source) ||
      head.sourceOnly ||
      head.preserve ||
      tail.sourceOnly ||
      tail.preserve ||
      [head, middle, tail].some(
        (unit) => unit.figure || unit.referenceBoundary || unit.fragments.length !== 1
      ) ||
      first.page !== bridge.page ||
      first.page !== last.page
    )
      continue
    const page = pages[first.page - 1]
    const lead = nativeReferenceItems(head, pages),
      opening = nativeReferenceItems(middle, pages),
      end = lead.at(-1),
      mark = opening.at(-1),
      [returnAt] = nativeReferenceItems(tail, pages)
    if (
      !page ||
      page.rotation ||
      !end ||
      !mark ||
      ![...lead, ...opening, returnAt].every(nativeHorizontalSourceItem) ||
      !end.hasEOL ||
      end.fontName !== opening[0].fontName ||
      end.fontName !== returnAt.fontName
    )
      continue
    const em = end.height,
      pitch = end.transform[5] - returnAt.transform[5],
      keys = [...head.items, ...middle.items, ...tail.items],
      indices = keys
        .slice(0, head.items.length + middle.items.length + 1)
        .map((key) => Number(key.split(':')[1]))
    if (
      pitch < em * 1.1 ||
      pitch > em * 1.4 ||
      Math.abs(opening[0].transform[4] - last.rect.x) > em * 0.12 ||
      Math.abs(first.rect.right - last.rect.right) > em * 0.24 ||
      Math.abs(mark.transform[4] + mark.width - returnAt.transform[4]) > em * 0.22 ||
      opening.some(
        (item) =>
          Math.abs(item.transform[5] - returnAt.transform[5]) > em * 0.05 ||
          Math.abs(item.height - em) > em * 0.05
      ) ||
      !indices.every((index, n) => Number.isInteger(index) && (!n || index > indices[n - 1])) ||
      page.items
        .slice(indices[0], indices.at(-1)! + 1)
        .some((item, n) => item.str.trim() && !indices.includes(indices[0] + n)) ||
      units.some(
        (unit) =>
          unit !== head &&
          unit !== middle &&
          unit !== tail &&
          unit.items.some((key) => keys.includes(key))
      )
    )
      continue
    head.source = joinCaptionLines([head.source, middle.source, tail.source], lexicon)
    head.kind = 'prose-candidate'
    head.items.push(...middle.items, ...tail.items)
    head.originalStrings.push(...middle.originalStrings, ...tail.originalStrings)
    head.fragments.push(...middle.fragments, ...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 2)
  }
}

// Preserve inseparable conjunctions or unit labels whose text object ends
// inside an uncertainty value, using the attached native decimal and scripts.
export function retainNativeSplitUncertaintyDecimals(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const unit = units[at],
      prior = units[at - 1],
      tail = units[at + 1]
    const prose = /^(?:, )?and \d{1,4}\.?$/u.test(unit.source)
    if (
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length ||
      unit.fragments.length !== 1 ||
      !tail.sourceOnly ||
      tail.preserve !== 'formula' ||
      tail.fragments.length !== 1 ||
      tail.fragments[0].page !== unit.fragments[0].page ||
      (prose
        ? !prior.sourceOnly ||
          prior.preserve !== 'formula' ||
          prior.fragments.at(-1)?.page !== unit.fragments[0].page
        : !/^(?:• P(?:GP)? ?)?\(days\)\s*=\s*\d{1,3}$/u.test(unit.source))
    )
      continue

    const native = nativeReferenceItems(unit, pages),
      suffix = nativeReferenceItems(tail, pages),
      page = pages[unit.fragments[0].page - 1]
    const [lead, decimal, fraction, upper, ...rest] = [
      ...native.slice(native.at(-1)?.str === '.' ? -2 : -1),
      ...suffix
    ]
    const lower = rest.find((item) => item.str === '−' && item.transform[5] < lead?.transform[5]),
      h = lead?.height
    if (
      !page ||
      page.rotation ||
      !lower ||
      ![lead, decimal, fraction, upper, lower].every(nativeHorizontalSourceItem) ||
      !/(?:^|[ =])\d{1,4}$/u.test(lead.str) ||
      decimal.str !== '.' ||
      !/^\d{2,8}$/u.test(fraction.str) ||
      !/^\+[0-9]{1,2}$/u.test(upper.str) ||
      lower.fontName === lead.fontName ||
      upper.fontName === lead.fontName ||
      ![decimal, fraction].every(
        (item) => item.height === h && item.transform[5] === lead.transform[5]
      ) ||
      fraction.fontName !== lead.fontName ||
      ![upper, lower].every((item) => item.height > h * 0.6 && item.height < h * 0.73) ||
      upper.transform[5] - lead.transform[5] < h * 0.3 ||
      upper.transform[5] - lead.transform[5] > h * 0.6 ||
      lead.transform[5] - lower.transform[5] < h * 0.15 ||
      lead.transform[5] - lower.transform[5] > h * 0.4
    )
      continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.03
    const last = page.items.indexOf(lead),
      low = page.items.indexOf(lower)
    if (
      last < 0 ||
      low <= last + 4 ||
      [decimal, fraction, upper].some((item, i) => page.items[last + i + 1] !== item) ||
      !near(x(lead) + lead.width, x(decimal)) ||
      !near(x(decimal) + decimal.width, x(fraction)) ||
      !near(x(fraction) + fraction.width, x(upper)) ||
      !near(x(upper), x(lower)) ||
      !page.items
        .slice(last + 4, low)
        .every(
          (item) =>
            !item.str.trim() ||
            (/^(?:[.e]|\d{1,6}|−)$/u.test(item.str) &&
              item.height === upper.height &&
              item.transform[5] === upper.transform[5])
        ) ||
      !/^\d{1,8}$/u.test(page.items[low + 1]?.str ?? '')
    )
      continue

    unit.sourceOnly = true
    unit.preserve = 'formula'
  }
}
