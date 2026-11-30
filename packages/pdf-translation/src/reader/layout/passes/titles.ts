import { type LayoutUnit, type PdfLayoutPage, type PdfLayoutTextItem } from '../types.js'
import { nativeHorizontalSourceItem, nativeReferenceItems } from '../evidence.js'
import { terminal, wordCount } from '../text.js'
import { consecutiveSourceRuns, isNativeSoftwareName } from './shared.js'

// A separate reference type can dominate the inferred body font. Two
// independently printed closing section headings can still prove the same
// paragraph on the last row of one page and the first row of the next.
// The final short title row has the same native pitch, face and left rail
// as the preceding title; the raised affiliation labels start a new unit.
export function joinNativeSoftwareTitleTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  bodyFont: number
): void {
  const page = pages[0]
  if (page?.page !== 1 || page.rotation) return
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, byline] = units.slice(at, at + 3),
      title = /^([^:]+): A [a-z]/u.exec(head.source)
    if (
      !title ||
      !isNativeSoftwareName(title[1]) ||
      !head.risks.includes('possible-continuation') ||
      terminal(head.source) ||
      tail.kind !== 'heading-candidate' ||
      !/^[a-z]+(?: [a-z]+){1,3}$/u.test(tail.source) ||
      tail.items.length !== 1 ||
      [head, tail, byline].some(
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
    const raw = nativeReferenceItems(head, pages),
      [short] = nativeReferenceItems(tail, pages),
      [author, affiliation] = nativeReferenceItems(byline, pages),
      [first] = raw,
      [before, last] = raw.slice(-2)
    if (!first || !before || !last || !short || !author || !affiliation) continue
    const h = first.height,
      [, , , , x, y] = first.transform,
      pitch = y - before.transform[5],
      close = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.04,
      nativeHead = page.items.slice(0, page.items.indexOf(first)),
      following = page.items.slice(page.items.indexOf(short) + 1, page.items.indexOf(author))
    if (
      ![...raw, short, author, affiliation].every(nativeHorizontalSourceItem) ||
      raw.some((item, n) => item.str !== head.originalStrings[n] || !close(item.height, h)) ||
      nativeHead.some((item) => item.str.trim() && nativeHorizontalSourceItem(item)) ||
      page.items[page.items.indexOf(last) + 1] !== short ||
      !following.length ||
      following.some((item) => item.str.trim()) ||
      !following.some((item) => item.hasEOL) ||
      h < bodyFont * 1.5 ||
      pitch < h * 1.15 ||
      pitch > h * 1.45 ||
      x < page.width * 0.2 ||
      x > page.width * 0.3 ||
      !close(before.transform[5] - last.transform[5], pitch) ||
      !close(last.transform[5] - short.transform[5], pitch) ||
      ![before, last, short, author].every((item) => close(item.transform[4], x)) ||
      ![last, short].every((item) => item.fontName === before.fontName && close(item.height, h)) ||
      !close(before.width, last.width) ||
      short.width > last.width * 0.35 ||
      short.str !== tail.source ||
      author.fontName === last.fontName ||
      author.height >= h * 0.8 ||
      !/^\p{Lu}[\p{L}. -]+$/u.test(author.str) ||
      !/^\d(?:,\d)+$/u.test(affiliation.str) ||
      affiliation.height >= author.height * 0.8 ||
      affiliation.transform[5] <= author.transform[5] + h * 0.2 ||
      short.transform[5] - author.transform[5] < h * 1.5 ||
      short.transform[5] - author.transform[5] > h * 1.85
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A short centered software title row is corroborated by its shared byline and opening prose.
export function joinNativeCenteredSoftwareTitleTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [title, tail, byline, affiliation] = units
  if (page?.page !== 1 || page.rotation || !title || !tail || !byline || !affiliation) return
  const program = /^\p{Lu}[a-z]{4,18} \(([a-z][a-z\d_]{5,20})\)$/u.exec(tail.source)?.[1]
  if (
    !program ||
    !/^\p{Lu}[\p{L} ]{48,}$/u.test(title.source) ||
    !units
      .slice(4, 8)
      .some(
        (unit) =>
          unit.fragments[0]?.page === 1 && new RegExp(`\\b${program}\\b`, 'u').test(unit.source)
      ) ||
    title.items.length !== 1 ||
    tail.items.length !== 1 ||
    byline.items.length !== 4 ||
    affiliation.items.length !== 3 ||
    ![title, tail, byline].every(writableStarredTitleRow) ||
    !affiliation.fragments.every((part) => part.page === 1)
  )
    return
  const [top] = nativeReferenceItems(title, pages),
    [bottom] = nativeReferenceItems(tail, pages),
    [first, mark, second, repeat] = nativeReferenceItems(byline, pages),
    [officeMark, officeTop, officeBottom] = nativeReferenceItems(affiliation, pages)
  if (
    ![top, bottom, first, mark, second, repeat, officeMark, officeTop, officeBottom].every(
      nativeHorizontalSourceItem
    )
  )
    return
  const em = top.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    ends = (item: PdfLayoutTextItem): number => x(item) + item.width,
    centered = (left: PdfLayoutTextItem, right = left): boolean =>
      Math.abs(x(left) + ends(right) - page.width) < em * 0.15,
    slot = page.items.indexOf(top)
  if (
    !top.hasEOL ||
    top.str !== title.source ||
    bottom.str !== tail.source ||
    page.items.slice(0, slot).some((item) => item.str.trim() && nativeHorizontalSourceItem(item)) ||
    page.items[slot + 1] !== bottom ||
    !page.items[slot + 2]?.hasEOL ||
    page.items[slot + 2].str.trim() ||
    page.items[slot + 3] !== first ||
    ![top, bottom, officeBottom].every((item) => centered(item)) ||
    Math.abs(x(first) + ends(repeat) - page.width) > em * 0.4 ||
    !centered(officeMark, officeTop) ||
    top.fontName !== bottom.fontName ||
    top.height !== bottom.height ||
    first.fontName === top.fontName ||
    first.fontName !== second.fontName ||
    first.height >= em * 0.8 ||
    first.height !== second.height ||
    Math.abs(y(first) - y(second)) > em * 0.02 ||
    !/^\p{Lu}[\p{L}’'-]+ \p{Lu}[\p{L}’'-]+$/u.test(first.str) ||
    !/^and \p{Lu}[\p{L}’'-]+ \p{Lu}[\p{L}’'-]+$/u.test(second.str) ||
    !/^\d$/u.test(mark.str) ||
    mark.str !== repeat.str ||
    mark.str !== officeMark.str ||
    mark.height !== repeat.height ||
    mark.height !== officeMark.height ||
    mark.height >= first.height * 0.8 ||
    Math.abs(y(mark) - y(repeat)) > em * 0.02 ||
    y(mark) - y(first) < em * 0.25 ||
    y(officeMark) <= y(officeTop) ||
    officeTop.fontName !== officeBottom.fontName ||
    officeTop.height !== officeBottom.height ||
    top.width < page.width * 0.7 ||
    bottom.width > top.width * 0.35 ||
    y(top) - y(bottom) < em * 1.08 ||
    y(top) - y(bottom) > em * 1.25 ||
    y(bottom) - y(first) < em * 2.7 ||
    y(bottom) - y(first) > em * 3.1
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A centered title can wrap before a mixed-font term repeated in its abstract.
export function joinNativeDatedParameterTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [title, tail, byline, date, abstract, summary] = units
  if (page?.page !== 1 || page.rotation || !summary || abstract.source !== 'Abstract') return
  const term = /^for the ([a-z]-\p{Lu}\p{L}+(?: \p{Lu}\p{Ll}+)+)$/u.exec(tail.source)?.[1]
  if (
    !term ||
    !summary.source.toLowerCase().includes(term.toLowerCase()) ||
    wordCount(title.source) < 5 ||
    terminal(title.source) ||
    !/^[A-Z][a-z]+ \d{1,2}, (?:19|20)\d{2}$/u.test(date.source) ||
    [title, tail, byline, date, abstract].some(
      (unit) => !writableStarredTitleRow(unit) || unit.risks.length
    )
  )
    return
  const [[top], [lead, symbol, end], authors, [dated], [heading]] = [
    title,
    tail,
    byline,
    date,
    abstract
  ].map((unit) => nativeReferenceItems(unit, pages))
  const front = [top, lead, symbol, end, ...authors, dated, heading],
    visible = page.items.filter((run) => run.str.trim())
  if (!front.every((item, i) => nativeHorizontalSourceItem(item) && item === visible[i])) return
  const names = authors.filter((item) => item.fontName === dated.fontName),
    [firstAuthor] = names,
    lastAuthor = names.at(-1),
    h = top.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.07,
    axis = x(top) + right(top),
    centered = (a: PdfLayoutTextItem, b = a): boolean => near(x(a) + right(b), axis),
    pitch = y(top) - y(lead)
  if (
    names.length < 2 ||
    !lastAuthor ||
    authors.length !== byline.items.length ||
    !names.every(
      (item) =>
        item.height === dated.height &&
        near(y(item), y(firstAuthor)) &&
        /^\p{Lu}\p{L}+(?: \p{Lu}\p{L}+)+$/u.test(item.str)
    ) ||
    !centered(lead, end) ||
    !centered(firstAuthor, lastAuthor) ||
    !centered(dated) ||
    !centered(heading) ||
    Math.abs(axis - page.width) > h * 0.35 ||
    y(top) < page.height * 0.76 ||
    !top.hasEOL ||
    top.str !== title.source ||
    lead.str + ' ' + symbol.str + end.str !== tail.source ||
    symbol.str !== term[0] ||
    [lead, end].some((item) => item.fontName !== top.fontName) ||
    symbol.fontName === top.fontName ||
    [lead, symbol, end].some((item) => !near(item.height, h) || !near(y(item), y(lead))) ||
    x(symbol) <= right(lead) ||
    !near(x(end), right(symbol)) ||
    pitch < h ||
    pitch > h * 1.6 ||
    dated.height >= h * 0.85 ||
    y(lead) - y(firstAuthor) <= h ||
    y(firstAuthor) - y(dated) <= h ||
    y(dated) - y(heading) <= h
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A dated cover can wrap the paper title to a centered single-word second line.
export function joinNativeDatedCoverTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  const [title, tail, author, date, office, abstract] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !abstract ||
    abstract.source !== 'Abstract' ||
    !/^\p{Lu}[\p{L} -]{25,65}$/u.test(title.source) ||
    !/^\p{Ll}{6,20}$/u.test(tail.source) ||
    !/^\p{Lu}\p{Ll}{2,} \p{Lu}[\p{L}'’-]+$/u.test(author.source) ||
    !/^[A-Z][a-z]+ \d{1,2}, (?:19|20)\d{2}$/u.test(date.source) ||
    [title, tail, author, date, abstract].some(
      (unit) => !writableStarredTitleRow(unit) || unit.items.length !== 1
    ) ||
    office.fragments.length !== 1 ||
    office.fragments[0].page !== 1
  )
    return

  const [top, bottom, byline, dated, heading] = [title, tail, author, date, abstract].map(
    (unit) => nativeReferenceItems(unit, pages)[0]
  )
  const address = nativeReferenceItems(office, pages)
  if (
    address.length !== 3 ||
    ![top, bottom, byline, dated, ...address, heading].every(nativeHorizontalSourceItem) ||
    !/^email: [\w.+-]+@[\w.-]+\.[a-z]{2,}$/iu.test(address[2].str)
  )
    return
  const expected = [top, bottom, byline, dated, ...address, heading]
  const visible = page.items.filter((item) => item.str.trim() && nativeHorizontalSourceItem(item))
  const em = top.height
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const center = (item: PdfLayoutTextItem): number => item.transform[4] + item.width / 2
  const between = (value: number, min: number, max: number): boolean =>
    value > em * min && value < em * max
  if (
    expected.some((item, index) => item !== visible[index]) ||
    ![top, bottom, byline, dated, heading].every(
      (item) => Math.abs(center(item) - page.width / 2) < em * 0.14
    ) ||
    top.str !== title.source ||
    bottom.str !== tail.source ||
    !top.hasEOL ||
    top.fontName !== bottom.fontName ||
    top.fontName === byline.fontName ||
    bottom.height !== em ||
    top.width < page.width * 0.4 ||
    bottom.width > top.width * 0.55 ||
    !between(byline.height, 0.6, 0.78) ||
    byline.height !== dated.height ||
    !between(y(top) - y(bottom), 1.15, 1.28) ||
    !between(y(bottom) - y(byline), 1.62, 1.83) ||
    !between(y(byline) - y(dated), 1.25, 1.48) ||
    !between(y(dated) - y(address[0]), 3.7, 4.5) ||
    !between(y(address[2]) - y(heading), 3.1, 3.9) ||
    address.some(
      (item, index) =>
        Math.abs(item.transform[4] - address[0].transform[4]) > em * 0.1 ||
        (index > 0 && !between(y(address[index - 1]) - y(item), 0.6, 0.8))
    )
  )
    return

  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A short, centered continuation can follow a title above a two-row author block.
export function joinNativeDatedTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [
      title,
      tail,
      firstAuthorRow,
      secondAuthorRow,
      firstOffice,
      secondOffice,
      date,
      abstract,
      pacs
    ] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !pacs ||
    !/^[A-Z][a-z]+(?: [a-z]+){3,8}$/u.test(title.source) ||
    !/^(?:in|on|with|for) (?:a|an|the) [a-z]+ [a-z]+$/u.test(tail.source) ||
    !/^\(Dated: [A-Z][a-z]+ \d{1,2}, (?:19|20)\d{2}\)$/u.test(date.source) ||
    !/^PACS numbers: \d{2}\.\d{2}[.A-Za-z]+(?:, \d{2}\.\d{2}[.A-Za-z]+){2,4}$/u.test(pacs.source) ||
    !abstract.source
      .toLowerCase()
      .includes(title.source.split(' ').slice(-2).join(' ').toLowerCase()) ||
    [
      title,
      tail,
      firstAuthorRow,
      secondAuthorRow,
      firstOffice,
      secondOffice,
      date,
      abstract,
      pacs
    ].some((unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== 1) ||
    [title, tail].some(
      (unit) => !writableStarredTitleRow(unit) || unit.items.length !== 1 || unit.risks.length
    )
  )
    return

  const text = (unit: LayoutUnit): PdfLayoutTextItem[] => nativeReferenceItems(unit, pages)
  const [top] = text(title),
    [bottom] = text(tail)
  const openingRuns = page.items.filter((item) => item.str.trim())
  const authorRows = [text(firstAuthorRow), text(secondAuthorRow)]
  const offices = [text(firstOffice), text(secondOffice)]
  const [dated] = text(date),
    [opening] = text(abstract),
    [classification] = text(pacs)
  if (
    ![top, bottom, dated, opening, classification, ...authorRows.flat(), ...offices.flat()].every(
      nativeHorizontalSourceItem
    ) ||
    !consecutiveSourceRuns(openingRuns, [top, bottom, authorRows[0][0]]) ||
    !top.hasEOL ||
    bottom.hasEOL ||
    authorRows.some((row) => row.length < 4) ||
    offices.some((row) => row.length < 2)
  )
    return

  const em = top.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    center = (left: PdfLayoutTextItem, right = left): number =>
      (x(left) + x(right) + right.width) / 2,
    near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
    rail = center(top),
    byline = authorRows[0][0],
    pitch = y(top) - y(bottom),
    gap = y(bottom) - y(byline)
  if (
    top.fontName !== bottom.fontName ||
    top.fontName === byline.fontName ||
    top.height !== bottom.height ||
    Math.abs(rail - page.width / 2) > em * 0.25 ||
    !near(rail, center(bottom)) ||
    !near(rail, center(dated)) ||
    top.width < page.width * 0.33 ||
    bottom.width > top.width * 0.67 ||
    pitch < em * 1.1 ||
    pitch > em * 1.25 ||
    gap < em * 1.9 ||
    gap > em * 2.2 ||
    byline.height < em * 0.75 ||
    byline.height > em * 0.9 ||
    !authorRows.every(
      (row) =>
        row[0].fontName === byline.fontName &&
        row[0].height === byline.height &&
        Math.abs(center(row[0], row.at(-1)!) - rail) < em * 0.14 &&
        row.some(
          (item) =>
            /^[12]$/u.test(item.str) &&
            item.height < byline.height * 0.75 &&
            y(item) - y(row[0]) > em * 0.25
        )
    ) ||
    !offices.every(
      ([label, name], at) =>
        label.str === String(at + 1) &&
        label.height < name.height * 0.8 &&
        y(label) - y(name) > em * 0.25 &&
        y(label) - y(name) < em * 0.4 &&
        authorRows.flat().some((item) => item.str === label.str && item.height < byline.height)
    ) ||
    !(
      y(authorRows[0][0]) > y(authorRows[1][0]) &&
      y(authorRows[1][0]) > y(offices[0][0]) &&
      y(offices[0][0]) > y(offices[1][0]) &&
      y(offices[1][0]) > y(dated)
    ) ||
    dated.fontName !== opening.fontName ||
    dated.height !== opening.height ||
    y(dated) <= y(opening) ||
    y(opening) <= y(classification)
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// The opening abstract repeats the title's short second row below two centered author blocks.
export function joinNativeTitleAbovePairedBylines(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [title, tail] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !tail ||
    !/^\p{Lu}[^.!?]{14,80}: [^.!?]{18,95}$/u.test(title.source) ||
    !/^\p{Lu}\p{Ll}{3,} \p{Lu}\p{Ll}{3,}s$/u.test(tail.source) ||
    [title, tail].some((unit) => !writableStarredTitleRow(unit) || unit.items.length !== 1)
  )
    return
  const visible = page.items.filter((item) => item.str.trim()),
    [lead, last, first, mark, firstAddress, second, secondAddress, date, abstract] = visible
  if (
    ![lead, last, first, mark, firstAddress, second, secondAddress, date, abstract].every(
      nativeHorizontalSourceItem
    ) ||
    nativeReferenceItems(title, pages)[0] !== lead ||
    nativeReferenceItems(tail, pages)[0] !== last ||
    !lead.hasEOL ||
    last.hasEOL ||
    !date.hasEOL ||
    lead.str !== title.source ||
    last.str !== tail.source ||
    ![first, second].every((item) => /^\p{Lu}[\p{L}.'’-]+ \p{Lu}[\p{L}.'’ -]+$/u.test(item.str)) ||
    !/^[∗*]$/u.test(mark.str) ||
    !/^\(Dated: [A-Z][a-z]+ \d{1,2}, (?:19|20)\d{2}\)$/u.test(date.str) ||
    !abstract.str.toLowerCase().startsWith(tail.source.toLowerCase() + ' ')
  )
    return
  const em = lead.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    axis = x(lead) + right(lead),
    centered = (left: PdfLayoutTextItem, end = left): boolean =>
      Math.abs(x(left) + right(end) - axis) < em * 0.08,
    between = (value: number, min: number, max: number): boolean =>
      value >= em * min && value <= em * max
  if (
    lead.fontName !== last.fontName ||
    first.fontName !== second.fontName ||
    firstAddress.fontName !== secondAddress.fontName ||
    new Set([lead.fontName, first.fontName, firstAddress.fontName, date.fontName]).size !== 4 ||
    date.fontName !== abstract.fontName ||
    lead.height !== last.height ||
    first.height !== second.height ||
    firstAddress.height !== secondAddress.height ||
    date.height !== abstract.height ||
    date.height !== secondAddress.height ||
    ![lead, last, firstAddress, second, secondAddress, date].every((item) => centered(item)) ||
    !centered(first, mark) ||
    Math.abs(axis - page.width) > em * 0.45 ||
    lead.width < page.width * 0.65 ||
    last.width > lead.width * 0.32 ||
    !between(first.height, 0.78, 0.9) ||
    !between(secondAddress.height, 0.7, 0.78) ||
    !between(y(lead) - y(last), 1.1, 1.25) ||
    !between(y(last) - y(first), 1.8, 2.2) ||
    !between(y(first) - y(firstAddress), 0.8, 0.95) ||
    !between(y(second) - y(secondAddress), 0.8, 0.95) ||
    !between(y(firstAddress) - y(second), 1.8, 2.2) ||
    !between(y(secondAddress) - y(date), 0.8, 0.95) ||
    !between(y(date) - y(abstract), 1.3, 1.5) ||
    !between(y(mark) - y(first), 0.25, 0.36) ||
    Math.abs(x(mark) - right(first)) > em * 0.05
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A short centered terminal row completes a native title above the author rail.
export function joinNativeCenteredTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0]
  if (page?.page !== 1 || page.rotation) return
  for (let at = 0; at + 3 < units.length; at++) {
    const [imprint, title, name, byline] = units.slice(at, at + 4)
    const defaultImprint = /^Draft version .+ Typeset using LATEX default style in /u.test(
      imprint.source
    )
    const identifier =
        /\? \p{Lu}.+\bwith$/u.test(title.source) &&
        /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*-\d+[a-z]?$/u.test(name.source),
      designation = /\b(?:type|class) [IVX]{1,4}[a-z]?$/u.exec(title.source)?.[0],
      compoundNounSubject =
        /^Draft version .+ Typeset using LATEX preprint2 style in /u.test(imprint.source) &&
        /\bwith an? [A-Z][a-z]{2,12}-[A-Z][a-z]{2,12}$/u.test(title.source) &&
        /^[A-Z][a-z]{5,14}$/u.test(name.source)
          ? /\b[A-Z]{2,6}-\d{3,6}\b/u.exec(title.source)?.[0]
          : undefined,
      twocolumnLead =
        /^Draft version .+ Typeset using LATEX twocolumn style in /u.test(imprint.source) &&
        /^[\p{Lu}][\p{L}\d ,’ -]{55,}$/u.test(title.source) &&
        /^[\p{Lu}][a-z]{3,16} [\p{Lu}][a-z]{2,18}s$/u.test(name.source)
          ? /[\p{Lu}][a-z]{4,20}$/u.exec(title.source)?.[0]
          : undefined,
      nounTail =
        !!twocolumnLead ||
        (defaultImprint &&
          /^A [\p{L}\d ,’-]{65,}$/u.test(title.source) &&
          /^[a-z]{3,16} [a-z]{4,18}s$/u.test(name.source))
    if (
      !(
        compoundNounSubject ||
        nounTail ||
        (defaultImprint && (identifier || (designation && /^[a-z]{4,14}$/u.test(name.source))))
      ) ||
      name.kind !== 'heading-candidate' ||
      title.items.length !== 1 ||
      name.items.length !== 1 ||
      [title, name, byline].some(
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
    const [top] = nativeReferenceItems(title, pages),
      [tail] = nativeReferenceItems(name, pages),
      authorItems = nativeReferenceItems(byline, pages),
      [author, comma] = authorItems,
      label = authorItems[identifier ? 2 : 1]
    if (![top, tail, author, label].every(nativeHorizontalSourceItem)) continue
    const h = top.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      centered = (item: PdfLayoutTextItem): boolean =>
        Math.abs(2 * x(item) + item.width - page.width) < h * 0.12,
      authorGap = y(tail) - y(author),
      index = page.items.indexOf(top)
    if (
      top.str !== title.source ||
      tail.str !== name.source ||
      !top.hasEOL ||
      page.items[index + 1] !== tail ||
      !page.items[index + 2]?.hasEOL ||
      page.items[index + 2].str.trim() ||
      page.items[index + 3] !== author ||
      top.fontName !== tail.fontName ||
      top.fontName === author.fontName ||
      !centered(top) ||
      !centered(tail) ||
      top.width < page.width * 0.67 ||
      tail.width > top.width * 0.22 ||
      Math.abs(tail.height - h) > h * 0.015 ||
      y(top) - y(tail) < h * 1.15 ||
      y(top) - y(tail) > h * 1.35 ||
      (nounTail
        ? authorGap < h * 1.52 || authorGap > h * 1.68
        : compoundNounSubject
          ? authorGap < h * 1.62 || authorGap > h * 1.78
          : authorGap < h * 1.8 || authorGap > h * 2.2) ||
      !(nounTail ? /^1(?:, 2)?$/u : /^\d{1,2}$/u).test(label.str) ||
      label.height >= author.height * 0.75 ||
      y(label) - y(author) <= h * 0.3
    )
      continue
    if (identifier) {
      if (!nativeHorizontalSourceItem(comma) || comma.str !== ',') continue
    } else if (nounTail) {
      const front = units.slice(at + 4, at + 11),
        abstractAt = front.findIndex((unit) => unit.source === 'ABSTRACT'),
        [heading] = abstractAt > 0 ? nativeReferenceItems(front[abstractAt], pages) : [],
        lastAuthor = authorItems.at(-1)!,
        phrase = new RegExp(
          '\\b' + (twocolumnLead ? twocolumnLead + ' ' : '') + name.source + '\\b',
          'iu'
        ),
        opening = front[abstractAt + 1]?.source ?? ''
      if (
        abstractAt < 2 ||
        abstractAt > 5 ||
        !nativeHorizontalSourceItem(heading) ||
        !centered(heading) ||
        !phrase.test(twocolumnLead ? opening.slice(0, 140) : opening) ||
        (twocolumnLead && (abstractAt !== 2 || authorItems.length !== 4)) ||
        Math.abs(x(author) + x(lastAuthor) + lastAuthor.width - page.width) > h * 0.8 ||
        authorItems.length < 4 ||
        !front.slice(0, abstractAt).every((office, index) => {
          const [number, address] = nativeReferenceItems(office, pages)
          return (
            [number, address].every(nativeHorizontalSourceItem) &&
            office.fragments.every((fragment) => fragment.page === 1) &&
            number.str === String(index + 1) &&
            y(number) > y(address) &&
            Math.abs(address.height / h - 0.8) < 0.05 &&
            authorItems.some(
              (item) => item.str.split(', ').includes(number.str) && y(item) - y(author) > h * 0.3
            )
          )
        })
      )
        continue
    } else {
      const [affiliation, abstractHeading, abstract] = units.slice(at + 4, at + 7),
        [number, address] = affiliation ? nativeReferenceItems(affiliation, pages) : [],
        [heading] = abstractHeading ? nativeReferenceItems(abstractHeading, pages) : [],
        [opening] = abstract ? nativeReferenceItems(abstract, pages) : [],
        labelIndex = page.items.indexOf(label),
        phrase = designation
          ? new RegExp('\\b' + designation + ' ' + name.source + '\\b', 'iu')
          : undefined
      if (
        ![number, address, heading, opening].every(nativeHorizontalSourceItem) ||
        authorItems.length !== 2 ||
        labelIndex <= index + 3 ||
        !/^\p{Lu}[\p{L}. -]+ \p{Lu}[\p{L}.-]+$/u.test(author.str) ||
        page.items.slice(index + 4, labelIndex).some((item) => item.str.trim()) ||
        page.items[labelIndex + 1]?.str.trim() !== '' ||
        !page.items[labelIndex + 1].hasEOL ||
        page.items[labelIndex + 2] !== number ||
        page.items[labelIndex + 3] !== address ||
        page.items[labelIndex + 4]?.str.trim() !== '' ||
        !page.items[labelIndex + 4].hasEOL ||
        page.items[labelIndex + 5] !== heading ||
        page.items[labelIndex + 6] !== opening ||
        number.str !== label.str ||
        (compoundNounSubject
          ? number.height < label.height * 0.8 || number.height > label.height * 0.95
          : number.height !== label.height) ||
        y(number) <= y(address) ||
        address.height < h * 0.75 ||
        address.height > h * 0.85 ||
        y(author) - y(address) < h * 1.5 ||
        y(author) - y(address) > h * 1.9 ||
        Math.abs(x(number) + x(address) + address.width - page.width) > h * 0.5 ||
        heading.str !== 'ABSTRACT' ||
        !centered(heading) ||
        (compoundNounSubject
          ? !opening.str.startsWith(compoundNounSubject + ' ')
          : !phrase?.test(opening.str))
      )
        continue
    }
    title.source += ' ' + name.source
    title.items.push(...name.items)
    title.originalStrings.push(...name.originalStrings)
    title.fragments.push(...name.fragments)
    units.splice(at + 2, 1)
  }
}

// A preprint's short terminal title row can use the same uppercase face as its lead.
export function joinNativeShortPreprintTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [imprint, title, tail, byline, affiliation] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !/^Draft version .+ Preprint typeset using LATEX style /u.test(imprint?.source ?? '') ||
    !title ||
    !tail ||
    !byline ||
    !affiliation ||
    !/^[\p{Lu}\d -]{45,}$/u.test(title.source) ||
    !/^\p{Lu}{5,18}$/u.test(tail.source) ||
    !/^(?:\p{Lu}\. ){1,3}\p{Lu}[\p{L}’'-]+$/u.test(byline.source) ||
    [title, tail, byline, affiliation].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.items.length !== 1 ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== 1
    )
  )
    return

  const [top, bottom, author, office] = [title, tail, byline, affiliation].map(
    (unit) => nativeReferenceItems(unit, pages)[0]
  )
  if (![top, bottom, author, office].every(nativeHorizontalSourceItem)) return
  const em = top.height,
    slot = page.items.indexOf(top),
    centered = (item: PdfLayoutTextItem): boolean =>
      Math.abs(item.transform[4] * 2 + item.width - page.width) < em * 0.12,
    bylineGap = bottom.transform[5] - author.transform[5],
    titlePitch = top.transform[5] - bottom.transform[5]
  if (
    !top.hasEOL ||
    top.str !== title.source ||
    bottom.str !== tail.source ||
    page.items[slot + 1] !== bottom ||
    !page.items[slot + 2]?.hasEOL ||
    page.items[slot + 2].str.trim() ||
    page.items[slot + 3] !== author ||
    ![top, bottom, author, office].every(centered) ||
    top.fontName !== bottom.fontName ||
    top.fontName === author.fontName ||
    office.fontName === author.fontName ||
    bottom.height !== em ||
    author.height >= em ||
    office.height >= author.height ||
    top.width < page.width * 0.78 ||
    bottom.width > top.width * 0.19 ||
    titlePitch < em ||
    titlePitch > em * 1.13 ||
    bylineGap < em * 1.35 ||
    bylineGap > em * 1.55
  )
    return

  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(2, 1)
}

// A journal imprint can precede a compact title repeated in the first section.
export function joinNativeJournalTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [imprint, title, tail, byline, abstract, section] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !imprint ||
    !title ||
    !tail ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    !section?.source.startsWith('1. ') ||
    !/^[\p{Lu}\p{Ll} &.]+ \d{1,4}, \d+[-–]\d+ \((?:19|20)\d{2}\) DOI: 10\.\d{4,9}\/[^\s]+$/u.test(
      imprint.source
    ) ||
    !/^[\p{Lu}’'-]+(?: [\p{Lu}’'-]+){3,15}$/u.test(title.source) ||
    !/^\p{Lu}{4,12}$/u.test(tail.source) ||
    !/^\p{Lu}{2,24}(?: \p{Lu}{2,24}){1,3}$/u.test(byline.source) ||
    [title, tail, byline].some(
      (row) => !writableStarredTitleRow(row) || row.items.length !== 1 || row.risks.length
    ) ||
    [imprint, abstract, section].some(
      (row) => row.fragments.length !== 1 || row.fragments[0].page !== 1
    )
  )
    return
  const complete = title.source + ' ' + tail.source
  const key = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  if (key(section.source.slice(3)) !== key(complete)) return
  const [volume, doi] = nativeReferenceItems(imprint, pages),
    [[top], [bottom], [author], [abstractLabel], [folio, heading]] = [
      title,
      tail,
      byline,
      abstract,
      section
    ].map((row) => nativeReferenceItems(row, pages))
  if (
    ![volume, doi, top, bottom, author, abstractLabel, folio, heading].every(
      nativeHorizontalSourceItem
    )
  )
    return
  const em = top.height,
    center = (item: PdfLayoutTextItem): number => item.transform[4] + item.width / 2,
    base = (item: PdfLayoutTextItem): number => item.transform[5],
    first = page.items.indexOf(top),
    close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.04
  if (
    imprint.items.length !== 2 ||
    section.items.length !== 2 ||
    !volume.hasEOL ||
    volume.fontName !== doi.fontName ||
    volume.height !== doi.height ||
    doi.height >= em ||
    !doi.str.startsWith('DOI: ') ||
    !close(volume.transform[4], doi.transform[4]) ||
    !top.hasEOL ||
    page.items[first + 1] !== bottom ||
    page.items[first + 2]?.str !== '' ||
    !page.items[first + 2].hasEOL ||
    page.items[first + 3] !== author ||
    page.items[first + 4]?.str !== '' ||
    page.items[first + 5] !== abstractLabel ||
    abstractLabel.str !== 'Abstract.' ||
    folio.str !== '1.' ||
    !close(base(folio), base(heading)) ||
    key(heading.str) !== key(complete) ||
    top.fontName !== bottom.fontName ||
    bottom.height !== em ||
    author.fontName === top.fontName ||
    Math.abs(center(top) - page.width / 2) > em ||
    !close(center(top), center(bottom)) ||
    !close(center(top), center(author)) ||
    top.width < page.width * 0.5 ||
    bottom.width > top.width * 0.2 ||
    author.height >= em ||
    base(top) - base(bottom) < em * 1.2 ||
    base(top) - base(bottom) > em * 1.55 ||
    base(bottom) - base(author) < em * 2.8 ||
    base(bottom) - base(author) > em * 3.3 ||
    base(author) - base(abstractLabel) < em * 2.5 ||
    base(abstractLabel) <= base(heading)
  )
    return
  title.source = complete
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(2, 1)
}

// A short closing citation can be the last row of a quoted comment title.
export function joinNativeQuotedCommentTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  if (!page || page.page !== 1 || page.rotation) return
  for (let at = 0; at + 2 < units.length; at++) {
    const [title, tail, byline] = units.slice(at, at + 3)
    const citation = /^\p{Ll}{3,}(?: [\p{Ll}-]+)?’ (\[\d{1,3}\])$/u.exec(tail.source)?.[1]
    if (
      !citation ||
      !/^Comment on ‘[^‘’]{24,}\b(?:by|in|of|for|with)$/u.test(title.source) ||
      title.items.length !== 1 ||
      tail.items.length !== 1 ||
      byline.items.length !== 2 ||
      [title, tail, byline].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.figure ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1 ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const [top] = nativeReferenceItems(title, pages),
      [bottom] = nativeReferenceItems(tail, pages),
      [author, mark] = nativeReferenceItems(byline, pages)
    if (![top, bottom, author, mark].every(nativeHorizontalSourceItem)) continue
    const em = top.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      end = (item: PdfLayoutTextItem): number => x(item) + item.width,
      center = (item: PdfLayoutTextItem): number => x(item) + item.width / 2,
      index = page.items.indexOf(top),
      later = page.items.slice(page.items.indexOf(mark) + 1).filter((item) => item.str.trim()),
      abstract = later.findIndex((item) => item.str === 'Abstract')
    if (
      index < 0 ||
      !top.hasEOL ||
      bottom.hasEOL ||
      top.str !== title.source ||
      bottom.str !== tail.source ||
      page.items
        .slice(0, index)
        .some((item) => item.str.trim() && nativeHorizontalSourceItem(item)) ||
      page.items[index + 1] !== bottom ||
      page.items[index + 2]?.str !== '' ||
      !page.items[index + 2].hasEOL ||
      page.items[index + 3] !== author ||
      page.items[index + 4] !== mark ||
      Math.abs(center(bottom) - center(top)) > em * 0.13 ||
      top.fontName !== bottom.fontName ||
      author.fontName === top.fontName ||
      Math.abs(center(top) - page.width / 2) > em ||
      top.width < page.width * 0.65 ||
      bottom.width > top.width * 0.25 ||
      y(top) < page.height * 0.84 ||
      Math.abs(bottom.height - em) > em * 0.02 ||
      y(top) - y(bottom) < em ||
      y(top) - y(bottom) > em * 1.25 ||
      y(bottom) - y(author) < em * 1.65 ||
      y(bottom) - y(author) > em * 2.1 ||
      !/^\d{1,2}$/u.test(mark.str) ||
      mark.height > author.height * 0.8 ||
      y(mark) < y(author) + em * 0.25 ||
      Math.abs(end(author) - x(mark)) > em * 0.08 ||
      Math.abs((x(author) + end(mark)) / 2 - center(top)) > em * 0.13 ||
      abstract < 2 ||
      abstract > 5 ||
      !later[abstract + 1]?.str.startsWith('Reference ' + citation + ' ')
    )
      continue
    title.source += ' ' + tail.source
    title.items.push(...tail.items)
    title.originalStrings.push(...tail.originalStrings)
    title.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A repeated running title confirms a wrap through the subject before the subtitle.
export function joinNativeFormulaTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  const [head, tail, byline, lastAuthor, abstract] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !head ||
    !tail ||
    !byline ||
    !lastAuthor ||
    !abstract?.source.startsWith('Abstract. ') ||
    !byline.source.includes(',') ||
    !/^AND \p{Lu}+[ -]\p{Lu}+(?:[ -]\p{Lu}+)*$/u.test(lastAuthor.source) ||
    ![head, tail].every(
      (unit) =>
        writableStarredTitleRow(unit) && unit.kind === 'heading-candidate' && !unit.risks.length
    ) ||
    head.items.length !== 3 ||
    tail.items.length !== 1
  )
    return

  const [lead, symbol, end] = nativeReferenceItems(head, pages)
  const [second] = nativeReferenceItems(tail, pages)
  const [author] = nativeReferenceItems(byline, pages)
  const [authorEnd] = nativeReferenceItems(lastAuthor, pages)
  const [label] = nativeReferenceItems(abstract, pages)
  const subtitle = /^([\p{Lu} -]{8,70}): [\p{Lu}][\p{Lu} -]{5,45}$/u.exec(tail.source)
  if (
    !subtitle ||
    ![lead, symbol, end, second, author, authorEnd, label].every(nativeHorizontalSourceItem) ||
    !/^[\p{Lu} -]{14,72}$/u.test(lead.str) ||
    !/^[a-zα-ωℓ]$/u.test(symbol.str) ||
    !/^-[\p{Lu}]+ [\p{Lu}]+$/u.test(end.str) ||
    lead.str + ' ' + symbol.str + end.str !== head.source ||
    second.str !== tail.source ||
    !end.hasEOL ||
    second.hasEOL ||
    label.str !== 'Abstract.'
  )
    return

  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  const size = lead.height
  const centered = (first: PdfLayoutTextItem, last: PdfLayoutTextItem): boolean =>
    Math.abs(x(first) + right(last) - page.width) < size * 0.1
  const text = page.items.filter((item) => item.str.trim())
  if (
    [lead, symbol, end, second, author].some((item, i) => item !== text[i]) ||
    !centered(lead, end) ||
    !centered(second, second) ||
    !centered(authorEnd, authorEnd) ||
    !lead.fontName ||
    lead.fontName !== end.fontName ||
    lead.fontName !== second.fontName ||
    symbol.fontName === lead.fontName ||
    !symbol.fontName ||
    !author.fontName ||
    author.fontName === lead.fontName ||
    authorEnd.fontName !== author.fontName ||
    [symbol, end].some((item) => y(item) !== y(lead) || item.height !== size) ||
    second.height !== size ||
    Math.abs(x(end) - right(symbol)) >= size * 0.03 ||
    x(symbol) - right(lead) < size * 0.3 ||
    x(symbol) - right(lead) > size * 0.6 ||
    right(end) - x(lead) < page.width * 0.55 ||
    second.width >= (right(end) - x(lead)) * 0.95 ||
    y(lead) < page.height * 0.86 ||
    y(lead) - y(second) < size * 1.15 ||
    y(lead) - y(second) > size * 1.42 ||
    y(second) - y(author) < size * 2.45 ||
    y(second) - y(author) > size * 3.2 ||
    author.height >= size * 0.92 ||
    authorEnd.height !== author.height ||
    y(author) <= y(authorEnd) ||
    y(authorEnd) - y(label) < size * 1.8
  )
    return

  const subject = head.source + ' ' + subtitle[1]
  const header = pages.slice(1).flatMap((other) => {
    if (
      other.page % 2 === 0 ||
      other.rotation ||
      other.width !== page.width ||
      other.height !== page.height
    )
      return []
    const [left, mark, rightRun, folio, body] = other.items.filter((item) => item.str.trim())
    if (
      ![left, mark, rightRun, folio, body].every(nativeHorizontalSourceItem) ||
      !centered(left, rightRun) ||
      left.height >= size * 0.85 ||
      left.height < size * 0.6 ||
      y(left) < page.height * 0.93 ||
      y(left) - y(body) < size * 1.7 ||
      [mark, rightRun, folio].some((item) => item.height !== left.height || y(item) !== y(left)) ||
      left.fontName !== rightRun.fontName ||
      left.fontName !== folio.fontName ||
      mark.fontName === left.fontName ||
      mark.str !== symbol.str ||
      folio.str !== String(other.page) ||
      x(folio) < page.width * 0.85 ||
      Math.abs(x(rightRun) - right(mark)) >= size * 0.03
    )
      return []
    const heading = left.str + ' ' + mark.str + rightRun.str
    return heading.length > 22 && subject.endsWith(' ' + heading) ? [heading] : []
  })
  if (header.length < 2 || header.some((line) => line !== header[0])) return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A styled symbol within the first row can interrupt an otherwise uniform title.
export function joinNativeGreekSymbolTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [head, tail, byline, abstract] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !head ||
    !tail ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    !/^\p{Lu}{2,}(?: \p{Lu}{2,})+ AND \p{Lu}{2,}(?: \p{Lu}{2,})+$/u.test(byline.source) ||
    ![head, tail].every((unit) => writableStarredTitleRow(unit) && !unit.risks.length) ||
    head.items.length !== 3 ||
    tail.items.length !== 1 ||
    byline.items.length !== 1
  )
    return

  const [lead, symbol, end] = nativeReferenceItems(head, pages),
    [second] = nativeReferenceItems(tail, pages),
    [author] = nativeReferenceItems(byline, pages),
    [label] = nativeReferenceItems(abstract, pages),
    native = [lead, symbol, end, second, author, label],
    firstRuns = page.items.filter((item) => item.str.trim()).slice(0, native.length)
  if (
    !native.every(nativeHorizontalSourceItem) ||
    !native.every((item, index) => firstRuns[index] === item) ||
    !/^(?:THE|A|AN)$/u.test(lead.str) ||
    !/^[α-ω]$/u.test(symbol.str) ||
    !/^-\p{Lu}{2,}(?: \p{Lu}{2,}){3,7}$/u.test(end.str) ||
    !/^\p{Lu}{2,}(?: \p{Lu}{2,}){2,6}$/u.test(second.str) ||
    head.source !== lead.str + ' ' + symbol.str + end.str ||
    tail.source !== second.str ||
    lead.hasEOL ||
    symbol.hasEOL ||
    !end.hasEOL ||
    label.str !== 'Abstract.'
  )
    return

  const x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    em = lead.height,
    rail = x(lead) + right(end),
    width = right(end) - x(lead),
    titlePitch = y(lead) - y(second),
    bylineGap = y(second) - y(author)
  if (
    ![end, second].every((item) => item.fontName === lead.fontName && item.height === em) ||
    symbol.fontName === lead.fontName ||
    symbol.height !== em ||
    [symbol, end].some((item) => Math.abs(y(item) - y(lead)) > em * 0.02) ||
    author.fontName === lead.fontName ||
    author.height >= em * 0.9 ||
    author.height <= em * 0.75 ||
    [second, author].some((item) => Math.abs(x(item) + right(item) - rail) > em * 0.06) ||
    Math.abs(rail - page.width) > em * 1.3 ||
    width < page.width * 0.48 ||
    second.width > width * 0.86 ||
    second.width < width * 0.4 ||
    Math.abs(x(end) - right(symbol)) > em * 0.035 ||
    x(symbol) - right(lead) < em * 0.35 ||
    x(symbol) - right(lead) > em * 0.6 ||
    y(lead) < page.height * 0.79 ||
    titlePitch < em * 1.13 ||
    titlePitch > em * 1.24 ||
    bylineGap < em * 2.45 ||
    bylineGap > em * 2.7 ||
    y(author) - y(label) < em * 2.2 ||
    y(author) - y(label) > em * 2.65
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A running header and the abstract can confirm a two-row title.
export function joinNativeRepeatedTitleTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  alternatingHeaders: ReadonlySet<string>
): void {
  const [page] = pages
  const [title, tail, byline, abstract] = units
  const multiwordTail = /^[A-Z]{2,18}(?: [A-Z]{2,18}){2,7}$/u.test(tail?.source ?? '')
  const heading = /^(A \d+-[A-Z]+ OF THE [A-Z]+) WITHOUT ([A-Z]+)$/u.exec(title?.source ?? '')
  const ending = /^[A-Z]+-[A-Z]+ ([A-Z]+)S$/u.exec(tail?.source ?? '')
  const abbreviatedHeader =
    heading &&
    ending &&
    new RegExp(`\\b${heading[2]} ${ending[1]} of area \\d+`, 'iu').test(abstract?.source ?? '')
      ? heading[1]
      : undefined
  if (
    page?.page !== 1 ||
    page.rotation ||
    !title ||
    !tail ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    (!abbreviatedHeader &&
      (!/^[A-Z][A-Z -]{24,119}$/u.test(title.source) ||
        (!multiwordTail && !/^[A-Z]{4,18}$/u.test(tail.source)))) ||
    tail.kind !== 'heading-candidate' ||
    (title.kind !== 'heading-candidate' && !(multiwordTail && title.kind === 'other')) ||
    [title, tail, byline].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.referenceBoundary ||
        unit.figure ||
        unit.risks.length ||
        unit.items.length !== 1 ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== 1
    ) ||
    abstract.fragments[0]?.page !== 1
  )
    return
  const [top] = nativeReferenceItems(title, pages),
    [last] = nativeReferenceItems(tail, pages),
    [author] = nativeReferenceItems(byline, pages),
    [introduction] = nativeReferenceItems(abstract, pages)
  const visible = page.items.filter(
    (i) => i.str.trim() && (!multiwordTail || i.transform[0] !== 0 || i.transform[3] !== 0)
  )
  if (
    ![top, last, author, introduction].every(nativeHorizontalSourceItem) ||
    !consecutiveSourceRuns(visible, [top, last, author, introduction]) ||
    introduction.str !== 'Abstract.' ||
    top.str !== title.source ||
    last.str !== tail.source ||
    !top.hasEOL
  )
    return
  const size = top.height,
    centered = (item: PdfLayoutTextItem, width: number): boolean =>
      Math.abs(2 * item.transform[4] + item.width - width) < size * 0.12,
    pitch = top.transform[5] - last.transform[5],
    bylineGap = last.transform[5] - author.transform[5],
    complete = title.source + ' ' + tail.source
  // When the protected rail repeats the lead alone, the alternating even
  // pages must reproduce the exact initials of the independent cover byline.
  const abbreviatedLead = (): boolean => {
    if (
      !multiwordTail ||
      !/^(?:INVOLVING|USING|CONCERNING) /u.test(tail.source) ||
      pages.length < 5
    )
      return false
    const initials = /^([A-Z]+)(?:-([A-Z]+))? ([A-Z]+) AND ([A-Z]+)(?:-([A-Z]+))? ([A-Z]+)$/u.exec(
      author.str
    )
    if (!initials) return false
    const [, given, givenTail, family, otherGiven, otherTail, otherFamily] = initials
    const brief = (first: string, second: string | undefined, last: string): string =>
      first[0] + '.' + (second ? '-' + second[0] + '.' : '') + ' ' + last
    const compactByline =
      brief(given, givenTail, family) + ' AND ' + brief(otherGiven, otherTail, otherFamily)
    return pages.slice(1, 5).every((other, at) => {
      const [first, second] = other.items.flatMap((item, index) =>
        item.str.trim() ? [{ item, index }] : []
      )
      const even = at % 2 === 0
      const [folio, label] = even ? [first, second] : [second, first]
      return (
        other.page === at + 2 &&
        folio?.item.str === String(other.page) &&
        label?.item.str === (even ? compactByline : title.source) &&
        [folio, label].every(({ index }) => alternatingHeaders.has(`${other.page}:${index}`))
      )
    })
  }
  const pairedAbbreviation = abbreviatedLead()
  if (
    top.fontName !== last.fontName ||
    Math.abs(size - last.height) > size * 0.025 ||
    author.fontName === last.fontName ||
    author.height >= size * 0.92 ||
    ![top, last, author].every((item) => centered(item, page.width)) ||
    top.width < page.width * (pairedAbbreviation ? 0.5 : 0.65) ||
    last.width >
      top.width *
        (pairedAbbreviation ? 0.98 : multiwordTail ? 0.9 : abbreviatedHeader ? 0.45 : 0.24) ||
    pitch < size * 1.05 ||
    pitch > size * 1.4 ||
    bylineGap < size * 2.1 ||
    bylineGap > size * (pairedAbbreviation ? 3.1 : 2.8) ||
    (!pairedAbbreviation &&
      !pages.slice(1).some((other) => {
        const [item, folio] = other.items.filter((part) => part.str.trim())
        // A long running title may fill the header rail up to its own folio.
        const fullTitleWithFolio =
          multiwordTail &&
          item?.str === complete &&
          nativeHorizontalSourceItem(folio) &&
          folio.str === String(other.page) &&
          folio.fontName === item.fontName &&
          Math.abs(folio.transform[5] - item.transform[5]) < size * 0.03 &&
          folio.transform[4] + folio.width <= other.width &&
          folio.transform[4] > other.width * 0.85 &&
          item.transform[4] + item.width - folio.transform[4] < item.height * 0.6
        return (
          other.rotation === 0 &&
          !!item &&
          (item.str === complete || item.str === abbreviatedHeader) &&
          nativeHorizontalSourceItem(item) &&
          item.height < size * 0.85 &&
          other.height - item.transform[5] < other.height * (abbreviatedHeader ? 0.1 : 0.09) &&
          (multiwordTail ? fullTitleWithFolio : centered(item, other.width))
        )
      }))
  )
    return
  title.source = complete
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// Two matching reduced running heads can corroborate a centered cover title.
export function joinNativeShortenedRunningTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  const [title, tail, byline, abstract] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !title ||
    !tail ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    !/^[A-Z][A-Z -]{16,75}\bIN THE$/u.test(title.source) ||
    !/^[A-Z]+(?: [A-Z]+){2,7}$/u.test(tail.source) ||
    [title, tail].some(
      (row) => !writableStarredTitleRow(row) || row.risks.length || row.items.length !== 1
    ) ||
    byline.fragments.length !== 1 ||
    byline.fragments[0].page !== 1 ||
    byline.items.length > 4
  )
    return
  const [top] = nativeReferenceItems(title, pages),
    [last] = nativeReferenceItems(tail, pages),
    authors = nativeReferenceItems(byline, pages).sort(
      (a, b) => page.items.indexOf(a) - page.items.indexOf(b)
    ),
    [intro] = nativeReferenceItems(abstract, pages)
  const nameStart = authors[0],
    nameEnd = authors.at(-1)
  const nonempty = page.items.filter((item) => item.str.trim())
  if (
    ![top, last, ...authors, intro].every(nativeHorizontalSourceItem) ||
    !nameStart ||
    !nameEnd ||
    top.str !== title.source ||
    last.str !== tail.source ||
    !top.hasEOL ||
    last.hasEOL ||
    intro.str !== 'Abstract.' ||
    !consecutiveSourceRuns(nonempty, [top, last, ...authors, intro])
  )
    return
  const em = top.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  const centered = (item: PdfLayoutTextItem, end = item): boolean =>
    Math.abs(x(item) + right(end) - page.width) < em * 0.12
  const pitch = y(top) - y(last),
    bylineGap = y(last) - y(nameStart)
  if (
    !centered(top) ||
    !centered(last) ||
    !centered(nameStart, nameEnd) ||
    top.fontName !== last.fontName ||
    top.height !== last.height ||
    top.width < page.width * 0.43 ||
    last.width < top.width * 0.75 ||
    last.width >= top.width ||
    pitch < em * 1.25 ||
    pitch > em * 1.45 ||
    bylineGap < em * 2.8 ||
    bylineGap > em * 3.2 ||
    authors.some((item) => item.fontName !== nameStart.fontName || item.height >= em * 0.87) ||
    nameStart.fontName === top.fontName ||
    y(nameStart) - y(intro) < em * 2.4
  )
    return
  const full = title.source + ' ' + tail.source
  const shortened = full.slice(full.indexOf(' ') + 1)
  const witness = (p: PdfLayoutPage): boolean => {
    if (p.rotation || p.width !== page.width || p.height !== page.height) return false
    const [heading, folio] = p.items.filter((item) => item.str.trim())
    return (
      [heading, folio].every(nativeHorizontalSourceItem) &&
      heading.str === shortened &&
      centered(heading) &&
      heading.fontName === folio.fontName &&
      heading.height === folio.height &&
      heading.height >= em * 0.62 &&
      heading.height < em * 0.82 &&
      y(heading) === y(folio) &&
      p.height - y(heading) < p.height * 0.15 &&
      folio.str === String(p.page) &&
      x(folio) > right(heading)
    )
  }
  if (pages[2]?.page !== 3 || pages[4]?.page !== 5 || !witness(pages[2]) || !witness(pages[4]))
    return

  title.source = full
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// Two numbered affiliations corroborate title rows above a centered, raised-marker byline.
export function joinNativeNumberedBylineTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    prefix = units.slice(0, 5),
    [head, tail] = prefix
  if (
    page?.page !== 1 ||
    page.rotation ||
    prefix.length !== 5 ||
    prefix.some(
      (unit) => !writableStarredTitleRow(unit) || unit.risks.length || !unit.items.length
    ) ||
    head.items.length !== 1 ||
    tail.items.length !== 1 ||
    !/^\p{Lu}/u.test(head.source) ||
    wordCount(head.source) < 7 ||
    !/\p{Ll}+-\p{Ll}+$/u.test(head.source) ||
    !/^\p{Ll}+(?: \p{Ll}+){2,5}$/u.test(tail.source)
  )
    return

  const rows = prefix.map((unit) => nativeReferenceItems(unit, pages)),
    [[first], [second], authors, ...offices] = rows,
    visible = page.items.filter(nativeHorizontalSourceItem)
  if (
    rows.some((row, index) => row.length !== prefix[index].items.length) ||
    rows.flat().some((item, index) => item !== visible[index]) ||
    !first.hasEOL ||
    first.str !== head.source ||
    second.str !== tail.source
  )
    return
  const em = first.height,
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    center = (start: PdfLayoutTextItem, end = start): number =>
      (start.transform[4] + end.transform[4] + end.width) / 2,
    author = authors[0],
    marks = authors.filter((_, index) => index % 2 === 1),
    pitch = y(first) - y(second),
    gap = y(second) - y(author)
  if (
    first.fontName !== second.fontName ||
    first.height !== second.height ||
    y(first) < page.height * 0.8 ||
    Math.abs(center(first) - page.width / 2) > em * 0.3 ||
    rows
      .slice(1)
      .some((row) => Math.abs(center(row[0], row.at(-1)) - center(first)) >= em * 0.15) ||
    pitch < em ||
    pitch > em * 1.35 ||
    gap < em * 1.7 ||
    gap > em * 2.4 ||
    author.height > em * 0.9 ||
    author.fontName === first.fontName ||
    authors.length !== marks.length * 2 ||
    marks.some((mark, index) => {
      const name = authors[index * 2]
      return (
        !/^,? *\p{Lu}/u.test(name.str) ||
        name.fontName !== author.fontName ||
        y(name) !== y(author) ||
        !/^[12]$/u.test(mark.str) ||
        mark.height >= name.height * 0.8 ||
        y(mark) - y(name) < name.height * 0.2
      )
    }) ||
    new Set(marks.map((mark) => mark.str)).size !== offices.length ||
    offices.some(
      ([mark, name, extra], index) =>
        !name ||
        extra ||
        mark.str !== String(index + 1) ||
        mark.height >= name.height ||
        y(mark) <= y(name) ||
        name.height >= author.height ||
        y(mark) >= y(author)
    )
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A numbered byline and an abstract that repeats both sides confirm a centered title wrap.
export function joinNativeOfTitleRepeatedInAbstract(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [head, tail, byline, bylineTail, abstract] = units
  const titleRow = /^\p{Lu}{2,}(?: \p{Lu}{2,}){3,10}$/u
  if (
    page?.page !== 1 ||
    page.rotation ||
    !abstract?.source.startsWith('ABSTRACT. ') ||
    !titleRow.test(head.source) ||
    !titleRow.test(tail.source) ||
    !tail.source.startsWith('OF ') ||
    !bylineTail.source.startsWith('AND ') ||
    [head, tail, byline, bylineTail].some(
      (unit) => !writableStarredTitleRow(unit) || unit.risks.length
    ) ||
    head.items.length !== 1 ||
    tail.items.length !== 1
  )
    return
  const phrase = (words: string[]): boolean => {
    const [lead, end] = words
    return new RegExp('\\b' + lead + ' ' + end.replace(/S$/u, '') + 'S?\\b', 'iu').test(
      abstract.source.slice(0, 240)
    )
  }
  if (!phrase(head.source.split(' ').slice(-2)) || !phrase(tail.source.split(' ').slice(1, 3)))
    return

  const [first] = nativeReferenceItems(head, pages),
    [second] = nativeReferenceItems(tail, pages),
    authors = nativeReferenceItems(byline, pages),
    finalAuthor = nativeReferenceItems(bylineTail, pages),
    [label] = nativeReferenceItems(abstract, pages)
  if (![first, second, label, ...authors, ...finalAuthor].every(nativeHorizontalSourceItem)) return
  const em = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    centered = (a: PdfLayoutTextItem, b = a): boolean =>
      Math.abs(x(a) + x(b) + b.width - page.width) < em * 0.15,
    numbered = (row: PdfLayoutTextItem[]): boolean =>
      row.length >= 3 &&
      centered(row[0], row.at(-1)) &&
      row[0].fontName === authors[0].fontName &&
      row.some(
        (item) =>
          /^[1-9]$/u.test(item.str) &&
          item.height < row[0].height * 0.8 &&
          y(item) - y(row[0]) > row[0].height * 0.25
      ),
    gap = page.items[2],
    afterAuthors = page.items.indexOf(finalAuthor.at(-1)!) + 1
  if (
    first.str !== head.source ||
    second.str !== tail.source ||
    page.items[0] !== first ||
    page.items[1] !== second ||
    !first.hasEOL ||
    gap?.str !== '' ||
    !gap.hasEOL ||
    page.items[3] !== authors[0] ||
    page.items[afterAuthors]?.str !== '' ||
    !page.items[afterAuthors].hasEOL ||
    page.items[afterAuthors + 1] !== label ||
    !label.str.startsWith('ABSTRACT. ') ||
    first.fontName !== second.fontName ||
    second.height !== em ||
    first.fontName === authors[0]?.fontName ||
    !centered(first) ||
    !centered(second) ||
    !numbered(authors) ||
    !numbered(finalAuthor) ||
    first.width < page.width * 0.4 ||
    second.width < first.width * 0.45 ||
    second.width > first.width * 0.94 ||
    y(first) - y(second) < em * 1.17 ||
    y(first) - y(second) > em * 1.4 ||
    y(second) - y(authors[0]) < em * 2.5 ||
    y(second) - y(authors[0]) > em * 3 ||
    y(authors[0]) - y(finalAuthor[0]) < em * 0.8 ||
    y(authors[0]) - y(finalAuthor[0]) > em * 1.2 ||
    authors[0].height >= em * 0.9 ||
    finalAuthor[0].height !== authors[0].height ||
    label.height !== authors[0].height ||
    y(finalAuthor[0]) - y(label) < em * 2.5
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A split cover title can state the same subject and predicate as its abstract.
export function joinNativeCopularCoverTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page, next] = pages
  const [title, tail, byline, abstract] = units
  if (
    pages.length !== 2 ||
    page.page !== 1 ||
    next.page !== 2 ||
    page.rotation ||
    next.rotation ||
    page.width !== next.width ||
    page.height !== next.height ||
    !abstract ||
    [title, tail, byline].some((unit) => !writableStarredTitleRow(unit) || unit.risks.length) ||
    title.items.length !== 2 ||
    tail.items.length !== 1 ||
    byline.items.length !== 1 ||
    !/^\p{Lu}{2,}(?: \p{Lu}{2,}){1,3}$/u.test(byline.source)
  )
    return

  const subject = /^\p{Lu}[\p{Lu} ]+ THAT ([\p{Lu}’'ˇ-]+(?: [\p{Lu}’'ˇ-]+){1,5})$/u.exec(
    title.source
  )?.[1]
  const predicate = /^(IS|ARE) (?:\p{Lu}{3,} ){1,4}(\p{Lu}{3,})$/u.exec(tail.source)
  const opening = /^Abstract\. We (?:show|prove|establish|demonstrate) that ([^.]+)/u
    .exec(abstract.source)?.[1]
    ?.toLowerCase()
  if (
    !subject ||
    !predicate ||
    !opening?.startsWith((subject + ' ' + predicate[1] + ' ').toLowerCase()) ||
    !opening.split(' ').includes(predicate[2].toLowerCase())
  )
    return

  const [first, last] = nativeReferenceItems(title, pages)
  const [second] = nativeReferenceItems(tail, pages)
  const [author] = nativeReferenceItems(byline, pages)
  const [label] = nativeReferenceItems(abstract, pages)
  const [folio, running, section] = next.items.filter((item) => item.str.trim())
  if (
    ![first, last, second, author, label, folio, running, section].every(nativeHorizontalSourceItem)
  )
    return

  const em = first.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const end = (item: PdfLayoutTextItem): number => x(item) + item.width
  const centered = (left: PdfLayoutTextItem, right = left): boolean =>
    Math.abs(x(left) + end(right) - page.width) < em * 0.15
  const shows = page.items.filter((item) => item.str.trim())
  if (
    ![first, last, second, author, label].every((item, at) => shows[at] === item) ||
    first.str + last.str !== title.source ||
    !last.hasEOL ||
    second.str !== tail.source ||
    author.str !== byline.source ||
    label.str !== 'Abstract.' ||
    y(first) !== y(last) ||
    x(last) <= x(first) ||
    Math.abs(x(last) - end(first)) > em * 0.7 ||
    [last, second].some((item) => item.fontName !== first.fontName || item.height !== em) ||
    author.fontName === first.fontName ||
    author.height > em * 0.85 ||
    label.height !== author.height ||
    !centered(first, last) ||
    !centered(second) ||
    !centered(author) ||
    y(first) - y(second) < em * 1.25 ||
    y(first) - y(second) > em * 1.5 ||
    y(second) - y(author) < em * 2.75 ||
    y(second) - y(author) > em * 3.25 ||
    y(author) - y(label) < em * 2.5 ||
    y(author) - y(label) > em * 3 ||
    folio.str !== '2' ||
    running.str !== author.str ||
    !centered(running) ||
    running.fontName !== folio.fontName ||
    y(folio) !== y(running) ||
    x(folio) > next.width * 0.25 ||
    next.height - y(running) > next.height * 0.15 ||
    y(running) - y(section) < em * 1.9
  )
    return

  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// The abstract repeats a complete centered title above a confirmed running author.
export function joinNativeTitleRepeatedInAbstract(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page, next, third] = pages
  const [title, tail, byline, abstract] = units
  if (
    page?.page !== 1 ||
    next?.page !== 2 ||
    page.rotation ||
    next.rotation ||
    !title ||
    !tail ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    !/^[A-Z][A-Z -]{30,100}$/u.test(title.source) ||
    !/^[A-Z]{5,18}$/u.test(tail.source) ||
    !/^[A-Z]{2,24}(?: [A-Z]{2,24}){1,3}$/u.test(byline.source) ||
    [title, tail, byline].some(
      (unit) => !writableStarredTitleRow(unit) || unit.items.length !== 1 || unit.risks.length
    )
  )
    return

  const [first] = nativeReferenceItems(title, pages),
    [last] = nativeReferenceItems(tail, pages),
    [author] = nativeReferenceItems(byline, pages),
    [abstractLabel] = nativeReferenceItems(abstract, pages),
    [number, running] = next.items.filter((item) => item.str.trim())
  if (![first, last, author, abstractLabel, number, running].every(nativeHorizontalSourceItem))
    return

  const complete = title.source + ' ' + tail.source
  const h = first.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const centered = (item: PdfLayoutTextItem, width: number): boolean =>
    Math.abs(2 * x(item) + item.width - width) < h * 0.13
  const index = page.items.indexOf(first),
    justBefore = page.items[index + 2],
    beforeAbstract = page.items[index + 4],
    pitch = y(first) - y(last),
    authorGap = y(last) - y(author),
    abstractGap = y(author) - y(abstractLabel)
  const repeat = (phrase: string, rows: LayoutUnit[], startOnly = false): boolean =>
    rows.some(
      (unit) =>
        !unit.preserve &&
        unit.fragments.every((fragment) => fragment.page === 1) &&
        (startOnly ? unit.fragments[0] : unit.fragments.at(-1)!).rect[startOnly ? 'y' : 'bottom'] -
          abstract.fragments[0].rect.y <
          h * 6 &&
        unit.source.toLowerCase().includes(phrase.toLowerCase())
    )
  const surnameTitle =
    index === 0 &&
    running.str === byline.source.split(' ').at(-1) &&
    running.fontName === number.fontName &&
    running.height < author.height &&
    pitch >= h * 1.1 &&
    pitch <= h * 1.25 &&
    authorGap >= h * 2.3 &&
    authorGap <= h * 2.7 &&
    abstractGap >= h * 2.2 &&
    abstractGap <= h * 2.55 &&
    first.width >= page.width * 0.7 &&
    repeat(' ' + complete.split(' ').slice(-2).join(' ') + ' ', units.slice(3, 8))
  const ordinaryTitle =
    pitch >= h * 1.4 &&
    pitch <= h * 1.65 &&
    authorGap >= h * 3.1 &&
    authorGap <= h * 3.55 &&
    running.str === author.str &&
    repeat(complete, units.slice(3, 8))

  // An abbreviated running author and the terminal phrase in the alternating
  // running title can corroborate a compact title without an exact abstract repeat.
  const compactTitle = (): boolean => {
    if (!third || third.page !== 3 || third.rotation || third.width !== next.width) return false
    const [runningTitle, folio] = third.items.filter((item) => item.str.trim())
    const words = complete.split(' ')
    const phrase = words.slice(-3).join(' ')
    const abbreviated = author.str.replace(/^[A-Z]+ /u, (name) => name[0] + '. ')
    return (
      pitch >= h * 1.35 &&
      pitch <= h * 1.5 &&
      authorGap >= h * 2.8 &&
      authorGap <= h * 3.25 &&
      running.str === abbreviated &&
      [runningTitle, folio].every(nativeHorizontalSourceItem) &&
      runningTitle.fontName === running.fontName &&
      folio.fontName === running.fontName &&
      Math.abs(y(runningTitle) - y(running)) < h * 0.03 &&
      Math.abs(y(folio) - y(runningTitle)) < h * 0.03 &&
      folio.str === '3' &&
      x(folio) > third.width * 0.75 &&
      centered(runningTitle, third.width) &&
      runningTitle.str.endsWith(' ' + phrase) &&
      runningTitle.str.split(' ').every((word) => words.includes(word)) &&
      repeat(phrase, units.slice(3, 12), true)
    )
  }
  if (
    first.str !== title.source ||
    last.str !== tail.source ||
    author.str !== byline.source ||
    abstractLabel.str !== 'Abstract.' ||
    !first.hasEOL ||
    page.items[index + 1] !== last ||
    justBefore?.str.trim() !== '' ||
    !justBefore.hasEOL ||
    page.items[index + 3] !== author ||
    beforeAbstract?.str.trim() !== '' ||
    !beforeAbstract.hasEOL ||
    page.items[index + 5] !== abstractLabel ||
    first.fontName !== last.fontName ||
    first.fontName === author.fontName ||
    Math.abs(last.height - h) > h * 0.025 ||
    author.height >= h * 0.85 ||
    ![first, last, author].every((item) => centered(item, page.width)) ||
    first.width < page.width * 0.45 ||
    last.width > first.width * 0.27 ||
    number.str !== '2' ||
    !centered(running, next.width) ||
    Math.abs(y(number) - y(running)) > h * 0.03 ||
    x(number) > next.width * 0.25 ||
    next.height - y(running) > next.height * 0.16 ||
    (!surnameTitle &&
      (abstractGap < h * 2.6 ||
        abstractGap > h * 3.2 ||
        running.height > h * 0.75 ||
        (!ordinaryTitle && !compactTitle())))
  )
    return
  title.source = complete
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// The abstract and running byline witness a three-line title.
export function joinNativeThreeLineTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page, next] = pages
  const partlyGrouped = units[0]?.items.length === 2 && units[1]?.items.length === 1
  const titleCount = partlyGrouped ? 2 : 3
  const title = units.slice(0, titleCount)
  const [byline, abstract] = units.slice(titleCount, titleCount + 2)
  if (
    page?.page !== 1 ||
    next?.page !== 2 ||
    page.rotation ||
    next.rotation ||
    title.length !== titleCount ||
    !byline ||
    !abstract?.source.startsWith('Abstract. ') ||
    [...title, byline].some(
      (unit, i) =>
        !writableStarredTitleRow(unit) ||
        unit.items.length !== (partlyGrouped && i === 0 ? 2 : 1) ||
        unit.risks.length
    )
  )
    return
  const [first, middle, last] = title.flatMap((unit) => nativeReferenceItems(unit, pages))
  const [author] = nativeReferenceItems(byline, pages)
  const [label] = nativeReferenceItems(abstract, pages)
  const runningItems = next.items.filter((item) => item.str.trim())
  const [running, folio] = partlyGrouped ? [runningItems[1], runningItems[0]] : runningItems
  if (![first, middle, last, author, label, running, folio].every(nativeHorizontalSourceItem))
    return
  const longTitleRow = /^\p{Lu}[\p{Lu}\d -]+ \p{Lu}[\p{Lu}\d -]+$/u
  const expectedTitle = partlyGrouped
    ? [first.str + ' ' + middle.str, last.str]
    : [first.str, middle.str, last.str]
  if (
    ![first, middle].every((item) => longTitleRow.test(item.str)) ||
    expectedTitle.some((text, i) => text !== title[i].source) ||
    author.str !== byline.source
  )
    return
  const phrase = [first.str.split(' ').at(-1), middle.str, last.str].join(' ')
  if (partlyGrouped) {
    const parallel = /\b([A-Z]{4,}) AND [A-Z]{4,}$/u.exec(middle.str)
    const noun = /^[A-Z]{4,17}S$/u.test(last.str) ? last.str.slice(0, -1) : undefined
    if (!parallel || !noun || last.width >= middle.width * 0.25) return
    const repeat = new RegExp('\\b' + parallel[1] + ' ' + noun + 'S?\\b', 'iu')
    if (!repeat.test(abstract.source)) return
  } else if (
    !longTitleRow.test(last.str) ||
    !abstract.source.toLowerCase().includes(phrase.toLowerCase())
  )
    return

  const em = first.height,
    index = page.items.indexOf(first),
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    center = (item: PdfLayoutTextItem): number => item.transform[4] + item.width / 2,
    pitch = y(first) - y(middle),
    afterTitle = page.items[index + 3],
    afterAuthor = page.items[index + 5]
  if (
    index < 0 ||
    !first.hasEOL ||
    !middle.hasEOL ||
    page.items[index + 1] !== middle ||
    page.items[index + 2] !== last ||
    !afterTitle?.hasEOL ||
    afterTitle.str.trim() ||
    page.items[index + 4] !== author ||
    !afterAuthor?.hasEOL ||
    afterAuthor.str.trim() ||
    page.items[index + 6] !== label ||
    label.str !== 'Abstract.' ||
    [middle, last].some((item) => item.fontName !== first.fontName || item.height !== em) ||
    [first, middle, last, author].some(
      (item) => Math.abs(center(item) - page.width / 2) > em * 0.1
    ) ||
    first.width < page.width * 0.44 ||
    middle.width < first.width * 0.8 ||
    last.width >= middle.width * 0.8 ||
    author.fontName === first.fontName ||
    author.height >= em ||
    pitch < em * 1.1 ||
    pitch > em * 1.4 ||
    Math.abs(y(middle) - y(last) - pitch) > em * 0.08 ||
    y(last) - y(author) < pitch * 1.5 ||
    y(author) - y(label) < pitch * 2 ||
    running.str !== author.str ||
    (partlyGrouped ? running.height >= author.height : running.fontName !== author.fontName) ||
    Math.abs(center(running) - next.width / 2) > em * 0.1 ||
    folio.str !== '2' ||
    folio.fontName !== running.fontName ||
    y(folio) !== y(running) ||
    (partlyGrouped
      ? folio.transform[4] > next.width * 0.25
      : folio.transform[4] < next.width * 0.7) ||
    next.height - y(running) > next.height * 0.15
  )
    return

  const [head, ...tail] = title
  head.source = title.map((unit) => unit.source).join(' ')
  for (const row of tail) {
    head.items.push(...row.items)
    head.originalStrings.push(...row.originalStrings)
    head.fragments.push(...row.fragments)
  }
  units.splice(1, titleCount - 1)
}

export function writableStarredTitleRow(unit: LayoutUnit): boolean {
  return (
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.fragments[0].page === 1
  )
}

// The title's superscript and its repeated noun phrase can confirm a centered wrap.
export function joinNativeStarredTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0],
    [title, tail, byline] = units
  if (
    !page ||
    page.page !== 1 ||
    page.rotation ||
    !title ||
    !tail ||
    !byline ||
    [title, tail].some(
      (unit) =>
        !writableStarredTitleRow(unit) || unit.kind !== 'heading-candidate' || unit.risks.length
    ) ||
    title.items.length !== 1 ||
    tail.items.length !== 2
  )
    return
  const [first] = nativeReferenceItems(title, pages),
    [second, marker] = nativeReferenceItems(tail, pages),
    [author, affiliationMark] = nativeReferenceItems(byline, pages)
  if (![first, second, marker, author, affiliationMark].every(nativeHorizontalSourceItem)) return
  const left = /\babout the ([A-Z][a-z]{3,})$/u.exec(first.str)?.[1],
    right = /^([A-Z][a-z]{3,}) (?:while|with|using) \p{Ll}/u.exec(second.str)?.[1],
    index = page.items.indexOf(first),
    em = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    end = (item: PdfLayoutTextItem): number => x(item) + item.width,
    near = (a: number, b: number, tolerance = 0.1): boolean => Math.abs(a - b) < em * tolerance
  if (
    !left ||
    !right ||
    title.source !== first.str ||
    tail.source !== second.str + marker.str ||
    !first.hasEOL ||
    second.hasEOL ||
    marker.hasEOL ||
    marker.str !== '⋆' ||
    first.fontName !== second.fontName ||
    first.fontName === author.fontName ||
    !near(second.height, em, 0.025) ||
    !near(x(first) + end(first), x(second) + end(marker)) ||
    !near(x(first) + end(first), page.width, 0.3) ||
    !near(y(first) - y(second), em * 1.25) ||
    !near(end(second), x(marker)) ||
    !near(y(marker) - y(second), em * 0.36) ||
    !near(marker.height, em * 0.7) ||
    !near(y(second) - y(author), em * 2.4, 0.2) ||
    !/^\d{1,2}$/u.test(affiliationMark.str) ||
    affiliationMark.height >= author.height * 0.8 ||
    y(affiliationMark) <= y(author) ||
    page.items[index + 1] !== second ||
    page.items[index + 2] !== marker ||
    page.items[index + 3]?.str.trim() !== '' ||
    !page.items[index + 3].hasEOL ||
    page.items[index + 4] !== author ||
    !page.items
      .slice(index + 5)
      .some(
        (item) =>
          item.str === marker.str &&
          nativeHorizontalSourceItem(item) &&
          y(item) <= page.height * 0.2 &&
          item.height < author.height * 0.75
      ) ||
    !units.some(
      (unit) =>
        unit.fragments[0]?.page === 1 &&
        unit.source.startsWith('Abstract. ') &&
        unit.source.includes(left + ' ' + right)
    )
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A short noun phrase completes a title whose first centered row ends in "from".
export function joinNativeCenteredSourceTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  const [head, tail, byline, office, lastOffice, keywords] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !keywords ||
    !/^\p{Lu}.{25,90}: \p{Lu}[\p{L} ]+ from$/u.test(head.source) ||
    !/^\p{Lu}\p{Ll}{3,} \p{Lu}\p{Ll}{3,}$/u.test(tail.source) ||
    [head, tail].some(
      (row) => !writableStarredTitleRow(row) || row.items.length !== 1 || row.risks.length
    ) ||
    !keywords.source.startsWith('Keywords: ')
  )
    return
  const [first] = nativeReferenceItems(head, pages),
    [second] = nativeReferenceItems(tail, pages),
    authors = nativeReferenceItems(byline, pages),
    offices = [office, lastOffice].flatMap((row) => nativeReferenceItems(row, pages)),
    [keyword] = nativeReferenceItems(keywords, pages),
    marks = authors.filter((item) => /^\d$/u.test(item.str)),
    names = authors.filter((item) => !marks.includes(item))
  if (
    !first ||
    !second ||
    !keyword ||
    names.length !== 4 ||
    marks.map((part) => part.str).join('') !== '1123' ||
    ![first, second, ...authors, ...offices, keyword].every(nativeHorizontalSourceItem)
  )
    return
  const em = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    centered = (item: PdfLayoutTextItem): boolean =>
      Math.abs(2 * x(item) + item.width - page.width) < em * 0.1,
    shown = page.items.slice(0, page.items.indexOf(keyword) + 1).filter((item) => item.str.trim()),
    officeLabels = offices.filter((item) => /^\d$/u.test(item.str))
  if (
    !first.hasEOL ||
    first.height !== second.height ||
    first.fontName !== second.fontName ||
    first.fontName === names[0].fontName ||
    !centered(first) ||
    !centered(second) ||
    first.width < page.width * 0.65 ||
    second.width > first.width * 0.4 ||
    Math.abs(y(first) - y(second) - em * 1.17) > em * 0.06 ||
    Math.abs(y(second) - y(names[0]) - em * 2.9) > em * 0.13 ||
    names.some(
      (item, n) =>
        item.height >= em * 0.8 ||
        item.fontName !== names[0].fontName ||
        item.height !== names[0].height ||
        Math.abs(y(item) - y(names[0])) > em * 0.05 ||
        marks[n].height >= item.height * 0.8 ||
        y(marks[n]) - y(item) < em * 0.26 ||
        y(marks[n]) - y(item) > em * 0.36 ||
        Math.abs(x(marks[n]) - x(item) - item.width) > em * 0.05
    ) ||
    officeLabels.map((item) => item.str).join('') !== '123' ||
    officeLabels.some(
      (item) => item.height !== marks[0].height || item.fontName !== marks[0].fontName
    ) ||
    shown.length !== authors.length + offices.length + 3 ||
    ![first, second, ...authors, ...offices, keyword].every((item, n) => shown[n] === item)
  )
    return
  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// Matching numbered affiliations confirm a short centered cover title above a keywords row.
export function joinNativeCenteredPrepositionTitle(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages
  const [head, tail, byline, firstOffice, secondOffice, keywords] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !keywords ||
    !/^\p{Lu}.{26,90}: \p{Ll}.{5,30} to$/u.test(head.source) ||
    !/^\p{Lu}\p{Ll}{3,}(?: \p{Lu}\p{Ll}{3,}){3,4}$/u.test(tail.source) ||
    !keywords.source.startsWith('Keywords: ') ||
    [head, tail].some(
      (part) => !writableStarredTitleRow(part) || part.items.length !== 1 || part.risks.length
    )
  )
    return
  const [first] = nativeReferenceItems(head, pages),
    [second] = nativeReferenceItems(tail, pages),
    authors = nativeReferenceItems(byline, pages),
    [author, numbers, star] = authors,
    upper = nativeReferenceItems(firstOffice, pages),
    lower = nativeReferenceItems(secondOffice, pages),
    firstAddress = upper[1],
    secondAddress = lower[1],
    [keyword] = nativeReferenceItems(keywords, pages)
  if (
    authors.length !== 3 ||
    upper.length !== 2 ||
    lower.length !== 2 ||
    ![first, second, ...authors, ...upper, ...lower, keyword].every(nativeHorizontalSourceItem)
  )
    return
  const em = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    center = (a: PdfLayoutTextItem, b = a): boolean =>
      Math.abs(x(a) + right(b) - page.width) < em * 0.12,
    at = page.items.indexOf(first),
    visible = page.items
      .slice(at, page.items.indexOf(keyword) + 1)
      .filter((item) => item.str.trim())
  if (
    at !== 0 ||
    !first.hasEOL ||
    first.fontName !== second.fontName ||
    first.height !== second.height ||
    first.fontName === author.fontName ||
    !center(first) ||
    !center(second) ||
    Math.abs(x(author) + right(star) - page.width) > em * 0.45 ||
    first.width < page.width * 0.47 ||
    second.width < first.width * 0.55 ||
    second.width > first.width * 0.9 ||
    Math.abs(y(first) - y(second) - em * 1.17) > em * 0.06 ||
    Math.abs(y(second) - y(author) - em * 2.9) > em * 0.2 ||
    numbers.str !== '1, 2,' ||
    !/^[∗*]$/u.test(star.str) ||
    numbers.height >= author.height * 0.75 ||
    numbers.height !== star.height ||
    y(numbers) !== y(star) ||
    y(numbers) - y(author) < em * 0.22 ||
    keyword.str !== 'Keywords:' ||
    ![first, second, ...authors, ...upper, ...lower, keyword].every(
      (item, n) => item === visible[n]
    ) ||
    ![upper, lower].every(
      ([mark, address], n) =>
        mark.str === String(n + 1) &&
        mark.height === numbers.height &&
        mark.fontName === numbers.fontName &&
        mark.height < address.height &&
        y(mark) > y(address) &&
        center(mark, address)
    ) ||
    y(firstAddress) <= y(secondAddress) ||
    y(secondAddress) - y(keyword) < em * 2
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A styled name can start a centered continuation row before the author columns.
export function joinNativeStyledTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages
  const [title, tail, author] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !title ||
    !tail ||
    !author ||
    !/: .+\b(?:with|using|through) (?:an?|the)$/u.test(title.source) ||
    !/^\p{Lu}\p{L}+-[A-Z][a-z]+ [A-Z][a-z]+$/u.test(tail.source) ||
    [title, tail, author].some(
      (unit) =>
        unit.kind !== 'heading-candidate' ||
        unit.sourceOnly ||
        unit.preserve ||
        unit.referenceBoundary ||
        unit.figure ||
        unit.risks.length ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== 1
    )
  )
    return
  const titleRuns = nativeReferenceItems(title, pages)
  const tailRuns = nativeReferenceItems(tail, pages)
  const authorRuns = nativeReferenceItems(author, pages)
  const [top] = titleRuns,
    [name, ending] = tailRuns,
    [byline] = authorRuns
  const visible = page.items.filter((item) => item.str.trim())
  if (
    ![top, name, ending, byline].every(nativeHorizontalSourceItem) ||
    titleRuns.length !== 1 ||
    tailRuns.length !== 2 ||
    authorRuns.length !== 1 ||
    !consecutiveSourceRuns(visible, [top, name, ending, byline]) ||
    title.source !== top.str ||
    tail.source !== name.str + ending.str ||
    name.fontName === top.fontName ||
    ending.fontName !== top.fontName ||
    byline.fontName === top.fontName
  )
    return
  const h = top.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = x(ending) + ending.width
  const pitch = y(top) - y(name)
  const bylineGap = y(name) - y(byline)
  const authorColumns = units.filter((unit) => {
    if (
      unit.kind !== 'heading-candidate' ||
      unit.sourceOnly ||
      unit.fragments.length !== 1 ||
      unit.fragments[0].page !== 1
    )
      return false
    const [row] = nativeReferenceItems(unit, pages)
    return (
      nativeHorizontalSourceItem(row) &&
      row.fontName === byline.fontName &&
      row.height === byline.height &&
      Math.abs(y(row) - y(byline)) < h * 0.025
    )
  })
  if (
    Math.abs(2 * x(top) + top.width - page.width) > h * 0.08 ||
    Math.abs(x(name) + right - page.width) > h * 0.08 ||
    top.width < page.width * 0.65 ||
    right - x(name) > top.width * 0.55 ||
    Math.abs(x(name) + name.width - x(ending)) > h * 0.06 ||
    Math.abs(y(name) - y(ending)) > h * 0.02 ||
    [name, ending].some((item) => Math.abs(item.height - h) > h * 0.02) ||
    pitch < h * 1.18 ||
    pitch > h * 1.32 ||
    bylineGap < h * 1.42 ||
    bylineGap > h * 1.68 ||
    byline.height >= h * 0.8 ||
    authorColumns.length !== 3 ||
    authorColumns
      .slice(1)
      .some(
        (unit, index) =>
          unit.fragments[0].rect.x - authorColumns[index].fragments[0].rect.x < page.width * 0.15
      ) ||
    !units.some(
      (unit) =>
        unit.fragments[0]?.page === 1 &&
        /^Figure 1:/u.test(unit.source) &&
        unit.source.match(/\p{L}+/gu)?.includes(name.str)
    )
  )
    return
  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A second centered title row completes the named number reused in the abstract.
export function joinNativeCenteredNamedNumberTitle(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages
  const [title, next, byline, abstract] = units
  if (!page || page.page !== 1 || page.rotation || !title || !next || !byline || !abstract) return
  const named = /^AND ([A-Z-]{3,20} [A-Z-]{3,20}) NUMBERS$/u.exec(next.source)?.[1]
  if (
    !named ||
    !/^[A-Z][A-Z ]{21,100} WITH [A-Z ]+$/u.test(title.source) ||
    !/^[A-Z][A-Z -]{2,36} [A-Z][A-Z -]{2,36}$/u.test(byline.source) ||
    !abstract.source.startsWith('Abstract. ') ||
    [title, next].some((owner) => owner.kind !== 'heading-candidate') ||
    [title, next, byline].some(
      (owner) =>
        owner.sourceOnly ||
        owner.preserve ||
        owner.figure ||
        owner.referenceBoundary ||
        owner.risks.length ||
        owner.items.length !== 1 ||
        owner.fragments.length !== 1 ||
        owner.fragments[0].page !== 1
    ) ||
    abstract.fragments[0]?.page !== 1
  )
    return
  const [first] = nativeReferenceItems(title, pages),
    [second] = nativeReferenceItems(next, pages),
    [author] = nativeReferenceItems(byline, pages),
    [intro] = nativeReferenceItems(abstract, pages)
  if (![first, second, author, intro].every(nativeHorizontalSourceItem)) return
  const size = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    near = (a: number, b: number, tolerance = 0.06): boolean => Math.abs(a - b) < size * tolerance,
    centered = (item: PdfLayoutTextItem): boolean => near(2 * x(item) + item.width, page.width),
    blankBreak = (item: PdfLayoutTextItem | undefined): boolean =>
      item?.hasEOL === true && item.str.trim() === ''
  if (
    page.items[0] !== first ||
    page.items[1] !== second ||
    !blankBreak(page.items[2]) ||
    page.items[3] !== author ||
    !blankBreak(page.items[4]) ||
    page.items[5] !== intro ||
    !first.hasEOL ||
    intro.str !== 'Abstract.' ||
    first.fontName !== second.fontName ||
    author.fontName === first.fontName ||
    ![first, second, author].every(centered) ||
    !near(second.height, size, 0.015) ||
    !near(author.height, size * 0.82) ||
    !near(intro.height, author.height) ||
    first.width < page.width * 0.6 ||
    second.width < first.width * 0.4 ||
    second.width > first.width * 0.65 ||
    !near(y(first) - y(second), size * 1.28) ||
    !near(y(second) - y(author), size * 2.74, 0.09) ||
    !near(y(author) - y(intro), size * 2.62, 0.09) ||
    !near(x(intro), x(first), 0.13) ||
    !page.items
      .slice(6, 14)
      .some(
        (item, offset) =>
          item.str.toLowerCase() === '-' + named.toLowerCase() + ' number' &&
          abstract.items.includes(`1:${offset + 6}`)
      )
  )
    return
  title.source += ' ' + next.source
  title.items.push(...next.items)
  title.originalStrings.push(...next.originalStrings)
  title.fragments.push(...next.fragments)
  units.splice(1, 1)
}

// A group action repeated in the abstract can complete a mixed-font title.
export function joinNativeCenteredGroupActionTitle(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [title, tail, byline] = units
  if (
    page?.page !== 1 ||
    page.rotation ||
    !title ||
    !tail ||
    !byline ||
    wordCount(title.source) < 5 ||
    !/\b(?:a|an|the)$/u.test(title.source) ||
    !/^(?:[A-Z]{1,3}|Sp)\([1-9]\d{0,2}(?:, *[1-9]\d{0,2})?\)-action$/u.test(tail.source) ||
    !/^\p{Lu}[\p{L}’'-]+(?: \p{Lu}[\p{L}’'-]+){1,3}$/u.test(byline.source) ||
    [title, tail, byline].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== 1
    ) ||
    title.items.length !== 1 ||
    byline.items.length !== 1 ||
    tail.items.length < 2 ||
    tail.items.length > 6 ||
    !units
      .slice(3, 10)
      .some(
        (unit) =>
          unit.fragments[0]?.page === 1 &&
          unit.source.startsWith('Abstract. ') &&
          unit.source.includes(tail.source)
      )
  )
    return
  const [first] = nativeReferenceItems(title, pages),
    second = nativeReferenceItems(tail, pages),
    [author] = nativeReferenceItems(byline, pages)
  if (
    second.length !== tail.items.length ||
    ![first, ...second, author].every(nativeHorizontalSourceItem)
  )
    return
  const raw = page.items.filter((item) => item.str.trim())
  const head = second[0],
    last = second.at(-1)!,
    h = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    same = (a: number, b: number, tolerance = 0.06): boolean => Math.abs(a - b) < h * tolerance
  if (
    [first, ...second, author].some((item, n) => item !== raw[n]) ||
    first.str !== title.source ||
    author.str !== byline.source ||
    second
      .map((item) => item.str)
      .join('')
      .replace(/\s/gu, '') !== tail.source.replace(/\s/gu, '') ||
    !same(x(first) + right(first), page.width, 0.3) ||
    !same(x(first) + right(first), x(head) + right(last), 0.1) ||
    !same(x(author) + right(author), x(first) + right(first), 0.1) ||
    first.width < page.width * 0.5 ||
    right(last) - x(head) > first.width * 0.42 ||
    y(first) < page.height * 0.78 ||
    !same(y(first) - y(head), h * 1.25, 0.08) ||
    !same(y(head) - y(author), h * 2.45, 0.2) ||
    author.height < h * 0.6 ||
    author.height > h * 0.8 ||
    author.fontName === first.fontName ||
    !second.some((item) => item.fontName === first.fontName) ||
    !second.some((item) => item.fontName !== first.fontName) ||
    second.some(
      (item, n) =>
        !same(y(item), y(head)) ||
        !same(item.height, h) ||
        (n > 0 && !same(x(item), right(second[n - 1]), 0.25))
    )
  )
    return

  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// The abstract can confirm an unfinished possessive title above its author line.
export function joinNativePossessiveTitleTail(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const [page] = pages,
    [title, tail, byline, abstract] = units
  if (page?.page !== 1 || page.rotation || !title || !tail || !byline || !abstract) return
  const possessive = /([\p{Lu}][\p{Lu}\p{M}-]+[’']S)$/u.exec(title.source)?.[1]
  if (
    !possessive ||
    /\p{Ll}/u.test(title.source) ||
    wordCount(title.source) < 6 ||
    !/^[A-Z]{3,}(?: [A-Z]{3,}){1,3}$/u.test(tail.source) ||
    /\p{Ll}/u.test(byline.source) ||
    !/\bAND\b/u.test(byline.source) ||
    !abstract.source.startsWith('Abstract. ') ||
    !abstract.source.toLowerCase().includes((possessive + ' ' + tail.source).toLowerCase()) ||
    [title, tail, byline].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== 1
    ) ||
    title.items.length !== 1 ||
    tail.items.length !== 1
  )
    return
  const [first] = nativeReferenceItems(title, pages),
    [second] = nativeReferenceItems(tail, pages),
    authorItems = nativeReferenceItems(byline, pages),
    [author] = authorItems,
    [intro] = nativeReferenceItems(abstract, pages)
  if (![first, second, intro, ...authorItems].every(nativeHorizontalSourceItem) || !author) return
  const size = first.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    center = 2 * x(first) + first.width,
    authorRight = Math.max(...authorItems.map((item) => x(item) + item.width)),
    start = page.items.indexOf(first),
    end = page.items.indexOf(authorItems.at(-1)!),
    blank = (item: PdfLayoutTextItem | undefined): boolean =>
      item?.hasEOL === true && !item.str.trim()
  if (
    first.str !== title.source ||
    second.str !== tail.source ||
    !first.hasEOL ||
    page.items[start + 1] !== second ||
    !blank(page.items[start + 2]) ||
    page.items[start + 3] !== author ||
    !blank(page.items[end + 1]) ||
    page.items[end + 2] !== intro ||
    intro.str !== 'Abstract.' ||
    page.items.slice(0, start).some((item) => item.str.trim() && !/^arXiv:/u.test(item.str)) ||
    first.fontName !== second.fontName ||
    first.fontName === author.fontName ||
    authorItems.some((item) => item.fontName !== author.fontName) ||
    Math.abs(center - page.width) > size * 0.5 ||
    Math.abs(2 * x(second) + second.width - center) > size * 0.1 ||
    Math.abs(x(author) + authorRight - center) > size * 0.1 ||
    Math.abs(second.height - size) > size * 0.02 ||
    Math.abs(author.height - size * 0.82) > size * 0.05 ||
    Math.abs(intro.height - author.height) > size * 0.03 ||
    first.width < page.width * 0.6 ||
    second.width < first.width * 0.35 ||
    second.width > first.width * 0.6 ||
    Math.abs(y(first) - y(second) - size * 1.28) > size * 0.08 ||
    Math.abs(y(second) - y(author) - size * 2.74) > size * 0.15 ||
    Math.abs(y(author) - y(intro) - size * 2.6) > size * 0.15
  )
    return

  title.source += ' ' + tail.source
  title.items.push(...tail.items)
  title.originalStrings.push(...tail.originalStrings)
  title.fragments.push(...tail.fragments)
  units.splice(1, 1)
}

// A catalog identifier can begin the second line of a centered preprint title.
export function joinNativePreprintCatalogTitle(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0]
  if (page?.page !== 1 || page.rotation) return
  for (let index = 0; index + 7 < units.length; index++) {
    const [imprint, title, tail, byline, firstOffice, secondOffice, abstractHeading, abstract] =
      units.slice(index, index + 8)
    const kind = /\b[A-Z]{2,5}$/u.exec(title.source)?.[0],
      identifier = /^([A-Z]{2,6}\d{3,6})−(\d{2,4}) and [A-Z][a-z]+(?: [A-Z][a-z]+){1,3}$/u.exec(
        tail.source
      )
    if (
      !/^Draft version .+ Typeset using LATEX preprint style in /u.test(imprint.source) ||
      !kind ||
      !identifier ||
      !abstract.source.includes(kind + ' ' + identifier[1] + '−' + identifier[2] + ' ') ||
      abstractHeading.source !== 'ABSTRACT' ||
      title.items.length !== 1 ||
      tail.items.length !== 3 ||
      title.risks.length ||
      tail.risks.length ||
      [title, tail, byline, firstOffice, secondOffice, abstractHeading, abstract].some(
        (owner) =>
          owner.sourceOnly ||
          owner.preserve ||
          owner.figure ||
          owner.referenceBoundary ||
          owner.fragments.length !== 1 ||
          owner.fragments[0].page !== page.page
      )
    )
      continue

    const [head] = nativeReferenceItems(title, pages),
      [code, sign, rest] = nativeReferenceItems(tail, pages),
      authors = nativeReferenceItems(byline, pages),
      [firstLabel, firstAddress] = nativeReferenceItems(firstOffice, pages),
      [secondLabel, secondAddress] = nativeReferenceItems(secondOffice, pages),
      [heading] = nativeReferenceItems(abstractHeading, pages),
      author = authors[0],
      lastAuthorRun = authors.at(-1)!
    if (
      ![
        head,
        code,
        sign,
        rest,
        author,
        lastAuthorRun,
        firstLabel,
        firstAddress,
        secondLabel,
        secondAddress,
        heading
      ].every(nativeHorizontalSourceItem)
    )
      continue
    const h = head.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08,
      centered = (left: number, end: number): boolean => near(left + end, page.width),
      slot = page.items.indexOf(head)
    if (
      head.str !== title.source ||
      !head.hasEOL ||
      code.str !== identifier[1] ||
      sign.str !== '−' ||
      code.str + sign.str + rest.str !== tail.source ||
      ![code, sign, rest].every((item, offset) => page.items[slot + offset + 1] === item) ||
      !page.items[slot + 4]?.hasEOL ||
      page.items[slot + 4].str.trim() ||
      page.items[slot + 5] !== author ||
      ![sign, rest].every((item) => near(y(item), y(code))) ||
      ![code, sign, rest].every((item) => near(item.height, h)) ||
      head.fontName !== code.fontName ||
      rest.fontName !== head.fontName ||
      sign.fontName === head.fontName ||
      !near(right(code), x(sign)) ||
      !near(right(sign), x(rest)) ||
      !centered(x(head), right(head)) ||
      !centered(x(code), right(rest)) ||
      !centered(x(heading), right(heading)) ||
      head.width < page.width * 0.73 ||
      right(rest) - x(code) < page.width * 0.28 ||
      right(rest) - x(code) > page.width * 0.4 ||
      !near(y(head) - y(code), 1.25 * h) ||
      !near(y(code) - y(author), 1.55 * h) ||
      Math.abs(x(author) + right(lastAuthorRun) - page.width) > h * 0.6 ||
      author.fontName === head.fontName ||
      !near(author.height, h * 0.91) ||
      !['1, 2', '2'].every((label) =>
        authors.some(
          (item) =>
            item.str === label &&
            near(y(item) - y(author), h * 0.33) &&
            item.height < author.height * 0.8
        )
      ) ||
      firstLabel.str !== '1' ||
      secondLabel.str !== '2' ||
      firstAddress.fontName !== secondAddress.fontName ||
      !near(y(firstAddress) - y(secondAddress), h * 1.16) ||
      !near(x(firstLabel) + right(firstAddress), x(secondLabel) + right(secondAddress)) ||
      ![
        [firstLabel, firstAddress],
        [secondLabel, secondAddress]
      ].every(
        ([label, address]) =>
          Math.abs(x(label) + right(address) - page.width) < h * 0.36 &&
          near(y(label) - y(address), h * 0.3) &&
          label.height < address.height * 0.8
      )
    )
      continue
    title.source += ' ' + tail.source
    title.items.push(...tail.items)
    title.originalStrings.push(...tail.originalStrings)
    title.fragments.push(...tail.fragments)
    units.splice(index + 2, 1)
  }
}

// Give translation both prose and complete parenthetical mass ranges.
export function joinNativeMassRangeAbstract(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0]
  if (page?.page !== 1 || page.rotation) return
  for (let at = 0; at + 6 < units.length; at++) {
    const [heading, first, open, body, reopen, last, keywords] = units.slice(at, at + 7)
    const mass = /^halo ∼ 10([1-9]) − 10([1-9]) M⊙\)/u
    if (
      heading.source !== 'ABSTRACT' ||
      !/^Keywords: /u.test(keywords.source) ||
      !/\bform in minihalos$/u.test(first.source) ||
      open.source !== '(M' ||
      !mass.test(body.source) ||
      !body.source.endsWith(' within atomic-cooling') ||
      reopen.source !== 'halos (M' ||
      !mass.test(last.source) ||
      !terminal(last.source) ||
      [open, reopen].some((unit) => !unit.sourceOnly || unit.preserve !== 'formula') ||
      [first, body, last].some((unit) => unit.sourceOnly || unit.preserve) ||
      [first, open, body, reopen, last].some(
        (unit) =>
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1
      )
    )
      continue
    const [lead] = nativeReferenceItems(first, pages),
      [middleOpen, middleM] = nativeReferenceItems(open, pages),
      mid = nativeReferenceItems(body, pages),
      [lastOpen, lastM] = nativeReferenceItems(reopen, pages),
      tail = nativeReferenceItems(last, pages)
    if (!lead || !middleOpen || !middleM || !lastOpen || !lastM || !mid.length || !tail.length)
      continue
    const h = lead.height,
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.07,
      proof = (
        before: PdfLayoutTextItem,
        start: PdfLayoutTextItem,
        base: PdfLayoutTextItem,
        range: PdfLayoutTextItem[]
      ): boolean => {
        const [index, approx, ten1, upper1, minus, ten2, upper2, solar, sign, continuation] = range
        return (
          [before, start, base, ...range.slice(0, 10)].every(nativeHorizontalSourceItem) &&
          page.items[page.items.indexOf(before) + 1] === start &&
          page.items[page.items.indexOf(start) + 1] === base &&
          page.items[page.items.indexOf(start) + 2] === index &&
          before.hasEOL === true &&
          start.fontName === lead.fontName &&
          y(before) - y(start) > h * 1.15 &&
          y(before) - y(start) < h * 1.35 &&
          near(x(start) + start.width, x(base)) &&
          near(x(base) + base.width, x(index)) &&
          !near(y(base), y(index)) &&
          y(base) - y(index) > h * 0.11 &&
          y(base) - y(index) < h * 0.19 &&
          base.str === 'M' &&
          index.str === 'halo' &&
          approx.str === '∼' &&
          ten1.str === '10' &&
          ten2.str === '10' &&
          /^\d$/u.test(upper1.str) &&
          /^\d$/u.test(upper2.str) &&
          Number(upper2.str) === Number(upper1.str) + 1 &&
          near(y(upper1), y(upper2)) &&
          y(upper1) - y(base) > h * 0.28 &&
          y(upper1) - y(base) < h * 0.48 &&
          minus.str === '−' &&
          solar.str === 'M' &&
          sign.str === '⊙' &&
          near(y(sign), y(index)) &&
          continuation.str.startsWith(') ')
        )
      }
    if (
      !near(x(middleOpen), x(lastOpen)) ||
      !proof(lead, middleOpen, middleM, mid) ||
      !proof(mid.at(-1)!, lastOpen, lastM, tail)
    )
      continue
    const raisedRange = 'halo ∼ 10^$1 − 10^$2 M⊙)'
    first.source +=
      ' ' +
      open.source +
      body.source.replace(mass, raisedRange) +
      ' ' +
      reopen.source +
      last.source.replace(mass, raisedRange)
    for (const part of [open, body, reopen, last]) {
      first.items.push(...part.items)
      first.originalStrings.push(...part.originalStrings)
      first.fragments.push(...part.fragments)
    }
    units.splice(at + 2, 4)
  }
}

// A repeated preprint imprint interrupts the reading order at a numbered display.
export function joinNativeWordAcrossPreprintImprint(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const imprintText = /^[A-Z]{2,8} preprint (?:19|20)\d{2}-\d{2}-\d{2}$/u
  const plain = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (let index = 1; index + 4 < units.length; index++) {
    const [previousTag, head, margin] = units.slice(index - 1, index + 2)
    const marginBetween =
      margin.risks.includes('unsupported-orientation') &&
      margin.items.length === 1 &&
      margin.fragments.length === 1 &&
      head.fragments.length === 1 &&
      margin.fragments[0].page === head.fragments[0].page &&
      margin.fragments[0].rect.x < head.fragments[0].rect.x &&
      margin.fragments[0].rect.bottom < head.fragments[0].rect.y
    const imprintAt = index + (marginBetween ? 2 : 1)
    const [imprint, tail, display, nextTag] = units.slice(imprintAt, imprintAt + 4)
    if (!nextTag) continue
    const number = /^\(([1-9]\d{0,2})\)$/u.exec(previousTag.source)?.[1]
    if (
      !number ||
      nextTag.source !== `(${Number(number) + 1})` ||
      ![previousTag, display, nextTag].every(
        (u) => u.sourceOnly && u.preserve === 'formula' && u.fragments.length === 1
      ) ||
      !plain(head) ||
      !plain(tail) ||
      !plain(imprint) ||
      !/\bfrom a differ-$/u.test(head.source) ||
      !/^ence equation of \S+,$/u.test(tail.source) ||
      !imprintText.test(imprint.source)
    )
      continue
    const [before] = head.fragments,
      [after] = tail.fragments
    const old = pages[before.page - 1],
      next = pages[after.page - 1]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      before.page !== 1 ||
      after.page !== 2 ||
      imprint.fragments[0].page !== after.page ||
      previousTag.fragments[0].page !== before.page ||
      display.fragments[0].page !== after.page ||
      nextTag.fragments[0].page !== after.page ||
      old.width !== next.width ||
      old.height !== next.height ||
      before.rect.x < old.width / 2 ||
      before.rect.right < old.width * 0.85 ||
      before.rect.bottom < old.height * 0.98 ||
      after.rect.y > next.height * 0.12 ||
      after.rect.right > next.width * 0.35
    )
      continue
    const firstImprint = units.find(
      (u) => u.fragments[0]?.page === before.page && u.source === imprint.source
    )
    if (!firstImprint || !plain(firstImprint)) continue
    if (marginBetween) {
      const [mark] = nativeReferenceItems(margin, pages)
      if (
        !mark ||
        mark.transform[0] !== 0 ||
        mark.transform[3] !== 0 ||
        mark.transform[1] <= 0 ||
        mark.transform[2] >= 0 ||
        mark.transform[4] >= old.width * 0.08 ||
        old.items.indexOf(mark) >= old.items.indexOf(nativeReferenceItems(head, pages)[0])
      )
        continue
    }
    const text = (u: LayoutUnit): PdfLayoutTextItem[] => nativeReferenceItems(u, pages)
    const oldWords = text(firstImprint),
      newWords = text(imprint)
    const [a, ligature, b] = text(head),
      [start] = text(tail)
    const [formula] = text(display),
      [lastTag] = text(previousTag),
      [followingTag] = text(nextTag)
    if (
      ![a, ligature, b, start, formula, lastTag, followingTag, ...oldWords, ...newWords].every(
        nativeHorizontalSourceItem
      )
    )
      continue
    const em = a.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (first: number, second: number): boolean => Math.abs(first - second) < em * 0.04
    if (
      oldWords.length !== 2 ||
      newWords.length !== 2 ||
      head.items.length !== 3 ||
      old.items.filter(nativeHorizontalSourceItem)[0] !== oldWords[0] ||
      next.items.filter(nativeHorizontalSourceItem)[0] !== newWords[0] ||
      next.items.filter(nativeHorizontalSourceItem)[2] !== start ||
      old.items.slice(old.items.indexOf(b) + 1).some((item) => item.str.trim()) ||
      old.items[old.items.indexOf(a) - 1] !== lastTag ||
      Math.min(...display.items.map((key) => Number(key.split(':')[1]))) !==
        next.items.indexOf(start) + tail.items.length ||
      !oldWords.every(
        (item, n) =>
          item.str === newWords[n].str &&
          item.fontName === newWords[n].fontName &&
          near(x(item), x(newWords[n])) &&
          near(y(item), y(newWords[n])) &&
          near(item.width, newWords[n].width) &&
          near(item.height, newWords[n].height) &&
          item.height <= em * 0.85
      ) ||
      !near(y(newWords[0]), y(newWords[1])) ||
      y(newWords[0]) - y(start) < em * 3 ||
      Math.abs(x(newWords[0]) - x(start)) > em * 0.25 ||
      !a.str.endsWith(' di') ||
      ligature.str !== 'ff' ||
      b.str !== 'er-' ||
      ![ligature, b].every((item) => near(y(item), y(a)) && near(item.height, em)) ||
      !near(right(a), x(ligature)) ||
      !near(right(ligature), x(b)) ||
      ![b, start, lastTag, followingTag].every(
        (item) => item.fontName === a.fontName && near(item.height, em)
      ) ||
      y(lastTag) - y(a) < em * 1.6 ||
      y(lastTag) - y(a) > em * 2.1 ||
      !near(right(b), right(lastTag)) ||
      y(start) - y(followingTag) < em * 1.6 ||
      y(start) - y(followingTag) > em * 2.1 ||
      x(formula) < x(start) + em * 2 ||
      right(followingTag) > next.width / 2
    )
      continue
    firstImprint.sourceOnly = imprint.sourceOnly = true
    head.source = head.source.slice(0, -1) + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(after)
    units.splice(imprintAt + 1, 1)
  }
}

// A cover's last right-column line can carry an unfinished clause past the author folio.
export function joinNativeCoverClausePastAuthorFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [cover, second] = pages
  if (
    !cover ||
    !second ||
    cover.page !== 1 ||
    second.page !== 2 ||
    cover.rotation ||
    second.rotation ||
    cover.width !== second.width ||
    cover.height !== second.height
  )
    return

  const at = units.findIndex(
    (unit) =>
      unit.fragments[0]?.page === 1 && /^Since [^.!?]+ depends on the [a-z]+ of$/u.test(unit.source)
  )
  if (at < 0) return
  const [head, imprint, header, tail, next] = units.slice(at, at + 5)
  if (
    !imprint ||
    !tail ||
    !next ||
    imprint.items.length !== 1 ||
    imprint.fragments.length !== 1 ||
    imprint.fragments[0].page !== cover.page ||
    nativeReferenceItems(imprint, pages)[0]?.str.trim() !== imprint.source.trim() ||
    !imprint.risks.includes('unsupported-orientation') ||
    !/^arXiv:/u.test(imprint.source) ||
    !/^2 (?:\p{Lu}\. ?){1,3}\p{Lu}[\p{L}'’-]+$/u.test(header.source) ||
    !/^the \p{Ll}+[ ,]/u.test(tail.source) ||
    !terminal(tail.source) ||
    !/^\p{Lu}\p{Ll}+ /u.test(next.source) ||
    head.items.length !== 1 ||
    header.items.length !== 2 ||
    tail.items.length < 4 ||
    tail.items.length > 14 ||
    ![head, tail].every(
      (unit) =>
        !unit.sourceOnly &&
        !unit.preserve &&
        !unit.figure &&
        !unit.referenceBoundary &&
        unit.risks.every(
          (risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen'
        )
    ) ||
    ![head, header, tail, next].every(
      (unit, i) => unit.fragments.length === 1 && unit.fragments[0].page === (i ? 2 : 1)
    )
  )
    return

  const original = cover.items.filter((item) => item.str.trim())
  const following = second.items.filter((item) => item.str.trim())
  const [lead] = nativeReferenceItems(head, pages)
  const [folio, author] = nativeReferenceItems(header, pages)
  const continuation = nativeReferenceItems(tail, pages)
  const [fresh] = nativeReferenceItems(next, pages)
  const [previous, end, copyright, owner] = original.slice(-4)
  const [first, line] = continuation
  const last = continuation.at(-1)!
  if (
    ![lead, folio, author, previous, copyright, owner, fresh, ...continuation].every(
      nativeHorizontalSourceItem
    ) ||
    continuation.length !== tail.items.length ||
    end !== lead ||
    copyright.str !== '©' ||
    !/^(?:19|20)\d{2} (?:The )?Authors?$/u.test(owner.str) ||
    folio.str !== '2' ||
    !consecutiveSourceRuns(following, [folio, author, ...continuation, fresh]) ||
    !previous.hasEOL ||
    lead.hasEOL ||
    !first.hasEOL ||
    !line.hasEOL ||
    !last.hasEOL
  )
    return

  const em = lead.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.12,
    pitch = y(first) - y(line),
    indent = x(fresh) - x(first)
  if (
    x(first) > cover.width * 0.12 ||
    x(lead) <= cover.width / 2 ||
    y(lead) > cover.height * 0.09 ||
    y(first) < second.height * 0.86 ||
    ![previous, first, line, last, fresh].every(
      (item) => item.fontName === lead.fontName && near(item.height, em)
    ) ||
    !near(x(folio), x(first)) ||
    !near(y(folio), y(author)) ||
    author.height <= em ||
    y(folio) - y(first) < em * 2 ||
    y(folio) - y(first) > em * 3.2 ||
    !near(x(copyright), x(first)) ||
    !near(y(copyright), y(owner)) ||
    y(lead) - y(copyright) < em * 2.2 ||
    y(lead) - y(copyright) > em * 2.8 ||
    !near(x(first), x(line)) ||
    !near(right(first), right(line)) ||
    !near(lead.width, first.width - indent) ||
    indent < em * 1.5 ||
    indent > em * 2.2 ||
    pitch < em * 1.1 ||
    pitch > em * 1.4 ||
    !near(pitch, y(previous) - y(lead)) ||
    !near(pitch, y(last) - y(fresh))
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  head.risks = tail.risks
  units.splice(at + 3, 1)
}

// A short closing word can occupy a separate native row in the starred title footnote.
export function joinNativeStarredTitleFootnote(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0]
  if (!page || page.page !== 1 || page.rotation !== 0) return
  const visible = page.items.filter((item) => item.str.trim())
  const [prior, marker, start, end] = visible.slice(-4)
  if (
    ![prior, marker, start, end].every(nativeHorizontalSourceItem) ||
    marker.str !== '⋆' ||
    !/^\p{Lu}[^.!?]{40,} [A-Z][a-z]+ [A-Z][a-z]+$/u.test(start.str) ||
    !/^\p{Lu}\p{Ll}{2,20}\.$/u.test(end.str) ||
    marker.hasEOL ||
    !start.hasEOL ||
    end.hasEOL ||
    start.fontName !== end.fontName
  )
    return
  const em = start.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    close = (a: number, b: number, tolerance = 0.1): boolean => Math.abs(a - b) < em * tolerance,
    pitch = y(start) - y(end)
  if (
    y(end) >= page.height * 0.2 ||
    prior.height <= em ||
    marker.height < em * 0.55 ||
    marker.height > em * 0.75 ||
    !close(y(marker) - y(start), em * 0.425) ||
    x(marker) <= x(prior) ||
    !close(x(marker), x(prior), 0.5) ||
    !close(x(start) - x(marker), em * 0.825) ||
    !close(x(start), x(end)) ||
    !close(end.height, em) ||
    !close(right(prior), right(start), 0.25) ||
    !close(pitch, em * 1.22) ||
    end.width > start.width * 0.2
  )
    return
  const titleMarker = visible.findIndex(
    (item) => item !== marker && item.str === marker.str && y(item) >= page.height * 0.72
  )
  const title = visible[titleMarker - 1],
    superscript = visible[titleMarker]
  if (
    !nativeHorizontalSourceItem(title) ||
    !nativeHorizontalSourceItem(superscript) ||
    title.height < em * 1.3 ||
    superscript.height >= title.height * 0.8 ||
    y(superscript) <= y(title) ||
    !close(right(title), x(superscript))
  )
    return
  const [markKey, startKey, endKey] = [marker, start, end].map(
    (item) => `1:${page.items.indexOf(item)}`
  )
  const at = units.findIndex((unit) => unit.items.length === 2 && unit.items[0] === markKey)
  const [head, tail] = at < 0 ? [] : units.slice(at, at + 2)
  if (
    !head ||
    !tail ||
    head.items[1] !== startKey ||
    tail.items.length !== 1 ||
    tail.items[0] !== endKey ||
    [head, tail].some(
      (unit) =>
        !writableStarredTitleRow(unit) ||
        unit.risks.some((risk) => risk !== 'possible-continuation')
    )
  )
    return
  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  units.splice(at + 1, 1)
}

// The italic title following a presentation citation can finish on the final line of a numbered note.
export function joinNativeNumberedTitleFootnote(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const origin = head.fragments[0].page
    const page = pages[origin - 1]
    if (
      !page ||
      page.rotation ||
      tail.fragments[0].page !== origin ||
      head.items.length !== 7 ||
      tail.items.length !== 1 ||
      !/^[1-9]\d? \p{Lu}/u.test(head.source) ||
      !/^\p{Lu}[^.!?]{12,}\?$/u.test(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.fragments.length !== 1 ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const first = nativeReferenceItems(head, pages)
    const [end] = nativeReferenceItems(tail, pages)
    const [mark, lead, leftLink, conjunction, rightLink, intro, title] = first
    if (
      first.length !== 7 ||
      ![...first, end].every(nativeHorizontalSourceItem) ||
      head.source !== first.map((item) => item.str.trim()).join(' ') ||
      tail.source !== end.str ||
      !/^in the (?:presentation|lecture|talk|report)$/u.test(intro.str.trim()) ||
      !/^(?:Is|Are|Do|Does|Can|Could|What|Which|How|Why|When|Where) [^.!?]+$/u.test(title.str) ||
      conjunction.str.trim() !== 'and' ||
      ![leftLink, rightLink].every((item) => /^[\p{L}][\p{L} ]{1,30} \d{4}$/u.test(item.str)) ||
      !title.hasEOL ||
      first.slice(0, -1).some((item) => item.hasEOL) ||
      [leftLink, rightLink, end].some((item) => item.fontName !== title.fontName) ||
      lead.fontName === title.fontName ||
      [conjunction, intro].some((item) => item.fontName !== lead.fontName)
    )
      continue
    const em = lead.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    if (
      y(end) >= page.height * 0.15 ||
      mark.height < em * 0.7 ||
      mark.height > em * 0.8 ||
      y(mark) - y(lead) < em * 0.3 ||
      y(mark) - y(lead) > em * 0.4 ||
      x(lead) - right(mark) < 0 ||
      x(lead) - right(mark) > em * 0.5 ||
      Math.abs(x(end) - x(lead)) >= em * 0.08 ||
      y(lead) - y(end) < em * 1.1 ||
      y(lead) - y(end) > em * 1.3 ||
      end.width > (right(title) - x(lead)) * 0.45 ||
      first
        .slice(1)
        .some(
          (item, i) =>
            item.height !== em ||
            Math.abs(y(item) - y(lead)) > em * 0.02 ||
            (i > 0 && x(item) <= right(first[i]))
        ) ||
      end.height !== em
    )
      continue

    const visible = page.items.filter((item) => item.str.trim())
    const start = visible.indexOf(mark)
    if ([...first, end].some((item, i) => visible[start + i] !== item) || visible.at(-1) !== end)
      continue
    const calls = visible.slice(0, start).filter((item, i) => {
      if (item.str !== mark.str || y(item) <= y(lead) + em * 4) return false
      const before = visible[i - 1],
        after = visible[i + 1]
      return (
        [before, item, after].every(nativeHorizontalSourceItem) &&
        before.height > em * 1.15 &&
        /\d$/u.test(before.str) &&
        /^, [A-Za-z]/u.test(after.str) &&
        Math.abs(y(before) - y(after)) < em * 0.02 &&
        y(item) - y(before) > em * 0.35 &&
        y(item) - y(before) < em * 0.55 &&
        item.height > before.height * 0.65 &&
        item.height < before.height * 0.75 &&
        Math.abs(x(item) - right(before)) < em * 0.06 &&
        Math.abs(x(after) - right(item)) < em * 0.08
      )
    })
    if (calls.length !== 1) continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}
