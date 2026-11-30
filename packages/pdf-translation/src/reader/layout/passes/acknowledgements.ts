import {
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import { joinCaptionLines, terminal } from '../text.js'
import { bounds, nativeHorizontalSourceItem, nativeReferenceItems } from '../evidence.js'

// A column's last acknowledgment can resume below a figure just before the references.
export function joinNativeAcknowledgmentBelowFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [caption, tail, references] = units.slice(at - 1, at + 2)
    if (
      !/^Fig(?:ure)?\.? [1-9]\d*[.:] /u.test(caption.source) ||
      !terminal(caption.source) ||
      !/^\p{Ll}{2,}(?: \p{Lu}\p{Ll}+){2,}\.$/u.test(tail.source) ||
      !references.sourceOnly ||
      references.preserve !== 'reference' ||
      !/^References$/iu.test(references.source) ||
      [caption, tail, references].some((unit) => unit.fragments.length !== 1) ||
      tail.items.length !== 1
    )
      continue
    const [right] = tail.fragments,
      page = pages[right.page - 1],
      heading = nativeReferenceItems(references, pages)[0],
      end = nativeReferenceItems(caption, pages).at(-1),
      [lead] = nativeReferenceItems(tail, pages)
    if (
      !page ||
      page.rotation ||
      !end ||
      ![end, lead, heading].every(nativeHorizontalSourceItem) ||
      tail.source !== lead.str ||
      [caption, references].some((unit) => unit.fragments[0].page !== right.page)
    )
      continue
    const em = lead.height,
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.15,
      row = page.items.indexOf(lead),
      margin = lead.transform[4],
      captionBox = caption.fragments[0].rect
    if (
      margin <= page.width / 2 ||
      !close(captionBox.x, margin) ||
      !close(heading.transform[4], margin) ||
      right.rect.y - captionBox.bottom < em * 1.5 ||
      right.rect.y - captionBox.bottom > em * 3 ||
      right.rect.bottom >= references.fragments[0].rect.y ||
      lead.transform[5] - heading.transform[5] > em * 3 ||
      end !== page.items[row - 1] ||
      page.items.slice(row + 1, page.items.indexOf(heading)).some((item) => item.str.trim())
    )
      continue
    let first = at - 2
    while (first >= 0) {
      const label = units[first]
      const [box] = label.fragments
      if (
        label.kind !== 'other' ||
        !/^(?:\([a-z]\)|[a-z])$/u.test(label.source) ||
        label.items.length !== 1 ||
        label.fragments.length !== 1 ||
        box.page !== right.page ||
        box.rect.x < captionBox.x ||
        box.rect.right > captionBox.right ||
        box.rect.bottom >= captionBox.y
      )
        break
      first--
    }
    const head = units[first]
    if (
      !head ||
      !/^(?:I|We) thank .+\b\p{Lu}\p{Ll}{2,}-$/u.test(head.source) ||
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
      )
    )
      continue
    const [left] = head.fragments,
      packet = nativeReferenceItems(head, pages),
      [prior, last] = packet.slice(-2),
      before = page.items.indexOf(last),
      pitch = prior?.transform[5] - last?.transform[5]
    if (
      left.page !== right.page ||
      left.rect.right >= page.width / 2 ||
      left.rect.bottom < page.height * 0.9 ||
      ![prior, last].every(nativeHorizontalSourceItem) ||
      prior !== page.items[before - 1] ||
      prior.fontName !== lead.fontName ||
      last.fontName !== lead.fontName ||
      !prior.hasEOL ||
      last.hasEOL ||
      !close(prior.height, em) ||
      !close(last.height, em) ||
      !close(last.width, captionBox.right - captionBox.x) ||
      !close(prior.width, last.width) ||
      !close(prior.transform[4], last.transform[4]) ||
      pitch < em ||
      pitch > em * 1.5 ||
      lead.width >= last.width * 0.6 ||
      before >= row - 1 ||
      !head.source.endsWith(last.str)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at, 1)
  }
}

// A run-in funding label can end its first row inside the name of the award group.
export function joinNativeFundingAcknowledgement(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2),
      lead = /^(Funding acknowledg(?:e)?ment\.) .+ within the \p{Lu}\p{L}+$/u.exec(head.source)
    if (
      !lead ||
      !/^\p{Lu}\p{L}+ Research Group (?:on|in|for) /u.test(tail.source) ||
      !/\(grant no\. [\p{Lu}\d][\p{Lu}\d/-]+\)/u.test(tail.source) ||
      !terminal(tail.source) ||
      head.items.length !== 2 ||
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.risks.length ||
          u.fragments.length !== 1
      )
    )
      continue
    const page = pages[head.fragments[0].page - 1]
    if (!page || page.rotation || tail.fragments[0].page !== page.page) continue
    const [label, first] = nativeReferenceItems(head, pages),
      body = nativeReferenceItems(tail, pages),
      second = body[0],
      rowEnd = body.find((item) => item.hasEOL)
    if (!rowEnd || ![label, first, second, rowEnd].every(nativeHorizontalSourceItem)) continue
    const em = first.height,
      index = page.items.indexOf(first),
      pitch = first.transform[5] - second.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.1,
      gap = first.transform[4] - label.transform[4] - label.width
    if (
      label.str !== lead[1] ||
      head.source !== label.str + ' ' + first.str ||
      !near(label.transform[5], first.transform[5]) ||
      label.fontName === first.fontName ||
      label.height < em * 1.1 ||
      label.height > em * 1.3 ||
      gap < 0 ||
      gap > em ||
      !first.hasEOL ||
      page.items[index + 1] !== second ||
      pitch < em * 1.1 ||
      pitch > em * 1.35 ||
      second.fontName !== first.fontName ||
      rowEnd.fontName !== first.fontName ||
      !near(second.height, em) ||
      !near(second.transform[4], label.transform[4]) ||
      !near(second.transform[5], rowEnd.transform[5]) ||
      !near(first.transform[4] + first.width, rowEnd.transform[4] + rowEnd.width)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// Keep an institutional name intact at the column break of acknowledgements.
export function joinNativeAcknowledgementInstitution(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [heading, head, tail, references] = units.slice(at - 1, at + 3)
    if (
      !/^Acknowledg(?:e)?ments$/iu.test(heading.source) ||
      !/\b[Oo]perator of (?:\p{Lu}[\p{L}'’-]+ ){1,3}\p{Lu}[\p{L}'’-]+$/u.test(head.source) ||
      !/^(?:Laboratory|Institute|Centre|Center) \([\p{Lu}\p{N}][\p{L}\p{N} -]*\)\. /u.test(
        tail.source
      ) ||
      !/^References$/iu.test(references.source) ||
      references.preserve !== 'reference' ||
      !references.sourceOnly ||
      [heading, head, tail, references].some((unit) => unit.fragments.length !== 1) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some(
            (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
          )
      )
    )
      continue
    const [title, left, right, below] = [heading, head, tail, references].map(
        (unit) => unit.fragments[0]
      ),
      page = pages[left.page - 1],
      em = left.rect.font,
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.15
    if (
      !page ||
      page.rotation ||
      [title, right, below].some((part) => part.page !== left.page) ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      !close(title.rect.x + title.rect.right, left.rect.x + left.rect.right) ||
      !close(title.rect.y, right.rect.y) ||
      !close(left.rect.x, page.width - right.rect.right) ||
      !close(left.rect.right - left.rect.x, right.rect.right - right.rect.x) ||
      Math.max(left.rect.bottom, right.rect.bottom) >= below.rect.y
    )
      continue
    const [prior, last] = nativeReferenceItems(head, pages).slice(-2),
      [first, next] = nativeReferenceItems(tail, pages),
      pitch = prior?.transform[5] - last?.transform[5]
    if (
      ![prior, last, first, next].every(nativeHorizontalSourceItem) ||
      page.items[page.items.indexOf(last) + 1] !== first ||
      ![prior, last, first, next].every(
        (item) => item.hasEOL && item.fontName === last.fontName && close(item.height, em)
      ) ||
      ![prior, last].every((item) => close(item.transform[4], left.rect.x)) ||
      ![first, next].every((item) => close(item.transform[4], right.rect.x)) ||
      ![prior, first, next].every((item) => close(item.width, last.width)) ||
      !close(last.transform[4] + last.width, left.rect.right) ||
      pitch < em * 1.05 ||
      pitch > em * 1.4 ||
      !close(pitch, first.transform[5] - next.transform[5])
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 1)
  }
}

// A run-in software credit can wrap inside a closed list of citation years.
export function joinNativeSoftwareAcknowledgement(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const year = String.raw`(?:18|19|20)\d{2}[a-z]?`
  const title = String.raw`[\p{Lu}][\p{L}\d+.-]{1,31}`
  const author = String.raw`[\p{Lu}][\p{L}\p{M}’'-]*(?: [\p{Lu}][\p{L}\p{M}’'-]*){0,3} et al\.`
  const opening = new RegExp(`^Software: ${title} \\(${author} ${year},$`, 'u')
  const continuation = new RegExp(
    `^${year}, ${year}\\), ${title} \\(${author} ${year}\\)\\.?$`,
    'u'
  )
  const packageName = String.raw`[a-z][\p{L}\d+.-]{1,31}`
  const credit = new RegExp(
    `^Software: (?:${packageName} \\( ?(?:[A-Z]\\. )?${author} ${year}(?:, ${year})*\\), ){2,}${packageName}$`,
    'u'
  )
  const finalCitation = new RegExp(
    String.raw`^\((?:\p{Lu}\. ){2}\p{Lu}[\p{L}\p{M}’'-]+ ${year}\)\.$`,
    'u'
  )
  for (let index = 0; index + 1 < units.length; index++) {
    const [head, tail] = units.slice(index, index + 2)
    // The same closed citation in prose corroborates an author split at the initial.
    const wrappedInitial =
      /^Software: .+\b(?:18|19|20)\d{2}\) [a-z][\p{L}\d+.-]{1,31} \(([A-Z]\.)$/u.exec(
        head.source
      )?.[1]
    const wrappedAuthor = /^([\p{Lu}][\p{L}\p{M}’'-]{2,30} et al\. (?:18|19|20)\d{2})\)$/u.exec(
      tail.source
    )?.[1]
    const repeatedCitation =
      wrappedInitial &&
      wrappedAuthor &&
      units[index - 1]?.source.includes(`(${wrappedInitial} ${wrappedAuthor})`)
    const reference = units[index + 2]
    const wrappedCredit =
      credit.test(head.source) &&
      finalCitation.test(tail.source) &&
      reference?.source === 'REFERENCES' &&
      reference.preserve === 'reference' &&
      reference.fragments[0]?.page === head.fragments[0]?.page
    const splitCollaborators =
      /^Software: [\p{L} ,'-]+ \p{L}[\p{L}\d+.-]* \(\p{Lu}[\p{L}’'-]+ (?:18|19|20)\d{2}\), \p{L}[\p{L}\d+.-]* \(\p{Lu}[\p{L}’'-]+$/u.test(
        head.source
      ) &&
      /^& \p{Lu}[\p{L}’'-]+ (?:18|19|20)\d{2}\), .+\.$/u.test(tail.source) &&
      (tail.source.match(/(?:18|19|20)\d{2}\)/gu)?.length ?? 0) >= 3
    if (
      (!(opening.test(head.source) && continuation.test(tail.source)) &&
        !repeatedCitation &&
        !wrappedCredit &&
        !splitCollaborators) ||
      (!splitCollaborators && (head.items.length !== 2 || tail.items.length !== 1)) ||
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
    const page = pages[head.fragments[0].page - 1]
    if (!page || page.rotation || tail.fragments[0].page !== page.page) continue
    const [label, ...firstRow] = nativeReferenceItems(head, pages)
    const secondRow = nativeReferenceItems(tail, pages)
    const first = firstRow[0],
      second = secondRow[0],
      openingAuthor = firstRow.at(-1)!
    if (![label, ...firstRow, ...secondRow].every(nativeHorizontalSourceItem)) continue
    const ownedRows = [label, ...firstRow, ...secondRow]
    const nativeSpan = splitCollaborators
      ? page.items
          .slice(page.items.indexOf(label), page.items.indexOf(secondRow.at(-1)!) + 1)
          .filter((item) => item.str.trim())
      : []
    const em = first.height
    const pitch = first.transform[5] - second.transform[5]
    const indentation = label.transform[4] - second.transform[4]
    const gap = first.transform[4] - label.transform[4] - label.width
    if (
      label.str !== 'Software:' ||
      (splitCollaborators
        ? !/^\(\p{Lu}[\p{L}’'-]+$/u.test(openingAuthor.str) ||
          !second.str.startsWith('& ') ||
          openingAuthor.fontName !== first.fontName ||
          [firstRow, secondRow].some((row) =>
            row.some(
              (item) =>
                Math.abs(item.height - em) > em * 0.02 ||
                Math.abs(item.transform[5] - row[0].transform[5]) > em * 0.02
            )
          ) ||
          nativeSpan.length !== ownedRows.length ||
          nativeSpan.some((item, index) => item !== ownedRows[index]) ||
          secondRow.at(-1)!.transform[4] + secondRow.at(-1)!.width >=
            openingAuthor.transform[4] + openingAuthor.width
        : head.source !== label.str + ' ' + first.str ||
          tail.source !== second.str ||
          !second.hasEOL ||
          second.transform[4] + second.width <= first.transform[4] ||
          second.width >= first.width + label.width) ||
      Math.abs(label.transform[5] - first.transform[5]) > em * 0.05 ||
      label.fontName === first.fontName ||
      label.height < em * 1.1 ||
      label.height > em * 1.3 ||
      gap < 0 ||
      gap > em ||
      indentation < 0 ||
      indentation > em ||
      first.fontName !== second.fontName ||
      Math.abs(second.height - em) > em * 0.01 ||
      pitch < em * 1.15 ||
      pitch > em * 1.35 ||
      label.hasEOL ||
      !openingAuthor.hasEOL ||
      page.items[page.items.indexOf(openingAuthor) + 1] !== second
    )
      continue
    const layout = layouts[page.page - 1],
      [from, to] = [head.fragments[0], tail.fragments[0]],
      headBlock = layout?.blocks.find((block) => block.id === from.id),
      tailBlock = layout?.blocks.find((block) => block.id === to.id)
    if (
      !headBlock ||
      !tailBlock ||
      [headBlock, tailBlock].some((block) => block.tableCell || block.lines.length !== 1) ||
      headBlock.items.join('|') !== head.items.join('|') ||
      tailBlock.items.join('|') !== tail.items.join('|')
    )
      continue
    const rect = { ...bounds([from.rect, to.rect]), font: em }
    if (
      layout.blocks.some(
        (block) =>
          block !== headBlock &&
          block !== tailBlock &&
          block.rect.x < rect.right &&
          block.rect.right > rect.x &&
          block.rect.y < rect.bottom &&
          block.rect.bottom > rect.y
      )
    )
      continue
    const source = head.source + ' ' + tail.source
    const items = [...head.items, ...tail.items],
      originalStrings = [...head.originalStrings, ...tail.originalStrings]
    Object.assign(headBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [...headBlock.lines, ...tailBlock.lines]
    })
    layout.blocks = layout.blocks.filter((block) => block !== tailBlock)
    Object.assign(head, { source, items, originalStrings, fragments: [{ ...from, rect }] })
    units.splice(index + 1, 1)
  }
}

// A funding identifier can wrap between native columns. The second complete
// award, mirrored text rails and the neighboring folio prove the exact split.
export function joinNativeFundingAwardColumns(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let n = 0; n + 3 < units.length; n++) {
    const [head, folio, tail, references] = units.slice(n, n + 4)
    const award = /^Funding\. .+\(([A-Z]{2,6}\d{3,8})-$/u.exec(head.source)
    const pair =
      /^(\d{1,3}-\d{1,3}-\d{3,8}) and ([A-Z]{2,6}\d{3,8})-(\d{1,3}-\d{1,3}-\d{3,8})\)\./u.exec(
        tail.source
      )
    if (
      !award ||
      !pair ||
      award[1] !== pair[2] ||
      pair[1] === pair[3] ||
      pair[1].slice(0, pair[1].lastIndexOf('-')) !== pair[3].slice(0, pair[3].lastIndexOf('-')) ||
      !folio.sourceOnly ||
      !references.sourceOnly ||
      !/^(?:References|Bibliography)$/iu.test(references.source) ||
      [head, tail].some((u) => u.sourceOnly || u.preserve || u.figure) ||
      head.risks.some((risk) => risk !== 'possible-continuation') ||
      tail.risks.length ||
      [head, folio, tail, references].some((u) => u.fragments.length !== 1)
    )
      continue
    const [left, margin, right, below] = [head, folio, tail, references].map((u) => u.fragments[0])
    const page = pages[left.page - 1],
      h = left.rect.font
    if (
      !page ||
      page.rotation ||
      [margin, right, below].some((f) => f.page !== left.page) ||
      !folio.source.endsWith(` ${left.page}`) ||
      left.rect.bottom < page.height * 0.9 ||
      right.rect.y > page.height * 0.1 ||
      margin.rect.bottom > right.rect.y ||
      right.rect.bottom > below.rect.y ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      Math.abs(right.rect.x - below.rect.x) > h * 0.1 ||
      Math.abs(left.rect.right - left.rect.x - right.rect.right + right.rect.x) > h * 0.1
    )
      continue
    const from = Number(head.items.at(-1)!.split(':')[1]),
      to = Number(tail.items[0].split(':')[1]),
      last = page.items[from],
      lead = page.items[to]
    if (
      to !== from + 1 ||
      !nativeHorizontalSourceItem(last) ||
      !nativeHorizontalSourceItem(lead) ||
      last.fontName !== lead.fontName ||
      last.height !== lead.height ||
      !last.hasEOL ||
      !lead.hasEOL ||
      Math.abs(last.transform[4] - left.rect.x) > h * 0.08 ||
      Math.abs(lead.transform[4] - right.rect.x) > h * 0.08 ||
      Math.abs(last.width - lead.width) > h * 0.08
    )
      continue
    head.source += tail.source
    head.risks = []
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(n + 2, 1)
  }
}

// A run-in funding paragraph can wrap its next award name between columns.
export function joinNativeFundingAgencyColumns(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, folio, tail, disclosure] = units.slice(at, at + 4)
    if (
      !/^Funding\. .+ \(Nos?\. [\dA-Z,-]+(?: [\dA-Z,-]+)*\); (?:\p{Lu}\p{L}+ ){0,3}\p{Lu}\p{L}+$/u.test(
        head.source
      ) ||
      !/^and (?:\p{Lu}\p{L}+ ){1,4}\(Nos?\. [\dA-Z,-]+(?: [\dA-Z,-]+)*\)/u.test(tail.source) ||
      !terminal(tail.source) ||
      !disclosure.source.startsWith('Disclosures. ') ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      folio.fragments.length !== 1 ||
      [head, tail, disclosure].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation') ||
          unit.fragments.length !== 1
      )
    )
      continue

    const [left, right, below] = [head, tail, disclosure].map((unit) => unit.fragments[0])
    const page = pages[left.page - 1]
    if (
      !page ||
      page.rotation ||
      right.page !== left.page ||
      below.page !== left.page ||
      folio.fragments[0].page !== left.page ||
      folio.source !== String(left.page) ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      left.rect.bottom < page.height * 0.9 ||
      right.rect.y > page.height * 0.09 ||
      right.rect.bottom >= below.rect.y
    )
      continue

    const leftItems = nativeReferenceItems(head, pages)
    const rightItems = nativeReferenceItems(tail, pages)
    const [label] = leftItems
    const [number] = nativeReferenceItems(folio, pages)
    const [nextLabel] = nativeReferenceItems(disclosure, pages)
    const last = leftItems.at(-1)
    const [lead] = rightItems
    const firstRowEnd = rightItems.find((item) => item.hasEOL)
    if (
      !last ||
      !firstRowEnd ||
      ![label, nextLabel, number, last, lead, firstRowEnd].every(nativeHorizontalSourceItem)
    )
      continue
    const em = lead.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.2
    const edge = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    if (
      label.str !== 'Funding.' ||
      number.transform[4] < right.rect.x ||
      page.height - number.transform[5] > page.height * 0.055 ||
      number.transform[5] - lead.transform[5] < em * 2 ||
      nextLabel.str !== 'Disclosures.' ||
      label.fontName !== nextLabel.fontName ||
      label.fontName === lead.fontName ||
      last.fontName !== lead.fontName ||
      firstRowEnd.fontName !== lead.fontName ||
      !last.hasEOL ||
      page.items[page.items.indexOf(last) + 1] !== lead ||
      !near(last.height, em) ||
      !near(lead.transform[4], nextLabel.transform[4]) ||
      !near(edge(last), left.rect.right) ||
      !near(edge(firstRowEnd), right.rect.right) ||
      !near(left.rect.right - left.rect.x, right.rect.right - right.rect.x)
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

// Smaller run-in acknowledgements can return to the column before the bibliography.
export function joinNativeAcknowledgementWord(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, followingUnit] = units.slice(at, at + 3),
      lead = /^(Acknowledg(?:e)?ments:) .+\b([a-z]{2,})-$/u.exec(head.source),
      suffix = /^([a-z]{2,})\b/u.exec(tail.source)?.[1]
    if (
      !lead ||
      !suffix ||
      !lexicon.has(lead[2] + suffix) ||
      lexicon.has(lead[2] + '-' + suffix) ||
      head.items.length !== 2 ||
      tail.items.length < 4 ||
      !terminal(tail.source) ||
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.risks.some(
            (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
          )
      )
    )
      continue
    const page = pages[head.fragments[0].page - 1]
    if (!page || page.rotation || tail.fragments[0].page !== page.page) continue
    const [label, first] = nativeReferenceItems(head, pages),
      body = nativeReferenceItems(tail, pages),
      [second] = body,
      end = body.at(-1),
      em = first?.height,
      close = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.12
    if (!end || ![label, first, ...body].every(nativeHorizontalSourceItem)) continue
    const pitch = first.transform[5] - second.transform[5],
      x = second.transform[4],
      right = first.transform[4] + first.width,
      index = page.items.indexOf(first),
      tailEnd = page.items.indexOf(end),
      labelGap = first.transform[4] - label.transform[4] - label.width,
      indent = label.transform[4] - x,
      wholeWord = new RegExp(`\\b${lead[2]}${suffix}\\b`, 'u')
    if (
      label.str !== lead[1] ||
      head.source !== label.str + ' ' + first.str ||
      !close(label.transform[5], first.transform[5]) ||
      label.fontName === first.fontName ||
      label.height < em * 1.1 ||
      label.height > em * 1.3 ||
      labelGap < 0 ||
      labelGap > em ||
      pitch < em ||
      pitch > em * 1.65 ||
      right - x < page.width * 0.3 ||
      !first.hasEOL ||
      page.items.slice(page.items.indexOf(label) + 1, index).some((p) => p.str.trim()) ||
      !second.str.startsWith(suffix + ' ')
    )
      continue
    const merge = (): void => {
      head.source = joinCaptionLines([head.source, tail.source], lexicon)
      head.items.push(...tail.items)
      head.originalStrings.push(...tail.originalStrings)
      head.fragments.push(...tail.fragments)
      head.risks = [...new Set([...head.risks, ...tail.risks])]
      units.splice(at + 1, 1)
    }
    // A full-width acknowledgment can return to the label's own column
    // before the next run-in field, with several runs per justified row.
    if (close(indent, 0)) {
      const following = page.items.slice(tailEnd + 1).find((part) => part.str.trim())
      const nativeTail = page.items.slice(index + 1, tailEnd + 1).filter((part) => part.str.trim())
      if (
        following?.str === 'Facilities:' &&
        following.fontName === label.fontName &&
        close(following.transform[4], x) &&
        close(following.height, label.height) &&
        end.transform[5] - following.transform[5] > em * 1.65 &&
        end.transform[5] - following.transform[5] < em * 2.1 &&
        close(second.transform[4] + second.width, right) &&
        second.hasEOL &&
        terminal(end.str) &&
        nativeTail.length === body.length &&
        body.every((part, n) => {
          const offset = second.transform[5] - part.transform[5]
          return (
            part === nativeTail[n] &&
            part.fontName === first.fontName &&
            close(part.height, em) &&
            part.transform[4] >= x - em * 0.12 &&
            part.transform[4] + part.width <= right + em * 0.12 &&
            close(offset, Math.round(offset / pitch) * pitch)
          )
        })
      )
        merge()
      continue
    }
    if (
      lead[2].length < 3 ||
      followingUnit.preserve !== 'reference' ||
      followingUnit.items.length !== 1 ||
      followingUnit.fragments.length !== 1 ||
      followingUnit.fragments[0].page !== page.page ||
      !/^References$/iu.test(followingUnit.source)
    )
      continue
    const [after] = nativeReferenceItems(followingUnit, pages)
    if (
      !nativeHorizontalSourceItem(after) ||
      indent < em ||
      indent > em * 2 ||
      !close(after.transform[4], x) ||
      end.transform[5] - after.transform[5] < em * 3 ||
      page.items.slice(tailEnd + 1, page.items.indexOf(after)).some((p) => p.str.trim()) ||
      body.some(
        (row, n) =>
          page.items[index + n + 1] !== row ||
          row.str !== tail.originalStrings[n] ||
          row.fontName !== first.fontName ||
          row.height !== em ||
          !close(row.transform[4], x) ||
          !close((n ? body[n - 1] : first).transform[5] - row.transform[5], pitch) ||
          (row !== end && (!row.hasEOL || !close(row.transform[4] + row.width, right)))
      ) ||
      !body.slice(1).some((row) => wholeWord.test(row.str))
    )
      continue
    merge()
  }
}
