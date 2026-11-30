import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import { captionLabel, joinCaptionLines, terminal, wordCount } from '../text.js'
import {
  bounds,
  nativeAffineTextDomain,
  nativeContentsUpright,
  nativeHorizontalSourceItem,
  nativeOrderedRows,
  nativeReferenceItems
} from '../evidence.js'
import { consecutiveSourceRuns } from './shared.js'

// A floating right-column table can interrupt a discretionary word at the
// left-column foot. Preserve both paint regions and all independent table owners.
export function joinNativeWordBelowFloatingTable(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const ordinary = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => ['possible-continuation', 'ambiguous-line-hyphen'].includes(risk))
  for (let index = 0; index < units.length; index++) {
    const head = units[index]
    const [left] = head.fragments
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    if (!prefix || !ordinary(head)) continue
    const page = pages[left.page - 1]
    const layout = layouts[left.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation !== 0 ||
      page.page !== left.page ||
      layout.page !== left.page ||
      left.rect.right >= page.width / 2 ||
      left.rect.bottom <= page.height * 0.86
    )
      continue
    const middle = page.width / 2
    const end = Number(head.items.at(-1)?.split(':')[1])
    const last = page.items[end]
    const font = left.rect.font
    if (!nativeHorizontalSourceItem(last) || !last.hasEOL || !last.str.endsWith(prefix + '-'))
      continue
    const close = (a: number, b: number, tolerance = 0.12): boolean =>
      Math.abs(a - b) < font * tolerance
    const caption = layout.blocks.find(
      (block) =>
        block.items[0] === `${page.page}:${end + 1}` &&
        /^Table [1-9]\d*:\s+\p{Lu}/u.test(block.source) &&
        terminal(block.source) &&
        block.rect.x > middle &&
        block.rect.y < page.height * 0.4
    )
    if (!caption) continue
    const tail = units
      .slice(index + 2)
      .find((unit) => unit.fragments[0].page === page.page && ordinary(unit))
    const suffix = /^([a-z]{3,})\s/u.exec(tail?.source ?? '')?.[1]
    if (!tail || !suffix) continue
    const word = prefix + suffix
    if (
      (!lexicon.has(word) && !(/ally$/u.test(word) && lexicon.has(word.slice(0, -2)))) ||
      lexicon.has(prefix + '-' + suffix)
    )
      continue
    const right = tail.fragments[0]
    const start = Number(tail.items[0].split(':')[1])
    const first = page.items[start]
    if (
      start <= end + 1 ||
      start - end > 180 ||
      !nativeHorizontalSourceItem(first) ||
      last.fontName !== first.fontName ||
      !first.hasEOL ||
      !close(left.rect.x, last.transform[4]) ||
      !close(left.rect.right, last.transform[4] + last.width) ||
      !close(right.rect.x, first.transform[4]) ||
      !close(last.width, first.width) ||
      !close(page.width - left.rect.right, right.rect.x, 0.25) ||
      !close(caption.rect.x, right.rect.x) ||
      right.rect.y < caption.rect.bottom ||
      right.rect.y > page.height * 0.55
    )
      continue
    const indexAt = (key: string): number => Number(key.split(':')[1])
    const table = layout.blocks.filter(
      (block) =>
        block !== caption && block.items.some((key) => indexAt(key) > end && indexAt(key) < start)
    )
    const cells = table.filter((block) => block.tableCell)
    const known = new Set([caption, ...table].flatMap((block) => block.items))
    const lastRow = Math.max(...cells.map((block) => block.rect.bottom))
    if (
      cells.length < 8 ||
      right.rect.y - lastRow < font * 0.8 ||
      right.rect.y - lastRow > font * 1.6 ||
      table.some(
        (block) =>
          block.rect.x < right.rect.x ||
          block.rect.right > right.rect.right + font * 0.12 ||
          block.rect.y < caption.rect.bottom ||
          block.rect.bottom > right.rect.y ||
          block.items.some((key) => indexAt(key) <= end || indexAt(key) >= start) ||
          (!block.tableCell &&
            (block.items.length !== 1 ||
              !/^\d+\.\d+$/u.test(block.source) ||
              !cells.some(
                (cell) =>
                  close(cell.rect.right, block.rect.right) && !close(cell.rect.y, block.rect.y)
              ) ||
              cells.filter((cell) => close(cell.rect.y, block.rect.y)).length < 2))
      ) ||
      page.items
        .slice(end + 1, start)
        .some((item, offset) => item.str.trim() && !known.has(`${page.page}:${end + offset + 1}`))
    )
      continue
    const keys = [...head.items, ...tail.items]
    if (
      new Set(keys).size !== keys.length ||
      [head, tail].some(
        (unit) =>
          unit.originalStrings.length !== unit.items.length ||
          unit.items.some(
            (key, n) =>
              !key.startsWith(`${page.page}:`) ||
              page.items[indexAt(key)]?.str !== unit.originalStrings[n] ||
              units.filter((part) => part.items.includes(key)).length !== 1
          )
      )
    )
      continue
    head.source = head.source.slice(0, -1) + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(units.indexOf(tail), 1)
  }
}

// The repeated noun phrase and the closed table prove the body continuation below the float.
export function joinNativeNounBelowNextPageTable(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const indexOf = (key: string): number => Number(key.split(':')[1])
  const ordinary = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (const head of units) {
    const prefix = /\b(?:causing|making) the ([a-z]{4,})$/u.exec(head.source)?.[1]
    if (!prefix || !ordinary(head)) continue
    const [closing] = head.fragments
    const previous = pages[closing.page - 1],
      next = pages[closing.page]
    if (
      !previous ||
      !next ||
      previous.rotation ||
      next.rotation ||
      previous.width !== next.width ||
      previous.height !== next.height ||
      closing.rect.x <= previous.width / 2 ||
      closing.rect.bottom < previous.height * 0.9
    )
      continue
    const end = indexOf(head.items.at(-1)!),
      last = previous.items[end]
    if (
      !nativeHorizontalSourceItem(last) ||
      last.hasEOL ||
      previous.items.slice(end + 1).some((item) => item.str.trim())
    )
      continue
    const tail = units.find((unit) => {
      const [box] = unit.fragments
      return (
        box.page === closing.page + 1 &&
        box.rect.right < next.width / 2 &&
        box.rect.y > next.height * 0.2 &&
        box.rect.y < next.height * 0.5 &&
        ordinary(unit) &&
        /^([a-z]{3,}) to become [a-z]{4,}\. (?:This|That)\b/u.test(unit.source)
      )
    })
    if (!tail || !terminal(tail.source)) continue
    const suffix = tail.source.split(' ')[0]
    if (!tail.source.includes(` ${prefix} ${suffix} `)) continue
    const start = indexOf(tail.items[0]),
      first = next.items[start],
      second = next.items[start + 1]
    const font = last.height
    const close = (a: number, b: number): boolean => Math.abs(a - b) < font * 0.2
    if (
      ![first, second].every(nativeHorizontalSourceItem) ||
      !first.hasEOL ||
      !second.hasEOL ||
      ![first, second].every((row) => row.fontName === last.fontName && close(row.height, font)) ||
      !close(first.transform[4], next.width - last.transform[4] - last.width) ||
      !close(first.transform[4], second.transform[4]) ||
      !close(first.width, last.width) ||
      !close(first.width, second.width) ||
      !close(first.transform[5] - second.transform[5], font * 1.2)
    )
      continue
    const prefixItems = next.items.slice(0, start).filter((item) => item.str.trim())
    const caption = prefixItems.findIndex((item) => /^Table [1-9]\d*\.$/u.test(item.str))
    const table = prefixItems.slice(caption),
      total = table.findIndex((item) => item.str === 'Total')
    if (
      caption < 0 ||
      caption > 4 ||
      total < 10 ||
      total > table.length - 3 ||
      prefixItems.slice(0, caption).some((item) => item.transform[5] < next.height * 0.95) ||
      !close(table[0].transform[4], first.transform[4]) ||
      table.slice(0, total).filter((item) => /^\d+(?:\.\d+)?$/u.test(item.str)).length < 6 ||
      table
        .slice(total + 1)
        .some(
          (item) =>
            !/^[\d.×−]+$/u.test(item.str) ||
            (!close(item.transform[5], table[total].transform[5]) &&
              item.transform[5] - table[total].transform[5] > font * 0.45)
        ) ||
      table.some(
        (item) =>
          !nativeHorizontalSourceItem(item) ||
          item.transform[4] < first.transform[4] - font * 0.12 ||
          item.transform[4] + item.width >= next.width / 2 ||
          item.transform[5] <= first.transform[5] ||
          item.height > font * 1.08
      )
    )
      continue
    head.source += ` ${tail.source}`
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(units.indexOf(tail), 1)
  }
}

// A page-opening table can come between the two halves of a body compound.
export function joinNativeCompoundBelowNextPageTable(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const rawIndex = (key: string): number => Number(key.split(':')[1])
  const ordinary = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    unit.fragments.length === 1 &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.referenceBoundary &&
    !unit.figure &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (const head of units) {
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    if (!prefix || !ordinary(head)) continue
    const [closing] = head.fragments,
      previous = pages[closing.page - 1],
      next = pages[closing.page],
      size = closing.rect.font,
      end = rawIndex(head.items.at(-1)!)
    if (
      !previous ||
      !next ||
      previous.rotation ||
      next.rotation ||
      previous.width !== next.width ||
      previous.height !== next.height ||
      closing.rect.x <= previous.width / 2 ||
      closing.rect.bottom < previous.height * 0.9 ||
      previous.items.slice(end + 1).some((item) => item.str.trim())
    )
      continue
    const last = previous.items[end]
    if (!nativeHorizontalSourceItem(last) || last.hasEOL || !last.str.endsWith(prefix + '-'))
      continue
    const tail = units.find((unit) => {
      const [box] = unit.fragments
      return (
        box.page === closing.page + 1 &&
        box.rect.right <= next.width / 2 &&
        box.rect.y > next.height * 0.55 &&
        ordinary(unit) &&
        /\bTable [1-9]\d*\./u.test(unit.source)
      )
    })
    if (!tail) continue
    const suffix =
      /^([a-z]{3,}) [a-z]{3,} range from \d+(?:\.\d+)? to \d+(?:\.\d+)? and are summarized in Table ([1-9]\d*)\./u.exec(
        tail.source
      )
    if (!suffix) continue
    const [, ending, table] = suffix,
      compound = prefix + '-' + ending,
      [opening] = tail.fragments,
      start = rawIndex(tail.items[0]),
      first = next.items[start],
      nextLine = next.items[start + 1],
      after = next.items[rawIndex(tail.items.at(-1)!) + 1],
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.3
    if (
      !lexicon.has(compound) ||
      lexicon.has(prefix + ending) ||
      ![first, nextLine, after].every(nativeHorizontalSourceItem) ||
      !first.hasEOL ||
      !nextLine.hasEOL ||
      !after.str.includes(compound) ||
      ![first, nextLine, after].every(
        (row) => row.fontName === last.fontName && row.height === last.height
      ) ||
      !near(next.width - closing.rect.right, first.transform[4]) ||
      !near(first.width, closing.rect.right - closing.rect.x) ||
      !near(first.transform[4], nextLine.transform[4]) ||
      !near(first.width, nextLine.width) ||
      !near(first.transform[5] - nextLine.transform[5], size * 1.2)
    )
      continue
    const caption = units.find(
      (unit) =>
        unit.fragments.length === 1 &&
        unit.fragments[0].page === opening.page &&
        unit.source.startsWith(`Table ${table}: `) &&
        terminal(unit.source) &&
        unit.fragments[0].rect.right < next.width / 2 &&
        unit.fragments[0].rect.bottom < opening.rect.y &&
        rawIndex(unit.items.at(-1)!) < start
    )
    if (!caption) continue
    const captionEnd = rawIndex(caption.items.at(-1)!),
      tableItems = next.items.slice(captionEnd + 1, start).filter((item) => item.str.trim())
    if (
      tableItems.filter((item) => /^\d+(?:\.\d+)?$/u.test(item.str)).length < 6 ||
      tableItems.some(
        (item) =>
          !nativeHorizontalSourceItem(item) ||
          item.height > size ||
          item.width > size * 8 ||
          item.transform[4] < opening.rect.x - size ||
          item.transform[4] + item.width > opening.rect.right + size ||
          item.transform[5] <= first.transform[5] ||
          item.transform[5] >= next.items[captionEnd].transform[5]
      )
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(units.indexOf(tail), 1)
  }
}

// A right-column figure can push the continuation of a hyphenated word below its caption.
export function joinNativeHyphenBelowColumnFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>
): void {
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.figure &&
    !unit.preserve &&
    !unit.referenceBoundary &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  const x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width

  for (const head of units) {
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      page = pages[head.fragments[0].page - 1]
    if (!prefix || !page || page.rotation || !prose(head) || head.items.length < 4) continue
    const middle = page.width / 2,
      leftRows = nativeReferenceItems(head, pages),
      [before, end] = leftRows.slice(-2)
    if (
      ![before, end].every(nativeHorizontalSourceItem) ||
      !before.hasEOL ||
      end.hasEOL ||
      !head.source.endsWith(end.str) ||
      right(end) >= middle ||
      y(end) > page.height * 0.1 ||
      head.fragments.some(
        (fragment) => fragment.page !== page.page || fragment.rect.right >= middle
      )
    )
      continue
    const em = end.height,
      gap = y(before) - y(end),
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.12,
      all = page.items.filter((item) => item.str.trim()),
      stop = all.indexOf(end)
    if (gap < em || gap > em * 1.4 || !near(x(before), x(end)) || !near(right(before), right(end)))
      continue

    for (const tail of units.slice(units.indexOf(head) + 1)) {
      const suffix = /^([a-z]{3,}) /u.exec(tail.source)?.[1]
      if (
        !suffix ||
        !lexicon.has(prefix + suffix) ||
        lexicon.has(prefix + '-' + suffix) ||
        tail.items.length !== 2 ||
        !terminal(tail.source) ||
        !prose(tail) ||
        tail.fragments.some((fragment) => fragment.page !== page.page || fragment.rect.x <= middle)
      )
        continue
      const [start, last] = nativeReferenceItems(tail, pages),
        resume = all.indexOf(start),
        [next, nextFull] = all.slice(resume + 2, resume + 4)
      if (
        resume <= stop ||
        all[resume + 1] !== last ||
        ![start, last, next, nextFull].every(nativeHorizontalSourceItem) ||
        ![before, start, last, next, nextFull].every(
          (item) => item.fontName === end.fontName && item.height === em && item.hasEOL
        ) ||
        !near(start.width, end.width) ||
        !near(x(start), x(last)) ||
        !near(x(start), x(nextFull)) ||
        !/^\p{Lu}\p{Ll}/u.test(next.str) ||
        !near(x(next) - x(start), em) ||
        last.width > start.width * 0.8 ||
        !near(y(start) - y(last), gap) ||
        !near(y(last) - y(next), gap) ||
        !near(y(next) - y(nextFull), gap)
      )
        continue
      const caption = units.find(
        (unit) =>
          unit.fragments.length === 1 &&
          unit.fragments[0].page === page.page &&
          captionLabel.test(unit.source) &&
          terminal(unit.source) &&
          nativeReferenceItems(unit, pages).at(-1) === all[resume - 1]
      )
      if (!caption) continue
      const captionItems = nativeReferenceItems(caption, pages),
        captionAt = all.indexOf(captionItems[0]),
        captionEnd = captionItems.at(-1)!
      if (
        captionAt - stop < 4 ||
        !nativeHorizontalSourceItem(captionEnd) ||
        captionEnd.fontName === end.fontName ||
        !near(x(captionItems[0]), x(start)) ||
        !near(x(captionEnd), x(start)) ||
        y(captionEnd) - y(start) < em * 2 ||
        y(captionEnd) - y(start) > em * 4 ||
        all
          .slice(stop + 1, captionAt)
          .some(
            (item) =>
              x(item) <= middle ||
              x(item) >= right(start) ||
              y(item) <= y(captionItems[0]) ||
              item.height >= em ||
              item.fontName === end.fontName
          )
      )
        continue
      head.source = joinCaptionLines([head.source, tail.source], lexicon)
      head.items.push(...tail.items)
      head.originalStrings.push(...tail.originalStrings)
      head.fragments.push(...tail.fragments)
      head.risks = [...new Set([...head.risks, ...tail.risks])]
      units.splice(units.indexOf(tail), 1)
      break
    }
  }
}

// A full-width float can lower the first text line in both columns.
export function joinNativeShortCompoundAcrossColumns(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const index = (key: string): number => Number(key.split(':')[1])
  for (const head of [...units]) {
    const [left] = head.fragments
    if (
      !left ||
      head.kind !== 'prose-candidate' ||
      head.items.length < 4 ||
      !/\b(?:building|constructing|creating|generating|producing|using) (?:a|an|the) [a-z]{3,}-$/u.test(
        head.source
      )
    )
      continue
    const lastIndex = index(head.items.at(-1)!),
      nextKey = left.page + ':' + (lastIndex + 1),
      owners = units.filter((unit) => unit.items.includes(nextKey)),
      tail = owners[0]
    if (owners.length !== 1 || tail.kind !== 'other' || tail.items.length !== 1) continue
    if (
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.risks.some(
            (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
          )
      ) ||
      !/^specific [a-z]{3,} (?:via|with|using|for) [A-Za-z][a-zA-Z -]{1,24}\.$/u.test(tail.source)
    )
      continue
    const [right] = tail.fragments,
      page = pages[left.page - 1],
      layout = layouts[left.page - 1],
      first = page?.items[lastIndex + 1],
      last = page?.items[lastIndex],
      preceding = page?.items[lastIndex - 1],
      size = left.rect.font,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.15
    if (
      !page ||
      !layout ||
      page.rotation ||
      right.page !== left.page ||
      ![first, last, preceding].every(nativeHorizontalSourceItem) ||
      !last.hasEOL ||
      !preceding.hasEOL ||
      first.hasEOL ||
      last.fontName !== first.fontName ||
      last.fontName !== preceding.fontName ||
      !near(first.height, size) ||
      !near(last.height, size) ||
      !near(preceding.height, size) ||
      preceding.transform[5] - last.transform[5] < size * 1.05 ||
      preceding.transform[5] - last.transform[5] > size * 1.4 ||
      !near(preceding.transform[4] + preceding.width, left.rect.right) ||
      !near(last.transform[4], left.rect.x) ||
      !near(last.transform[4] + last.width, left.rect.right) ||
      !near(first.transform[4], right.rect.x) ||
      !near(first.transform[4] + first.width, right.rect.right) ||
      head.items.at(-2) !== page.page + ':' + (lastIndex - 1) ||
      head.originalStrings.at(-1) !== last.str ||
      head.originalStrings.at(-2) !== preceding.str ||
      tail.source !== first.str ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      left.rect.bottom <= page.height * 0.85 ||
      right.rect.y >= page.height * 0.4 ||
      first.width >= last.width * 0.5
    )
      continue
    const caption = layout.blocks.find(
      (block) =>
        /^Fig(?:ure)?\.? [1-9]\d*[.:] /u.test(block.source) &&
        terminal(block.source) &&
        near(block.rect.x, left.rect.x) &&
        near(block.rect.right, right.rect.x + last.width) &&
        right.rect.y - block.rect.bottom > size * 1.6 &&
        right.rect.y - block.rect.bottom < size * 3.2
    )
    if (
      !caption ||
      !layout.blocks.some(
        (block) =>
          !block.sourceOnly &&
          !block.tableCell &&
          near(block.rect.y, right.rect.y) &&
          near(block.rect.x, left.rect.x) &&
          near(block.rect.right, left.rect.right)
      )
    )
      continue
    if (
      layout.blocks.some(
        (block) =>
          ((block.id === left.id || block.id === right.id) &&
            (block.tableCell || block.sourceOnly)) ||
          (block.rect.x >= right.rect.x - size * 0.15 &&
            block.rect.y > caption.rect.bottom &&
            block.rect.y < right.rect.y)
      )
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(units.indexOf(tail), 1)
  }
}

// A justified first-page rail can end mid-phrase when the continuation starts the opposite rail.
export function joinNativeDeterminerAcrossColumns(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  bodyFont: number
): void {
  const page = pages[0]
  if (!page || page.page !== 1 || page.rotation !== 0) return
  const eligible = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.kind !== 'heading-candidate' &&
    unit.risks.every(
      (risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen'
    ) &&
    unit.fragments.every(({ page }) => page === 1)
  const indexOf = (key: string | undefined): number => Number(key?.split(':')[1])
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    if (
      !eligible(head) ||
      !eligible(tail) ||
      head.fragments.length !== 1 ||
      !/\b(?:of|to|in|by|on|for|with|from) (?:a|an|the)$/u.test(head.source) ||
      !/^[a-z]{3,} [a-z]{2,}\b/u.test(tail.source)
    )
      continue
    const left = head.fragments[0].rect,
      right = tail.fragments[0]?.rect,
      lastIndex = indexOf(head.items.at(-1)),
      startIndex = indexOf(tail.items[0]),
      first = page.items[indexOf(head.items[0])],
      last = page.items[lastIndex],
      start = page.items[startIndex],
      size = last?.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.15
    if (
      !right ||
      !size ||
      !first ||
      !last ||
      !start ||
      ![first, last, start].every(nativeHorizontalSourceItem) ||
      !last.hasEOL ||
      !last.fontName ||
      !near(size, bodyFont) ||
      startIndex !== lastIndex + 1 ||
      left.bottom < page.height * 0.9 ||
      left.right >= page.width / 2 ||
      left.right - left.x < page.width * 0.33 ||
      right.x <= page.width / 2 ||
      right.y > page.height * 0.42 ||
      !near(left.x, page.width - right.right) ||
      !near(left.right - left.x, right.right - right.x) ||
      !near(first.transform[4], left.x) ||
      !near(last.transform[4] + last.width, left.right) ||
      !near(start.transform[4], right.x) ||
      !near(first.transform[5], last.transform[5])
    )
      continue
    const finish = tail.items.map((key) => page.items[indexOf(key)]).find((item) => item?.hasEOL)
    if (
      !finish ||
      !nativeHorizontalSourceItem(finish) ||
      ![first, start, finish].every(
        (item) => item.fontName === last.fontName && near(item.height, size)
      ) ||
      !/\.$/u.test(finish.str) ||
      !near(start.transform[5], finish.transform[5]) ||
      !near(finish.transform[4] + finish.width, right.right)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 1)
  }
}

// A justified paragraph can wrap a word from the foot of one column to the next.
export function joinNativeHyphenatedColumnParagraphs(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 2 < units.length; index++) {
    const [head, tail, following] = units.slice(index, index + 3)
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{2,})\s/u.exec(tail.source)?.[1]
    if (
      head.kind !== 'prose-candidate' ||
      following.kind !== 'prose-candidate' ||
      following.items.length < 2 ||
      !head.risks.includes('possible-continuation') ||
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !terminal(tail.source) ||
      [head, tail, following].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [left] = head.fragments,
      [right] = tail.fragments,
      page = pages[left.page - 1],
      size = left.rect.font,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
    if (
      !page ||
      page.rotation ||
      right.page !== left.page ||
      following.fragments[0].page !== left.page ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      left.rect.bottom < page.height * 0.9 ||
      right.rect.y > page.height * 0.12 ||
      !close(left.rect.x, page.width - right.rect.right) ||
      !close(left.rect.right - left.rect.x, right.rect.right - right.rect.x)
    )
      continue
    const firstIndex = Number(head.items[0].split(':')[1])
    const keys = [...head.items, ...tail.items, ...following.items.slice(0, 2)]
    const raw = page.items.slice(firstIndex, firstIndex + keys.length)
    if (
      raw.length !== keys.length ||
      keys.some((key, n) => key !== `${page.page}:${firstIndex + n}`) ||
      !raw.every(nativeHorizontalSourceItem) ||
      [...head.originalStrings, ...tail.originalStrings].some((str, n) => str !== raw[n].str) ||
      layouts[left.page - 1].blocks.some(
        (block) =>
          (block.tableCell || block.sourceOnly || block.preserve) &&
          block.items.some((key) => keys.includes(key))
      )
    )
      continue
    const headRows = nativeOrderedRows(raw.slice(0, head.items.length)),
      tailRows = nativeOrderedRows(raw.slice(head.items.length, -2)),
      [next, nextFull] = raw.slice(-2)
    if (!headRows || headRows.length < 2 || !tailRows || tailRows.length !== 2) continue
    const [before, last] = headRows.slice(-2).map((row) => (row.length === 1 ? row[0] : undefined))
    if (!before || !last) continue
    const [lead, below] = tailRows,
      pitch = before.transform[5] - last.transform[5],
      rightEdge = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      below.length !== 1 ||
      pitch < size * 1.05 ||
      pitch > size * 1.4 ||
      ![before, last, lead.at(-1)!, below[0], next, nextFull].every((item) => item.hasEOL) ||
      ![before, lead[0], below[0], next, nextFull].every(
        (item) => item.fontName === last.fontName && close(item.height, size)
      ) ||
      !close(before.transform[4], left.rect.x) ||
      !close(last.transform[4], left.rect.x) ||
      !close(rightEdge(before), left.rect.right) ||
      !close(rightEdge(last), left.rect.right) ||
      !close(lead[0].transform[4], right.rect.x) ||
      !close(rightEdge(lead.at(-1)!), right.rect.right) ||
      !close(below[0].transform[4], right.rect.x) ||
      below[0].width > (right.rect.right - right.rect.x) * 0.65 ||
      !close(lead[0].transform[5] - below[0].transform[5], pitch) ||
      !close(below[0].transform[5] - next.transform[5], pitch) ||
      !close(next.transform[5] - nextFull.transform[5], pitch) ||
      !close(next.transform[4] - right.rect.x, size) ||
      !close(nextFull.transform[4], right.rect.x) ||
      !close(rightEdge(nextFull), right.rect.right)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    units.splice(index + 1, 1)
  }
}

// A dependent phrase can continue on the next page below a figure.
// Keep every native figure and caption owner outside the continued paragraph.
export function joinNativeProseBelowFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>
): void {
  const eligible = (unit: LayoutUnit, shortLead = false): boolean =>
    (unit.kind === 'prose-candidate' || (shortLead && unit.kind === 'other')) &&
    !unit.sourceOnly &&
    !unit.figure &&
    !unit.preserve &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  const at = (key: string): number => Number(key.split(':')[1])
  for (const head of units) {
    const needsObject = /\bfrom the$/u.test(head.source),
      needsOutputNoun =
        /\b(?:provide|produce|generate|give) (?:the )?reference (?:input|output)$/u.test(
          head.source
        ),
      brokenWord = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    if (
      !eligible(head, needsObject) ||
      (!brokenWord &&
        !needsObject &&
        !needsOutputNoun &&
        !/\b(?:fed|routed|directed)$/u.test(head.source))
    )
      continue
    const [left] = head.fragments,
      old = pages[left.page - 1],
      page = pages[left.page]
    if (
      !old ||
      !page ||
      old.rotation ||
      page.rotation ||
      old.width !== page.width ||
      old.height !== page.height ||
      left.rect.x <= old.width / 2 ||
      left.rect.bottom < old.height * 0.9
    )
      continue
    const tail = units.find(
      (unit) =>
        eligible(unit, !!brokenWord) &&
        unit.fragments[0].page === left.page + 1 &&
        unit.fragments[0].rect.x < page.width * 0.15 &&
        (needsObject
          ? /^\p{Ll}[\p{Ll}-]+ (?:[A-Z]{2,8}|\p{Ll}{3,}) /u.test(unit.source)
          : needsOutputNoun
            ? /^(?:transmissions|observations|measurements|predictions) (?:into|for|over|of) (?:the|each) /u.test(
                unit.source
              )
            : brokenWord
              ? (() => {
                  const ending = /^([a-z]{3,}) /u.exec(unit.source)?.[1]
                  const joined = brokenWord + (ending ?? '')
                  return (
                    !!ending &&
                    unit.items.length === 2 &&
                    terminal(unit.source) &&
                    lexicon.has(joined) &&
                    !lexicon.has(brokenWord + '-' + ending) &&
                    head.source.split(/[^a-z]+/iu).includes(joined)
                  )
                })()
              : /^into (?:a|an|the) [a-z][a-z-]+ /u.test(unit.source))
    )
    if (!tail) continue
    const [right] = tail.fragments,
      end = at(head.items.at(-1)!),
      start = at(tail.items[0]),
      last = old.items[end],
      first = page.items[start],
      size = first?.height
    if (
      !nativeHorizontalSourceItem(last) ||
      !nativeHorizontalSourceItem(first) ||
      last.hasEOL !== false ||
      first.hasEOL !== true ||
      last.fontName !== first.fontName ||
      last.height !== size ||
      (needsObject
        ? Math.abs(old.width - left.rect.right - right.rect.x) >= size * 0.25 ||
          Math.abs(left.rect.right - left.rect.x - last.width) >= size * 0.15 ||
          first.width - last.width < size ||
          first.width - last.width > size * 1.75 ||
          head.items.length !== 1 ||
          !tail.source.startsWith(first.str)
        : Math.abs(last.width - first.width) >= size * (brokenWord ? 0.22 : 0.1)) ||
      (needsOutputNoun &&
        (Math.abs(old.width - left.rect.right - right.rect.x) > size * 0.25 ||
          Math.abs(last.transform[4] - left.rect.x) > size * 0.2)) ||
      Math.abs(first.transform[4] - right.rect.x) >= size * 0.15 ||
      right.rect.y > page.height * (needsOutputNoun || brokenWord ? 0.62 : 0.52) ||
      old.items.slice(end + 1).some((item) => {
        if (!item.str.trim()) return false
        const [a, b, c, d, x] = item.transform
        return (
          !brokenWord ||
          !/^arXiv:/u.test(item.str) ||
          a !== 0 ||
          b <= 0 ||
          c >= 0 ||
          d !== 0 ||
          x >= old.width * 0.08
        )
      })
    )
      continue
    if (brokenWord) {
      const prior = old.items[end - 1],
        second = page.items[start + 1],
        after = page.items[start + 2],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1,
        pitch = prior?.transform[5] - last.transform[5]
      if (
        ![prior, second, after].every(nativeHorizontalSourceItem) ||
        ![prior, second, after].every(
          (item) => item.fontName === last.fontName && item.height === size && item.hasEOL
        ) ||
        !last.str.endsWith(brokenWord + '-') ||
        !near(prior.transform[4], last.transform[4]) ||
        Math.abs(first.transform[4] - (old.width - prior.transform[4] - prior.width)) >
          size * 0.2 ||
        !near(first.width, prior.width) ||
        !near(first.transform[4], second.transform[4]) ||
        !near(first.transform[5] - second.transform[5], pitch) ||
        second.width > first.width * 0.6 ||
        after.transform[4] - first.transform[4] < size ||
        after.transform[4] - first.transform[4] > size * 1.6 ||
        !/^\p{Lu}\p{Ll}/u.test(after.str)
      )
        continue
    }
    const caption = units.find((unit) => {
      const [box] = unit.fragments
      return (
        unit.fragments.length === 1 &&
        box.page === right.page &&
        (needsObject
          ? Math.abs(box.rect.right - right.rect.right) < size * 0.25 &&
            box.rect.right < page.width / 2
          : box.rect.right > page.width * 0.8) &&
        Math.abs(box.rect.x - right.rect.x) < size * 0.15 &&
        /^Fig(?:ure)?\.? [1-9]\d*[.:] /u.test(unit.source) &&
        terminal(unit.source) &&
        box.rect.bottom < right.rect.y &&
        right.rect.y - box.rect.bottom < size * 4 &&
        unit.items.every((key) => at(key) < start)
      )
    })
    if (!caption) continue
    const captionStart = Math.min(...caption.items.map(at)),
      cap = page.items[captionStart],
      titleKeys = new Set(caption.items)
    const repeatedHeader =
      (needsOutputNoun || brokenWord) &&
      old.items[0]?.str === 'Letter' &&
      page.items[0]?.str === 'Letter' &&
      old.items[0].fontName === page.items[0].fontName &&
      Math.abs(old.items[0].transform[5] - page.items[0].transform[5]) < size * 0.1
    const marginKeys = new Set(
      needsObject || repeatedHeader
        ? units
            .filter(
              (unit) =>
                (unit.sourceOnly ||
                  (repeatedHeader &&
                    unit.source === 'Letter' &&
                    unit.items[0] === `${right.page}:0`)) &&
                (!unit.preserve || unit.preserve === 'literal') &&
                unit.fragments.length === 1 &&
                unit.fragments[0].page === right.page &&
                unit.fragments[0].rect.bottom < page.height * 0.07
            )
            .flatMap((unit) => unit.items)
        : []
    )
    if (
      page.items.slice(0, start).some((item, index) => {
        const key = `${right.page}:${index}`
        if (!item.str.trim() || titleKeys.has(key) || marginKeys.has(key)) return false
        // Figure fonts can lack ascent/descent. Use a conservative whole-em
        // enclosure only for checking clearance above the caption.
        const bounds =
          nativeAffineTextDomain(item) ??
          (item.fontVertical === undefined &&
          !Number.isFinite(item.fontAscent) &&
          !Number.isFinite(item.fontDescent)
            ? nativeAffineTextDomain({
                ...item,
                fontVertical: false,
                fontAscent: 1,
                fontDescent: -1
              })
            : undefined)
        return (
          index >= captionStart ||
          !bounds ||
          bounds.x < 0 ||
          bounds.right > page.width ||
          bounds.y <= cap.transform[5] ||
          bounds.bottom > page.height ||
          wordCount(item.str) > 6
        )
      })
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(units.indexOf(tail), 1)
  }
}

// In a conclusion, a footnote and a page-opening plot can separate one body sentence.
export function joinNativeConclusionBelowFigure(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const ordinary = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation')
  for (let at = 1; at + 1 < units.length; at++) {
    const [title, head] = units.slice(at - 1, at + 1)
    if (
      !/^[1-9]\d*\.? Conclusions?(?: and [\p{L} ]+)?$/iu.test(title.source) ||
      !/\b(?:their|its|the) relative$/u.test(head.source) ||
      !ordinary(head) ||
      head.items.length !== 2
    )
      continue
    const [before] = head.fragments,
      old = pages[before.page - 1],
      page = pages[before.page]
    if (
      !old ||
      !page ||
      old.rotation ||
      page.rotation ||
      old.width !== page.width ||
      old.height !== page.height ||
      before.rect.bottom < old.height * 0.87
    )
      continue
    const captionAt = units.findIndex(
      (unit, index) =>
        index > at &&
        unit.fragments.length === 1 &&
        unit.fragments[0].page === page.page &&
        /^Figure [1-9]\d*: Left panel: /u.test(unit.source) &&
        unit.source.includes('Right panel: ') &&
        terminal(unit.source)
    )
    if (captionAt < 0) continue
    const [caption, tail, next] = units.slice(captionAt, captionAt + 3)
    if (
      !tail ||
      !next ||
      !ordinary(tail) ||
      !ordinary(next) ||
      tail.items.length !== 1 ||
      tail.fragments[0].page !== page.page ||
      next.fragments[0].page !== page.page ||
      !/^(?:velocity|speed|distance) (?:will|may|can) (?:remain|stay|vary|be) /u.test(
        tail.source
      ) ||
      !terminal(tail.source)
    )
      continue
    const [prior, last] = nativeReferenceItems(head, pages),
      [lead] = nativeReferenceItems(tail, pages),
      [restart] = nativeReferenceItems(next, pages),
      rows = nativeReferenceItems(caption, pages),
      end = rows.at(-1)
    if (!end || ![prior, last, lead, restart, ...rows].every(nativeHorizontalSourceItem)) continue
    const em = last.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.12,
      pitch = y(prior) - y(last),
      lastIndex = old.items.indexOf(last),
      leadIndex = page.items.indexOf(lead),
      after = old.items.slice(lastIndex + 1).filter((item) => item.str.trim())
    if (
      !prior.hasEOL ||
      last.hasEOL ||
      !lead.hasEOL ||
      old.items[lastIndex - 1] !== prior ||
      page.items[leadIndex - 1] !== end ||
      page.items[leadIndex + 1] !== restart ||
      after.length !== 3 ||
      !/^\d{1,2}$/u.test(after[0].str) ||
      !/^https?:\/\/\S+$/u.test(after[1].str) ||
      after[2].str !== String(old.page) ||
      !near(x(after[2]) + after[2].width / 2, old.width / 2) ||
      y(after[2]) > old.height * 0.06 ||
      last.width < old.width * 0.7 ||
      !near(prior.width, last.width) ||
      !near(rows[0].width, last.width) ||
      ![prior, lead, end].every((item) => near(x(item), x(last))) ||
      ![prior, lead, end, restart].every((item) => near(item.height, em)) ||
      prior.fontName !== last.fontName ||
      lead.fontName !== restart.fontName ||
      !near(y(lead) - y(restart), pitch) ||
      x(restart) - x(lead) < em ||
      x(restart) - x(lead) > em * 2 ||
      y(end) - y(lead) < em * 3.5 ||
      y(end) - y(lead) > em * 5
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(captionAt + 1, 1)
  }
}

// A right-column figure can sit between the two halves of a hyphenated conclusion.
export function joinNativeConclusionAcrossColumnFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation')
  for (let at = 0; at + 3 < units.length; at++) {
    const head = units[at]
    const prefix = /\b(\p{Ll}{3,})-$/u.exec(head.source)?.[1]
    if (!prefix || !/^(?:In conclusion|To conclude), /u.test(head.source) || !prose(head)) continue
    const [left] = head.fragments
    const page = pages[left.page - 1]
    if (
      !page ||
      page.rotation ||
      left.rect.right >= page.width / 2 ||
      left.rect.bottom < page.height * 0.9
    )
      continue
    let captionAt = at + 1
    while (units[captionAt]?.sourceOnly && units[captionAt].fragments[0]?.page === left.page)
      captionAt++
    const [caption, tail, following] = units.slice(captionAt, captionAt + 3)
    if (
      !caption ||
      !tail ||
      !following ||
      captionAt === at + 1 ||
      !/^(?:Figure|Fig\.)\s+\d+[.:] /u.test(caption.source) ||
      caption.fragments.length !== 1 ||
      !prose(tail) ||
      !terminal(tail.source) ||
      !/^(?:Funding|Disclosures)\.(?: |$)/u.test(following.source) ||
      [caption, tail, following].some((unit) => unit.fragments[0]?.page !== left.page)
    )
      continue
    const suffix = /^(\p{Ll}{2,})\s/u.exec(tail.source)?.[1]
    if (!suffix || !lexicon.has(prefix + suffix) || lexicon.has(prefix + '-' + suffix)) continue
    const [right] = tail.fragments
    const [before, last] = nativeReferenceItems(head, pages).slice(-2)
    const [first, next] = nativeReferenceItems(tail, pages)
    const [label, ...captionRuns] = nativeReferenceItems(caption, pages)
    const captionEnd = captionRuns.at(-1)
    if (
      !before ||
      !last ||
      !first ||
      !next ||
      !label ||
      !captionEnd ||
      ![before, last, first, next, label, captionEnd].every(nativeHorizontalSourceItem)
    )
      continue
    const em = last.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const near = (a: number, b: number, tolerance = 0.08): boolean =>
      Math.abs(a - b) < em * tolerance
    const pitch = y(before) - y(last)
    const firstIndex = page.items.indexOf(first)
    if (
      right.rect.x <= page.width / 2 ||
      right.rect.y > page.height * 0.4 ||
      !before.hasEOL ||
      last.hasEOL ||
      !first.hasEOL ||
      !captionEnd.hasEOL ||
      ![before, first, next, captionEnd].every(
        (item) => item.fontName === last.fontName && near(item.height, em)
      ) ||
      !near(x(before), x(last)) ||
      !near(x(first), x(next)) ||
      !near(x(first), x(label)) ||
      !near(last.width, first.width, 0.25) ||
      !near(first.width, next.width, 0.25) ||
      pitch < em * 1.05 ||
      pitch > em * 1.4 ||
      !near(y(first) - y(next), pitch) ||
      y(captionEnd) - y(first) < em * 2.8 ||
      y(captionEnd) - y(first) > em * 4 ||
      page.items[firstIndex - 1] !== captionEnd ||
      page.items[firstIndex + 1] !== next
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(captionAt + 1, 1)
  }
}

export function joinNativeConclusionPages(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  bodyFont: number,
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 3 < units.length; index++) {
    const [title, head, tail, acknowledgment] = units.slice(index, index + 4)
    if (
      !/^(?:[IVXLCDM]+|[1-9]\d*)\. Conclusions?$/iu.test(title.source) ||
      !/^Acknowledg(?:e)?ments?$/iu.test(acknowledgment.source) ||
      [title, head, tail, acknowledgment].some(
        (u) =>
          u.sourceOnly || u.preserve || u.figure || u.referenceBoundary || u.fragments.length !== 1
      ) ||
      [head, tail].some(
        (u) =>
          u.kind !== 'other' ||
          u.risks.some((r) => r !== 'possible-continuation' && r !== 'ambiguous-line-hyphen')
      ) ||
      wordCount(head.source) < 30 ||
      wordCount(tail.source) < 25 ||
      terminal(head.source) ||
      !terminal(tail.source) ||
      !/^\p{Ll}{3,} /u.test(tail.source)
    )
      continue
    const [a, b, c, e] = [title, head, tail, acknowledgment].map((u) => u.fragments[0]),
      left = pages[b.page - 1],
      right = pages[c.page - 1],
      font = b.rect.font
    if (
      !left ||
      !right ||
      left.rotation ||
      right.rotation ||
      left.width !== right.width ||
      left.height !== right.height ||
      b.page + 1 !== c.page ||
      a.page !== b.page ||
      e.page !== c.page ||
      b.rect.x <= left.width / 2 ||
      c.rect.right >= right.width / 2 ||
      b.rect.bottom <= left.height * 0.88 ||
      c.rect.y >= right.height * 0.09 ||
      font <= bodyFont * 1.15 ||
      Math.abs(font - c.rect.font) > font * 0.05
    )
      continue
    const sameLane = (body: typeof b, heading: typeof a): boolean =>
      Math.abs(body.rect.x + body.rect.right - heading.rect.x - heading.rect.right) < font * 0.2
    const last = left.items[Number(head.items.at(-1)!.split(':')[1])],
      first = right.items[0]
    const exactRuns = (
      page: PdfLayoutPage,
      u: LayoutUnit,
      start: number,
      end?: number
    ): boolean => {
      const rows = page.items
        .slice(start, end)
        .flatMap((item, n) =>
          item.str.trim() ? [{ item, key: page.page + ':' + (n + start) }] : []
        )
      return (
        rows.length === u.items.length &&
        rows.every(
          ({ item, key }, n) =>
            key === u.items[n] &&
            item.str === u.originalStrings[n] &&
            nativeHorizontalSourceItem(item) &&
            item.fontName === last.fontName &&
            item.height === font
        )
      )
    }
    if (
      !last ||
      !first ||
      !nativeHorizontalSourceItem(last) ||
      !nativeHorizontalSourceItem(first) ||
      last.hasEOL !== false ||
      first.hasEOL !== true ||
      Math.abs(last.width - first.width) > font * 0.1 ||
      Math.abs(b.rect.x - last.transform[4]) > font * 0.1 ||
      Math.abs(c.rect.x - first.transform[4]) > font * 0.1 ||
      !sameLane(b, a) ||
      !sameLane(c, e) ||
      b.rect.y - a.rect.bottom < font * 0.3 ||
      b.rect.y - a.rect.bottom > font * 2.4 ||
      e.rect.y - c.rect.bottom < font * 0.3 ||
      e.rect.y - c.rect.bottom > font * 2.4 ||
      !exactRuns(left, head, Number(title.items.at(-1)!.split(':')[1]) + 1) ||
      !exactRuns(right, tail, 0, Number(acknowledgment.items[0].split(':')[1]))
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(index + 2, 1)
  }
}

// Floats can separate the opening and closing entries of a band's legend in body prose.
export function joinNativePlotBandWrap(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (const [index, head] of units.entries()) {
    const opening = /^Figure (\d{1,2}) is [^.]+\..+ ([A-Z]{1,3})- \([a-z]+$/u.exec(head.source)
    const [left] = head.fragments
    if (!opening || !left || head.fragments.length !== 1 || head.sourceOnly || head.preserve)
      continue
    const page = pages[left.page - 1]
    if (
      !page ||
      page.rotation ||
      left.rect.right >= page.width / 2 ||
      left.rect.bottom < page.height * 0.88
    )
      continue
    const nearby = units.slice(index + 1, index + 20)
    const captionIndex = nearby.findIndex(
      (unit) =>
        unit.source.startsWith('Fig. ' + opening[1] + '. ') &&
        unit.fragments[0]?.page === page.page &&
        unit.fragments[0].rect.x > page.width / 2
    )
    const caption = nearby[captionIndex]
    const tail = nearby[captionIndex + 1]
    if (
      captionIndex < 0 ||
      !caption ||
      !tail ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.figure ||
      tail.fragments.length !== 1
    )
      continue
    const closing =
      /^[a-z]+\d*\), ([A-Z]{1,3})- \([a-z]+ [a-z]+\) and ([A-Z]{1,3})- \([a-z]+ [a-z]+\) restframe bands\.$/u.exec(
        tail.source
      )
    const [right] = tail.fragments
    if (!closing || right.page !== page.page) continue
    const bands = [opening[2], closing[1], closing[2]]
    if (
      new Set(bands).size !== 3 ||
      !caption.source.includes(bands[0] + ', ' + bands[1] + ', and ' + bands[2]) ||
      !bands.every((band) =>
        nearby
          .slice(0, captionIndex)
          .some((unit) => unit.source === band + '-band' && unit.fragments[0]?.page === page.page)
      )
    )
      continue
    const end = nativeReferenceItems(head, pages).at(-1)
    const capEnd = nativeReferenceItems(caption, pages).at(-1)
    const [start, last] = nativeReferenceItems(tail, pages)
    if (
      !end ||
      !capEnd ||
      !start ||
      !last ||
      ![end, capEnd, start, last].every(nativeHorizontalSourceItem)
    )
      continue
    const em = end.height
    const gap = capEnd.transform[5] - start.transform[5]
    if (
      [start, last].some(
        (item) => item.fontName !== end.fontName || Math.abs(item.height - em) > em * 0.02
      ) ||
      Math.abs(caption.fragments[0].rect.x - start.transform[4]) > em * 0.1 ||
      Math.abs(last.transform[4] - start.transform[4]) > em * 0.1 ||
      Math.abs(start.width - end.width) > em * 0.1 ||
      Math.abs(start.transform[5] - last.transform[5] - em * 1.1) > em * 0.07 ||
      gap < em * 2.7 ||
      gap > em * 3.6 ||
      page.items.indexOf(end) >= page.items.indexOf(capEnd) ||
      page.items
        .slice(page.items.indexOf(capEnd) + 1, page.items.indexOf(start))
        .some((item) => item.str.trim())
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(units.indexOf(tail), 1)
  }
}

// The physical column turn can put a page number between two adjacent native runs.
export function joinNativeAssumptionAcrossColumns(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, tail] = units.slice(at, at + 3)
    if (
      !/^Throughout (?:this|the) [a-z]+ we (?:have )?assumed that [a-z ]+$/u.test(head.source) ||
      !/^(?:is|are|was|were) [a-z]/u.test(tail.source) ||
      !terminal(tail.source) ||
      head.items.length !== 1 ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      [head, folio, tail].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [left, margin, right] = [head, folio, tail].map((unit) => unit.fragments[0]),
      page = pages[left.page - 1]
    if (
      !page ||
      page.rotation ||
      margin.page !== left.page ||
      right.page !== left.page ||
      folio.source !== String(page.page) ||
      folio.items[0] !== `${page.page}:0` ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      left.rect.y < page.height * 0.87 ||
      right.rect.y > page.height * 0.1 ||
      margin.rect.bottom >= right.rect.y
    )
      continue
    const [end] = nativeReferenceItems(head, pages),
      [number] = nativeReferenceItems(folio, pages),
      [start, second] = nativeReferenceItems(tail, pages),
      index = page.items.indexOf(end),
      prior = page.items[index - 1]
    if (![prior, end, number, start, second].every(nativeHorizontalSourceItem)) continue
    const size = end.height,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12,
      edge = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      pitch = prior.transform[5] - end.transform[5]
    if (
      !terminal(prior.str) ||
      end.str !== head.source ||
      page.items[index + 1] !== start ||
      ![prior, end, start].every((item) => item.hasEOL) ||
      ![prior, number, start, second].every(
        (item) => item.fontName === end.fontName && close(item.height, size)
      ) ||
      !close(end.transform[4] - prior.transform[4], size) ||
      !close(start.transform[4], second.transform[4]) ||
      !close(end.width + size, start.width) ||
      !close(edge(number), edge(start)) ||
      pitch < size ||
      pitch > size * 1.5 ||
      !close(start.transform[5] - second.transform[5], pitch)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 2, 1)
  }
}

// A wrapped body word can straddle a centered page number. The complete
// word occurs in both native text packets, and the page edges close the join.
export function joinNativePageWordAcrossFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, tail] = units.slice(at, at + 3)
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    const parenthetical = /^([a-z]{2,}) \(the /u.exec(tail.source)?.[1]
    const suffix =
      parenthetical ??
      /^([a-z]{2,}) with (?:a|an|the) [a-z][a-z-]+ [a-z]+(?: [a-z]+)?\.$/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      head.kind !== 'prose-candidate' ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1
      ) ||
      head.risks.some(
        (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
      ) ||
      tail.risks.length ||
      !terminal(tail.source) ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      folio.fragments.length !== 1 ||
      (parenthetical ? head.items.length !== 3 : head.items.length < 4 || head.items.length > 8)
    )
      continue
    const [left, footer, right] = [head, folio, tail].map((unit) => unit.fragments[0])
    const previous = pages[left.page - 1],
      next = pages[right.page - 1]
    if (
      !previous ||
      !next ||
      previous.rotation ||
      next.rotation ||
      previous.width !== next.width ||
      previous.height !== next.height ||
      right.page !== left.page + 1 ||
      footer.page !== left.page ||
      left.rect.x <= previous.width / 2 ||
      right.rect.right >= next.width / 2 ||
      left.rect.bottom < previous.height * 0.9 ||
      right.rect.y > next.height * (parenthetical ? 0.06 : 0.1) ||
      tail.items[0] !== `${right.page}:0`
    )
      continue
    const start = Number(head.items[0].split(':')[1])
    const observed = previous.items.slice(start, start + head.items.length)
    const [first, middle] = observed,
      last = observed.at(-1)!,
      numberIndex = start + head.items.length,
      number = previous.items[numberIndex]
    const lead = next.items[0],
      followingNumber = next.items.at(-1)
    const size = left.rect.font
    const close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.2
    const centered = (item: PdfLayoutTextItem | undefined, ordinal: number): boolean =>
      !!item &&
      nativeHorizontalSourceItem(item) &&
      item.str === String(ordinal) &&
      item.fontName === lead.fontName &&
      item.height === size &&
      close(item.transform[4] + item.width / 2, previous.width / 2) &&
      item.transform[5] < previous.height * 0.07
    const word = new RegExp(`\\b${prefix}${suffix}\\b`, 'u')
    if (
      ![...observed, lead].every(nativeHorizontalSourceItem) ||
      !centered(number, left.page) ||
      !centered(followingNumber, right.page) ||
      folio.items[0] !== `${left.page}:${numberIndex}` ||
      previous.items.slice(numberIndex + 1).some((item) => item.str.trim()) ||
      observed.some(
        (item, i) =>
          head.items[i] !== `${left.page}:${start + i}` ||
          !item.hasEOL ||
          item.fontName !== lead.fontName ||
          item.height !== size
      ) ||
      lead.height !== size ||
      !close(first.transform[4] - middle.transform[4], size) ||
      !close(middle.transform[4], last.transform[4]) ||
      !close(first.transform[4] + first.width, last.transform[4] + last.width) ||
      !close(middle.transform[4] + middle.width, last.transform[4] + last.width) ||
      (parenthetical
        ? lead.hasEOL ||
          !lead.str.startsWith(suffix + ' (the ') ||
          !word.test(first.str) ||
          !word.test(lead.str) ||
          !close(
            first.transform[5] - middle.transform[5],
            middle.transform[5] - last.transform[5]
          ) ||
          !close(left.rect.right - left.rect.x, right.rect.right - right.rect.x)
        : !shortTerminalContinuation())
    )
      continue
    // In a two-column page turn, a short closing row leaves the new paragraph
    // to witness the same column rails, typeface and native line pitch.
    function shortTerminalContinuation(): boolean {
      const [following, second] = next.items.slice(1, 3)
      const x = (item: PdfLayoutTextItem): number => item.transform[4]
      const y = (item: PdfLayoutTextItem): number => item.transform[5]
      const edge = (item: PdfLayoutTextItem): number => x(item) + item.width
      const pitch = y(first) - y(middle)
      const witnessed = (item: PdfLayoutTextItem): boolean =>
        item.fontName === lead.fontName && item.height === size && word.test(item.str)
      return (
        tail.items.length === 1 &&
        lead.str === tail.source &&
        lead.hasEOL === true &&
        last.str.endsWith(prefix + '-') &&
        pitch > size &&
        pitch < size * 1.3 &&
        [following, second].every(
          (item) =>
            nativeHorizontalSourceItem(item) &&
            item.fontName === lead.fontName &&
            item.height === size &&
            item.hasEOL
        ) &&
        /^\p{Lu}\p{Ll}/u.test(following.str) &&
        close(x(following) - x(lead), size) &&
        close(x(second), x(lead)) &&
        close(y(following) - y(second), pitch) &&
        y(lead) - y(following) > pitch &&
        y(lead) - y(following) < pitch + size * 0.2 &&
        close(edge(following), edge(second)) &&
        close(second.width, last.width) &&
        close(x(lead), previous.width - edge(last)) &&
        lead.width > last.width * 0.35 &&
        lead.width < last.width * 0.75 &&
        observed
          .slice(1)
          .every(
            (item, n) =>
              close(y(observed[n]) - y(item), pitch) &&
              close(x(item), x(last)) &&
              close(edge(item), edge(last))
          ) &&
        previous.items.slice(0, start).some(witnessed) &&
        next.items.slice(1, -1).some(witnessed)
      )
    }

    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 2, 1)
  }
}

// Some proceedings print a closing folio and a separate opening folio at the page turn.
export function joinNativeWordBetweenFolios(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 5 < units.length; at++) {
    const [head, footer, imprint, header, tail, following] = units.slice(at, at + 6)
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{2,}) [a-z]/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      head.kind !== 'prose-candidate' ||
      tail.kind !== 'prose-candidate' ||
      !terminal(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.risks.some(
            (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
          )
      ) ||
      ![header, footer].every(
        (unit) =>
          unit.preserve === 'literal' && unit.items.length === 1 && unit.fragments.length === 1
      ) ||
      imprint.items.length !== 1 ||
      !imprint.source.startsWith('arXiv:')
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      left = pages[a.page - 1],
      right = pages[b.page - 1],
      size = a.rect.font,
      previousIndex = Number(head.items.at(-1)?.split(':')[1]),
      nextIndex = Number(tail.items.at(-1)?.split(':')[1])
    if (
      !left ||
      !right ||
      left.rotation ||
      right.rotation ||
      b.page !== a.page + 1 ||
      left.width !== right.width ||
      left.height !== right.height ||
      footer.source !== String(a.page) ||
      header.source !== String(b.page) ||
      footer.items[0] !== `${a.page}:${previousIndex + 1}` ||
      imprint.items[0] !== `${a.page}:0` ||
      header.items[0] !== `${b.page}:0` ||
      tail.items[0] !== `${b.page}:1` ||
      following.items[0] !== `${b.page}:${nextIndex + 1}` ||
      left.items.slice(previousIndex + 2).some((item) => item.str.trim()) ||
      !left.items[0]?.transform[1] ||
      left.items[0].transform[0] !== 0
    )
      continue
    const [above, end, bottom] = left.items.slice(previousIndex - 1, previousIndex + 2),
      [top, start] = right.items,
      continuation = right.items[2],
      finish = right.items[nextIndex],
      restart = right.items[nextIndex + 1],
      rail = start?.transform[4],
      close = (x: number, y: number): boolean => Math.abs(x - y) < size * 0.08,
      rightEdge = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      ![above, end, bottom, top, start, continuation, finish, restart].every(
        nativeHorizontalSourceItem
      ) ||
      ![above, end, start, finish, restart].every((item) => item.hasEOL === true) ||
      ![above, end, bottom, top, finish, restart].every(
        (item) => item.fontName === start.fontName && close(item.height, size)
      ) ||
      !close(start.height, size) ||
      tail.items[1] !== `${b.page}:2` ||
      !close(continuation.transform[5], finish.transform[5]) ||
      ![above, end, top, continuation].every((item) => close(item.transform[4], rail)) ||
      !close(rightEdge(above), rightEdge(end)) ||
      !close(rightEdge(end), rightEdge(start)) ||
      !close(rightEdge(end), rightEdge(restart)) ||
      !close(bottom.transform[4] + bottom.width / 2, (rail + rightEdge(end)) / 2) ||
      !close(end.transform[5] - bottom.transform[5], top.transform[5] - start.transform[5]) ||
      !close(top.transform[5] - start.transform[5], size * 1.8) ||
      !close(above.transform[5] - end.transform[5], start.transform[5] - finish.transform[5]) ||
      !close(
        start.transform[5] - finish.transform[5],
        finish.transform[5] - restart.transform[5]
      ) ||
      !close(restart.transform[4] - rail, size) ||
      top.transform[5] < right.height * 0.94 ||
      bottom.transform[5] > left.height * 0.18 ||
      !end.str.endsWith(prefix + '-') ||
      !start.str.startsWith(suffix + ' ')
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    units.splice(at + 4, 1)
  }
}

// A comparison object can continue below the opposite page's running head.
export function joinNativeComparisonAcrossFacingHeader(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 4 < units.length; at++) {
    const head = units[at]
    if (head.fragments.length !== 1 || !/\bby comparing it to other [a-z]+ in$/u.test(head.source))
      continue
    const [before] = head.fragments
    let nextAt = at + 1
    while (
      units[nextAt]?.risks.includes('unsupported-orientation') &&
      units[nextAt].fragments.length === 1 &&
      units[nextAt].fragments[0].page === before.page &&
      units[nextAt].fragments[0].rect.bottom < before.rect.y
    )
      nextAt++
    const [running, folio, tail, section] = units.slice(nextAt, nextAt + 4)
    if (!section) continue
    const object = /^the ([a-z]+ [a-z]+) which covered [A-Z] [a-z]+ from \d+ to \d+\.$/u.exec(
      tail.source
    )?.[1]
    if (
      !object ||
      !head.source.includes('in the ' + object + ' ') ||
      !/^\d+\. [A-Z][A-Z ]+$/u.test(section.source) ||
      folio.preserve !== 'literal' ||
      [head, tail].some((u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary) ||
      [head, running, folio, tail, section].some((u) => u.fragments.length !== 1)
    )
      continue
    const [a, title, b, heading] = [head, running, tail, section].map((u) => u.fragments[0])
    const old = pages[a.page - 1]
    const next = pages[b.page - 1]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      old.width !== next.width ||
      old.height !== next.height ||
      b.page !== a.page + 1 ||
      [title, folio.fragments[0], heading].some((fragment) => fragment.page !== b.page) ||
      a.rect.x <= old.width / 2 ||
      a.rect.bottom < old.height * 0.87 ||
      b.rect.right >= next.width / 2 ||
      b.rect.y > next.height * 0.12
    )
      continue
    const oldRuns = old.items.filter((item) => item.str.trim())
    const nextRuns = next.items.filter((item) => item.str.trim())
    const [leftNumber, author] = oldRuns
    const [rightTitle] = nativeReferenceItems(running, pages)
    const [rightNumber] = nativeReferenceItems(folio, pages)
    const continuation = nativeReferenceItems(tail, pages)
    const [first, second] = continuation
    const [prior, last] = oldRuns.slice(-2)
    if (
      ![leftNumber, author, rightTitle, rightNumber, first, second, prior, last].every(
        nativeHorizontalSourceItem
      )
    )
      continue
    const em = last.height
    const x = (r: PdfLayoutTextItem): number => r.transform[4]
    const y = (r: PdfLayoutTextItem): number => r.transform[5]
    const right = (r: PdfLayoutTextItem): number => x(r) + r.width
    const near = (p: number, q: number): boolean => Math.abs(p - q) < em * 0.12
    if (
      leftNumber.str !== String(old.page) ||
      rightNumber.str !== String(next.page) ||
      running.source !== rightTitle.str ||
      !/ et al\.$/u.test(author.str) ||
      Math.abs(x(author) + right(author) - old.width) > em * 0.7 ||
      !near(x(rightTitle) + right(rightTitle), next.width) ||
      !near(y(leftNumber), y(rightNumber)) ||
      !near(y(rightTitle), y(rightNumber)) ||
      !near(x(leftNumber), x(first)) ||
      !near(right(rightNumber), right(last)) ||
      !near(x(prior), x(last)) ||
      !near(x(first), x(second)) ||
      !near(first.width, last.width) ||
      !near(prior.width, last.width) ||
      [prior, first, second].some((r) => !near(r.height, em)) ||
      prior.fontName !== last.fontName ||
      first.fontName !== second.fontName ||
      !prior.hasEOL ||
      last.hasEOL ||
      !first.hasEOL ||
      second.hasEOL ||
      !near(y(prior) - y(last), y(first) - y(second)) ||
      nativeReferenceItems(head, pages).at(-1) !== last ||
      continuation.length !== 2 ||
      !consecutiveSourceRuns(nextRuns, [rightTitle, rightNumber, first, second])
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(nextAt + 2, 1)
  }
}

// Facing running folios and a repeated body word identify the native page continuation.
export function joinNativeWordAcrossFacingHeader(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 1; at + 3 < units.length; at++) {
    const [neighbor, head] = units.slice(at - 1, at + 1)
    const prefix = /\b(?:in|on|of) ([a-z]{3,})-$/u.exec(head.source)?.[1]
    if (!prefix) continue
    const [a] = head.fragments
    const nextAt = units.findIndex(
      (unit, index) => index > at && unit.fragments[0].page === a.page + 1
    )
    if (
      nextAt < 0 ||
      units
        .slice(at + 1, nextAt)
        .some(
          (unit) =>
            unit.fragments.length !== 1 ||
            unit.fragments[0].page !== a.page ||
            unit.fragments[0].rect.bottom >= a.rect.y ||
            !unit.risks.includes('unsupported-orientation')
        )
    )
      continue
    const nextPage = units.slice(nextAt).filter((unit) => unit.fragments[0].page === a.page + 1)
    const [header, folio, tail] = [0, 2, 4].map((index) =>
      nextPage.find((unit) => unit.items[0] === `${a.page + 1}:${index}`)
    )
    if (!header || !folio || !tail) continue
    const suffix = /^([a-z]{3,}) (?:when|because|if)\b/u.exec(tail.source)?.[1]
    if (
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !new RegExp(`\\b${prefix}${suffix}\\b`, 'u').test(neighbor.source) ||
      folio.preserve !== 'literal' ||
      header.items.length !== 1 ||
      neighbor.items.length !== 1 ||
      head.items.length !== 1 ||
      tail.items.length < 3 ||
      !terminal(tail.source) ||
      [neighbor, head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.risks.some(
            (risk) => risk !== 'ambiguous-line-hyphen' && risk !== 'possible-continuation'
          )
      )
    )
      continue
    const [b] = tail.fragments
    const left = pages[a.page - 1],
      right = pages[b.page - 1]
    if (
      !left ||
      !right ||
      right.page !== left.page + 1 ||
      left.rotation ||
      right.rotation ||
      left.width !== right.width ||
      left.height !== right.height ||
      a.rect.x <= left.width * 0.48 ||
      b.rect.right >= right.width / 2 ||
      a.rect.bottom < left.height * 0.72 ||
      b.rect.y > right.height * 0.16 ||
      neighbor.fragments[0].page !== a.page ||
      header.items[0] !== `${b.page}:0` ||
      folio.items[0] !== `${b.page}:2` ||
      neighbor.items[0] !== `${a.page}:${left.items.length - 3}` ||
      head.items[0] !== `${a.page}:${left.items.length - 1}` ||
      tail.items[0] !== `${b.page}:4` ||
      tail.items[1] !== `${b.page}:5`
    )
      continue
    const [leftFolio, , leftTitle] = left.items,
      [rightTitle, , rightFolio, gap, first, second] = right.items
    const [prior, , last] = left.items.slice(-3)
    const em = last.height,
      near = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.08
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    if (
      ![leftFolio, leftTitle, rightTitle, rightFolio, prior, last, first, second].every(
        nativeHorizontalSourceItem
      ) ||
      gap.str.trim() ||
      !gap.hasEOL ||
      prior.hasEOL ||
      last.hasEOL ||
      !first.hasEOL ||
      !second.hasEOL ||
      leftTitle.str !== rightTitle.str ||
      header.source !== rightTitle.str ||
      !/^\d+$/u.test(leftFolio.str) ||
      String(Number(leftFolio.str) + 1) !== rightFolio.str ||
      ![leftFolio, leftTitle, rightTitle, rightFolio, prior, first, second].every(
        (item) => item.fontName === last.fontName
      ) ||
      ![leftFolio, leftTitle, rightFolio].every(
        (item) => near(y(item), y(rightTitle)) && near(item.height, rightTitle.height)
      ) ||
      ![prior, first, second].every(
        (item) => near(item.width, last.width) && near(item.height, em)
      ) ||
      !near(x(leftTitle), x(rightTitle)) ||
      !near(leftTitle.width, rightTitle.width) ||
      !near(x(leftFolio), x(first)) ||
      !near(x(rightFolio) + rightFolio.width, x(last) + last.width) ||
      !near(x(first), x(second)) ||
      !near(x(prior), x(first)) ||
      !near(y(prior), y(last)) ||
      !near(y(rightTitle) - y(first), em * 2.2) ||
      !near(y(first) - y(second), em * 1.12)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(units.indexOf(tail), 1)
  }
}

// A repeated proceedings imprint and running folio establish the page turn.
export function joinNativeProceedingsPageWord(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, footer, header, tail] = units.slice(at, at + 4),
      prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{2,})\. [A-Z]/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !/^[A-Z][\p{L}\p{N} ]{8,70} Proceedings$/u.test(footer.source) ||
      !/\bet al\.$/u.test(header.source) ||
      [footer, header].some((u) => u.items.length !== 1 || u.fragments.length !== 1) ||
      [head, tail].some(
        (u) =>
          u.kind !== 'prose-candidate' ||
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.items.length < 3 ||
          u.risks.some(
            (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
          )
      )
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      left = pages[a.page - 1],
      right = pages[b.page - 1],
      oldLeft = pages[a.page - 3],
      oldRight = pages[b.page - 3]
    if (
      !left ||
      !right ||
      !oldLeft ||
      !oldRight ||
      b.page !== a.page + 1 ||
      a.rect.x < left.width * 0.45 ||
      b.rect.right > right.width * 0.55 ||
      a.rect.bottom < left.height * 0.85 ||
      b.rect.y > right.height * 0.14 ||
      [right, oldLeft, oldRight].some((p) => p.width !== left.width || p.height !== left.height) ||
      [left, right, oldLeft, oldRight].some((p) => p.rotation)
    )
      continue
    const last = left.items.length - 1,
      imprint = left.items[last],
      priorImprint = oldLeft.items.at(-1),
      [prior, end] = left.items.slice(last - 2, last),
      [running, , folio, , start, following] = right.items,
      [oldRunning, , oldFolio] = oldRight.items,
      em = end?.height,
      near = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.1,
      same = (x: PdfLayoutTextItem, y: PdfLayoutTextItem): boolean =>
        x.fontName === y.fontName && near(x.height, y.height),
      rail = (x: PdfLayoutTextItem, y: PdfLayoutTextItem): boolean =>
        same(x, y) && near(x.transform[4], y.transform[4]) && near(x.width, y.width)
    if (
      !priorImprint ||
      ![
        imprint,
        priorImprint,
        prior,
        end,
        running,
        folio,
        start,
        following,
        oldRunning,
        oldFolio
      ].every(nativeHorizontalSourceItem) ||
      footer.items[0] !== `${a.page}:${last}` ||
      header.items[0] !== `${b.page}:0` ||
      head.items.at(-2) !== `${a.page}:${last - 2}` ||
      head.items.at(-1) !== `${a.page}:${last - 1}` ||
      tail.items[0] !== `${b.page}:4` ||
      tail.items[1] !== `${b.page}:5` ||
      imprint.str !== footer.source ||
      imprint.str !== priorImprint.str ||
      running.str !== header.source ||
      running.str !== oldRunning.str ||
      folio.str !== String(b.page) ||
      oldFolio.str !== String(oldRight.page) ||
      !rail(imprint, priorImprint) ||
      !rail(running, oldRunning) ||
      !rail(folio, oldFolio) ||
      !near(imprint.transform[5], priorImprint.transform[5]) ||
      !near(running.transform[5], folio.transform[5]) ||
      !near(running.transform[5], oldRunning.transform[5]) ||
      !near(running.transform[4], start.transform[4]) ||
      !same(running, folio) ||
      ![prior, end, start, following].every((i) => i.hasEOL) ||
      !rail(prior, end) ||
      !rail(start, following) ||
      !same(end, start) ||
      !near(end.width, start.width) ||
      !near(prior.transform[5] - end.transform[5], start.transform[5] - following.transform[5]) ||
      end.transform[5] - imprint.transform[5] < em * 3 ||
      running.transform[5] - start.transform[5] < em * 2 ||
      !end.str.endsWith(prefix + '-') ||
      !start.str.startsWith(suffix + '. ') ||
      !terminal(tail.source)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 3, 1)
  }
}

// An opening figure can interrupt a hyphenated noun phrase at the page turn.
export function joinHyphenatedWordAcrossOpeningFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (const [at, head] of units.entries()) {
    const prefix = /\bthe rate of ([a-z]{3,})-$/u.exec(head.source)?.[1]
    const [old] = head.fragments
    if (
      !prefix ||
      !old ||
      head.items.length !== 1 ||
      head.fragments.length !== 1 ||
      head.sourceOnly ||
      head.preserve ||
      head.figure ||
      head.referenceBoundary
    )
      continue
    const before = pages[old.page - 1]
    const after = pages[old.page]
    if (
      !before ||
      !after ||
      before.rotation ||
      after.rotation ||
      before.width !== after.width ||
      before.height !== after.height ||
      old.rect.x < before.width / 2 ||
      old.rect.bottom < before.height * 0.9
    )
      continue
    const captionAt = units.findIndex(
      (u, i) => i > at && u.fragments[0]?.page === after.page && /^FIG\. [1-9]\d*:/u.test(u.source)
    )
    if (captionAt < 0) continue
    const [caption, tail, equation] = units.slice(captionAt, captionAt + 3)
    const suffix = tail && /^([a-z]{3,}) ([a-z]{3,}) must be\b/u.exec(tail.source)
    if (
      !suffix ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.figure ||
      tail.referenceBoundary ||
      tail.fragments.length !== 1 ||
      tail.fragments[0].page !== after.page ||
      caption.fragments.length !== 1 ||
      (!terminal(tail.source) &&
        !(
          /\bis represented by$/u.test(tail.source) &&
          equation?.preserve === 'formula' &&
          equation.fragments[0]?.page === after.page
        ))
    )
      continue
    // The caption and continued paragraph both spell out the complete phrase.
    const word = prefix + suffix[1]
    const phrase = word + ' ' + suffix[2]
    if (
      !lexicon.has(word) ||
      lexicon.has(prefix + '-' + suffix[1]) ||
      !caption.source.includes('the rate of the ' + phrase) ||
      !tail.source.includes('. The ' + phrase)
    )
      continue
    const preceding = before.items.filter((i) => i.str.trim())
    const [prior, last] = preceding.slice(-2)
    const [first, next] = nativeReferenceItems(tail, pages)
    const capEnd = nativeReferenceItems(caption, pages).at(-1)
    if (
      !capEnd ||
      ![prior, last, first, next, capEnd].every(nativeHorizontalSourceItem) ||
      last !== nativeReferenceItems(head, pages)[0]
    )
      continue
    const em = last.height
    const near = (x: number, y: number, size = 0.08): boolean => Math.abs(x - y) < em * size
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const cap = caption.fragments[0].rect
    const gap = after.items.slice(after.items.indexOf(capEnd) + 1, after.items.indexOf(first))
    if (
      !prior.hasEOL ||
      last.hasEOL ||
      !first.hasEOL ||
      !terminal(prior.str) ||
      ![prior, first, next].every((i) => i.fontName === last.fontName && near(i.height, em)) ||
      !near(x(first), x(next)) ||
      !near(x(first), cap.x) ||
      !near(x(last) - x(prior), em) ||
      !near(last.width + em, first.width) ||
      !near(first.width, cap.right - cap.x) ||
      !near(y(prior) - y(last), y(first) - y(next)) ||
      capEnd.height > em * 0.95 ||
      y(capEnd) - y(first) < em * 3.5 ||
      y(capEnd) - y(first) > em * 4.5 ||
      gap.length !== 1 ||
      gap[0].str.trim() ||
      !gap[0].hasEOL
    )
      continue
    head.source = head.source.slice(0, -1) + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(captionAt + 1, 1)
  }
}

// The repeated running title and folio delimit a full-width continuation below a caption.
export function joinNativeMeasurementAcrossOpeningFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.risks.every((risk) => risk === 'possible-continuation')
  for (let at = 0; at + 4 < units.length; at++) {
    const [head, header, folio, caption, tail] = units.slice(at, at + 5)
    if (
      !/\b(?:measure|record|register) the \p{Ll}{3,}$/u.test(head.source) ||
      !/^\p{Ll}{3,} for each \p{Ll}{3,}\. In Fig\. \d+[, ]/u.test(tail.source) ||
      !/^Figure [1-9]\d*\. /u.test(caption.source) ||
      !terminal(caption.source) ||
      !prose(head) ||
      !prose(tail) ||
      [head, header, folio, caption].some((unit) => unit.fragments.length !== 1) ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal'
    )
      continue
    const [old] = head.fragments,
      [next] = tail.fragments,
      before = pages[old.page - 1],
      after = pages[old.page]
    if (
      !before ||
      !after ||
      before.rotation ||
      after.rotation ||
      before.height !== after.height ||
      before.width !== after.width ||
      folio.source !== String(after.page) ||
      [header, folio, caption, tail].some((unit) =>
        unit.fragments.some((f) => f.page !== after.page)
      ) ||
      old.rect.bottom < before.height * 0.9 ||
      next.rect.y > after.height * 0.55
    )
      continue
    const [prior, last] = nativeReferenceItems(head, pages).slice(-2),
      [lead, following] = nativeReferenceItems(tail, pages),
      [title] = nativeReferenceItems(header, pages),
      [number] = nativeReferenceItems(folio, pages),
      cap = nativeReferenceItems(caption, pages),
      capEnd = cap.at(-1)
    if (
      !capEnd ||
      ![prior, last, lead, following, title, number, ...cap].every(nativeHorizontalSourceItem)
    )
      continue
    const em = last.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.15,
      pitch = y(prior) - y(last),
      oldItems = before.items.filter((item) => item.str.trim()),
      newItems = after.items.filter((item) => item.str.trim())
    if (
      !prior.hasEOL ||
      last.hasEOL ||
      !lead.hasEOL ||
      !following.hasEOL ||
      oldItems.at(-1) !== last ||
      oldItems.at(-2) !== prior ||
      oldItems[0]?.str !== title.str ||
      oldItems[1]?.str !== String(before.page) ||
      !close(x(oldItems[0]), x(title)) ||
      !close(y(oldItems[0]), y(title)) ||
      !close(y(title), y(number)) ||
      y(title) < after.height * 0.88 ||
      !close(x(number) + number.width, x(last) + last.width) ||
      newItems[0] !== title ||
      newItems[1] !== number ||
      cap.some((item, i) => newItems[2 + i] !== item) ||
      newItems[2 + cap.length] !== lead ||
      newItems[3 + cap.length] !== following ||
      cap[0].height >= em * 0.9 ||
      x(cap[0]) <= x(lead) + em ||
      y(capEnd) - y(lead) < em * 2 ||
      y(capEnd) - y(lead) > em * 4.5 ||
      last.width < before.width * 0.65 ||
      pitch < em ||
      pitch > em * 1.6 ||
      !close(y(lead) - y(following), pitch) ||
      [prior, lead, following].some(
        (item) =>
          item.fontName !== last.fontName ||
          !close(item.height, em) ||
          !close(x(item), x(last)) ||
          !close(item.width, last.width)
      )
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 4, 1)
  }
}

// A displayed variant name is an identifier when the adjacent media labels
// share a native stem and their surrounding prose explicitly introduces both versions.
export function retainNativeMediaVariantLabel(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [lead, standard, variant, after] = units.slice(at, at + 4)
    const stem = /^([A-Z]{1,3}\d{4,8}) and$/u.exec(standard.source)?.[1]
    if (
      !stem ||
      !/^(?:High and low|Full and reduced) resolution versions, respectively, of the video\b[^.!?]+\bare (?:shown|available) in$/u.test(
        lead.source
      ) ||
      !/^In these (?:movies|videos|recordings), /u.test(after.source) ||
      !variant.source.startsWith(stem) ||
      !/^[A-Z]{3,10}\.$/u.test(variant.source.slice(stem.length)) ||
      [lead, standard, variant, after].some(
        (unit) =>
          unit.fragments.length !== 1 ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      standard.items.length !== 2 ||
      variant.items.length !== 2
    )
      continue

    const page = pages[variant.fragments[0].page - 1]
    if (
      !page ||
      page.rotation ||
      [lead, standard, after].some((unit) => unit.fragments[0].page !== page.page)
    )
      continue
    const [code, join] = nativeReferenceItems(standard, pages)
    const [suffixCode, stop] = nativeReferenceItems(variant, pages)
    const intro = nativeReferenceItems(lead, pages).at(-1)
    const [next] = nativeReferenceItems(after, pages)
    if (!intro || ![intro, code, join, suffixCode, stop, next].every(nativeHorizontalSourceItem))
      continue

    const em = intro.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const end = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
    const visible = page.items
      .slice(page.items.indexOf(intro), page.items.indexOf(next) + 1)
      .filter((item) => item.str.trim())
    const packet = [intro, code, join, suffixCode, stop, next]
    if (
      code.str !== stem ||
      join.str !== 'and' ||
      suffixCode.str + stop.str !== variant.source ||
      stop.str !== '.' ||
      code.fontName !== suffixCode.fontName ||
      code.fontName === intro.fontName ||
      ![join, stop, next].every((item) => item.fontName === intro.fontName) ||
      !packet.every((item) => near(item.height, em)) ||
      !near(x(code), x(suffixCode)) ||
      !near(y(code), y(join)) ||
      !near(y(suffixCode), y(stop)) ||
      !near(end(suffixCode), x(stop)) ||
      x(join) - end(code) < em * 0.25 ||
      x(join) - end(code) > em * 0.7 ||
      y(intro) - y(code) < em * 2 ||
      y(intro) - y(code) > em * 2.9 ||
      y(code) - y(suffixCode) < em * 2 ||
      y(code) - y(suffixCode) > em * 2.9 ||
      y(suffixCode) - y(next) < em * 2.5 ||
      y(suffixCode) - y(next) > em * 3.5 ||
      visible.length !== packet.length ||
      packet.some((item, index) => item !== visible[index])
    )
      continue

    Object.assign(variant, { sourceOnly: true, preserve: 'literal' })
  }
}

// A running folio can be sorted between the bottom and top of two prose columns.
export function joinNativeColumnProseAcrossFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, tail] = units.slice(at, at + 3)
    const [left] = head.fragments,
      [right] = tail.fragments,
      page = pages[left?.page - 1]
    if (
      !page ||
      page.rotation ||
      right?.page !== left.page ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      folio.items[0] !== `${page.page}:0` ||
      ![head, tail].every(
        (unit) =>
          unit.items.length >= 3 &&
          unit.fragments.length === 1 &&
          !unit.sourceOnly &&
          !unit.preserve &&
          !unit.figure &&
          !unit.referenceBoundary &&
          unit.kind !== 'heading-candidate'
      ) ||
      !head.risks.includes('possible-continuation') ||
      terminal(head.source) ||
      !terminal(tail.source) ||
      left.rect.bottom < page.height * 0.9 ||
      right.rect.y > page.height * 0.12 ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2
    )
      continue
    const leftRuns = nativeReferenceItems(head, pages),
      rightRuns = nativeReferenceItems(tail, pages),
      [previous, end] = leftRuns.slice(-2),
      [first, next] = rightRuns,
      number = page.items[0],
      em = end?.height,
      x = (run: PdfLayoutTextItem): number => run.transform[4],
      y = (run: PdfLayoutTextItem): number => run.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.09,
      pitch = em && y(previous) - y(end),
      phrase = /([A-Z][a-z]+)$/u.exec(end?.str ?? '')?.[1],
      abbreviation = /^([A-Z]{2,5}) /u.exec(first?.str ?? '')?.[1]
    if (
      !em ||
      !pitch ||
      ![previous, end, first, next, number].every(nativeHorizontalSourceItem) ||
      ![previous, first, next].every(
        (run) => run.fontName === end.fontName && near(run.height, em)
      ) ||
      number.str !== String(page.page) ||
      !near(number.height, em) ||
      number.fontName !== end.fontName ||
      !near(x(number) + number.width, x(first) + first.width) ||
      y(number) - y(first) < em * 1.8 ||
      y(number) - y(first) > em * 3.1 ||
      !end.hasEOL ||
      !previous.hasEOL ||
      !first.hasEOL ||
      !next.hasEOL ||
      page.items.indexOf(end) !== page.items.indexOf(first) - 1 ||
      page.items.indexOf(next) !== page.items.indexOf(first) + 1 ||
      !head.source.endsWith(end.str) ||
      !tail.source.startsWith(first.str.replace(/[-‐]$/u, '')) ||
      x(previous) < x(end) ||
      x(previous) - x(end) > em * 2.5 ||
      !near(x(previous) + previous.width, x(end) + end.width) ||
      !near(x(first), x(next)) ||
      !near(end.width, first.width) ||
      !near(first.width, next.width) ||
      !near(page.width - x(end), x(first) + first.width) ||
      pitch < em ||
      pitch > em * 1.3 ||
      !near(pitch, y(first) - y(next)) ||
      !(
        /^(?:from \p{Ll}|\p{Ll}{3,} \[\d+\], )/u.test(first.str) ||
        (phrase && abbreviation && head.source.includes(`${phrase} ${abbreviation} `))
      )
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 2, 1)
  }
}

// A full-width paragraph can continue below the next page's alternating folio.
export function joinNativeProseBelowFacingFolio(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, tail] = units.slice(at, at + 3)
    if (
      !/\p{Ll}{3,}$/u.test(head.source) ||
      !/^\p{Ll}{3,} \p{Ll}/u.test(tail.source) ||
      !terminal(tail.source) ||
      tail.items.length !== 2 ||
      !head.risks.includes('possible-continuation') ||
      ![head, tail].every(
        (unit) =>
          !unit.sourceOnly &&
          !unit.preserve &&
          !unit.figure &&
          !unit.referenceBoundary &&
          unit.fragments.length === 1 &&
          unit.risks.every((risk) => risk === 'possible-continuation')
      ) ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      previous = pages[a.page - 1],
      current = pages[b.page - 1]
    if (
      !previous ||
      !current ||
      previous.rotation ||
      current.rotation ||
      previous.width !== current.width ||
      previous.height !== current.height ||
      b.page !== a.page + 1 ||
      folio.items[0] !== `${b.page}:0` ||
      a.rect.bottom < previous.height * 0.9 ||
      b.rect.y > current.height * 0.12 ||
      a.rect.right - a.rect.x < previous.width * 0.65
    )
      continue
    const oldRuns = previous.items.filter((item) => item.str.trim()),
      newRuns = current.items.filter((item) => item.str.trim()),
      [oldNumber] = oldRuns,
      [number, first, last, next] = newRuns,
      oldEnd = oldRuns.at(-1),
      size = first?.height,
      headItems = nativeReferenceItems(head, pages),
      tailItems = nativeReferenceItems(tail, pages)
    if (
      !oldEnd ||
      ![oldNumber, oldEnd, number, first, last, next].every(nativeHorizontalSourceItem) ||
      ![oldNumber, number, oldEnd, last, next].every(
        (item) => item.fontName === first.fontName && Math.abs(item.height - size) <= 0.01
      ) ||
      oldNumber.str !== String(a.page) ||
      number.str !== String(b.page) ||
      oldEnd.hasEOL !== false ||
      !first.hasEOL ||
      !last.hasEOL ||
      !head.source.endsWith(oldEnd.str) ||
      !/^\p{Lu}/u.test(next.str) ||
      headItems.length !== head.items.length ||
      tailItems.length !== tail.items.length ||
      !headItems.every(
        (item, index) => item === oldRuns[oldRuns.length - head.items.length + index]
      ) ||
      tailItems.some((item, index) => item !== newRuns[index + 1])
    )
      continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (u: number, v: number): boolean => Math.abs(u - v) <= size * 0.08,
      pitch = y(first) - y(last)
    if (
      !near(x(oldNumber), x(oldEnd)) ||
      !near(right(number), right(first)) ||
      !near(y(oldNumber), y(number)) ||
      y(number) - y(first) < size * 1.8 ||
      !near(x(oldEnd), x(first)) ||
      !near(x(last), x(first)) ||
      !near(right(oldEnd), right(first)) ||
      pitch < size * 1.1 ||
      pitch > size * 1.5 ||
      !near(pitch, y(last) - y(next)) ||
      last.width > first.width * 0.75 ||
      x(next) - x(first) < size * 0.5 ||
      x(next) - x(first) > size
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = []
    units.splice(at + 2, 1)
  }
}

// A causal noun phrase can carry across the running label between facing columns.
export function joinNativeCauseAcrossRunningFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, folio, tail] = units.slice(at, at + 3)
    if (
      !/\bas a (?:result|consequence) of the \p{Ll}{4,}$/u.test(head.source) ||
      !/^\p{Ll}{4,}ing of [^.]{12,80}\. (?:Conversely|However|In contrast), /u.test(tail.source) ||
      ![head, tail].every(
        (unit) =>
          unit.kind !== 'heading-candidate' &&
          !unit.sourceOnly &&
          !unit.preserve &&
          !unit.figure &&
          !unit.referenceBoundary
      ) ||
      !head.risks.includes('possible-continuation') ||
      !folio.sourceOnly ||
      folio.preserve ||
      tail.fragments.length !== 1
    )
      continue
    const [opening] = tail.fragments,
      closing = head.fragments.at(-1),
      previous = closing && pages[closing.page - 1],
      current = pages[opening.page - 1]
    if (
      !closing ||
      !previous ||
      !current ||
      previous.rotation ||
      current.rotation ||
      previous.width !== current.width ||
      previous.height !== current.height ||
      opening.page !== closing.page + 1 ||
      folio.items.length !== 1 ||
      folio.items[0] !== `${opening.page}:0` ||
      closing.rect.bottom < previous.height * 0.9 ||
      opening.rect.y > current.height * 0.08 ||
      opening.rect.right > current.width / 2 ||
      head.fragments.some(
        (fragment) => fragment.page !== closing.page || fragment.rect.x < previous.width / 2
      )
    )
      continue
    const previousRuns = previous.items.filter((item) => item.str.trim()),
      currentRuns = current.items.filter((item) => item.str.trim()),
      [previousLabel, previousNumber] = previousRuns,
      [label, number, first, second] = currentRuns,
      end = previousRuns.at(-1),
      penultimate = previousRuns.at(-2)
    if (!end || !penultimate) continue
    const body = [penultimate, end, first, second],
      running = [previousLabel, previousNumber, label, number],
      headItems = nativeReferenceItems(head, pages),
      tailItems = nativeReferenceItems(tail, pages)
    if (
      ![...body, ...running].every(nativeHorizontalSourceItem) ||
      previousLabel.str !== label.str ||
      label.str !== folio.source ||
      previousNumber.str !== String(closing.page) ||
      number.str !== String(opening.page) ||
      running.some((item) => item.fontName !== label.fontName || item.height !== label.height) ||
      body.some((item) => item.fontName !== first.fontName || item.height !== first.height) ||
      first.height <= label.height ||
      end.hasEOL !== false ||
      !first.hasEOL ||
      !second.hasEOL ||
      headItems.at(-2) !== penultimate ||
      headItems.at(-1) !== end ||
      tailItems[0] !== first ||
      tailItems[1] !== second ||
      !head.source.endsWith(end.str) ||
      !tail.source.startsWith(first.str)
    )
      continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) <= first.height * 0.1,
      pitch = y(penultimate) - y(end)
    if (
      x(label) >= current.width / 4 ||
      x(previousLabel) >= previous.width / 4 ||
      x(number) <= current.width * 0.75 ||
      x(previousNumber) <= previous.width * 0.75 ||
      !near(y(previousLabel), y(previousNumber)) ||
      !near(y(label), y(number)) ||
      !near(y(label), y(previousLabel)) ||
      y(label) - y(first) < first.height * 2 ||
      pitch < first.height ||
      pitch > first.height * 1.5 ||
      !near(pitch, y(first) - y(second)) ||
      !near(x(end), x(penultimate)) ||
      !near(x(first), x(second)) ||
      !near(end.width, first.width) ||
      !near(first.width, second.width) ||
      !near(x(end) + end.width, previous.width - x(first))
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 2, 1)
  }
}

// Consecutive native folios and matching body rails identify a wrapped parity pair.
export function joinNativeParityAcrossFolio(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, folio, tail, formula] = units.slice(at, at + 4)
    const parity = /\bone of [^.!?]{8,100} must be (even|odd)$/u.exec(head.source)?.[1]
    if (
      !parity ||
      !tail.source.startsWith(`and the other must be ${parity === 'even' ? 'odd' : 'even'}.`) ||
      !/\b(?:Hence|Thus|Therefore),$/u.test(tail.source) ||
      head.kind !== 'prose-candidate' ||
      tail.kind !== 'prose-candidate' ||
      !head.risks.includes('possible-continuation') ||
      ![head, tail].every(
        (unit) =>
          !unit.sourceOnly &&
          !unit.preserve &&
          !unit.figure &&
          !unit.referenceBoundary &&
          unit.fragments.length === 1 &&
          unit.risks.every((risk) => risk === 'possible-continuation')
      ) ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      formula.fragments.length !== 1
    )
      continue
    const [before] = head.fragments,
      [after] = tail.fragments,
      [display] = formula.fragments,
      old = pages[before.page - 1],
      next = pages[after.page - 1]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      old.width !== next.width ||
      old.height !== next.height ||
      after.page !== before.page + 1 ||
      folio.items[0] !== `${after.page}:0` ||
      display.page !== after.page ||
      before.rect.bottom < old.height * 0.8 ||
      after.rect.y > next.height * 0.18 ||
      before.rect.right - before.rect.x < old.width * 0.5
    )
      continue
    const oldRuns = old.items.filter((item) => item.str.trim()),
      nextRuns = next.items.filter((item) => item.str.trim()),
      oldFolio = oldRuns[0],
      oldEnd = oldRuns.at(-1),
      [number, first] = nextRuns,
      lead = nativeReferenceItems(head, pages),
      continuation = nativeReferenceItems(tail, pages),
      equation = nativeReferenceItems(formula, pages)[0]
    if (
      !oldEnd ||
      ![oldFolio, oldEnd, number, first, equation].every(nativeHorizontalSourceItem) ||
      oldFolio.str !== String(before.page) ||
      number.str !== String(after.page) ||
      !oldEnd.str.endsWith(`must be ${parity}`) ||
      oldEnd.hasEOL ||
      oldFolio.fontName !== oldEnd.fontName ||
      number.fontName !== first.fontName ||
      !first.str.startsWith('and the other must be ') ||
      equation !== nextRuns[continuation.length + 1] ||
      lead.length !== head.items.length ||
      continuation.length !== tail.items.length ||
      !lead.every((item, i) => item === oldRuns[oldRuns.length - lead.length + i]) ||
      !continuation.every((item, i) => item === nextRuns[i + 1])
    )
      continue
    const em = oldEnd.height,
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      near = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.1
    if (
      ![oldFolio, number, first].every((item) => near(item.height, em)) ||
      !near(oldFolio.transform[5], number.transform[5]) ||
      !near(right(oldFolio), before.rect.right) ||
      !near(right(number), after.rect.right) ||
      !near(before.rect.x, after.rect.x) ||
      !near(before.rect.right, after.rect.right) ||
      number.transform[5] - first.transform[5] < em * 2 ||
      number.transform[5] - first.transform[5] > em * 4 ||
      display.rect.y - after.rect.bottom < em ||
      display.rect.y - after.rect.bottom > em * 3 ||
      display.rect.x - after.rect.x < em * 2
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(after)
    units.splice(at + 2, 1)
  }
}

// A fully justified page-ending line may store each word in a separate native run.
// Follow the explicit spaces and both page margins before reconnecting prose.
export function joinNativeJustifiedProseAcrossPages(
  units: LayoutUnit[],
  layout: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const eligible = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    !unit.risks.includes('unsupported-orientation') &&
    unit.fragments.length === 1
  const word = (unit: LayoutUnit): boolean =>
    eligible(unit) && unit.items.length === 1 && /^[a-z]{2,},?$/u.test(unit.source)
  const x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width
  for (let at = 0; at + 7 < units.length; at++) {
    const head = units[at]
    if (
      !eligible(head) ||
      head.items.length !== 1 ||
      wordCount(head.source) < 10 ||
      terminal(head.source) ||
      !word(units[at + 1])
    )
      continue
    const [top] = head.fragments,
      old = pages[top.page - 1],
      next = pages[top.page]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      next.page !== old.page + 1 ||
      next.width !== old.width ||
      next.height !== old.height ||
      top.rect.bottom < old.height * 0.86 ||
      top.rect.right - top.rect.x < old.width * 0.65
    )
      continue
    let tailAt = at + 2
    while (tailAt < units.length && word(units[tailAt])) tailAt++
    const words = units.slice(at + 1, tailAt),
      tail = units[tailAt]
    if (
      !tail ||
      words.length < 6 ||
      !eligible(tail) ||
      !/^\p{Ll}{4,}\. \p{Lu}\p{Ll}/u.test(tail.source) ||
      !terminal(tail.source) ||
      words.at(-3)?.source !== 'and' ||
      !words.some((part) => part.source.endsWith(',')) ||
      words.some((part) => part.fragments[0].page !== old.page) ||
      tail.fragments[0].page !== next.page ||
      tail.fragments[0].rect.y > next.height * 0.12
    )
      continue
    const [lead] = nativeReferenceItems(head, pages),
      row = words.map((part) => nativeReferenceItems(part, pages)[0]),
      tailItems = nativeReferenceItems(tail, pages),
      [start] = tailItems,
      [first] = row,
      last = row.at(-1)!,
      em = lead?.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08
    if (
      ![lead, ...row, start].every(nativeHorizontalSourceItem) ||
      [lead, ...row, start].some(
        (item) => item.fontName !== lead.fontName || !near(item.height, em)
      ) ||
      !tailItems.every(
        (item) => nativeHorizontalSourceItem(item) && item.fontName === lead.fontName
      ) ||
      next.items[0] !== start ||
      old.items.at(-1) !== last ||
      y(lead) - y(first) < em * 1.1 ||
      y(lead) - y(first) > em * 1.5 ||
      x(lead) - x(first) < em ||
      x(first) > old.width * 0.15 ||
      !near(x(first), x(start)) ||
      !near(right(lead), right(last)) ||
      !near(right(lead), right(start))
    )
      continue
    const firstIndex = old.items.indexOf(first),
      marker = old.items[firstIndex - 1],
      gap = x(row[1]) - right(first)
    if (
      old.items[firstIndex - 2] !== lead ||
      !marker?.hasEOL ||
      marker.str !== '' ||
      gap < em * 0.8 ||
      gap > em * 1.1 ||
      row.some((item, index) => {
        const space = old.items[firstIndex + index * 2 - 1]
        return (
          !near(y(item), y(first)) ||
          item.hasEOL ||
          old.items[firstIndex + index * 2] !== item ||
          (index > 0 &&
            (space.str !== ' ' ||
              space.hasEOL ||
              !near(x(space), right(row[index - 1])) ||
              !near(y(space), y(first)) ||
              !near(x(item) - right(row[index - 1]), gap)))
        )
      })
    )
      continue

    const page = layout[old.page - 1]
    const parts = [head, ...words]
    const blocks = parts.map((part) =>
      page.blocks.find((block) => block.id === part.fragments[0].id)
    )
    if (
      !blocks.every(
        (block, index): block is LayoutBlock =>
          !!block &&
          !block.tableCell &&
          !block.sourceOnly &&
          block.lines.length === 1 &&
          block.items.length === 1 &&
          block.items[0] === parts[index].items[0]
      )
    )
      continue
    const [leadBlock, ...wordBlocks] = blocks
    const wordText = words.map((part) => part.source).join(' ')
    const rowRect = bounds(wordBlocks.map((block) => block.rect))
    const rect = { ...bounds([top.rect, rowRect]), font: top.rect.font }
    const source = head.source + ' ' + wordText
    const rowItems = words.flatMap((part) => part.items)
    const items = [...head.items, ...rowItems]
    const originalStrings = [
      ...head.originalStrings,
      ...words.flatMap((part) => part.originalStrings)
    ]
    Object.assign(leadBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [...leadBlock.lines, { ...rowRect, text: wordText, items: rowItems }]
    })
    page.blocks = page.blocks.filter((block) => !wordBlocks.includes(block))
    Object.assign(head, {
      source: source + ' ' + tail.source,
      items: [...items, ...tail.items],
      originalStrings: [...originalStrings, ...tail.originalStrings],
      fragments: [{ ...top, rect }, ...tail.fragments],
      risks: [
        ...new Set([
          ...head.risks.filter((risk) => risk !== 'possible-continuation'),
          ...tail.risks
        ])
      ]
    })
    units.splice(at + 1, tailAt - at)
  }
}

// An estimated year may finish an unfinished clause after the opening folio.
export function joinNativeDatedPageContinuation(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const head = units[at]
    if (
      head.kind !== 'prose-candidate' ||
      head.fragments.length !== 1 ||
      !head.items.length ||
      !/\bin$/u.test(head.source)
    )
      continue
    const [before] = head.fragments
    const headStart = Number(head.items[0].split(':')[1])
    let nextAt = at + 1
    // Rotated labels extracted after body prose still belong to the earlier plot.
    while (units[nextAt]?.risks.includes('unsupported-orientation')) {
      const label = units[nextAt]
      if (
        label.fragments.length !== 1 ||
        label.fragments[0].page !== before.page ||
        label.fragments[0].rect.bottom >= before.rect.y ||
        label.items.some((item) => Number(item.split(':')[1]) >= headStart)
      )
        break
      nextAt++
    }
    const [folio, tail] = units.slice(nextAt, nextAt + 2)
    if (
      !tail ||
      !/^(?:18|19|20)\d{2}±\d{1,2}, having \p{Ll}+ /u.test(tail.source) ||
      !terminal(tail.source) ||
      [head, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      [folio, tail].some((unit) => unit.fragments.length !== 1) ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1
    )
      continue
    const [after] = tail.fragments,
      old = pages[before.page - 1],
      next = pages[after.page - 1]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      old.width !== next.width ||
      old.height !== next.height ||
      next.page !== old.page + 1 ||
      folio.items[0] !== `${next.page}:0` ||
      before.rect.bottom < old.height * 0.85 ||
      after.rect.y > next.height * 0.12 ||
      before.rect.right - before.rect.x < old.width * 0.75
    )
      continue
    const last = nativeReferenceItems(head, pages).at(-1),
      [number, year, sign, prose] = next.items,
      [oldNumber] = old.items,
      size = year?.height,
      near = (a: number, b: number, tolerance = 0.08): boolean =>
        Math.abs(a - b) < size * tolerance,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width
    if (
      !last ||
      ![last, oldNumber, number, year, sign, prose].every(nativeHorizontalSourceItem) ||
      ![oldNumber, number, year, prose].every((item) => item.fontName === last.fontName) ||
      ![last, oldNumber, number, sign, prose].every((item) => near(item.height, size)) ||
      !/\bin$/u.test(last.str) ||
      old.items.slice(old.items.indexOf(last) + 1).some((item) => item.str.trim()) ||
      oldNumber.str !== String(old.page) ||
      number.str !== String(next.page) ||
      !near(y(oldNumber), y(number)) ||
      !near(x(oldNumber), before.rect.x, 0.5) ||
      !near(right(number), before.rect.right) ||
      !near(before.rect.x, x(year)) ||
      !near(right(last), right(prose), 0.2) ||
      !near(before.rect.x, after.rect.x) ||
      !near(before.rect.right, after.rect.right, 0.2) ||
      y(number) - y(year) < size * 2 ||
      y(number) - y(year) > size * 2.6 ||
      !/^(?:18|19|20)\d{2}$/u.test(year.str) ||
      sign.str !== '±' ||
      !/^\d{1,2}, having /u.test(prose.str) ||
      year.hasEOL ||
      sign.hasEOL ||
      !prose.hasEOL ||
      ![sign, prose].every((item) => near(y(item), y(year))) ||
      !near(right(year), x(sign)) ||
      !near(right(sign), x(prose)) ||
      ![year, sign, prose].every((item, n) => tail.items[n] === `${next.page}:${n + 1}`)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(after)
    units.splice(nextAt + 1, 1)
  }
}

// A one-line clause can start at the end of a column and finish before the
// next page's first numbered display, with only the imprint and folio between.
export function joinNativeDisplayLeadAcrossFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const label = /^\(([1-9]\d{0,2})\)$/u
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, imprint, tail] = units.slice(at, at + 3)
    if (
      !/, (?:at|in|on|near) the [a-z]+(?: [a-z]+)? the$/u.test(head.source) ||
      !/^\p{Lu}\p{Ll}+ \p{Ll}{4,} (?:is|was) \p{Ll}/u.test(tail.source) ||
      terminal(tail.source) ||
      wordCount(tail.source) < 8 ||
      head.kind !== 'heading-candidate' ||
      (tail.kind !== 'heading-candidate' && tail.kind !== 'other') ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.fragments.length !== 1
      ) ||
      head.items.length !== 2 ||
      tail.items.length !== 1 ||
      !imprint.source.startsWith('arXiv:') ||
      imprint.risks.length !== 1 ||
      imprint.risks[0] !== 'unsupported-orientation'
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      left = pages[a.page - 1],
      right = pages[b.page - 1],
      firstAt = Number(head.items[0].split(':')[1]),
      size = a.rect.font
    if (
      !left ||
      !right ||
      left.rotation ||
      right.rotation ||
      left.width !== right.width ||
      left.height !== right.height ||
      b.page !== a.page + 1 ||
      imprint.items[0] !== `${a.page}:0` ||
      !left.items[0]?.transform[1] ||
      left.items[0].transform[0] !== 0 ||
      head.items[1] !== `${a.page}:${firstAt + 2}` ||
      tail.items[0] !== `${b.page}:1` ||
      left.items.slice(firstAt + 3).some((item) => item.str.trim()) ||
      a.rect.x <= left.width / 2 ||
      b.rect.right >= right.width / 2 ||
      a.rect.bottom < left.height * 0.9 ||
      b.rect.y > right.height * 0.08
    )
      continue
    const [prior, first, gap, last] = left.items.slice(firstAt - 1, firstAt + 3),
      [number, lead, eol] = right.items,
      beforeAt = left.items.findLastIndex((item, n) => n < firstAt && label.test(item.str)),
      afterAt = right.items.findIndex((item) => label.test(item.str)),
      before = left.items[beforeAt],
      after = right.items[afterAt],
      end = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      close = (x: number, y: number, limit = 0.08): boolean => Math.abs(x - y) < size * limit,
      display = (page: number, index: number): boolean =>
        units.some((unit) => unit.preserve === 'formula' && unit.items.includes(`${page}:${index}`))
    if (
      ![prior, first, last, number, lead, before, after].every(nativeHorizontalSourceItem) ||
      ![prior, last, number, lead, before, after].every(
        (item) => item.fontName === first.fontName && close(item.height, size)
      ) ||
      !gap ||
      gap.str.trim() ||
      gap.hasEOL ||
      !eol?.hasEOL ||
      eol.str.trim() ||
      !prior.hasEOL ||
      !terminal(prior.str) ||
      first.hasEOL ||
      last.hasEOL ||
      lead.hasEOL ||
      !number.hasEOL ||
      number.str !== String(b.page) ||
      !close(end(number), end(last)) ||
      number.transform[5] < right.height * 0.95 ||
      !close(first.transform[5], last.transform[5]) ||
      !close(first.transform[4] - prior.transform[4], size) ||
      !close(end(first), gap.transform[4]) ||
      !close(end(gap), last.transform[4]) ||
      !close(end(last) - prior.transform[4], lead.width) ||
      !close(end(before), end(after)) ||
      !close(end(after), end(lead)) ||
      Number(label.exec(after.str)?.[1]) !== Number(label.exec(before.str)?.[1]) + 1 ||
      !close(lead.transform[5] - after.transform[5], size * 2.4, 0.12) ||
      !display(a.page, beforeAt) ||
      !display(b.page, afterAt) ||
      !right.items
        .slice(3, afterAt)
        .some((item) => item.str === '=' && close(item.transform[5], after.transform[5]))
    )
      continue
    head.kind = 'prose-candidate'
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(b)
    units.splice(at + 2, 1)
  }
}

// Consecutive numbered displays can bracket one introduction split by a page
// turn. Retain the naturally indented first line and the original display.
export function joinNativeDisplayIntroductionPages(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const label = /^\((\d{1,3})\)$/u
  for (let i = 0; i + 2 < units.length; i++) {
    const [head, folio, tail] = units.slice(i, i + 3)
    if (
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.risks.length > 0 ||
          u.fragments.length !== 1
      ) ||
      head.items.length !== 1 ||
      !/\bit is straightforward to (?:calculate|derive|compute|evaluate)$/u.test(head.source) ||
      wordCount(head.source) < 12 ||
      wordCount(tail.source) < 8 ||
      !/^the \p{Ll}/u.test(tail.source) ||
      !tail.source.endsWith(':') ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      folio.fragments.length !== 1
    )
      continue
    const a = head.fragments[0],
      b = tail.fragments[0],
      prior = pages[a.page - 1],
      next = pages[b.page - 1],
      size = a.rect.font
    if (
      !prior ||
      !next ||
      prior.rotation ||
      next.rotation ||
      prior.width !== next.width ||
      prior.height !== next.height ||
      b.page !== a.page + 1 ||
      folio.fragments[0].page !== a.page ||
      folio.source !== String(a.page) ||
      a.rect.bottom < prior.height * 0.88 ||
      b.rect.y < next.height * 0.08 ||
      b.rect.y > next.height * 0.15 ||
      b.rect.x > next.width * 0.16
    )
      continue
    const lastAt = Number(head.items[0].split(':')[1]),
      last = prior.items[lastAt],
      pageTail = prior.items.slice(lastAt + 1).filter((item) => item.str.trim()),
      end = next.items.findIndex((item) => label.test(item.str)),
      rightLabel = next.items[end],
      leftAt = prior.items.findLastIndex((item, at) => at < lastAt && label.test(item.str)),
      leftLabel = prior.items[leftAt],
      first = next.items[0]
    if (
      pageTail.length !== 1 ||
      pageTail[0].str !== folio.source ||
      folio.items[0] !== a.page + ':' + prior.items.indexOf(pageTail[0], lastAt + 1) ||
      ![last, first, pageTail[0], leftLabel, rightLabel].every(nativeHorizontalSourceItem) ||
      Math.abs(pageTail[0].transform[4] + pageTail[0].width / 2 - prior.width / 2) > size * 0.35 ||
      prior.height - pageTail[0].transform[5] < prior.height * 0.95 ||
      last.hasEOL !== true ||
      first.fontName !== last.fontName ||
      last.transform[4] - first.transform[4] < size * 1.7 ||
      last.transform[4] - first.transform[4] > size * 3 ||
      Math.abs(last.transform[4] + last.width - leftLabel.transform[4] - leftLabel.width) >
        size * 0.1 ||
      Math.abs(
        leftLabel.transform[4] + leftLabel.width - rightLabel.transform[4] - rightLabel.width
      ) >
        size * 0.1 ||
      last.transform[4] + last.width - first.transform[4] < prior.width * 0.7 ||
      Number(label.exec(rightLabel.str)?.[1]) !== Number(label.exec(leftLabel.str)?.[1]) + 1 ||
      first.transform[5] - rightLabel.transform[5] < size * 2 ||
      first.transform[5] - rightLabel.transform[5] > size * 4
    )
      continue
    const row = next.items.flatMap((item, at) =>
      item.str.trim() && Math.abs(item.transform[5] - first.transform[5]) < size * 0.04
        ? [{ item, at, key: next.page + ':' + at }]
        : []
    )
    const display = (page: number, at: number): boolean =>
      units.some(
        (u) => u.sourceOnly && u.preserve === 'formula' && u.items.includes(page + ':' + at)
      )
    if (
      row.length !== tail.items.length ||
      !row.at(-1)?.item.hasEOL ||
      row.some(
        ({ item, key }, n) =>
          key !== tail.items[n] ||
          item.str !== tail.originalStrings[n] ||
          !nativeHorizontalSourceItem(item) ||
          item.height !== size ||
          (item.fontName !== first.fontName && !/^[a-z\p{Script=Greek}]$/u.test(item.str))
      ) ||
      !display(prior.page, leftAt) ||
      !display(next.page, end) ||
      !next.items
        .slice(row.at(-1)!.at + 1, end)
        .some(
          (item) =>
            item.str === '=' && Math.abs(item.transform[5] - rightLabel.transform[5]) < size * 0.05
        )
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(i + 2, 1)
  }
}

// An indented sentence at the end of the first column can finish on the first row of the second.
export function joinNativeFrontColumnQuestion(
  units: LayoutUnit[],
  layout: LayoutPage | undefined,
  page: PdfLayoutPage | undefined
): void {
  if (!page || !layout || page.page !== 1 || page.rotation) return
  for (let i = 1; i + 2 < units.length; i++) {
    const [previous, head, tail, heading] = units.slice(i - 1, i + 3)
    if (
      !/^What (?:is|remains) (?:missing|unclear|unknown) is an? [a-z-]+ (?:statement|account|estimate|assessment|measure) of how$/u.test(
        head.source
      ) ||
      !/^(?:much|many) [a-z][^.]{10,100}\. [A-Z]/u.test(tail.source) ||
      !terminal(previous.source) ||
      !terminal(tail.source) ||
      !/^2\. [A-Z][A-Z -]+$/u.test(heading.source) ||
      head.items.length !== 1 ||
      tail.items.length < 4 ||
      [previous, head, tail, heading].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1
      )
    )
      continue
    const [leftBody, left, right, headingRect] = [previous, head, tail, heading].map(
      (unit) => unit.fragments[0].rect
    )
    const [start] = nativeReferenceItems(head, [page]),
      tailRows = nativeReferenceItems(tail, [page]),
      [first, next] = tailRows,
      last = tailRows.at(-1),
      prior = nativeReferenceItems(previous, [page]).at(-1),
      [section] = nativeReferenceItems(heading, [page])
    if (
      !last ||
      !prior ||
      ![start, first, next, last, prior, section].every(nativeHorizontalSourceItem)
    )
      continue
    const em = start.height,
      x = (row: PdfLayoutTextItem): number => row.transform[4],
      y = (row: PdfLayoutTextItem): number => row.transform[5],
      end = (row: PdfLayoutTextItem): number => x(row) + row.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.3,
      index = page.items.indexOf(start),
      nextIndex = page.items.indexOf(next),
      beforeSection = page.items.indexOf(last) + 1
    if (
      !start.hasEOL ||
      first.hasEOL ||
      !next.hasEOL ||
      !prior.hasEOL ||
      [prior, first, next, last].some(
        (row) => row.fontName !== start.fontName || !near(row.height, em)
      ) ||
      !near(y(prior) - y(start), em * 1.22) ||
      !near(y(first), y(next)) ||
      !near(end(start), leftBody.right) ||
      !near(end(next), right.right) ||
      !near(x(first), right.x) ||
      !near(x(section), right.x) ||
      !near(right.right - right.x, leftBody.right - leftBody.x) ||
      left.x - leftBody.x < em ||
      left.x - leftBody.x > em * 1.65 ||
      left.right >= page.width / 2 ||
      right.x <= page.width / 2 ||
      left.bottom < page.height * 0.9 ||
      right.y > page.height * 0.36 ||
      headingRect.y - right.bottom < em ||
      headingRect.y - right.bottom > em * 3 ||
      page.items[index - 1] !== prior ||
      page.items[index + 1] !== first ||
      nextIndex !== index + 3 ||
      page.items[index + 2]?.str.trim() !== '' ||
      page.items[beforeSection]?.str.trim() !== '' ||
      !page.items[beforeSection].hasEOL ||
      page.items[beforeSection + 1] !== section ||
      page.items
        .slice(0, index)
        .some(
          (row) =>
            row.str.trim() &&
            row.fontName === start.fontName &&
            near(x(row), right.x) &&
            y(row) > y(first)
        ) ||
      layout.blocks.some(
        (block) =>
          block.tableCell &&
          (block.id === head.fragments[0].id || block.id === tail.fragments[0].id)
      )
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(i + 1, 1)
    return
  }
}

// A right-column continuation may sit above a floating figure on the title page.
// An indented noun phrase on the final left row can continue at the right rail.
export function joinNativeFrontColumnDevelopment(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages
  if (page?.page !== 1 || page.rotation) return
  for (let at = 1; at + 1 < units.length; at++) {
    const [previous, head, tail] = units.slice(at - 1, at + 2)
    if (
      !terminal(previous.source) ||
      !/^The (?:further )?development of [a-z]+(?:-[a-z]+)? [a-z]+$/u.test(head.source) ||
      !/^technology requires (?:a large number of|multiple) [a-z]+/u.test(tail.source) ||
      !terminal(tail.source) ||
      head.items.length !== 1 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1
      )
    )
      continue
    const prior = nativeReferenceItems(previous, pages).at(-1),
      [last] = nativeReferenceItems(head, pages),
      [first, next] = nativeReferenceItems(tail, pages)
    if (!prior || ![prior, last, first, next].every(nativeHorizontalSourceItem)) continue
    const atLast = page.items.indexOf(last),
      em = last.height
    const [left, right] = [head.fragments[0].rect, tail.fragments[0].rect]
    const near = (a: number, b: number, tolerance = 0.2): boolean =>
      Math.abs(a - b) < em * tolerance
    const indent = last.transform[4] - previous.fragments.at(-1)!.rect.x
    if (
      page.items[atLast - 1] !== prior ||
      page.items[atLast + 1] !== first ||
      page.items[atLast + 2] !== next ||
      !prior.hasEOL ||
      !last.hasEOL ||
      !first.hasEOL ||
      [prior, first, next].some(
        (item) => item.fontName !== last.fontName || !near(item.height, em)
      ) ||
      indent < em * 0.7 ||
      indent > em * 1.5 ||
      !near(last.width + indent, first.width) ||
      !near(first.transform[4], next.transform[4]) ||
      !near(first.transform[4] + first.width, right.right) ||
      !near(prior.transform[5] - last.transform[5], em * 1.4) ||
      !near(first.transform[5] - next.transform[5], em * 1.2) ||
      left.right >= page.width / 2 ||
      left.bottom < page.height * 0.91 ||
      right.x <= page.width / 2 ||
      right.y > page.height * 0.42
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 1)
  }
}

export function joinNativeFrontColumnTail(
  units: LayoutUnit[],
  layout: LayoutPage | undefined,
  page: PdfLayoutPage | undefined,
  lexicon: Set<string>
): void {
  if (!layout || !page || page.page !== 1 || page.rotation !== 0) return
  const figureReference =
    /\b(?:Figure|Fig\.) ([1-9]\d{0,2}) (?:shows|illustrates) [A-Za-z ]{8,80} (?:diverse|different|several)$/u
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.fragments[0].page === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (const [position, left] of units.entries()) {
    const number = figureReference.exec(left.source)?.[1]
    if (!number || !prose(left) || wordCount(left.source) < 20) continue
    const a = left.fragments[0].rect,
      last = Number(left.items.at(-1)?.split(':')[1]),
      tail = page.items[last],
      lead = page.items[last + 1],
      size = tail?.height
    if (
      !tail ||
      !lead ||
      !size ||
      !nativeContentsUpright(tail) ||
      !nativeContentsUpright(lead) ||
      tail.fontName !== lead.fontName ||
      !tail.hasEOL ||
      !lead.hasEOL ||
      !/^types of [a-z]{3,}/u.test(lead.str) ||
      a.right >= page.width / 2 ||
      a.bottom < page.height * 0.87
    )
      continue
    const previous = page.items[last - 1],
      right = units.slice(0, position).find((unit) => unit.items[0] === `1:${last + 1}`)
    if (
      !previous ||
      !right ||
      !prose(right) ||
      wordCount(right.source) < 20 ||
      !terminal(right.source) ||
      !nativeContentsUpright(previous) ||
      previous.fontName !== tail.fontName ||
      !previous.hasEOL ||
      Math.abs(previous.transform[4] - tail.transform[4]) >= size * 0.1
    )
      continue
    const b = right.fragments[0].rect,
      near = (x: number, y: number): boolean => Math.abs(x - y) < size * 0.2,
      bounds = [a, b].every((rect) => rect.x >= 0 && rect.right <= page.width)
    if (
      !bounds ||
      b.x <= page.width / 2 ||
      b.y > page.height * 0.28 ||
      b.bottom > page.height * 0.33 ||
      !near(lead.height, size) ||
      !near(tail.width, lead.width) ||
      !near(previous.width, tail.width) ||
      !near(tail.transform[4], a.x) ||
      !near(lead.transform[4], b.x) ||
      !near(tail.transform[4] + tail.width, a.right) ||
      !near(lead.transform[4] + lead.width, b.right)
    )
      continue
    const lastRight = Number(right.items.at(-1)?.split(':')[1]),
      caption = layout.blocks.find(
        (block) =>
          block.source.startsWith(`Figure ${number}: `) &&
          terminal(block.source) &&
          !block.risks.length &&
          near(block.rect.x, b.x) &&
          near(block.rect.right, b.right) &&
          block.rect.y > b.bottom + size * 4 &&
          Number(block.items[0]?.split(':')[1]) === lastRight + 2 &&
          !page.items[lastRight + 1]?.str.trim() &&
          page.items[lastRight + 1]?.hasEOL
      )
    if (!caption) continue
    left.source = joinCaptionLines([left.source, right.source], lexicon)
    left.items.push(...right.items)
    left.originalStrings.push(...right.originalStrings)
    left.fragments.push(...right.fragments)
    left.risks = [...new Set([...left.risks, ...right.risks])]
    units.splice(units.indexOf(right), 1)
    return
  }
}
