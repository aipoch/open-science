import type { PdfLayoutPage, PdfLayoutTextItem, PdfTranslationLayout } from '../layout/layout.js'
import {
  bounds,
  nativeHorizontalSourceItem,
  nativeReferenceRows,
  nativeReferenceItems,
  nativeReferenceText
} from '../layout/evidence.js'
import { captionLabel, isPdfTranslationCaption, terminal } from '../layout/text.js'

type LayoutUnit = PdfTranslationLayout['units'][number]
type LayoutPage = PdfTranslationLayout['pages'][number]

const isFormula = (unit: LayoutUnit): boolean => !!unit.sourceOnly && unit.preserve === 'formula'
const isText = (unit: LayoutUnit): boolean => !unit.sourceOnly && !unit.preserve
const isProse = (unit: LayoutUnit): boolean =>
  isText(unit) && !unit.figure && !unit.referenceBoundary
const isContinuation = (unit: LayoutUnit): boolean =>
  isProse(unit) && unit.risks.every((risk) => risk === 'possible-continuation')
const singleFragment = (unit: LayoutUnit): boolean => unit.fragments.length === 1
const onPage = (unit: LayoutUnit, number: number): boolean =>
  unit.fragments.every((f) => f.page === number)
const x = (item: PdfLayoutTextItem): number => item.transform[4]
const y = (item: PdfLayoutTextItem): number => item.transform[5]
const right = (item: PdfLayoutTextItem): number => x(item) + item.width
const nearInEm =
  (em: number, fraction: number) =>
  (a: number, b: number, tolerance = fraction): boolean =>
    Math.abs(a - b) < em * tolerance

function unrotatedPage(pages: PdfLayoutPage[], number: number): PdfLayoutPage | undefined {
  const page = pages[number - 1]
  return page && !page.rotation ? page : undefined
}

function captionItems(
  head: LayoutUnit,
  middle: LayoutUnit,
  tail: LayoutUnit,
  pages: PdfLayoutPage[]
): PdfLayoutTextItem[][] {
  return [head, middle, tail].map((unit) => nativeReferenceItems(unit, pages))
}

function visibleSourceSpan(page: PdfLayoutPage, first: number, last: number): PdfLayoutTextItem[] {
  return page.items.slice(first, last + 1).filter((item) => item.str.trim())
}

function matchesVisibleRun(page: PdfLayoutPage, ink: PdfLayoutTextItem[]): boolean {
  const visible = visibleSourceSpan(
    page,
    page.items.indexOf(ink[0]),
    page.items.indexOf(ink.at(-1)!)
  )
  return visible.length === ink.length && visible.every((item, index) => item === ink[index])
}

interface InlineCaption {
  page: PdfLayoutPage
  start: PdfLayoutTextItem[]
  packet: PdfLayoutTextItem[]
  end: PdfLayoutTextItem[]
}

function readInlineCaption(
  head: LayoutUnit,
  formula: LayoutUnit,
  tail: LayoutUnit,
  pages: PdfLayoutPage[]
): InlineCaption | undefined {
  if (!singleFragment(formula)) return
  const number = formula.fragments[0].page
  const page = unrotatedPage(pages, number)
  if (!page || !onPage(head, number) || !onPage(tail, number)) return
  const [start, packet, end] = captionItems(head, formula, tail, pages)
  return { page, start, packet, end }
}

function matchesRatio(
  { page, start, packet, end }: InlineCaption,
  head: LayoutUnit,
  ratio: LayoutUnit,
  tail: LayoutUnit
): boolean {
  const before = start.at(-1),
    [number, divisor] = packet,
    [after] = end
  if (
    !before ||
    packet.length !== 2 ||
    ![before, number, divisor, after].every(nativeHorizontalSourceItem)
  )
    return false
  if (
    number.str + divisor.str !== ratio.source ||
    number.hasEOL ||
    divisor.hasEOL ||
    before.fontName !== after.fontName
  )
    return false

  const em = before.height,
    near = nearInEm(em, 0.07)
  const row = y(number),
    pitch = y(before) - row,
    rect = head.fragments[0].rect
  if (
    pitch < em * 1.05 ||
    pitch > em * 1.4 ||
    !near(right(before), rect.right) ||
    !near(rect.x, x(number))
  )
    return false
  if (
    !near(right(number), x(divisor)) ||
    !near(right(divisor), x(after)) ||
    ![number, divisor, after].every((item) => near(item.height, em) && near(y(item), row, 0.02))
  )
    return false

  const indices = [...head.items, ...ratio.items, ...tail.items].map((key) =>
    Number(key.split(':')[1])
  )
  const owners = new Set(indices)
  return (
    !indices.some((i, n) => !Number.isInteger(i) || (n > 0 && i <= indices[n - 1])) &&
    !page.items
      .slice(indices[0], indices.at(-1)! + 1)
      .some((item, n) => item.str.trim() && !owners.has(indices[0] + n))
  )
}

function matchesIndexedExcitation({ page, start, packet, end }: InlineCaption): boolean {
  const first = start[0],
    before = start.at(-1),
    [noun, variable, index, extra] = packet,
    [after] = end
  if (!first || !before || extra) return false
  const row = [before, noun, variable, index, after]
  if (!row.every(nativeHorizontalSourceItem) || !matchesVisibleRun(page, row)) return false
  if (!before.hasEOL || noun.hasEOL || index.hasEOL) return false
  if (
    !noun.str.endsWith(' (') ||
    !after.str.startsWith(') ') ||
    !/^\p{L}$/u.test(variable.str) ||
    !/^\d$/u.test(index.str)
  )
    return false
  if (
    noun.fontName !== before.fontName ||
    noun.fontName !== after.fontName ||
    noun.fontName === variable.fontName
  )
    return false

  const h = noun.height,
    near = nearInEm(h, 0.07)
  if (!near(x(noun), x(before)) || !near(x(noun), x(first)) || !near(y(noun), y(after)))
    return false
  if (
    !near(after.height, h) ||
    !near(variable.height, h) ||
    index.height < h * 0.66 ||
    index.height > h * 0.8
  )
    return false
  const pitch = y(before) - y(noun)
  if (
    pitch < h * 1.1 ||
    pitch > h * 1.45 ||
    y(noun) - y(index) <= 0 ||
    y(variable) <= y(index) ||
    y(variable) - y(index) > h * 0.23
  )
    return false
  return (
    near(right(noun), x(variable)) &&
    near(right(variable), x(index)) &&
    near(right(index), x(after))
  )
}

// A split micrometer suffix may continue for one more native row.
function micrometerParts(
  { page, start, packet, end }: InlineCaption,
  measure: LayoutUnit,
  tail: LayoutUnit,
  next: LayoutUnit | undefined,
  pages: PdfLayoutPage[]
): LayoutUnit[] | undefined {
  const caption = start[0],
    before = start.at(-1),
    first = packet[0],
    suffix = packet.at(-1),
    [after] = end
  if (
    !before ||
    !suffix ||
    ![caption, before, first, suffix, after].every(nativeHorizontalSourceItem)
  )
    return
  if (
    !matchesVisibleRun(page, [before, ...packet, after]) ||
    !/^[μµ]$/u.test(suffix.str) ||
    !after.str.startsWith(tail.source.slice(0, 3))
  )
    return
  const em = after.height,
    near = nearInEm(em, 0.08)
  if (
    suffix.fontName === after.fontName ||
    before.fontName !== after.fontName ||
    !near(before.height, em) ||
    !near(suffix.height, em)
  )
    return
  if (!near(y(first), y(after)) || !near(y(suffix), y(after)) || !near(x(first), x(caption))) return
  const pitch = y(before) - y(after),
    gap = x(after) - right(suffix)
  if (
    y(caption) - y(before) < em ||
    pitch < em ||
    pitch > em * 1.5 ||
    gap < -em * 0.03 ||
    gap > em * 0.12
  )
    return
  if (terminal(tail.source)) return [measure, tail]
  if (!next || !isContinuation(next) || !/^\p{Ll}+ /u.test(next.source) || !terminal(next.source))
    return
  if (
    !singleFragment(next) ||
    !onPage(next, measure.fragments[0].page) ||
    next.items.length !== 1 ||
    end.length !== 1
  )
    return
  const [line] = nativeReferenceItems(next, pages)
  if (!nativeHorizontalSourceItem(line) || !after.hasEOL || line.fontName !== after.fontName) return
  if (!near(x(line), x(caption)) || !near(y(after) - y(line), pitch)) return
  const afterIndex = page.items.indexOf(after),
    lineIndex = page.items.indexOf(line)
  if (
    lineIndex <= afterIndex ||
    page.items.slice(afterIndex + 1, lineIndex).some((item) => item.str.trim())
  )
    return
  return [measure, tail, next]
}

export function joinInlineCaptionMeasurements(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const head = units[at],
      second = units[at + 1],
      third = units[at + 2]
    if (!isText(head)) continue
    // The indexed formula is emitted after its prose tail in layout order.
    const indexed = isFormula(third)
    const formula = indexed ? third : second,
      tail = indexed ? second : third
    if ((!indexed && !isFormula(formula)) || !isText(tail)) continue
    let parts: LayoutUnit[] | undefined
    if (indexed) {
      if (
        !captionLabel.test(head.source) ||
        !/\(a\) .+ \p{L}+-frequency$/u.test(head.source) ||
        !/^\p{Ll}{3,12} \(\p{L}\d$/u.test(formula.source)
      )
        continue
      if (
        !/^\) (?:excites|illuminates) \p{Ll}/u.test(tail.source) ||
        !/\(b\) /u.test(tail.source) ||
        !terminal(tail.source) ||
        !isProse(head) ||
        !isProse(tail)
      )
        continue
      const ink = readInlineCaption(head, formula, tail, pages)
      if (ink && matchesIndexedExcitation(ink)) parts = [formula, tail]
    } else if (/^[1-9]\d?\/[A-Za-z]$/u.test(formula.source)) {
      if (
        !isPdfTranslationCaption(head.source) ||
        !/\b(?:decays|scales|decreases|increases) as$/u.test(head.source) ||
        !/^\. \p{Lu}\p{L}+/u.test(tail.source) ||
        !terminal(tail.source)
      )
        continue
      if (!singleFragment(head) || !singleFragment(tail)) continue
      const ink = readInlineCaption(head, formula, tail, pages)
      if (ink && matchesRatio(ink, head, formula, tail)) parts = [formula, tail]
    } else {
      if (
        !captionLabel.test(head.source) ||
        terminal(head.source) ||
        !/(?:\d+(?:\.\d+)?|\(\d+(?:\.\d+)? ± \d+(?:\.\d+)?\)) [μµ]$/u.test(formula.source) ||
        !/^m(?:, \p{Ll}|\. \p{Lu})/u.test(tail.source)
      )
        continue
      if (!isContinuation(head) || !isContinuation(tail)) continue
      const ink = readInlineCaption(head, formula, tail, pages)
      if (ink) parts = micrometerParts(ink, formula, tail, units[at + 3], pages)
    }
    if (!parts) continue
    head.source += ' ' + formula.source + tail.source + (parts[2] ? ' ' + parts[2].source : '')
    for (const part of parts) {
      head.items.push(...part.items)
      head.originalStrings.push(...part.originalStrings)
      head.fragments.push(...part.fragments)
    }
    units.splice(at + 1, parts.length)
  }
}

function angularSuffixIsFormula(
  head: LayoutUnit,
  middle: LayoutUnit,
  tail: LayoutUnit,
  page: PdfLayoutPage,
  pages: PdfLayoutPage[]
): boolean {
  if (
    !/\b(?:size measurement|angular size|angular extent)$/u.test(head.source) ||
    !/^\(\d+(?:\.\d+)? × \d+(?:\.\d+)?$/u.test(middle.source)
  )
    return false
  if (head.figure || tail.figure || tail.items.length !== 1) return false
  const [start, formula, finish] = captionItems(head, middle, tail, pages)
  const last = start.at(-1),
    end = finish[0]
  if (!last || !end || formula.length < 4) return false
  const ink = [last, ...formula, end]
  if (!ink.every(nativeHorizontalSourceItem) || !matchesVisibleRun(page, ink)) return false
  if (
    formula[0].str !== '(' ||
    end.str !== tail.source ||
    last.fontName !== end.fontName ||
    formula[0].fontName !== end.fontName
  )
    return false
  const rect = head.fragments[0].rect,
    f = last.height,
    near = nearInEm(f, 0.1)
  if (
    !(rect.right - rect.x > page.width * 0.75) ||
    !near(x(formula[0]), rect.x) ||
    !near(right(last), rect.right)
  )
    return false
  const pitch = y(last) - y(end),
    gap = x(end) - right(formula.at(-1)!)
  return (
    pitch > f &&
    pitch < f * 1.4 &&
    gap >= 0 &&
    gap < f * 0.3 &&
    [...formula, end].every((part) => part.height === f && y(part) === y(end))
  )
}

// A wrapped flux range combines two source blocks as well as their unit text.
function joinFluxRange(
  head: LayoutUnit,
  range: LayoutUnit,
  tail: LayoutUnit,
  page: PdfLayoutPage,
  layout: LayoutPage | undefined,
  pages: PdfLayoutPage[]
): boolean {
  const span = /^(\d+(?:\.\d+)?) and (\d+(?:\.\d+)?) μ$/u.exec(range.source)
  if (
    !span ||
    Number(span[1]) >= Number(span[2]) ||
    !/\b(?:ranges? )?between$/u.test(head.source) ||
    !/^Jy\. \p{Lu}.{12,100}[.!?]$/u.test(tail.source)
  )
    return false
  if (
    !layout ||
    !isProse(head) ||
    !isProse(tail) ||
    range.items.length !== 2 ||
    tail.items.length !== 1
  )
    return false
  const parts = captionItems(head, range, tail, pages).flat()
  const rows = nativeReferenceRows(parts)
  if (!rows || rows.length !== 3 || rows[2].length !== 3) return false
  if (
    visibleSourceSpan(page, page.items.indexOf(parts[0]), page.items.indexOf(parts.at(-1)!))
      .length !== parts.length
  )
    return false
  const [opening, middle, bottom] = rows,
    [numbers, prefix, suffix] = bottom,
    [label, text] = opening
  if (!text || !/^Fig(?:ure)?\.? \d+\.$/u.test(label.str) || label.fontName === text.fontName)
    return false
  if (
    !opening.at(-1)!.hasEOL ||
    !middle.at(-1)!.hasEOL ||
    bottom.slice(0, 2).some((item) => item.hasEOL)
  )
    return false
  const h = numbers.height,
    near = nearInEm(h, 0.08),
    pitch = y(label) - y(middle[0])
  if (pitch < h * 1.1 || pitch > h * 1.35 || !near(pitch, y(middle[0]) - y(numbers))) return false
  if (
    !near(x(label), x(middle[0])) ||
    !near(x(label), x(numbers)) ||
    right(opening.at(-1)!) - x(label) < page.width * 0.7 ||
    !near(right(opening.at(-1)!), right(middle.at(-1)!))
  )
    return false
  if (
    numbers.str !== span[1] + ' and ' + span[2] ||
    prefix.str !== 'μ' ||
    suffix.str !== tail.source
  )
    return false
  if (
    numbers.fontName !== text.fontName ||
    suffix.fontName !== text.fontName ||
    !bottom.every((item) => near(item.height, h))
  )
    return false
  if (!near(right(prefix), x(suffix)) || x(prefix) - right(numbers) > h * 0.4) return false

  const [left] = range.fragments,
    [suffixFragment] = tail.fragments
  const rangeBlock = layout.blocks.find((block) => block.id === left.id)
  const tailBlock = layout.blocks.find((block) => block.id === suffixFragment.id)
  if (!rangeBlock || !tailBlock || rangeBlock.tableCell || tailBlock.tableCell) return false
  if (
    rangeBlock.items.join('|') !== range.items.join('|') ||
    tailBlock.items.join('|') !== tail.items.join('|')
  )
    return false
  const source = range.source + tail.source,
    items = [...range.items, ...tail.items],
    originalStrings = [...range.originalStrings, ...tail.originalStrings]
  const rect = { ...bounds([left.rect, suffixFragment.rect]), font: h }
  Object.assign(rangeBlock, {
    source,
    items,
    originalStrings,
    rect,
    lines: [{ ...rect, text: source, items }]
  })
  layout.blocks = layout.blocks.filter((block) => block !== tailBlock)
  head.source += ' ' + source
  head.items.push(...items)
  head.originalStrings.push(...originalStrings)
  head.fragments.push({ ...left, rect })
  return true
}

const panelLabel = /\((Top|Bottom) (Left|Center|Right)\)/gu

function joinMeasuredPanels(
  head: LayoutUnit,
  middle: LayoutUnit,
  tail: LayoutUnit,
  units: LayoutUnit[],
  page: PdfLayoutPage,
  pages: PdfLayoutPage[]
): boolean {
  if (
    !/\b(?:within|beyond)$/u.test(head.source) ||
    !/^\d+[a-z]{1,3} ≈ \d+(?:\.\d+)?[′″] .+\(left\) and .+\(right\)\. /u.test(middle.source) ||
    !/\bdue to$/u.test(middle.source) ||
    !/^its [a-z]+ /u.test(tail.source) ||
    !terminal(tail.source)
  )
    return false
  if (![head, middle, tail].every(isContinuation)) return false
  if (
    Array.from(head.source.matchAll(panelLabel), (m) => m[0]).join('') !==
      '(Top Left)(Top Center)(Top Right)' ||
    Array.from(tail.source.matchAll(panelLabel), (m) => m[0]).join('') !==
      '(Bottom Left)(Bottom Center)(Bottom Right)'
  )
    return false
  const caption = captionItems(head, middle, tail, pages).flat(),
    [label, text] = caption,
    up = caption[head.items.length - 1],
    start = caption[head.items.length],
    end = caption[head.items.length + middle.items.length - 1],
    down = caption[head.items.length + middle.items.length]
  if (
    !nativeReferenceText(caption) ||
    ![label, text, up, start, end, down].every(nativeHorizontalSourceItem)
  )
    return false
  const h = text.height,
    left = x(label),
    rail = right(up),
    near = nearInEm(h, 0.1)
  if (
    !/^Figure [1-9]\d*\.$/u.test(label.str) ||
    label.fontName === text.fontName ||
    !near(label.height, h) ||
    !near(y(label), y(text))
  )
    return false
  if (
    ![up, start, end, down].every((row) => row.fontName === text.fontName && near(row.height, h)) ||
    !up.hasEOL ||
    !end.hasEOL ||
    !down.hasEOL
  )
    return false
  if (
    rail - left < page.width * 0.7 ||
    ![up, start, down].every((row) => near(x(row), left)) ||
    ![text, end, down].every((row) => near(right(row), rail)) ||
    !near(y(start), y(end))
  )
    return false
  const pitch = y(text) - y(up)
  if (
    pitch < h ||
    pitch > h * 1.5 ||
    !near(y(up) - y(start), pitch) ||
    !near(y(start) - y(down), pitch)
  )
    return false
  const keys = [...head.items, ...middle.items, ...tail.items],
    strings = [...head.originalStrings, ...middle.originalStrings, ...tail.originalStrings],
    indices = caption.map((item) => page.items.indexOf(item))
  if (
    caption.length !== keys.length ||
    indices.some(
      (index, n) =>
        keys[n] !== page.page + ':' + index ||
        caption[n].str !== strings[n] ||
        (n > 0 && index <= indices[n - 1])
    )
  )
    return false
  if (
    visibleSourceSpan(page, indices[0], indices.at(-1)!).length !== keys.length ||
    units.some(
      (unit) => ![head, middle, tail].includes(unit) && unit.items.some((key) => keys.includes(key))
    )
  )
    return false
  head.source += ' ' + middle.source + ' ' + tail.source
  head.items.push(...middle.items, ...tail.items)
  head.originalStrings.push(...middle.originalStrings, ...tail.originalStrings)
  head.fragments.push(...middle.fragments, ...tail.fragments)
  head.risks = [...new Set([...head.risks, ...middle.risks, ...tail.risks])]
  return true
}

export function joinCaptionMeasurementRanges(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const head = units[at],
      middle = units[at + 1],
      tail = units[at + 2]
    if (
      !isPdfTranslationCaption(head.source) ||
      ![head, middle, tail].every(singleFragment) ||
      !isText(tail)
    )
      continue
    const number = head.fragments[0].page
    const page = unrotatedPage(pages, number)
    if (!page) continue
    const formula = isFormula(middle)
    if (formula && /^(?:arcmin|arcsec)\)\.$/u.test(tail.source)) {
      if (
        onPage(middle, number) &&
        onPage(tail, number) &&
        angularSuffixIsFormula(head, middle, tail, page, pages)
      ) {
        tail.sourceOnly = true
        tail.preserve = 'formula'
      }
      continue
    }
    if (!onPage(middle, page.page) || !onPage(tail, page.page)) continue
    const joined = formula
      ? joinFluxRange(head, middle, tail, page, layouts[number - 1], pages)
      : joinMeasuredPanels(head, middle, tail, units, page, pages)
    if (joined) units.splice(at + 1, 2)
  }
}
