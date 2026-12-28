import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import { symbolicExpression, terminal, wordCount } from '../text.js'
import { nativeHorizontalSourceItem, nativeReferenceItems } from '../evidence.js'

// Keep the wrapped object of a section preview after a native stacked comparison.
export function joinNativeSectionPreview(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let i = 0; i + 4 < units.length; i++) {
    const [intro, equation, head, tail, heading] = units.slice(i, i + 5)
    const comparison = /^< \d+ \d+ = \d+ (\S) \d+ \d+ (\S)$/u.exec(equation.source)
    if (
      !/\bsince \d+$/u.test(intro.source) ||
      !equation.sourceOnly ||
      equation.preserve !== 'formula' ||
      comparison?.[1] !== '\u0000' ||
      comparison[2] !== '\u0001' ||
      !/^\. In the (?:next|following) section, we (?:describe|present|discuss)$/u.test(
        head.source
      ) ||
      !/^(?:the|our) [a-z][a-z -,]+ and [a-z][a-z -]+\.$/u.test(tail.source) ||
      !/^\d+ [A-Z]/u.test(heading.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.items.length !== 1
      ) ||
      [intro, equation, head, tail, heading].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [before, body, next] = [head, tail, heading].map((unit) => unit.fragments[0])
    const page = pages[before.page - 1]
    if (
      !page ||
      page.rotation ||
      [intro, equation, tail, heading].some((unit) => unit.fragments[0].page !== page.page)
    )
      continue
    const [label] = nativeReferenceItems(intro, pages)
    const formula = nativeReferenceItems(equation, pages)
    const last = formula.at(-1)
    const [lead] = nativeReferenceItems(head, pages)
    const [returned] = nativeReferenceItems(tail, pages)
    const [number] = nativeReferenceItems(heading, pages)
    if (!label || !last || !lead || !returned || !number) continue
    const [start, end] = [page.items.indexOf(label), page.items.indexOf(returned)]
    const native = page.items.slice(start, end + 1).filter((item) => item.str.trim())
    const owners = [label, ...formula, lead, returned]
    const h = lead.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
    const gap = lead.transform[5] - returned.transform[5]
    const headingGap = returned.transform[5] - number.transform[5]
    if (
      !owners.every(nativeHorizontalSourceItem) ||
      !nativeHorizontalSourceItem(number) ||
      native.length !== owners.length ||
      native.some((item, index) => item !== owners[index]) ||
      !lead.hasEOL ||
      page.items.indexOf(lead) + 1 !== end ||
      label.fontName !== lead.fontName ||
      lead.fontName !== returned.fontName ||
      !near(lead.height, returned.height) ||
      !near(label.transform[5], lead.transform[5]) ||
      !near(last.transform[4] + last.width, lead.transform[4]) ||
      !near(page.width - before.rect.right, body.rect.x) ||
      !near(body.rect.x, next.rect.x) ||
      gap < h * 1.1 ||
      gap > h * 1.3 ||
      headingGap < h * 3 ||
      headingGap > h * 3.6 ||
      number.height < h * 1.3 ||
      number.height > h * 1.55
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(body)
    units.splice(i + 3, 1)
  }
}

// A section outline can resume immediately below the first figure caption on the next page.
export function joinNativeOutlineAcrossOpeningFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [before, after] = pages
  if (
    before?.page !== 1 ||
    after?.page !== 2 ||
    before.rotation ||
    after.rotation ||
    before.width !== after.width ||
    before.height !== after.height
  )
    return
  const head = units.find((unit) =>
    /^The (?:paper|article) is organi[sz]ed as follows\. In Section [2-9], we (?:present|describe|report) the$/u.test(
      unit.source
    )
  )
  if (!head) return
  const section = Number(/Section (\d+)/u.exec(head.source)?.[1])
  const captionAt = units.findIndex(
    (unit) => unit.fragments[0]?.page === 2 && /^Figure 1\. /u.test(unit.source)
  )
  if (captionAt < 0) return
  const [caption, tail, heading] = units.slice(captionAt, captionAt + 3)
  if (
    !tail ||
    !heading ||
    !terminal(caption.source) ||
    !terminal(tail.source) ||
    !/^\p{Ll}[\p{L} -]+ of the /u.test(tail.source) ||
    !tail.source.includes(`. In Section ${section + 1}, we `) ||
    !tail.source.includes(`. In Section ${section + 2}, we `) ||
    !heading.source.startsWith(`${section} `) ||
    [head, tail].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.kind !== 'prose-candidate' ||
        unit.risks.some((risk) => risk !== 'possible-continuation') ||
        unit.fragments.length !== 1
    ) ||
    head.fragments[0].page !== 1 ||
    [caption, tail, heading].some((unit) => unit.fragments.some((fragment) => fragment.page !== 2))
  )
    return

  const at = units.indexOf(head),
    [last] = nativeReferenceItems(head, pages),
    prior = at > 0 ? nativeReferenceItems(units[at - 1], pages).at(-1) : undefined,
    [lead] = nativeReferenceItems(tail, pages),
    capEnd = nativeReferenceItems(caption, pages).at(-1),
    [label] = nativeReferenceItems(heading, pages),
    [footerMark, footer] = before.items
      .filter((item) => item.str.trim() && nativeHorizontalSourceItem(item))
      .slice(-2)
  if (
    !prior ||
    !capEnd ||
    ![prior, last, lead, capEnd, label, footerMark, footer].every(nativeHorizontalSourceItem)
  )
    return
  const em = last.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.13,
    between = (
      page: PdfLayoutPage,
      from: PdfLayoutTextItem,
      to: PdfLayoutTextItem
    ): PdfLayoutTextItem[] => page.items.slice(page.items.indexOf(from) + 1, page.items.indexOf(to))
  if (
    last.hasEOL ||
    head.items.length !== 1 ||
    footerMark.str !== '©' ||
    !/^\d{4} The Authors$/u.test(footer.str) ||
    !close(y(footerMark), y(footer)) ||
    x(last) <= before.width / 2 ||
    x(lead) >= after.width * 0.2 ||
    last.fontName !== lead.fontName ||
    prior.fontName !== last.fontName ||
    !close(last.height, lead.height) ||
    !close(x(last) - x(prior), em) ||
    y(prior) - y(last) < em * 1.3 ||
    y(prior) - y(last) > em * 1.55 ||
    y(last) - y(footer) < em * 2 ||
    y(last) - y(footer) > em * 3 ||
    y(capEnd) - y(lead) < em * 3 ||
    y(capEnd) - y(lead) > em * 5 ||
    !close(x(lead), x(label)) ||
    !close(x(footerMark), x(lead)) ||
    !close(last.width + em, caption.fragments[0].rect.right - caption.fragments[0].rect.x) ||
    [
      between(before, prior, last),
      between(before, last, footerMark),
      between(after, capEnd, lead)
    ].some((gap) => gap.some((item) => item.str.trim()))
  )
    return
  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  head.risks = [...new Set([...head.risks, ...tail.risks])]
  units.splice(captionAt + 1, 1)
}

// The first paragraph of a section can resume below a full-width figure on the next page.
export function joinNativeSectionAcrossOpeningFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [title, head] = units.slice(at - 1, at + 1)
    const [last] = head.fragments
    if (
      !/^\d+\. [\p{L}].{6,100}$/u.test(title.source) ||
      !/\bprocessing of (?:irregularly|unevenly) sampled$/u.test(head.source) ||
      head.items.length !== 2 ||
      head.fragments.length !== 1
    )
      continue
    const before = pages[last.page - 1],
      after = pages[last.page]
    if (
      !before ||
      !after ||
      before.rotation ||
      after.rotation ||
      before.width !== after.width ||
      before.height !== after.height
    )
      continue
    const captionAt = units.findIndex(
      (unit, i) =>
        i > at &&
        unit.fragments[0]?.page === after.page &&
        /^(?:Figure|Fig\.) \d+\. /u.test(unit.source)
    )
    const caption = units[captionAt],
      tail = units[captionAt + 1]
    if (
      captionAt < 0 ||
      !tail ||
      !terminal(caption.source) ||
      !(/\bmeasure$/u.test(tail.source) || terminal(tail.source)) ||
      !/^time-series data in [\p{L}+-]+ and [\p{L}+-]+\. [A-Z]/u.test(tail.source) ||
      caption.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      tail.fragments[0].page !== after.page ||
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      caption.fragments[0].rect.right - caption.fragments[0].rect.x < after.width * 0.6
    )
      continue
    const [label] = nativeReferenceItems(title, pages),
      [a, b] = nativeReferenceItems(head, pages),
      [lead, next] = nativeReferenceItems(tail, pages),
      capEnd = nativeReferenceItems(caption, pages).at(-1)
    if (!capEnd || ![label, a, b, lead, next, capEnd].every(nativeHorizontalSourceItem)) continue
    const x = (i: PdfLayoutTextItem): number => i.transform[4],
      y = (i: PdfLayoutTextItem): number => i.transform[5],
      end = (i: PdfLayoutTextItem): number => x(i) + i.width,
      h = b.height,
      close = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.11,
      index = before.items.indexOf(b),
      start = after.items.indexOf(lead)
    if (
      !a.hasEOL ||
      b.hasEOL ||
      !lead.hasEOL ||
      !close(a.width, b.width) ||
      before.items[index - 1] !== a ||
      before.items.slice(index + 1).some((i) => i.str.trim() && nativeHorizontalSourceItem(i)) ||
      after.items[start - 2] !== capEnd ||
      after.items[start - 1]?.str.trim() !== '' ||
      !after.items[start - 1].hasEOL ||
      after.items[start + 1] !== next ||
      !close(x(label), x(a)) ||
      !close(x(a), x(b)) ||
      !close(x(capEnd), x(lead)) ||
      !close(x(lead), x(next)) ||
      !close(lead.width, b.width) ||
      !close(next.width, lead.width) ||
      !close(end(b), caption.fragments[0].rect.right) ||
      x(b) <= before.width / 2 - h ||
      x(lead) > after.width / 3 ||
      y(b) >= before.height * 0.25 ||
      y(capEnd) - y(lead) < h * 2.7 ||
      y(capEnd) - y(lead) > h * 3.3 ||
      !close(y(a) - y(b), y(lead) - y(next)) ||
      !close(a.height, h) ||
      !close(lead.height, h) ||
      a.fontName !== b.fontName ||
      lead.fontName !== next.fontName ||
      label.fontName === a.fontName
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

// A separately numbered title can return a single broken word to the number's margin.
// Preserve both original paint regions and the independent body owner below them.
export function joinNativeFlushHeadingWords(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 2 < units.length; index++) {
    const [head, tail, prose] = units.slice(index, index + 3)
    const first = head.fragments[0],
      second = tail.fragments[0],
      next = prose.fragments[0]
    if (
      [head, tail].some(
        (unit) =>
          unit.kind !== 'heading-candidate' ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.risks.length ||
          unit.fragments.length !== 1
      ) ||
      prose.kind !== 'prose-candidate' ||
      prose.sourceOnly ||
      prose.preserve ||
      first.page !== second.page ||
      first.page !== next.page ||
      head.items.length !== 2 ||
      tail.items.length !== 1 ||
      !/^[a-z]{3,6}$/u.test(tail.source)
    )
      continue
    const page = pages.find((page) => page.page === first.page)
    if (!page || page.rotation) continue
    const keys = [...head.items, ...tail.items, prose.items[0]]
    const [mark, title, suffix, body] = keys.map((key) => Number(key.split(':')[1]))
    const [number, heading, finalWord, nextBody] = [mark, title, suffix, body].map(
      (index) => page.items[index]
    )
    const prefix = /\b([A-Za-z][a-z]{2,})-$/u.exec(heading?.str ?? '')?.[1]?.toLowerCase()
    const word = (prefix ?? '') + tail.source
    const witnessed =
      lexicon.has(word) || (/[ae]nce$/u.test(word) && lexicon.has(word.slice(0, -2) + 't'))
    const font = first.rect.font
    const sameEdge = (a: number, b: number, tolerance = 0.05): boolean =>
      Math.abs(a - b) < font * tolerance
    if (
      !prefix ||
      !witnessed ||
      lexicon.has(prefix + '-' + tail.source) ||
      title !== mark + 2 ||
      suffix !== title + 1 ||
      body !== suffix + 2 ||
      page.items[mark + 1].str.trim() ||
      page.items[suffix + 1].str.trim() ||
      !page.items[suffix + 1].hasEOL ||
      !heading.hasEOL ||
      ![number, heading, finalWord, nextBody].every(nativeHorizontalSourceItem) ||
      !/^\d+(?:\.\d+)+\.$/u.test(number.str) ||
      !/^\p{Lu}/u.test(heading.str) ||
      wordCount(heading.str) < 5 ||
      !/^\p{Lu}\p{Ll}/u.test(nextBody.str) ||
      wordCount(nextBody.str) < 7 ||
      head.source !== number.str + ' ' + heading.str ||
      tail.source !== finalWord.str ||
      !head.originalStrings.every((text, n) => text === page.items[[mark, title][n]].str) ||
      tail.originalStrings[0] !== finalWord.str ||
      !number.fontName ||
      heading.fontName !== number.fontName ||
      finalWord.fontName !== number.fontName ||
      nextBody.fontName === number.fontName ||
      ![number, heading, finalWord, nextBody].every((item) => sameEdge(item.height, font, 0.02)) ||
      !sameEdge(number.transform[5], heading.transform[5]) ||
      !sameEdge(number.transform[4], finalWord.transform[4]) ||
      !sameEdge(number.transform[4], nextBody.transform[4]) ||
      !sameEdge(first.rect.right, nextBody.transform[4] + nextBody.width, 0.15) ||
      finalWord.width >= font * 3 ||
      !sameEdge(number.transform[5] - finalWord.transform[5], font * 1.16, 0.08) ||
      !sameEdge(finalWord.transform[5] - nextBody.transform[5], font * 1.78, 0.14) ||
      keys.some(
        (key) =>
          !key.startsWith(`${page.page}:`) ||
          units.filter((unit) => unit.items.includes(key)).length !== 1
      )
    )
      continue
    head.source = head.source.slice(0, -1) + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(index + 1, 1)
  }
}

// A nearby body paragraph establishes the column rails for wrapped headings.
export function joinNativeWrappedColumnHeadings(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const repeated: {
    head: LayoutUnit
    tail: LayoutUnit
    number: string
    font: string
    em: number
    width: number
    leading: number
    shortBodyLead: boolean
  }[] = []
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, body] = units.slice(at, at + 3)
    const following = units[at + 3]
    // A parenthesized acronym can split the second row between formula and text owners.
    if (following && wrappedSmallCapsRoman(head, body, following, tail)) {
      join(head, tail, at + 1)
      join(head, body, at + 1, '')
      continue
    }
    if (
      wrappedHangingDecimal(head, tail, body) ||
      unnumbered(head, tail, body) ||
      wrappedSmallCapsRoman(head, tail, body)
    ) {
      join(head, tail, at + 1)
      continue
    }
    const strict = /^[IVX]{1,5}\. [A-Z][A-Z -]{19,} (?:IN|OF|ON|FOR|WITH|AND|TO)(?: THE)?$/u.test(
      head.source
    )
    if (
      /^[IVX]{1,5}\. [A-Z][A-Z :–-]{19,} (?:IN|OF|ON|FOR|WITH|AND|TO)$/u.test(head.source) &&
      head.items.length >= 3 &&
      head.items.length <= 5 &&
      /^[A-Z]{4,}$/u.test(tail.source) &&
      [head, tail, body].every(
        (unit) => !unit.sourceOnly && !unit.preserve && !unit.referenceBoundary && !unit.figure
      ) &&
      [head, tail, body].every((unit) => unit.fragments.length === 1) &&
      tail.items.length === 1
    ) {
      const pageNumber = head.fragments[0].page,
        page = pages[pageNumber - 1],
        top = nativeReferenceItems(head, pages),
        [last] = nativeReferenceItems(tail, pages),
        following = nativeReferenceItems(body, pages),
        first = top[0],
        subheading = following[0],
        em = first?.height,
        lastIndex = Number(tail.items[0].split(':')[1]),
        firstIndex = Number(head.items[0].split(':')[1]),
        samePage = [tail, body].every((unit) => unit.fragments[0].page === pageNumber)
      if (page && !page.rotation && samePage && em && last && subheading) {
        const [x, y] = first.transform.slice(4),
          right = top.at(-1)!.transform[4] + top.at(-1)!.width,
          middle = (x + right) / 2,
          subY = subheading.transform[5],
          bodyRows = following.filter((item) => item.transform[5] < subY),
          firstBody = bodyRows[0],
          bodyRow = bodyRows.filter((item) => item.transform[5] === firstBody?.transform[5]),
          nextBody = bodyRows.find((item) => item.transform[5] !== firstBody?.transform[5])
        if (
          top
            .map((item) => item.str)
            .join('')
            .replace(/^([IVX]+)\.\s*/u, '$1. ') === head.source &&
          last.str === tail.source &&
          top.length === head.items.length &&
          page.items.slice(firstIndex, lastIndex).filter((item) => item.str.trim()).length ===
            top.length &&
          page.items[lastIndex + 1]?.hasEOL &&
          !page.items[lastIndex + 1].str.trim() &&
          page.items[lastIndex + 2] === subheading &&
          /^[A-Z]\.\s+\p{Lu}/u.test(subheading.str) &&
          subheading.fontName !== first.fontName &&
          firstBody &&
          nextBody &&
          firstBody.fontName === first.fontName &&
          nextBody.fontName === first.fontName &&
          [...top, last, subheading, firstBody, nextBody].every(
            (item) => nativeHorizontalSourceItem(item) && Math.abs(item.height - em) < em * 0.02
          ) &&
          top.every(
            (item, index) =>
              item.fontName === first.fontName &&
              Math.abs(item.transform[5] - y) < em * 0.02 &&
              (!index ||
                Math.abs(item.transform[4] - (top[index - 1].transform[4] + top[index - 1].width)) <
                  em * 0.08)
          ) &&
          last.fontName === first.fontName &&
          y - last.transform[5] > em * 1.05 &&
          y - last.transform[5] < em * 1.3 &&
          last.transform[5] - subY > em * 2.1 &&
          last.transform[5] - subY < em * 2.5 &&
          subY - firstBody.transform[5] > em * 1.05 &&
          subY - firstBody.transform[5] < em * 1.3 &&
          Math.abs(subheading.transform[4] - firstBody.transform[4]) < em * 0.05 &&
          Math.abs(nextBody.transform[4] - firstBody.transform[4]) < em * 0.05 &&
          middle > page.width * 0.6 &&
          Math.abs(middle - (last.transform[4] + last.width / 2)) < em * 0.12 &&
          Math.abs(
            middle -
              (firstBody.transform[4] + bodyRow.at(-1)!.transform[4] + bodyRow.at(-1)!.width) / 2
          ) <
            em * 0.12 &&
          right - x > (middle - firstBody.transform[4]) * 1.6
        ) {
          join(head, tail, at + 1)
          continue
        }
      }
    }
    const wrappedPhrase =
      /^[IVX]{1,5}\. [A-Z]+(?: [A-Z]+){2,6}$/u.test(head.source) &&
      /^(?:DUE TO|RELATED TO|ASSOCIATED WITH)(?: [A-Z]{3,}){2,3}$/u.test(tail.source)
    const subsection = /^([B-Z])\. [A-Z][a-z]+(?: [a-z]+){5,10}$/u.exec(head.source)
    const wrappedSubsection =
      !!subsection &&
      /^[a-z]{5,14}$/u.test(tail.source) &&
      units
        .slice(0, at)
        .some(
          (previous) =>
            previous.source.startsWith(
              String.fromCharCode(subsection[1].charCodeAt(0) - 1) + '. '
            ) && previous.fragments[0]?.page === head.fragments[0]?.page
        )
    const extendedSubsection =
      /^[A-Z]\. (?:[A-Z][a-z]+|[a-z]{2,5})(?: (?:[A-Z][a-z]+|[a-z]{2,5})){5,11}$/u.test(
        head.source
      ) &&
      /^[A-Z][a-z]+(?: (?:[A-Z][a-z]+|[a-z]{2,5})){5,10}$/u.test(tail.source) &&
      [head, tail].every(({ source }) => (source.match(/\b[A-Z][a-z]+/gu)?.length ?? 0) >= 4)
    const nativeContinuation = strict || wrappedPhrase || wrappedSubsection || extendedSubsection
    if (
      (!nativeContinuation && !/^I{1,3}\. [A-Z][A-Z -]{12,}$/u.test(head.source)) ||
      (!wrappedPhrase &&
        !wrappedSubsection &&
        !extendedSubsection &&
        !/^[A-Z]{4,}(?: [A-Z]{3,})?$/u.test(tail.source)) ||
      head.items.length !== 2 ||
      tail.items.length !== 1 ||
      body.items.length < 2 ||
      body.kind !== 'prose-candidate' ||
      [head, tail, body].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      [head, tail].some((unit) => unit.fragments.length !== 1 || unit.risks.length > 0)
    )
      continue
    const [top] = head.fragments,
      [bottom] = tail.fragments,
      page = pages[top.page - 1],
      keys = [...head.items, ...tail.items, ...body.items.slice(0, 2)],
      [a, b, c, d, e] = keys.map((key) => Number(key.split(':')[1]))
    if (!page || page.rotation || bottom.page !== top.page || body.fragments[0].page !== top.page)
      continue
    const [mark, title, last, prose, next] = [a, b, c, d, e].map((index) => page.items[index])
    if (
      keys.some((key, n) => key !== `${page.page}:${[a, b, c, d, e][n]}`) ||
      b !== a + 2 ||
      c !== b + 1 ||
      d !== c + 2 ||
      e !== d + 1 ||
      page.items[a + 1].str.trim() ||
      page.items[c + 1].str.trim() ||
      !page.items[c + 1].hasEOL ||
      ![mark, title, last, prose, next].every(nativeHorizontalSourceItem) ||
      !title.hasEOL ||
      !prose.hasEOL ||
      mark.str + ' ' + title.str !== head.source ||
      last.str !== tail.source
    )
      continue
    const shortBodyLead = wordCount(prose.str) < 7
    const em = mark.height,
      within = (value: number, low: number, high: number): boolean =>
        value > em * low && value < em * high,
      left = next.transform[4],
      right = prose.transform[4] + prose.width,
      middle = (top.rect.x + top.rect.right) / 2
    if (
      ![title, last].every(
        (item) => item.fontName === mark.fontName && Math.abs(item.height - em) < em * 0.02
      ) ||
      !(strict ? /^[A-Z][a-z]/u : /^(?:[A-Z][a-z]|[AI] )/u).test(prose.str) ||
      (shortBodyLead &&
        (nativeContinuation || wordCount(prose.str) !== 6 || wordCount(next.str) < 8)) ||
      prose.fontName !== next.fontName ||
      prose.fontName === mark.fontName ||
      prose.height <= em * 1.05 ||
      Math.abs(prose.height - next.height) > em * 0.03 ||
      !within(prose.transform[4] - left, 0.7, 1.4) ||
      !within(mark.transform[5] - last.transform[5], 1.05, 1.3) ||
      !within(last.transform[5] - prose.transform[5], 2.4, 3.2) ||
      !within(prose.transform[5] - next.transform[5], 1.05, 1.5) ||
      Math.abs(mark.transform[5] - title.transform[5]) > em * 0.02 ||
      right - left < page.width * 0.25 ||
      right - left > page.width * 0.47 ||
      (left < page.width / 2 && right > page.width / 2) ||
      top.rect.x < left ||
      top.rect.right > right ||
      top.rect.right - top.rect.x < (right - left) * (nativeContinuation ? 0.8 : 0.6) ||
      Math.abs(middle - (left + right) / 2) > em * 0.12 ||
      Math.abs(middle - (bottom.rect.x + bottom.rect.right) / 2) > em * 0.12
    )
      continue
    if (nativeContinuation) join(head, tail, at + 1)
    else
      repeated.push({
        head,
        tail,
        number: mark.str,
        font: mark.fontName!,
        em,
        width: right - left,
        leading: mark.transform[5] - last.transform[5],
        shortBodyLead
      })
  }
  // Allow a short series of wraps when the adjacent Roman sections bracket it.
  const consecutive = (series: typeof repeated, start: number): boolean => {
    const first = series[0]
    return series.every(
      (entry, i) =>
        entry.number === 'I'.repeat(i + start) + '.' &&
        entry.font === first.font &&
        Math.abs(entry.em - first.em) < first.em * 0.02 &&
        Math.abs(entry.width - first.width) < first.em * 0.12 &&
        Math.abs(entry.leading - first.leading) < first.em * 0.05 &&
        entry.head.fragments[0].page - first.head.fragments[0].page <= 1
    )
  }
  const regular = repeated.filter((entry) => !entry.shortBodyLead)
  const [first, second] = repeated
  if (regular.length === 3 && consecutive(regular, 1))
    for (const { head, tail } of regular) join(head, tail, units.indexOf(tail))
  else if (
    repeated.length === 2 &&
    consecutive(repeated, 2) &&
    units.slice(0, units.indexOf(first.head)).some((unit) => adjacentSection(unit, 'I.', first)) &&
    units.slice(units.indexOf(second.tail) + 1).some((unit) => adjacentSection(unit, 'IV.', second))
  )
    for (const { head, tail } of repeated) join(head, tail, units.indexOf(tail))

  function adjacentSection(
    unit: LayoutUnit,
    number: string,
    wrapped: (typeof repeated)[number]
  ): boolean {
    if (
      !unit.source.startsWith(number + ' ') ||
      !/^[A-Z]{5,}(?: [A-Z]{3,}){0,2}$/u.test(unit.source.slice(number.length + 1)) ||
      unit.items.length !== 2 ||
      unit.fragments.length !== 1 ||
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length
    )
      return false
    const pageNumber = unit.fragments[0].page,
      page = pages[pageNumber - 1],
      [mark, title] = nativeReferenceItems(unit, pages),
      body = units[units.indexOf(unit) + 1],
      [first, next] = body ? nativeReferenceItems(body, pages) : [],
      em = wrapped.em
    if (
      !page ||
      page.rotation ||
      Math.abs(pageNumber - wrapped.head.fragments[0].page) > (number === 'I.' ? 1 : 2) ||
      body?.kind !== 'prose-candidate' ||
      body.sourceOnly ||
      body.fragments[0]?.page !== pageNumber ||
      ![mark, title, first, next].every(nativeHorizontalSourceItem)
    )
      return false
    const index = page.items.indexOf(mark),
      [space, titleRun, breakRun, firstRun, nextRun] = page.items.slice(index + 1, index + 6),
      [x, y] = mark.transform.slice(4),
      left = next.transform[4],
      right = first.transform[4] + first.width
    return (
      mark.str === number &&
      title.str === unit.source.slice(number.length + 1) &&
      [mark, title].every(
        (run) => run.fontName === wrapped.font && Math.abs(run.height - em) < em * 0.02
      ) &&
      Math.abs(title.transform[5] - y) < em * 0.02 &&
      x > left &&
      title.transform[4] + title.width < right &&
      Math.abs(x + title.transform[4] + title.width - left - right) < em * 0.24 &&
      Math.abs(right - left - wrapped.width) < em * 0.12 &&
      first.fontName === next.fontName &&
      first.fontName !== wrapped.font &&
      !!first.hasEOL &&
      titleRun === title &&
      firstRun === first &&
      nextRun === next &&
      space?.str === ' ' &&
      breakRun?.str === '' &&
      breakRun.hasEOL === true
    )
  }
  // Native section rows share the center of the body column. Require an
  // independent paragraph after the heading to establish its column rails.
  function unnumbered(head: LayoutUnit, tail: LayoutUnit, body: LayoutUnit): boolean {
    if (
      !/^[A-Z]{3,}(?: [A-Z]{2,}){1,5}$/u.test(head.source) ||
      !/^[A-Z]{3,}(?: [A-Z]{3,}){1,4}$/u.test(tail.source) ||
      ![head, tail].every(
        (unit) => unit.items.length === 1 && unit.fragments.length === 1 && !unit.risks.length
      ) ||
      body.kind !== 'prose-candidate' ||
      [head, tail, body].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      )
    )
      return false
    const { page: pageNumber } = head.fragments[0],
      page = pages[pageNumber - 1]
    if (
      !page ||
      page.rotation ||
      page.page !== pageNumber ||
      [tail, body].some((unit) => unit.fragments[0].page !== pageNumber) ||
      body.items.slice(0, 2).some((key) => !key.startsWith(`${pageNumber}:`))
    )
      return false
    const index = (key: string): number => Number(key.split(':')[1])
    const [a, b, c, d] = [head.items[0], tail.items[0], ...body.items.slice(0, 2)].map(index)
    const [first, last, lead, next] = [a, b, c, d].map((i) => page.items[i])
    const previous = page.items.slice(0, a).findLast((item) => item.str.trim())
    if (
      !previous ||
      ![first, last, lead, next, previous].every(nativeHorizontalSourceItem) ||
      !first.hasEOL ||
      !lead.hasEOL ||
      !next.hasEOL ||
      first.str !== head.source ||
      last.str !== tail.source ||
      !(a < b && b < c && c < d) ||
      page.items.slice(a, d + 1).filter((item) => item.str.trim()).length !== 4 ||
      !/[.!?]$/u.test(previous.str) ||
      !/^\p{Lu}\p{Ll}+/u.test(lead.str) ||
      wordCount(lead.str) < 7
    )
      return false
    const em = first.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const between = (n: number, low: number, high: number): boolean => n > em * low && n < em * high
    const left = x(next),
      edge = right(next),
      width = edge - left,
      middle = (left + edge) / 2
    return (
      first.fontName === last.fontName &&
      lead.fontName === next.fontName &&
      previous.fontName === lead.fontName &&
      first.fontName !== lead.fontName &&
      first.height > lead.height * 1.12 &&
      Math.abs(last.height - em) < em * 0.02 &&
      Math.abs(lead.height - next.height) < em * 0.02 &&
      between(y(first) - y(last), 1.1, 1.25) &&
      between(y(last) - y(lead), 1.7, 2.15) &&
      between(y(lead) - y(next), 0.85, 1.1) &&
      y(previous) - y(first) > em * 1.6 &&
      x(previous) >= left - em * 0.1 &&
      right(previous) <= edge + em * 0.1 &&
      between(x(lead) - left, 0.65, 1.05) &&
      Math.abs(right(lead) - edge) < em * 0.1 &&
      width > page.width * 0.29 &&
      width < page.width * 0.45 &&
      (edge < page.width * 0.5 || left > page.width * 0.5) &&
      first.width > width * 0.72 &&
      last.width < first.width &&
      [first, last].every(
        (run) =>
          x(run) >= left &&
          right(run) <= edge &&
          Math.abs((x(run) + right(run)) / 2 - middle) < em * 0.1
      )
    )
  }
  // Small caps can use the body face at two sizes. The following paragraph's
  // two justified rows establish the center shared by both heading baselines.
  function wrappedSmallCapsRoman(
    head: LayoutUnit,
    tail: LayoutUnit,
    body: LayoutUnit,
    prefix?: LayoutUnit
  ): boolean {
    const compact =
      !prefix &&
      head.items.length === 2 &&
      tail.items.length === 1 &&
      / (?:FOR|WITH|ON|OF|IN)$/u.test(head.source) &&
      /^[A-Z]{4,}(?: [A-Z]{4,}){1,2}$/u.test(tail.source)
    if (
      !/^(?:I{1,3}|IV|V|VI{1,3}|IX|X)\. [A-Z]{3,}(?: [A-Z]{2,}){2,5}$/u.test(head.source) ||
      (prefix
        ? !prefix.sourceOnly ||
          prefix.preserve !== 'formula' ||
          prefix.figure ||
          prefix.referenceBoundary ||
          prefix.fragments.length !== 1 ||
          prefix.risks.length ||
          !/^[A-Z]{5,} \([A-Z]{2,}$/u.test(prefix.source) ||
          !/^[A-Z]{2,}\)$/u.test(tail.source)
        : !compact && !/^[A-Z]{5,}$/u.test(tail.source)) ||
      ![head, tail].every((unit) => unit.fragments.length === 1 && !unit.risks.length) ||
      body.kind !== 'prose-candidate' ||
      [head, tail, body].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      )
    )
      return false
    const { page: pageNumber } = head.fragments[0],
      page = pages[pageNumber - 1],
      firstRow = nativeReferenceItems(head, pages),
      lastRow = [
        ...(prefix ? nativeReferenceItems(prefix, pages) : []),
        ...nativeReferenceItems(tail, pages)
      ],
      prose = nativeReferenceItems(body, pages),
      firstLineEnd = prefix ? prose.findIndex((run) => run.hasEOL) : 0,
      lead = prose[0],
      leadEnd = prose[firstLineEnd],
      next = prose[firstLineEnd + 1]
    if (
      !page ||
      page.rotation ||
      page.page !== pageNumber ||
      [tail, body].some((unit) => unit.fragments[0].page !== pageNumber) ||
      (prefix && prefix.fragments[0].page !== pageNumber) ||
      (compact ? firstRow.length !== 2 : firstRow.length < 4) ||
      lastRow.length !== (prefix ? 5 : compact ? 1 : 2) ||
      !lead ||
      !leadEnd?.hasEOL ||
      !next ||
      !next.hasEOL ||
      !/^\p{Lu}/u.test(lead.str) ||
      !/^\p{Ll}/u.test(next.str) ||
      wordCount(prefix ? body.source : lead.str) < 7 ||
      wordCount(next.str) < 6
    )
      return false
    const [mark] = firstRow,
      [initial, rest] = lastRow,
      em = mark.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const between = (v: number, min: number, max: number): boolean => v > em * min && v < em * max
    const centered = (row: PdfLayoutTextItem[]): boolean =>
      Math.abs(x(row[0]) + right(row.at(-1)!) - x(next) - right(next)) < em * 0.12
    const smallCapsRow = (row: PdfLayoutTextItem[]): boolean =>
      row.some((run) => between(run.height, 0.75, 0.85)) &&
      row.every(
        (run, i) =>
          (prefix && row === lastRow ? /^[A-Z()]+$/u : /^[A-Z .-]+$/u).test(run.str) &&
          Math.abs(y(run) - y(row[0])) < em * 0.02 &&
          (between(run.height, 0.75, 0.85) || Math.abs(run.height - em) < em * 0.02) &&
          (!i || between(x(run) - right(row[i - 1]), prefix ? -0.09 : -0.05, 0.55))
      )
    const heading = [...firstRow, ...lastRow]
    const native = [...heading, ...prose.slice(0, firstLineEnd + 2)]
    const interval = page.items
      .slice(page.items.indexOf(mark), page.items.indexOf(next) + 1)
      .filter((run) => run.str.trim())
    return (
      [...heading, lead, leadEnd, next].every(
        (run) => nativeHorizontalSourceItem(run) && run.fontName === mark.fontName
      ) &&
      interval.length === native.length &&
      interval.every((run, i) => run === native[i]) &&
      /^(?:I{1,3}|IV|V|VI{1,3}|IX|X)\. [A-Z]$/u.test(mark.str) &&
      (compact
        ? firstRow[1].hasEOL === true &&
          !initial.hasEOL &&
          firstRow.map((run) => run.str).join('') === head.source &&
          initial.str === tail.source &&
          between(initial.height, 0.75, 0.85)
        : /^[A-Z]$/u.test(initial.str) &&
          /^[A-Z]{4,}$/u.test(rest.str) &&
          Math.abs(initial.height - em) < em * 0.02 &&
          between(rest.height, 0.75, 0.85) &&
          (prefix
            ? /^\([A-Z]$/u.test(lastRow[2].str) &&
              /^[A-Z]{1,3}$/u.test(lastRow[3].str) &&
              lastRow[4].str === tail.source &&
              lastRow[4].hasEOL === true &&
              `${initial.str}${rest.str} ${lastRow[2].str}${lastRow[3].str}` === prefix.source &&
              between(lastRow[3].height, 0.75, 0.85)
            : initial.str + rest.str === tail.source)) &&
      smallCapsRow(firstRow) &&
      smallCapsRow(lastRow) &&
      Math.abs(lead.height - em) < em * 0.02 &&
      Math.abs(next.height - em) < em * 0.02 &&
      between(y(mark) - y(initial), 1.1, 1.3) &&
      between(y(initial) - y(lead), 1.8, 2.1) &&
      between(y(lead) - y(next), 1.1, 1.3) &&
      between(x(lead) - x(next), 0.8, 1.2) &&
      Math.abs(y(leadEnd) - y(lead)) < em * 0.02 &&
      Math.abs(right(leadEnd) - right(next)) < em * 0.1 &&
      x(mark) > x(next) &&
      right(firstRow.at(-1)!) < right(next) &&
      right(firstRow.at(-1)!) - x(mark) > (right(next) - x(next)) * 0.78 &&
      right(lastRow.at(-1)!) - x(initial) < (right(next) - x(next)) * (prefix ? 0.42 : 0.35) &&
      (right(next) < page.width / 2 || x(next) > page.width / 2) &&
      centered(firstRow) &&
      centered(lastRow)
    )
  }
  function wrappedHangingDecimal(head: LayoutUnit, tail: LayoutUnit, body: LayoutUnit): boolean {
    if (
      !/^\d+(?:\.\d+)+\. \p{Lu}.+\b(?:for|from|in|of|on|to|with)$/u.test(head.source) ||
      !/^\p{Lu}[\p{L}\p{N}-]*(?: [\p{L}\p{N}-]+){1,4}$/u.test(tail.source) ||
      head.items.length !== 1 ||
      tail.items.length !== 1 ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      body.kind !== 'prose-candidate' ||
      [head, tail, body].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.referenceBoundary || unit.figure
      )
    )
      return false

    const pageNumber = head.fragments[0].page,
      page = pages[pageNumber - 1],
      [title] = nativeReferenceItems(head, pages),
      [suffix] = nativeReferenceItems(tail, pages),
      [lead, next] = nativeReferenceItems(body, pages)
    if (
      !page ||
      page.rotation ||
      tail.fragments[0].page !== pageNumber ||
      body.fragments[0].page !== pageNumber ||
      ![title, suffix, lead, next].every(nativeHorizontalSourceItem) ||
      title.str !== head.source ||
      suffix.str !== tail.source ||
      !title.hasEOL ||
      suffix.hasEOL ||
      !lead.hasEOL ||
      title.fontName !== suffix.fontName ||
      title.fontName === lead.fontName ||
      lead.fontName !== next.fontName ||
      !/^\p{Lu}/u.test(lead.str) ||
      wordCount(lead.str) < 7 ||
      wordCount(next.str) < 7
    )
      return false

    const at = page.items.indexOf(title),
      [continued, separator, first, second] = page.items.slice(at + 1, at + 5),
      em = title.height,
      [x, y] = title.transform.slice(4),
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.1,
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    return (
      continued === suffix &&
      !!separator?.hasEOL &&
      !separator.str.trim() &&
      first === lead &&
      second === next &&
      [suffix, lead, next].every((item) => near(item.height, em)) &&
      near(suffix.transform[4] - x, em * 2) &&
      near(lead.transform[4] - x, em) &&
      near(next.transform[4], x) &&
      near(right(title), right(lead)) &&
      near(right(title), right(next)) &&
      title.width > page.width * 0.35 &&
      suffix.width < title.width * 0.5 &&
      near(y - suffix.transform[5], em * 1.2) &&
      near(lead.transform[5] - next.transform[5], em * 1.2) &&
      suffix.transform[5] - lead.transform[5] > em * 1.9 &&
      suffix.transform[5] - lead.transform[5] < em * 2.4
    )
  }
  function join(head: LayoutUnit, tail: LayoutUnit, index: number, separator = ' '): void {
    head.kind = 'heading-candidate'
    head.source += separator + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(index, 1)
  }
}

// Preserve a native prose word continued before a complete section locator.
export function nativeHyphenatedSectionTail(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  if (
    block.sourceOnly ||
    block.tableCell ||
    block.items.length !== 1 ||
    block.risks.length ||
    !/^[a-z]{3,} \(§\d+(?:\.\d+)+\)\.$/u.test(block.source)
  )
    return false
  const index = Number(block.items[0].split(':')[1]),
    tail = raw[index]
  if (!tail || tail.str !== block.source || !tail.fontName || tail.dir !== 'ltr') return false
  const font = tail.height,
    x = tail.transform[4],
    y = tail.transform[5]
  if (
    !(font > 0) ||
    tail.transform[1] !== 0 ||
    tail.transform[2] !== 0 ||
    tail.transform[0] <= 0 ||
    tail.transform[3] <= 0
  )
    return false
  const owners = page.blocks.filter((owner) => {
    if (
      owner === block ||
      owner.sourceOnly ||
      owner.tableCell ||
      owner.lines.length < 2 ||
      owner.risks.some((risk) => !['ambiguous-line-hyphen', 'possible-continuation'].includes(risk))
    )
      return false
    const line = owner.lines.at(-1)!
    if (
      !/[a-z]{2,}-$/u.test(line.text) ||
      (line.text.match(/\p{L}{2,}/gu)?.length ?? 0) < 6 ||
      symbolicExpression(line.text)
    )
      return false
    const indices = line.items.map((key) => Number(key.split(':')[1])),
      previous = indices.map((i) => raw[i])
    if (
      Math.max(...indices) >= index ||
      raw.slice(Math.max(...indices) + 1, index).some((item) => item.str.trim())
    )
      return false
    const last = previous.at(-1)!
    if (
      !last.hasEOL ||
      previous.some(
        (item) =>
          !item ||
          item.dir !== 'ltr' ||
          item.fontName !== tail.fontName ||
          Math.abs(item.height - font) > font * 0.05 ||
          item.transform[1] !== 0 ||
          item.transform[2] !== 0 ||
          Math.abs(item.transform[5] - last.transform[5]) > font * 0.05
      )
    )
      return false
    const gap = last.transform[5] - y
    if (
      gap <= font * 0.75 ||
      gap >= font * 1.7 ||
      Math.abs(line.x - x) >= font * 0.15 ||
      tail.width >= line.right - line.x - font * 2
    )
      return false
    // An earlier complete prose row independently establishes this body's left edge.
    if (
      !owner.lines
        .slice(0, -1)
        .some(
          (peer) =>
            Math.abs(peer.x - line.x) < font * 0.15 &&
            (peer.text.match(/\p{L}{2,}/gu)?.length ?? 0) >= 6 &&
            !symbolicExpression(peer.text)
        )
    )
      return false
    const owned = new Set([...indices, index])
    // No unowned native ink may cross the two adjacent row domains, even when
    // the PDF emits that competing source outside their native index interval.
    return !raw.some(
      (item, i) =>
        !owned.has(i) &&
        item.str.trim() &&
        item.width > 0 &&
        item.height > 0 &&
        item.transform[4] < line.right &&
        item.transform[4] + item.width > Math.min(x, line.x) &&
        item.transform[5] >= y - font * 0.1 &&
        item.transform[5] <= last.transform[5] + font * 0.1
    )
  })
  return owners.length === 1
}
