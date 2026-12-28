import { type LayoutUnit, type PdfLayoutPage, type PdfLayoutTextItem } from '../types.js'
import { nativeHorizontalSourceItem, nativeReferenceItems } from '../evidence.js'

// A centered multirow measurement heading belongs to one numeric table column.
export function joinNativeStackedMeasurementHeader(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, second, third, tail] = units.slice(at, at + 4)
    const label = /^(?:[a-z]+ ){1,5}[a-z]+, ([A-Za-z])(\d) (\([A-Za-z]{2,6}\))$/u.exec(tail.source)
    if (
      !label ||
      !/^\p{Lu}[\p{L} ]{8,44}$/u.test(head.source) ||
      ![second, third].every((unit) => /^[\p{Ll} ]{7,39}$/u.test(unit.source)) ||
      [head, second, third].some((unit) => unit.items.length !== 1) ||
      [head, second, third, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1
      )
    )
      continue
    const pageNumber = head.fragments[0].page,
      page = pages[pageNumber - 1]
    if (
      !page ||
      page.rotation ||
      [second, third, tail].some((unit) => unit.fragments[0].page !== pageNumber)
    )
      continue
    const start = [head, second, third].map((unit) => nativeReferenceItems(unit, pages)[0]),
      [first, mid, lower] = start,
      finish = nativeReferenceItems(tail, pages),
      [prose, variable, digit, unit] = finish
    if (
      finish.length !== 4 ||
      ![...start, ...finish].every(nativeHorizontalSourceItem) ||
      variable.str !== label[1] ||
      digit.str !== label[2] ||
      unit.str !== label[3] ||
      [mid, lower, prose, unit].some(
        (item) => item.fontName !== first.fontName || item.height !== first.height
      ) ||
      variable.fontName !== digit.fontName ||
      variable.height !== first.height
    )
      continue
    const em = first.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      center = (left: PdfLayoutTextItem, last = left): number => (x(left) + right(last)) / 2,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.1,
      pitch = y(first) - y(mid),
      axis = center(first),
      firstAt = page.items.indexOf(first),
      lastAt = page.items.indexOf(unit),
      selected = [...start, ...finish],
      visible = page.items.slice(firstAt, lastAt + 1).filter((item) => item.str.trim())
    if (
      pitch < em * 1.25 ||
      pitch > em * 1.45 ||
      !near(y(mid) - y(lower), pitch) ||
      !near(y(lower) - y(prose), pitch) ||
      ![mid, lower].every((item) => near(center(item), axis)) ||
      !near(center(prose, unit), axis) ||
      ![variable, unit].every((item) => near(y(item), y(prose))) ||
      digit.height < em * 0.6 ||
      digit.height > em * 0.75 ||
      y(prose) <= y(digit) ||
      y(prose) - y(digit) > em * 0.15 ||
      !near(right(variable), x(digit)) ||
      visible.length !== selected.length ||
      selected.some((item, index) => item !== visible[index])
    )
      continue
    const numbers = page.items
      .slice(lastAt + 1)
      .filter(
        (item) =>
          nativeHorizontalSourceItem(item) &&
          item.fontName === first.fontName &&
          item.height === em &&
          /^[-+]?\d{1,5}\.\d{1,4}$/u.test(item.str)
      )
    const records = numbers
      .filter((item) => near(center(item), axis) && y(item) < y(prose))
      .slice(0, 3)
    if (
      records.length !== 3 ||
      new Set(records.map(y)).size !== 3 ||
      y(prose) - y(records[0]) < em * 1.3 ||
      y(prose) - y(records[0]) > em * 2 ||
      !records.every((record) => numbers.filter((item) => near(y(item), y(record))).length >= 4)
    )
      continue
    for (const line of [second, third, tail]) {
      head.source += ' ' + line.source
      head.items.push(...line.items)
      head.originalStrings.push(...line.originalStrings)
      head.fragments.push(...line.fragments)
      head.risks = [...new Set([...head.risks, ...line.risks])]
    }
    units.splice(at + 1, 3)
  }
}
